import { EventEmitter } from 'events';
import type {
    ModuleRuntimeState,
    ModuleHealth,
    ModuleTimingSummary,
    StatusGraph,
    StatusValue,
} from '@media-router/shared-types';
import { createLogger } from '@media-router/shared-types';
import { GstChildProcess } from '../child-process/GstChildProcess.js';
import { PIPEWIRE_LOST_KIND } from '../child-process/GstRunner.js';
import type { BusAttachTarget } from '../child-process/UnixFdFanoutController.js';
import type { ManagedProcess, ManagedProcessOptions } from '../child-process/ManagedProcess.js';
import { DeviceWatchdog } from './DeviceWatchdog.js';
import { START_WAITS_FOR_PIPEWIRE } from './pipeWireLoss.js';
import { VuStallWatch } from './VuStallWatch.js';
import { STAMP_OFF_CLOCK_EVENT, stampOffClockText, type StampOffClock } from './offClock.js';
import { ModuleTiming } from './moduleTiming.js';
import type { DrainGroupView } from './drainGroups.js';
import { DRAIN_GROUP_ALONE_NS } from './drainSummary.js';
import { NO_TIMELINE } from './timelineId.js';
import type { AlignerInputRef, AlignerWatchRef } from './alignerWatches.js';
import type { DemuxInputRef } from './demuxWatches.js';
import type { StreamWarning } from './latenessReporter.js';
import { timingPluginAlarm, type TimingPluginEvent } from './timingPluginAlarm.js';
import {
    houseClockFields,
    houseClockFieldsString,
    houseClockKey,
    houseClockPipelineProperty,
} from '../clock/houseClockProperty.js';
import { RunnerLiveness } from './runnerLiveness.js';

/** Runner `error` kinds that are not a fault of this module: a reconnect to upstream keeps its
 *  warning through the restart that follows; a lost PipeWire stream, the watchdog's (B-195). */
const RECONNECT_ERROR_KINDS = new Set(['bus_producer_restarted', PIPEWIRE_LOST_KIND]);
/** The runner's `error` event; `detail` comes with kind `timing_plugin` (plan ch. 3 rule 6). */
type RunnerError = { message: string; kind?: string; detail?: string };
/** The transient warnings a module writes and later withdraws itself. */
type OwnedWarning =
    | 'gate'
    | 'silence'
    | 'reconnect'
    | 'input-lost'
    | 'timing-plugin'
    | 'input-absent'
    | 'aligner-full'
    | 'plays-nothing'
    | 'input-reanchored'
    | 'off-clock'
    | 'queue-full'
    | 'egress-timing'
    | 'not-answering'
    | StreamWarning['kind'];
import { pulsePinnedStreamProps } from './pulseStreamProps.js';
import type { PluginModule, PipelineDescription, ModuleServices } from './PluginModule.js';
import {
    annotateLiveInputBranches,
    describeLiveInputBranch,
    LostInputs,
    wiredLiveInputBranches,
} from './liveInputBranches.js';

const defaultLog = createLogger('GstPluginBase');

/** The timing display's warnings (WI-P2-13, WI-P3-6, B-203, B-205, WI-P4-12, WI-P5-10): one
 *  health text, owned by the module. */
const TIMING_WARNINGS: ReadonlySet<OwnedWarning> = new Set<OwnedWarning>([
    'input-absent',
    'aligner-full',
    'input-reanchored',
    'demux-unknown-stream',
    'input-not-house-time',
    'input-no-stream',
    'asrc-out-of-bounds',
    'device-stalled',
    'display-not-presenting',
    'off-clock',
    'queue-full',
    'egress-timing',
]);

/**
 * Abstract base class for GStreamer-based plugins.
 *
 * Subclasses implement `buildPipeline()` to define their GStreamer pipeline.
 * Manages child process lifecycle, VU metering, status data, and badges.
 */
export abstract class GstPluginBase extends EventEmitter implements PluginModule {
    protected config: Record<string, unknown> = {};
    protected services: ModuleServices | null = null;
    protected running = false;
    protected ready = false;
    protected health: ModuleHealth = 'stopped';
    protected error: string | undefined;
    protected vuData: number[] | undefined;
    protected liveUpdatableParams: string[] = [];
    protected childProcess: GstChildProcess | null = null;
    /** Separate VU metering child process (for data-mode pipelines). */
    private vuProcess: GstChildProcess | null = null;
    /** Journal trace when a running module's meter stream stops (#677): pipeline stall, not UI loss. */
    private readonly vuStall = new VuStallWatch({
        onStall: (gapMs) =>
            this.log.warn({ gapMs }, 'VU meter stalled: no level messages from the pipeline'),
        onResume: (gapMs) => this.log.info({ gapMs }, 'VU meter resumed'),
    });
    /** A PLAYING capture with no audio buffers for this long is a dead PipeWire stream (B-195);
     *  set by modules whose `level` reads their capture. A silent input still delivers buffers. */
    protected readonly captureStallMs: number | null = null;
    private captureStall: VuStallWatch | null = null;
    /** PulseAudio module ID for the null-sink created on start. */
    protected paModuleId: number | null = null;
    /** Per-instance logger — initialized in onInit with the instance ID. */
    protected log: ReturnType<typeof createLogger> = defaultLog;
    /** Lateness display (§9.5). Kept apart from statusData and merged in getState(). */
    protected readonly timing = new ModuleTiming({
        emit: () => this.emit('stateChange', this.getState()),
        getProperty: (element, property) => this.getElementProperty(element, property),
        busSources: () =>
            this.services?.instanceId
                ? (this.services.mediaRouter?.getModuleBusSources(this.services.instanceId) ?? [])
                : [],
        alignerWarnings: (absent, full, reanchored) =>
            this.onAlignerWarnings(absent, full, reanchored),
        offClock: (text) => this.onOffClock(text),
        log: (level, obj, msg) =>
            level === 'warn' ? this.log.warn(obj, msg) : this.log.info(obj, msg),
        alignerInput: (watch) => this.alignerInputOf(watch),
        wired: (s) => {
            const id = this.services?.instanceId;
            const router = this.services?.mediaRouter;
            if (!id || !router || s.sourcePortId === undefined) return false;
            return router.hasStoredEdge({
                sourceModuleId: s.sourceModuleId,
                sourcePortId: s.sourcePortId,
                sinkModuleId: id,
                sinkPortId: s.sinkPortId,
            });
        },
        streamWarnings: (warnings) => this.onStreamWarnings(warnings),
        queueFull: (text) => this.onQueueFull(text),
        demuxInput: (element) => this.demuxInputOf(element),
        houseClock: () => {
            const clock = this.services?.houseClock;
            return clock ? houseClockFields(clock.epoch(), clock.state()) : null;
        },
        egressWarnings: (text) => this.onEgressWarnings(text),
        drainPublished: () => this.services?.drainChanged?.(),
    });

    /** Which input an aligner watch serves (WI-P2-13): `{ tap }`, `{ label }` of its own, or
     *  `null` (internal). Undefined: the engine's rule, a watch labelled with a bus connection
     *  id serves that edge (the 302M fan-ins); a module whose watches say otherwise answers. */
    protected alignerInputOf(_watch: AlignerWatchRef): AlignerInputRef | undefined {
        return undefined;
    }

    /** Which input a demux, or an ASRC on one input's branch, serves (WI-P3-6): `{ tap }`,
     *  `{ connection }`, `{ port }`, `{ label }` or `null`. Undefined: the engine's rule (one
     *  named `…_<shortHash(connectionId)>` serves that edge; else the one input, or the module). */
    protected demuxInputOf(_element: string): DemuxInputRef | undefined {
        return undefined;
    }

    /** The timing summary last published (`PluginModule.getTimingSummary`). */
    getTimingSummary(): ModuleTimingSummary | undefined {
        return this.timing.summary();
    }

    /** The elements that drain this output's latency (`mrasrc`, `mrvideopace`; WI-P4-18, B-179):
     *  the engine groups the modules that have any. None by default. */
    drainElementNames(): string[] {
        return [];
    }

    /** A Video Player anchors an A/V group (design 7.1); the audio outputs join one. */
    isLatencyGroupAnchor(): boolean {
        return false;
    }

    /** Follow Video (`followVideo`, default on; B-261): off, this output keeps its own target, in no
     *  A/V group: the lowest latency it can play at, for simultaneous interpretation and other
     *  listening where latency matters more than lip sync with a Video Player of the same source. */
    followsVideo(): boolean {
        return this.config.followVideo !== false;
    }

    /** The group the engine last set, Follow Video as last acted on (a volume update assigns all
     *  changes first), and an on not yet logged: the regroup says if there is a group (B-261). */
    private drainGroupNow: DrainGroupView | undefined;
    private followVideoActed = true;
    private followVideoOnUnlogged = false;

    /** A Follow Video change regroups within the engine's coalescing delay (B-261); no restart.
     *  Logged once per change: off at once, on at the regroup (stopped: at once). */
    protected applyFollowVideoLiveUpdate(changes: Record<string, unknown>): void {
        if (!('followVideo' in changes)) return;
        const was = this.followVideoActed;
        Object.assign(this.config, { followVideo: changes.followVideo });
        if (this.followsVideo() === was) return;
        this.followVideoActed = !was;
        if (was && this.followVideoOnUnlogged) {
            // An on the regroup had not yet logged: the off before it named the group.
            this.followVideoOnUnlogged = false;
            this.log.info(
                { followVideo: false },
                'Follow Video on, then off again: its own target as before',
            );
        } else if (was) {
            const others = this.childProcess ? this.drainGroupNow?.with : undefined;
            this.log.info(
                { followVideo: false },
                others?.length
                    ? `Follow Video off: out of its A/V group with ${others.join(', ')}, its own target`
                    : 'Follow Video off: its own target (it was in no A/V group)',
            );
        } else if (this.childProcess && (!this.drainGroupNow || this.drainGroupNow.own))
            this.followVideoOnUnlogged = true;
        // The off never reached the regroup: it has nothing to tell, so the on is logged now.
        else if (this.childProcess) this.logFollowVideoOn(this.drainGroupNow);
        else
            this.log.info(
                { followVideo: true },
                'Follow Video on: in its A/V group, if any, from the next start',
            );
        this.services?.drainChanged?.();
    }

    /** The engine's group target (ns, below 0 too; DRAIN_GROUP_ALONE_NS: alone) on every drain
     *  element, refreshed every 2 s while grouped; the group, for the Latency target row. */
    async applyLatencyGroupTarget(targetNs: number, group?: DrainGroupView): Promise<void> {
        this.drainGroupNow = group;
        if (this.followVideoOnUnlogged && !group?.own) this.logFollowVideoOn(group);
        this.timing.setDrainGroup(group);
        for (const name of this.drainElementNames()) {
            await this.setElementProperty(
                name,
                'group-target-ns',
                Math.max(DRAIN_GROUP_ALONE_NS, Math.round(targetNs)),
            );
        }
    }

    private logFollowVideoOn(group: DrainGroupView | undefined): void {
        this.followVideoOnUnlogged = false;
        this.log.info(
            { followVideo: true },
            group?.with?.length
                ? `Follow Video on: back in its A/V group with ${group.with.join(', ')}`
                : 'Follow Video on: in no A/V group, its own target as before',
        );
    }

    /** The `house-clock` key last put in a pipeline string or pushed; and the binding's off. */
    private houseClockSent = '';
    private houseClockUnbind: (() => void) | null = null;

    /** `house-clock="…"` for the pipeline string at build (plan ch. 9 part 4.6, B-220): the
     *  engine's E and sync state now; `bindHouseClock` keeps the elements current after. */
    protected houseClockProperty(): string {
        const clock = this.services?.houseClock;
        const fields = houseClockFields(clock?.epoch() ?? null, clock?.state() ?? null);
        this.houseClockSent = houseClockKey(fields);
        return houseClockPipelineProperty(houseClockFieldsString(fields));
    }

    /** Pushes `house-clock` to these elements on every epoch and on any state change that moves
     *  the declaration (the error by class), until onStop. The runner replays it after a restart. */
    protected bindHouseClock(elements: string[]): void {
        this.houseClockUnbind?.();
        const clock = this.services?.houseClock;
        if (!clock) return;
        const push = (): void => {
            // No pipeline: nothing is sent, so nothing is recorded; the next start builds anew.
            if (!this.childProcess) return;
            const fields = houseClockFields(clock.epoch(), clock.state());
            const key = houseClockKey(fields);
            if (key === this.houseClockSent) return;
            this.houseClockSent = key;
            const value = houseClockFieldsString(fields);
            for (const el of elements) void this.setElementProperty(el, 'house-clock', value);
        };
        clock.on('epoch', push);
        clock.on('state', push);
        this.houseClockUnbind = () => {
            clock.off('epoch', push);
            clock.off('state', push);
            this.houseClockUnbind = null;
        };
        push(); // a move between the build and here
    }

    /** The `timeline-id` last put in a pipeline string or pushed (p5-20). */
    private timelineIdSent = '';

    /** An egress writer's `timeline-id` at build (p5-20): the engine's id over the routing now,
     *  so the first PMT carries it; none (0) without the engine. */
    protected egressTimelineId(): string {
        this.timelineIdSent = this.services?.timelineId?.() ?? NO_TIMELINE;
        return this.timelineIdSent;
    }

    /** A changed id to the writer live (a PMT version, no flagged PCR); the runner replays it. */
    protected async pushTimelineId(element: string, id: string): Promise<void> {
        if (!this.childProcess || id === this.timelineIdSent) return;
        this.timelineIdSent = id;
        await this.setElementProperty(element, 'timeline-id', id);
    }

    /** Subclasses define their GStreamer pipeline here. Return null to skip pipeline (idle module). */
    abstract buildPipeline(config: Record<string, unknown>): PipelineDescription | null;

    async onInit(config: Record<string, unknown>, services?: ModuleServices): Promise<void> {
        this.config = config;
        this.services = services ?? null;
        this.followVideoActed = this.followsVideo();
        // Once per instance: a logger pipes a stream into stderr for good, and a restart that
        // applies changed settings runs onInit again (B-191).
        if (services?.instanceId && this.log === defaultLog) {
            this.log = createLogger(`Plugin:${services.instanceId}`);
        }
    }

    /** Return the GStreamer child process (for MPEG-TS piping). */
    getChildProcess(): GstChildProcess | null {
        return this.childProcess;
    }

    /**
     * Where the BusFanoutCoordinator sends this producer's unixfd
     * `bus_attach`/`bus_detach`. The gst runner handles them natively; a
     * non-GStreamer producer overrides this with its own fan-out controller
     * (hls-player → UnixFdFanoutController + mr-bus-fanout sidecar).
     */
    getBusAttachTarget(): BusAttachTarget | null {
        return this.childProcess;
    }

    /** Count of running child processes owned by this module. */
    getProcessCount(): number {
        return (this.childProcess?.isRunning ? 1 : 0) + (this.vuProcess?.isRunning ? 1 : 0);
    }

    /**
     * Re-derive the pipeline description from current config/connections and
     * store it as the restart-replay copy — WITHOUT touching the live
     * pipeline. Called after a live mutation the pipeline already absorbed
     * (`bus_reinput` input swap): the swap changed which edge socket the
     * running `unixfdsrc` reads, so a later crash-restart must rebuild/gate on
     * the NEW socket, not replay the original description forever against a
     * socket that no longer exists. Returns false when there is nothing to
     * refresh (no child, or buildPipeline now returns null).
     */
    async refreshPipelineDescription(): Promise<boolean> {
        if (!this.childProcess) return false;
        const desc = this.buildPipeline(this.config);
        if (!desc) return false;
        this.applyTimeSync(desc);
        this.annotateLiveInputBranches(desc);
        await this.childProcess.updatePipelineDesc(desc);
        // An input unwired while lost takes its warning with it.
        this.lostInputs.retain(
            new Set(wiredLiveInputBranches(this as PluginModule, this.services)),
        );
        this.reassertLostInputs();
        this.timing.reassertWarnings();
        return true;
    }

    private annotateLiveInputBranches(desc: PipelineDescription): void {
        annotateLiveInputBranches(this as PluginModule, this.services, desc);
    }

    /** Live input branches the pipeline runs without (dropped, or left out at launch). */
    private readonly lostInputs = new LostInputs();

    /** The engine re-added a dropped branch (producer back): narrow or clear the warning. */
    noteLiveInputRestored(branchName: string): void {
        const remaining = this.lostInputs.restore(branchName);
        if (remaining) this.ownWarning('input-lost', remaining);
        else this.clearOwnWarning('input-lost');
    }

    isLiveInputLost(branchName: string): boolean {
        return this.lostInputs.has(branchName);
    }

    /** A live add waits for its producer (B-194): the pipeline runs without this branch. */
    noteLiveInputAbsent(branchName: string): void {
        this.lostInputs.lose(
            branchName,
            describeLiveInputBranch(this as PluginModule, this.services, branchName),
            'not-running',
        );
        this.showLostInputs();
    }

    /** A sink that plays nothing (B-197): over ok or this module's own transient text, never
     *  over an error or another writer's warning (ADR-0010 rule 2); null withdraws it and puts
     *  back what it stood over, in PLAYING's order: lost inputs, aligners. */
    protected setPlaysNothing(text: string | null): void {
        if (text === null) {
            this.clearOwnWarning('plays-nothing');
            this.showLostInputs();
            this.timing.reassertWarnings();
            return;
        }
        if (this.health === 'error') return;
        if (this.health === 'warning' && this.ownedWarning === null) return;
        this.ownWarning('plays-nothing', text);
    }

    /** `buildPipeline` ends in setHealth('ok') on most modules — put the
     *  lost-input warning back after any refresh while inputs are missing. */
    private reassertLostInputs(): void {
        if (this.lostInputs.size) this.ownWarning('input-lost', this.lostInputs.warning());
        else this.clearOwnWarning('input-lost');
    }

    /** The lost-input warning over ok or its own text, so an alarm or an error stands. */
    private showLostInputs(): void {
        if (!this.lostInputs.size) this.clearOwnWarning('input-lost');
        else if (this.health === 'ok' || this.ownedWarning === 'input-lost') {
            this.ownWarning('input-lost', this.lostInputs.warning());
        }
    }

    /** The runner launched without these live inputs (`liveInputs`, B-192): they and nothing
     *  else are what this run goes without until each joins. Empty at a plain launch. */
    private launchedWithout(names: string[]): void {
        this.lostInputs.clear();
        for (const name of names) {
            this.lostInputs.lose(
                name,
                describeLiveInputBranch(this as PluginModule, this.services, name),
                'not-running',
            );
        }
    }

    /** Prepare a description for the house clock. Both runners put EVERY pipeline on a monotonic
     *  system clock with `base_time = 0` (§4.1), so producer-stamped bus PTS is house time and
     *  `now − PTS` is lateness. Nothing is resolved or awaited, so this never delays a start. */
    private applyTimeSync(desc: PipelineDescription): void {
        // Which clock variant a module got is the first thing to establish when its egress
        // bursts; invisible from anywhere else. Every egress is stamped by identity, PES − 1 h.
        const liveCaptureClock = desc.liveCaptureClock === true;
        this.log.info(
            { liveCaptureClock },
            liveCaptureClock
                ? 'House clock: monotonic, base_time=natural (live capture), producer-stamped bus PTS'
                : 'House clock: monotonic, base_time=0, producer-stamped bus PTS',
        );
    }

    /** PipeWire node name for this module instance. */
    protected get pwNodeName(): string {
        if (!this.services?.instanceId) {
            throw new Error('Cannot resolve PipeWire node name — services not initialised');
        }
        return `MR_PW_${this.services.instanceId}`;
    }

    async onStart(): Promise<void> {
        // Wait for PipeWire to register the null-sink created by subclass
        if (this.paModuleId !== null && this.services?.pipeWire) {
            const ready = await this.services.pipeWire.waitForSink(this.pwNodeName);
            if (!ready) {
                this.log.warn(
                    { pwNodeName: this.pwNodeName },
                    'Null-sink not confirmed — proceeding anyway',
                );
            }
        }

        // A fresh pipeline has dropped nothing yet.
        this.lostInputs.clear();
        if (this.captureStallMs !== null && !this.captureStall) {
            this.captureStall = new VuStallWatch(
                {
                    onStall: (gapMs) =>
                        this.losePipeWireStream(
                            `No audio from the capture for ${Math.round(gapMs / 1000)} s`,
                        ),
                    onResume: () => {},
                },
                this.captureStallMs,
            );
        }
        const desc = this.buildPipeline(this.config);
        this.timing.start(desc);

        if (!desc) {
            // No pipeline needed (e.g. decoder with no connection) — module is idle
            return;
        }

        // House clock and stamper policy — see applyTimeSync.
        this.applyTimeSync(desc);
        this.annotateLiveInputBranches(desc);

        // Spawn child process
        this.childProcess = new GstChildProcess();

        this.childProcess.on('stateChange', (data: { state: string; kind?: string }) => {
            if (data.state !== 'playing') this.captureStall?.reset();
            // Asked only while this pipeline plays (B-246); a state change withdraws its warning.
            this.liveness.stop();
            this.clearNotAnswering();
            if (data.state === 'playing') {
                this.running = true;
                this.ready = true;
                this.markHealthy();
                // The streams of this run are on the PipeWire daemon that runs now, and a
                // capture owes its first reading from here (B-195).
                void this.deviceWatchdog?.adopt();
                this.captureStall?.tick();
                // A launch without some live inputs plays on without them: say so again.
                this.showLostInputs();
                // Re-attach this producer's per-consumer bus fan-out branches:
                // a runner-internal respawn rebuilds the pipeline from the base
                // string with the egress tee but NO branches, so without this a
                // producer restart would strand every consumer. Idempotent and a
                // no-op under UDP / for non-producers. Done directly (not via the
                // overridable onPipelinePlaying) so a subclass override can't drop it.
                if (this.services?.instanceId) {
                    this.services.mediaRouter?.onProducerPlaying(this.services.instanceId);
                }
                this.timing.onPlaying();
                this.liveness.start();
                // Fires on EVERY playing transition, including a runner-internal
                // crash-restart (which rebuilds the pipeline from the original
                // string, dropping any live element state). Subclasses re-seed
                // control state here so a restart doesn't strand them.
                this.onPipelinePlaying();
            } else if (data.state === 'error') {
                this.timing.onPipelineGone();
                // A reconnect-class exit keeps the warning the error event
                // just set (see RECONNECT_ERROR_KINDS); anything else is a fault.
                if (!RECONNECT_ERROR_KINDS.has(data.kind ?? '')) this.health = 'error';
            } else if (data.state === 'stopped') {
                this.timing.onPipelineGone();
                this.running = false;
                this.ready = false;
                this.health = 'stopped';
            }
            this.emit('stateChange', this.getState());
        });

        this.childProcess.on('vuData', (data: { peak: number[] }) => {
            this.setVuData(data.peak);
            this.vuStall.tick();
            this.captureStall?.tick();
        });

        // Generic pipeline→plugin data channel. Delivered to the subclass hook
        // so it can react to any channel it subscribed to (e.g. the
        // audio-dynamics ducker's gain envelope off `level:sclevel`).
        this.childProcess.on('pluginEvent', (data: { channel: string; payload: unknown }) => {
            this.dispatchPluginEvent(data.channel, data.payload);
        });

        this.childProcess.on('error', (data: RunnerError) => {
            if (data.kind === PIPEWIRE_LOST_KIND) {
                this.losePipeWireStream(`PipeWire stream failed (${data.message})`);
                return;
            }
            if (RECONNECT_ERROR_KINDS.has(data.kind ?? '')) {
                // A wait on upstream (the producer restarted under us), not a
                // fault of this module; cleared by the PLAYING that follows.
                this.ownWarning('reconnect', data.message);
                return;
            }
            if (data.kind === 'timing_plugin') {
                // A demux has no stand-in: the start fails with the rule-6 alarm's text.
                this.timingPluginAlarm = timingPluginAlarm(data.detail);
                this.setHealth('error', this.timingPluginAlarm);
                return;
            }
            this.setHealth('error', data.message);
        });

        this.childProcess.on('timingPlugin', (data: TimingPluginEvent) => {
            this.onTimingPlugin(data);
        });

        // udpsrc silence: a state (gst_source_gate.py), shown as a warning we
        // own and clear ourselves on `inputResumed`.
        this.childProcess.on('inputSilent', (data: { message: string }) => {
            this.ownWarning('silence', data.message);
        });
        this.childProcess.on('inputResumed', () => {
            this.clearOwnWarning('silence');
        });

        // The runner dropped a live input branch whose producer died; the mix
        // runs on without it. Refresh the replay copy (it drops the branch
        // once the producer's port is gone), then warn — refresh re-asserts.
        this.childProcess.on('inputBranchLost', (data: { name: string; message?: string }) => {
            this.lostInputs.lose(
                data.name,
                describeLiveInputBranch(this as PluginModule, this.services, data.name),
            );
            void this.refreshPipelineDescription()
                .catch((err) =>
                    this.log.debug({ err }, 'description refresh after lost input failed'),
                )
                .finally(() => this.reassertLostInputs());
        });

        // unixfd socket-gate progress: the runner waits indefinitely for
        // producer edge sockets before launching. Surface the wait as a
        // health warning naming the modules we are waiting on — otherwise a
        // gated module reports 'ok' forever while nothing runs (e.g. a
        // consumer whose producer is disabled). Cleared when the gate opens
        // (pending: [], with the live inputs the launch goes without) and
        // superseded by the 'playing' health flip.
        this.childProcess.on('busGate', (data: { pending: string[]; absent?: string[] }) => {
            this.handleBusGate(data.pending, data.absent);
        });

        await this.childProcess.start(desc);
        this.running = true;
        // A successful start supersedes whatever error text the previous
        // incarnation left behind — without this the stale text rides along
        // with health='ok' forever ("healthy but shows an old error").
        this.markHealthy();
        this.emit('stateChange', this.getState());

        // For data-mode pipelines with a null-sink, start a separate VU metering process
        if (desc.useStdioForData && this.paModuleId !== null) {
            this.startVuProcess();
        }
    }

    /**
     * Start a lightweight VU-only GStreamer pipeline.
     * Reads from the module's null-sink monitor and outputs level bus messages.
     */
    private async startVuProcess(): Promise<void> {
        try {
            this.vuProcess = new GstChildProcess();
            this.vuProcess.on('vuData', (data: { peak: number[] }) => {
                this.setVuData(data.peak);
                this.vuStall.tick();
            });
            this.vuProcess.on('error', (err: unknown) => {
                this.log.debug({ err }, 'VU process error (auxiliary — non-fatal)');
            });

            const vuPipeline = `pulsesrc device=${this.pwNodeName}.monitor buffer-time=20000 latency-time=10000 ${pulsePinnedStreamProps()} ! audioconvert ! level post-messages=true peak-falloff=120 peak-ttl=50000000 interval=66000000 ! fakesink sync=false`;
            await this.vuProcess.start({ pipeline: vuPipeline });
        } catch (err) {
            this.log.warn({ err }, 'VU process failed to start');
            this.vuProcess = null;
        }
    }

    // --- unixfd input gate (bus consumers) ---

    /** True while the CURRENT warning is this module's socket-gate warning —
     *  see `handleBusGate` and `setHealth`. */
    /**
     * Which of OUR transient warnings currently holds the health text, or
     * null. Three sources write a warning they later withdraw (the socket
     * gate, udpsrc silence, a producer-restart reconnect); each may clear ONLY
     * its own — any other health write (`setHealth`) supersedes the latch, so a
     * gate opening or a feed resuming can never hide a real failure that
     * arrived in between (ADR-0010 rule 2).
     */
    private ownedWarning: OwnedWarning | null = null;

    private ownWarning(kind: OwnedWarning, message: string): void {
        this.setHealth('warning', message);
        // AFTER setHealth — which clears the latch for every caller.
        this.ownedWarning = kind;
    }

    private clearOwnWarning(kind: OwnedWarning): void {
        if (this.ownedWarning !== kind) return;
        if (this.health === 'warning') this.setHealth('ok');
        this.ownedWarning = null;
    }

    /**
     * Plan ch. 3 part 4.5 rule 6: the runner could not use libgstmrtshouse.so, so this stream
     * is on source time. Not transient: every return to ok shows it again until a start that
     * loads the plugin clears it.
     */
    private timingPluginAlarm: string | null = null;

    private onTimingPlugin(data: TimingPluginEvent): void {
        if (data.loaded) {
            this.timingPluginAlarm = null;
            this.clearOwnWarning('timing-plugin');
            return;
        }
        this.timingPluginAlarm = timingPluginAlarm(data.detail);
        // A start failure outranks it; it shows again when health is next ok.
        if (this.health !== 'error') this.ownWarning('timing-plugin', this.timingPluginAlarm);
    }

    /** The timing display's warnings as last reported: the aligners', the demuxes' and ASRCs',
     *  and an output's off the house clock. */
    private readonly timingWarnings = {
        absent: null as string | null,
        full: null as string | null,
        reanchored: null as string | null,
        stream: [] as StreamWarning[],
        offClock: null as string | null,
        queueFull: null as string | null,
        egress: null as string | null,
    };

    private onAlignerWarnings(
        absent: string | null,
        full: string | null,
        reanchored: string | null,
    ): void {
        this.timingWarnings.absent = absent;
        this.timingWarnings.full = full;
        this.timingWarnings.reanchored = reanchored;
        this.showTimingWarnings();
    }

    private onStreamWarnings(warnings: StreamWarning[]): void {
        this.timingWarnings.stream = warnings;
        this.showTimingWarnings();
    }

    /** Full queues (WI-P4-12): a warning until 30 s after the last episode closed. */
    private onQueueFull(text: string | null): void {
        if (this.timingWarnings.queueFull === text) return;
        this.timingWarnings.queueFull = text;
        this.showTimingWarnings();
    }

    /** A network egress's writer (WI-P5-10): D_e unstable or held at max, E unknown. */
    private onEgressWarnings(text: string | null): void {
        if (this.timingWarnings.egress === text) return;
        this.timingWarnings.egress = text;
        this.showTimingWarnings();
    }

    /** An output off the house clock (B-203): a warning while it lasts. */
    private onOffClock(text: string | null): void {
        this.timingWarnings.offClock = text;
        this.showTimingWarnings();
    }

    /** The aligners' (WI-P2-13, B-205), demuxes', ASRCs' (WI-P3-6), off-clock (B-203), the
     *  presentation's, full queues' (WI-P4-12) and egress writer's (WI-P5-10) warnings as one
     *  health text owned by its first: only over ok or our own (ADR-0010 rule 2), never over a
     *  stopped or failed module. */
    private showTimingWarnings(): void {
        const { absent, full, reanchored, stream, offClock, queueFull, egress } =
            this.timingWarnings;
        const parts: Array<{ kind: OwnedWarning; text: string }> = [
            ...(absent !== null ? [{ kind: 'input-absent' as const, text: absent }] : []),
            ...(full !== null ? [{ kind: 'aligner-full' as const, text: full }] : []),
            ...(reanchored !== null
                ? [{ kind: 'input-reanchored' as const, text: reanchored }]
                : []),
            ...stream,
            ...(offClock !== null ? [{ kind: 'off-clock' as const, text: offClock }] : []),
            ...(queueFull !== null ? [{ kind: 'queue-full' as const, text: queueFull }] : []),
            ...(egress !== null ? [{ kind: 'egress-timing' as const, text: egress }] : []),
        ];
        const text = parts.map((p) => p.text).join('; ');
        const owned = this.ownedWarning;
        const ours = owned !== null && TIMING_WARNINGS.has(owned);
        if (!text) {
            if (ours) this.clearOwnWarning(owned);
            return;
        }
        if (this.health === 'stopped' || this.health === 'error') return;
        if (!ours && this.health !== 'ok') return;
        if (ours && this.health === 'warning' && this.error === text) return;
        this.ownWarning(parts[0].kind, text);
    }

    /** The runner does not answer (B-246): asked while the pipeline plays, see `runnerLiveness`. */
    private readonly liveness = new RunnerLiveness({
        ask: async (timeoutMs) => (this.childProcess ? this.childProcess.ping(timeoutMs) : null),
        stalled: (text, seconds) => this.onNotAnswering(text, seconds),
        answered: (seconds) => this.onAnsweringAgain(seconds),
    });
    /** The module's own warning the stall warning stood over, put back when it answers. */
    private notAnsweringOver: { kind: OwnedWarning; text: string } | null = null;

    /** Over ok or this module's own transient text, never over an error, a stop or another
     *  writer's warning (ADR-0010 rule 2). */
    private onNotAnswering(text: string, seconds: number): void {
        const owned = this.ownedWarning;
        if (owned === 'not-answering') {
            if (this.error !== text) this.ownWarning('not-answering', text);
            return;
        }
        if (this.health === 'error' || this.health === 'stopped') return;
        if (this.health === 'warning' && owned === null) return;
        this.notAnsweringOver = owned === null ? null : { kind: owned, text: this.error ?? '' };
        this.log.warn({ seconds }, 'Pipeline not answering (stalled or frozen)');
        this.ownWarning('not-answering', text);
    }

    /** It answers: withdraw the warning and put back what it stood over. The aligners', streams'
     *  and lost inputs' texts are shown again from their current state, the rule-6 alarm by `ok`. */
    private onAnsweringAgain(seconds: number): void {
        const over = this.notAnsweringOver;
        this.notAnsweringOver = null;
        if (this.ownedWarning !== 'not-answering') return;
        this.log.info({ seconds }, 'Pipeline answering again');
        this.clearOwnWarning('not-answering');
        const recomputed = over && (TIMING_WARNINGS.has(over.kind) || over.kind === 'input-lost');
        if (over && !recomputed && over.kind !== 'timing-plugin')
            this.ownWarning(over.kind, over.text);
        this.showLostInputs();
        this.showTimingWarnings();
    }

    /** A state change: the stall warning goes; the state's own health write follows. */
    private clearNotAnswering(): void {
        this.notAnsweringOver = null;
        this.clearOwnWarning('not-answering');
    }

    /** `ok`, or the rule-6 alarm while it stands (no state change emitted). */
    private markHealthy(): void {
        this.health = 'ok';
        this.error = undefined;
        if (!this.timingPluginAlarm) return;
        this.health = 'warning';
        this.error = this.timingPluginAlarm;
        this.ownedWarning = 'timing-plugin';
    }

    /**
     * Report (or clear) the runner's indefinite wait for its producer edge
     * sockets.
     *
     * The wait is named by MODULE, not by socket path: the path is derived from
     * (channel port, connection id) — `Waiting for producer bus socket(s):
     * /tmp/mr-bus-41000-<connid>.sock` told an operator nothing about which
     * upstream module was late, which is the one thing they need to fix it.
     */
    private handleBusGate(pending: string[], absent?: string[]): void {
        if (pending.length > 0) {
            const waitingOn = this.describePendingProducers(pending);
            this.setStatusData('bus', { 'Waiting for producer': waitingOn.join(', ') });
            this.ownWarning('gate', `Waiting for upstream module(s): ${waitingOn.join(', ')}`);
        } else {
            this.setStatusData('bus', {});
            // Clear ONLY our own warning. Anything else that warned since (a
            // crashed helper process, a missing device) owns the health text
            // now, and flipping it to 'ok' here hid a real failure behind an
            // unrelated gate opening.
            this.clearOwnWarning('gate');
            // Only the gate's opening names them; a data wait's clearing shows them again.
            if (absent) this.launchedWithout(absent);
            this.showLostInputs();
        }
    }

    /** Pending edge socket paths as the upstream modules' display names: through the applied
     *  connections (both ends derive a path from channel port and connection id), else, for a
     *  stale replay's input since unwired, the module that holds or held its port (B-194). */
    private describePendingProducers(pending: string[]): string[] {
        const router = this.services?.mediaRouter;
        const sources = this.services?.instanceId
            ? (router?.getModuleBusSources(this.services.instanceId) ?? [])
            : [];
        const byPath = new Map(sources.map((s) => [s.socketPath, s.sourceModuleId]));
        const names = pending.map((p) => {
            const id = byPath.get(p) ?? router?.busSocketProducer?.(p);
            return id === undefined ? 'unknown module' : (router?.moduleName?.(id) ?? id);
        });
        return [...new Set(names)];
    }

    async onStop(): Promise<void> {
        this.houseClockUnbind?.();
        this.houseClockSent = '';
        this.followVideoOnUnlogged = false;
        this.liveness.stop();
        this.notAnsweringOver = null;
        this.vuStall.reset();
        this.captureStall?.reset();
        if (this.vuProcess) {
            await this.vuProcess.destroy();
            this.vuProcess = null;
        }
        if (this.childProcess) {
            await this.childProcess.stop();
            this.childProcess = null;
        }
        // Again: an on that landed during the awaits above would log after the next start.
        this.followVideoOnUnlogged = false;
        this.running = false;
        this.ready = false;
        this.health = 'stopped';
        this.badges.clear();
        this.statusData = {};
        this.dynamicStatusSections = [];
        this.timing.stop(false);
        this.emit('stateChange', this.getState());
    }

    async onDestroy(): Promise<void> {
        this.liveness.stop();
        this.vuStall.reset();
        this.captureStall?.reset();
        // Ensure subclass cleanup (PipeWire null-sinks, VU loopbacks, etc.) runs
        // Each step is guarded so a failure doesn't prevent subsequent cleanup
        if (this.running) {
            try {
                await this.onStop();
            } catch (err) {
                this.log.error({ err }, 'onStop failed during destroy');
            }
        }
        if (this.vuProcess) {
            try {
                await this.vuProcess.destroy();
            } catch (err) {
                this.log.debug({ err }, 'VU process cleanup failed');
            }
            this.vuProcess = null;
        }
        if (this.childProcess) {
            try {
                await this.childProcess.destroy();
            } catch (err) {
                this.log.debug({ err }, 'Child process cleanup failed');
            }
            this.childProcess = null;
        }
        this.removeAllListeners();
    }

    /** Status data for stats popup — plugins override to provide live data. */
    protected statusData: Record<string, Record<string, StatusValue>> = {};
    /** Dynamic status sections — plugins can add/remove sections at runtime (e.g. per-caller stats). */
    protected dynamicStatusSections: Array<{
        id: string;
        label: string;
        fields: Array<{ key: string; label: string; unit?: string }>;
    }> = [];
    /** Badges shown on the module face — small icon+text indicators. */
    private badges = new Map<string, { id: string; icon?: string; text: string; color?: string }>();
    /** Probe-discovered option lists for config fields, keyed by `x-optionsFrom`. */
    protected fieldOptions: Record<string, Array<{ value: string; label: string }>> = {};

    getState(): ModuleRuntimeState {
        const timing = this.timing.publication;
        return {
            running: this.running,
            ready: this.ready,
            health: this.health,
            pendingRestart: false,
            // Call the method rather than reading the static field so plugin
            // overrides (e.g. VideoEncoder deciding per-codec whether bitrate
            // is live) reach the UI.
            liveUpdatableParams: this.getLiveUpdatableParams(),
            vuData: this.vuData,
            // null (not undefined): a cleared error must survive JSON — the
            // key vanishes for undefined and per-field mergers (manager-ui
            // socket store) keep the stale text forever.
            error: this.error ?? null,
            statusData: { ...this.statusData, ...timing.data },
            dynamicStatusSections: [...this.dynamicStatusSections, ...timing.sections],
            badges: [
                ...this.badges.values(),
                ...(timing.badge ? [timing.badge] : []),
                ...(timing.netTime ? [timing.netTime] : []),
            ],
            ...(Object.keys(this.fieldOptions).length ? { fieldOptions: this.fieldOptions } : {}),
        };
    }

    /**
     * Publish discovered option lists for a config field (keyed by the field's
     * `x-optionsFrom`). Pushes state so the settings panel can populate the
     * matching selector — e.g. audio / subtitle languages detected from an HLS
     * playlist.
     */
    protected setFieldOptions(key: string, options: Array<{ value: string; label: string }>): void {
        this.fieldOptions[key] = options;
        this.emit('stateChange', this.getState());
    }

    /** Update status data for a section and emit state change. Values are coerced to primitives. */
    protected setStatusData(sectionId: string, data: Record<string, unknown>): void {
        const clean: Record<string, StatusValue> = {};
        for (const [k, v] of Object.entries(data)) {
            if (v === null || v === undefined) clean[k] = '—';
            else if (typeof v === 'object') clean[k] = JSON.stringify(v);
            else clean[k] = v as string | number | boolean;
        }
        this.statusData[sectionId] = clean;
        this.emit('stateChange', this.getState());
    }

    /**
     * Publish structured GRAPH data on the status channel — the settings
     * panel's `graph` widget renders whatever a schema prop's `x-graph`
     * points at (`{ section, key }`).
     *
     * Same transport and same store as `setStatusData`; the difference is that
     * the value keeps its shape instead of being flattened to a primitive. The
     * plugin owns every domain decision (what the curve is, its units, how it
     * was computed) and the UI only plots. Pass null to clear one graph.
     *
     * Merges into the section instead of replacing it, so several graphs can
     * share one section id — but `setStatusData` still REPLACES a section
     * wholesale, so give graphs a section of their own (e.g. `graphs`).
     */
    protected setStatusGraph(sectionId: string, key: string, graph: StatusGraph | null): void {
        const section = { ...(this.statusData[sectionId] ?? {}) };
        if (graph) section[key] = graph;
        else delete section[key];
        this.statusData[sectionId] = section;
        this.emit('stateChange', this.getState());
    }

    /** Set a badge on the module face. Badges are small icon+text indicators. */
    protected setBadge(id: string, badge: { icon?: string; text: string; color?: string }): void {
        this.badges.set(id, { id, ...badge });
        this.emit('stateChange', this.getState());
    }

    /** Remove a badge from the module face. */
    protected clearBadge(id: string): void {
        if (this.badges.delete(id)) {
            this.emit('stateChange', this.getState());
        }
    }

    /**
     * Replace the dynamic sections. Status data of a dynamic section that is
     * NOT in the new list goes with it — per-peer / per-caller / per-stream
     * sections are keyed by ids that never come back (librist peer counter,
     * caller index, PID), so without this the store leaks one entry per
     * departed subject (135 seen on one long-running RIST output). Manifest
     * sections are never touched. One state change for the whole swap.
     */
    protected setDynamicSections(sections: typeof this.dynamicStatusSections): void {
        const keep = new Set(sections.map((sec) => sec.id));
        for (const sec of this.dynamicStatusSections) {
            if (!keep.has(sec.id)) delete this.statusData[sec.id];
        }
        this.dynamicStatusSections = sections;
        this.emit('stateChange', this.getState());
    }

    /** Add a dynamic section unless one with that id already exists. */
    protected upsertStatusSection(section: (typeof this.dynamicStatusSections)[number]): void {
        if (this.dynamicStatusSections.some((sec) => sec.id === section.id)) return;
        this.setDynamicSections([...this.dynamicStatusSections, section]);
    }

    /** Drop one section's data and its dynamic section, if any. */
    protected clearStatusSection(sectionId: string): void {
        delete this.statusData[sectionId];
        this.setDynamicSections(this.dynamicStatusSections.filter((sec) => sec.id !== sectionId));
    }

    getLiveUpdatableParams(): string[] {
        return this.liveUpdatableParams;
    }

    /**
     * Spawn an external runner via ProcessManager with standardized health
     * wiring — the shared contract for process-backed producer plugins
     * (hls-player, rist-input, rist-output):
     *   - spawn failure / restart attempts exhausted → health `error`
     *   - crash-backoff restart pending / unexpected clean exit → `warning`
     *   - `clearBadges` are removed whenever the process goes down, so stale
     *     stats badges don't show green on a dead stream.
     * The plugin restores `ok` itself once the runner proves live (next
     * parsed stats line, or the process `started` event where spawn ≈ live).
     */
    protected spawnRunnerProcess(
        opts: ManagedProcessOptions & { clearBadges?: string[] },
    ): ManagedProcess {
        if (!this.services?.processManager) {
            throw new Error('processManager service unavailable');
        }
        const { clearBadges = [], ...spawnOpts } = opts;
        const proc = this.services.processManager.spawn(this.services.instanceId, spawnOpts);
        const down = (): void => clearBadges.forEach((id) => this.clearBadge(id));
        proc.on('error', (msg: string) => {
            down();
            this.setHealth('error', msg);
        });
        proc.on('restarting', (attempt: number) => {
            if (!this.running) return;
            down();
            this.setHealth('warning', `${opts.label} crashed — restarting (attempt ${attempt})`);
        });
        proc.on('stopped', (code: number | null) => {
            // Killed deliberately (module stop / relaunch) — not a health event.
            if (proc.destroyed || !this.running) return;
            down();
            // Non-zero exits are followed by 'restarting' (or 'error' once
            // attempts are exhausted); a clean exit means the runner ended on
            // its own (e.g. a VOD stream ran out) — surface it.
            if (code === 0) this.setHealth('warning', `${opts.label} exited`);
        });
        return proc;
    }

    /**
     * Notify the engine that config values were auto-detected/changed by the plugin.
     * This pushes the changes back to the manager so they're persisted in SQLite
     * and reflected in the UI.
     */
    protected emitConfigUpdate(changes: Record<string, unknown>): void {
        Object.assign(this.config, changes);
        this.emit('configUpdated', changes);
    }

    async onLiveConfigUpdate(changes: Record<string, unknown>): Promise<void> {
        Object.assign(this.config, changes);
    }

    /**
     * Generic pipeline→plugin data channel. Called for every `pluginEvent` the
     * runner emits — `channel` names the data stream, `payload` is its JSON
     * body. Default no-op; subclasses match the channels they subscribed to
     * (e.g. `level:<name>` from `PipelineDescription.busReports`, keyed by the
     * audio-dynamics ducker's gain envelope). New data types need no
     * middle-layer plumbing — just an emitter in the runner and a case here.
     */
    protected onPluginEvent(_channel: string, _payload: unknown): void {
        /* subclass hook */
    }

    /**
     * Every runner plugin event lands here first.
     *
     * `queue_overrun` (B-170, by the timing display, which warns of it: WI-P4-12) and
     * `stamp_off_clock` (B-203) are logged HERE, not per plugin, so every module writes their one
     * line; the subclass hook still gets the event.
     */
    protected dispatchPluginEvent(channel: string, payload: unknown): void {
        // Lateness windows, aligner reports and demux messages are the base class's alone
        // (WI-P0-9, WI-P2-13, WI-P3-6): no subclass hook. An ASRC's go on to it too.
        if (this.timing.onEvent(channel, payload)) return;
        if (channel === STAMP_OFF_CLOCK_EVENT) {
            this.log.warn(
                { stampOffClock: payload },
                stampOffClockText((payload ?? {}) as StampOffClock),
            );
        }
        this.onPluginEvent(channel, payload);
    }

    /**
     * Called on every transition to PLAYING, INCLUDING a runner-internal
     * crash-restart (which rebuilds the pipeline from the original string and so
     * loses any live element changes / control-loop memory). Default no-op;
     * subclasses re-seed state that must survive a restart — e.g. re-apply live
     * element properties, or reset a control envelope so it re-converges.
     */
    protected onPipelinePlaying(): void {
        /* subclass hook */
    }

    // --- Live element control (delegates to GstChildProcess → Python runner)
    //
    // These wrappers swallow RPC failures (command_error from Python, IPC
    // timeouts) and log at debug. Plugin authors get a forgiving
    // fire-and-forget contract — a stale element name or a wedged Python
    // child can't take a plugin down. The engine-level GstChildProcess
    // surface still throws so engine internals can react if they need to.

    /**
     * Push the KLV name carousel payload to the runner (mpegts muxer, Phase 2).
     * Fire-and-forget — the runner stores it and drives the ~1 s carousel on
     * the metadata appsrc, so a name edit updates downstream labels without a
     * pipeline rebuild. Report-only channel (plan D6): a no-op when the pipeline
     * isn't running, and a dropped update self-corrects on the next tick.
     */
    protected setKlvPayload(element: string, payload: string): void {
        this.childProcess?.sendKlvPayload(element, payload);
    }

    /**
     * Set a property on a named GStreamer element (live, no restart).
     *
     * Safe to call while the pipeline is down or mid-restart: the child
     * records the last value per property and replays it on every PLAYING
     * transition, so live changes survive crash-restarts (which rebuild the
     * pipeline from the original string with only start-time values).
     */
    protected async setElementProperty(
        element: string,
        property: string,
        value: unknown,
    ): Promise<void> {
        if (!this.childProcess) return;
        try {
            await this.childProcess.setProperty(element, property, value);
        } catch (err) {
            this.log.debug({ err, element, property }, 'setElementProperty failed');
        }
    }

    /**
     * Shared `volume`/`audioEnabled` live-update: merges the changes into
     * config and drives the pipeline's `volume name=vol` element (gst element
     * only — no pactl, to avoid double-attenuation). Call from
     * `onLiveConfigUpdate` in any module whose trunk carries the standard
     * `volume name=vol` fader; modules with extra live params call this first
     * and handle the rest after.
     */
    protected async applyVolumeLiveUpdate(changes: Record<string, unknown>): Promise<void> {
        Object.assign(this.config, changes);
        if ('volume' in changes || 'audioEnabled' in changes) {
            const audioOff = (this.config.audioEnabled as boolean) === false;
            const volumePct = audioOff ? 0 : ((this.config.volume as number) ?? 100);
            await this.setElementProperty('vol', 'volume', volumePct / 100).catch((err) => {
                this.log.debug({ err }, 'Volume update failed (pipeline may not be running)');
            });
        }
    }

    /** Get a property from a named GStreamer element. */
    protected async getElementProperty(element: string, property: string): Promise<unknown> {
        if (!this.childProcess?.isRunning) return undefined;
        try {
            return await this.childProcess.getProperty(element, property);
        } catch (err) {
            this.log.debug({ err, element, property }, 'getElementProperty failed');
            return undefined;
        }
    }

    /**
     * Cumulative bytes pushed into the bus-egress tee. The tee has no byte
     * counter of its own, so count bytes on its sink pad via the runner's
     * throughput tracker. `track_throughput` is idempotent per element, so
     * re-arming on every read is safe — and it survives child-process
     * respawns, which drop the python-side trackers.
     */
    protected async readBusSinkBytes(element: string): Promise<number | undefined> {
        await this.trackThroughput(element, 'sink');
        const total = (await this.getThroughput())[element]?.total_bytes;
        return typeof total === 'number' ? total : undefined;
    }

    /** Start tracking throughput on a named element's pad. */
    protected async trackThroughput(element: string, pad = 'src'): Promise<void> {
        if (!this.childProcess?.isRunning) return;
        try {
            await this.childProcess.trackThroughput(element, pad);
        } catch (err) {
            this.log.debug({ err, element, pad }, 'trackThroughput failed');
        }
    }

    /** Get throughput stats for all tracked elements. */
    protected async getThroughput(): Promise<
        Record<string, { total_bytes: number; bitrate_kbps: number; bitrate_mbps: number }>
    > {
        if (!this.childProcess?.isRunning) return {};
        try {
            return await this.childProcess.getThroughput();
        } catch (err) {
            this.log.debug({ err }, 'getThroughput failed');
            return {};
        }
    }

    /** Elements whose last stats read failed — logged once per outage, not per poll. */
    private statsFailureLogged = new Set<string>();

    /** Read the 'stats' property from a named element (e.g. srtsrc). */
    protected async getElementStats(element: string): Promise<Record<string, unknown>> {
        if (!this.childProcess?.isRunning) return {};
        try {
            const stats = await this.childProcess.getStats(element);
            if (this.statsFailureLogged.delete(element)) {
                this.log.debug({ element }, 'getElementStats recovered');
            }
            return stats;
        } catch (err) {
            // Pollers hit this every tick while an element blocks its stats
            // getter (srtsrc mid-reconnect) — one line per outage is enough.
            if (!this.statsFailureLogged.has(element)) {
                this.statsFailureLogged.add(element);
                this.log.debug(
                    { err, element },
                    'getElementStats failed (suppressing repeats until it recovers)',
                );
            }
            return {};
        }
    }

    /** Update VU data (called by child process in Phase 3). */
    protected setVuData(data: number[]): void {
        this.vuData = data;
        this.emit('vuData', data);
    }

    /** Set health status with optional error message. Public: the routing
     *  layer also surfaces module-scoped conditions here (e.g. the live
     *  input-swap pending window — MpegTsBusExecutor). */
    setHealth(health: ModuleHealth, error?: string): void {
        // Any other health write supersedes an owned transient warning, so
        // its clearing must not stomp the new text back to 'ok'.
        this.ownedWarning = null;
        this.health = health;
        this.error = error;
        // A return to ok shows the rule-6 alarm while it stands (see `timingPluginAlarm`).
        if (health === 'ok' && this.timingPluginAlarm) this.markHealthy();
        this.emit('stateChange', this.getState());
    }

    /**
     * Ask the engine to STOP this module cleanly — the module ran to a natural
     * end (e.g. a VOD stream finished) and should land in the same disabled
     * state a user stop produces: pipeline down, connections removed, no
     * crash-restart, and config re-applies don't revive it until re-enabled.
     * Routed `plugin → ModuleInstance → ModuleManager → ModuleLifecycle
     * .disable()`; the stop happens asynchronously AFTER the current tick, so
     * it is safe to call from process-exit callbacks.
     */
    protected requestSelfStop(reason: string): void {
        this.log.info({ reason }, 'Module requested self-stop');
        this.emit('selfStop', reason);
    }

    // --- Device presence watchdog (hardware hot-plug) ---
    //
    // The polling, transition, and concurrency logic lives in `DeviceWatchdog`
    // (so non-Gst plugins can use it too); this base class just wires its
    // callbacks to the subclass hooks (`getWatchedDeviceName`,
    // `onDeviceDisconnected`, `onDeviceReconnected`) and the base's own
    // `setHealth` / `setVuData`.

    private deviceWatchdog: DeviceWatchdog | null = null;

    /**
     * Subclasses bound to a hardware device return its PipeWire name (e.g.
     * `alsa_input.usb-...`). Return null to disable the watchdog.
     */
    protected getWatchedDeviceName(): string | null {
        return null;
    }

    /**
     * Called when the watched device disappears. Default: mark health=error,
     * zero VU, and delegate teardown to the subclass hook.
     */
    protected async onDeviceDisconnected(): Promise<void> {
        /* subclass teardown */
    }

    /**
     * Called when the watched device reappears. Subclass rebuilds its
     * PipeWire node (remap-sink/source) and reapplies volume + mute.
     */
    protected async onDeviceReconnected(): Promise<void> {
        /* subclass rebuild */
    }

    /**
     * Start the watchdog. Pass `initiallyConnected=false` when the device
     * was missing at start time — the next tick where the device is
     * present then triggers `onDeviceReconnected` to drive setup. `ownNode`: the watched name is
     * the module's own null sink, rebuilt by `onDeviceReconnected` once PipeWire answers.
     */
    protected startDeviceWatchdog(initiallyConnected = true, ownNode = false): void {
        if (this.deviceWatchdog) return;
        if (!this.services?.pipeWire) return;
        this.deviceWatchdog = new DeviceWatchdog({
            getDeviceName: () => this.getWatchedDeviceName(),
            pipeWire: this.services.pipeWire,
            log: this.log,
            onDisconnect: () => this.onDeviceDisconnected(),
            onReconnect: () => this.onDeviceReconnected(),
            onHealthChange: (h, m) => this.setHealth(h, m),
            onClear: () => this.setVuData([]),
            ownNode,
        });
        this.deviceWatchdog.start(initiallyConnected);
    }

    /**
     * A start's device check: true when the start must wait for `device`, not listed ("waiting for
     * hot-plug") or no answer from PipeWire (B-207: unknown, never gone); the watchdog then starts
     * the module once it is listed. False when it is listed, or there is no PipeWire to ask.
     */
    protected async startWaitsForDevice(device: string): Promise<boolean> {
        const listed = this.services?.pipeWire
            ? await this.services.pipeWire.hasDevice(device)
            : true;
        if (listed) return false;
        this.setHealth(
            'warning',
            listed === null
                ? START_WAITS_FOR_PIPEWIRE
                : `Audio device "${device}" not connected — waiting for hot-plug`,
        );
        this.startDeviceWatchdog(false);
        return true;
    }

    /**
     * The module's PipeWire stream died under it (B-195): the watchdog tears the pipeline down
     * with a warning naming `cause` and rebuilds it once PipeWire and the device are back.
     */
    protected losePipeWireStream(cause: string): void {
        if (this.deviceWatchdog) void this.deviceWatchdog.lose(cause);
        else this.setHealth('error', cause);
    }

    /** Stop the watchdog and wait for an in-flight tick to settle. */
    protected async stopDeviceWatchdog(): Promise<void> {
        if (this.deviceWatchdog) {
            await this.deviceWatchdog.stop();
            this.deviceWatchdog = null;
        }
    }
}
