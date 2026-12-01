// Per-module lateness display (WI-P0-9): the reporter, the 2 s tick with its change throttle,
// the sink read for the device latency stand-in, the aligners' warnings and events (WI-P2-13),
// the demuxes' and ASRCs' (WI-P3-6), the queue-full warning (WI-P4-12), waylandsink's
// display-stats (B-242) and a network egress's writer (WI-P5-10). GstPluginBase owns one and
// merges it into `getState()`.
import type { DrainSummary, ModuleTimingSummary } from '@media-router/shared-types';
import type { PipelineDescription, TimingInputRef, TimingSink } from './PluginModule.js';
import { readNodeLatency } from '../audio/pipeWireLatency.js';
import { busSrcTapName, latInName, shortHash } from './busHelpers.js';
import { reanchorEventText, type AlignerInputRef, type AlignerWatchRef } from './alignerWatches.js';
import { DEMUX_EVENT, type DemuxInputRef } from './demuxWatches.js';
import { signedPpm } from './asrcWatches.js';
import type { DrainGroupView } from './drainGroups.js';
import { drainDoneText, drainStartText } from './drainSummary.js';
import { EgressTimingReporter } from './egressTiming.js';
import type { HouseClockFields } from '../clock/houseClockProperty.js';
import {
    LatenessReporter,
    type LabelledAlignerEvent,
    type LatenessWindowMs,
    type StreamLogEvent,
    type StreamWarning,
} from './latenessReporter.js';
import { latenessTapAvailable } from './latenessTap.js';
import {
    QUEUE_OVERRUN_EVENT,
    QueueFullWatch,
    queueFullText,
    queueOverrunText,
    type QueueOverrun,
} from './queueOverrun.js';
import { timingChanged, timingPublication, type TimingPublication } from './timingSections.js';
import { DISPLAY_NOT_PRESENTING_TEXT } from './videoPaceWatches.js';

const TICK_MS = 2000;
/** A video output whose mode is unknown: one refresh at this rate stands in, and says so. */
const ASSUMED_REFRESH_HZ = 60;
const PIPEWIRE_POLL_MS = 10_000;
const DISPLAY_STATS_POLL_MS = 10_000;

export interface BusSourceRef {
    port: number;
    socketPath: string;
    connectionId: string;
    sourceModuleId: string;
    sourcePortId?: string;
    sinkPortId: string;
}

/** The ingress tap of an edge-keyed bus source (`buildBusSrc` with no `name`). */
export function edgeTapName(s: Pick<BusSourceRef, 'port' | 'socketPath'>): string {
    return busSrcTapName({ port: s.port, socketPath: s.socketPath });
}

/** A bus input's label: the module feeding it, and the port it arrives on. */
export function busInputLabel(s: { sourceModuleId?: string | null; sinkPortId: string }): string {
    return s.sourceModuleId ? `${s.sourceModuleId} (${s.sinkPortId})` : s.sinkPortId;
}

const byText = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/** An aligner's fall-after as the log says it: whole minutes, else seconds. */
function steadyFor(ms: number): string {
    const s = Math.round(ms / 1000);
    return s >= 60 && s % 60 === 0 ? `${s / 60} min` : `${s} s`;
}

/** Bus inputs' fixed order: sink port, numeric-aware, then connection. */
function byPlace(a: BusSourceRef, b: BusSourceRef): number {
    return (
        a.sinkPortId.localeCompare(b.sinkPortId, 'en', { numeric: true }) ||
        byText(a.connectionId, b.connectionId)
    );
}

/** The module's bus inputs in their fixed order, each under the tap `buildBusSrc` gives an
 *  unnamed edge source. */
export function busInputs(sources: BusSourceRef[]): TimingInputRef[] {
    return [...sources]
        .sort(byPlace)
        .map((s, i) => ({ tap: edgeTapName(s), n: i + 1, label: busInputLabel(s) }));
}

/** The engine's rule: a watch whose `input` is a bus connection id serves that edge, whose
 *  tap is edge-keyed (the 302M fan-ins); any other is an input of its own, by its label. */
export function alignerInputFor(watch: AlignerWatchRef, sources: BusSourceRef[]): AlignerInputRef {
    const s = sources.find((x) => x.connectionId === watch.input);
    return s ? { tap: edgeTapName(s) } : { label: watch.input };
}

/** The engine's rule for a branch element (WI-P3-6): one named for a bus connection, as the live
 *  fan-in branches are (`…_<shortHash(connectionId)>`), serves that edge; undefined otherwise. */
export function branchInputFor(
    element: string,
    sources: BusSourceRef[],
): AlignerInputRef | undefined {
    const hash = /_([0-9a-f]{6})$/.exec(element)?.[1];
    const s = hash ? sources.find((x) => shortHash(x.connectionId) === hash) : undefined;
    return s ? { tap: edgeTapName(s) } : undefined;
}

export interface ModuleTimingHost {
    /** Push the module's state (the publication changed). */
    emit(): void;
    getProperty(element: string, property: string): Promise<unknown>;
    busSources(): BusSourceRef[];
    /** The aligners' warning texts, null where none stands: on a change and every tick. */
    alignerWarnings?(absent: string | null, full: string | null, reanchored: string | null): void;
    /** An output 10 s or more off the house clock (B-203), null when none: every tick. */
    offClock?(text: string | null): void;
    /** An aligner event, as a line in the module's log. */
    log?(level: 'info' | 'warn', obj: Record<string, unknown>, msg: string): void;
    /** The module's own answer for which input a watch serves; undefined: the engine's rule. */
    alignerInput?(watch: AlignerWatchRef): AlignerInputRef | undefined;
    /** The edge stands in the module's stored graph, whether or not it is applied now (its
     *  producer disabled, stopped or restarting): its input keeps its row (B-93). */
    wired?(source: BusSourceRef): boolean;
    /** The demuxes' and consumer ASRCs' warnings (WI-P3-6) and the output's presentation's
     *  (WI-P4-12), empty when none stands. */
    streamWarnings?(warnings: StreamWarning[]): void;
    /** The full queues' warning (WI-P4-12), null when none stands: on an episode and every tick. */
    queueFull?(text: string | null): void;
    /** The module's own answer for which input a demux, or an ASRC on one input's branch,
     *  serves; undefined: the engine's rule. */
    demuxInput?(element: string): DemuxInputRef | undefined;
    /** The engine's house clock as the writer was given it (WI-P5-10); null: none. */
    houseClock?(): HouseClockFields | null;
    /** The egress writer's warnings (WI-P5-10), null when none: on a change and every tick. */
    egressWarnings?(text: string | null): void;
    /** Its drain published a target where it had none (a start, a return): the engine's A/V groups
     *  are refreshed now, not at their next 2 s, so a player steps to its group at once (fix B). */
    drainPublished?(): void;
}

const EMPTY: TimingPublication = { sections: [], data: {}, badge: null, netTime: null };
const visible = (p: TimingPublication): boolean =>
    p.sections.length > 0 || p.badge !== null || p.netTime !== null;

export class ModuleTiming {
    private readonly reporter: LatenessReporter;
    /** The egress writer's stats and events (WI-P5-10); empty on every other module. */
    private readonly egress = new EgressTimingReporter(TICK_MS);
    /** The drain's state at the last publish, for its log lines (WI-P4-18). */
    private drainWas: { state: DrainSummary['state']; capped: boolean } | undefined;
    private pub: TimingPublication = EMPTY;
    private last: ModuleTimingSummary | null = null;
    /** Its drain published a target at the last publish (fix B). */
    private published = false;
    private timer: ReturnType<typeof setInterval> | null = null;
    private pwTimer: ReturnType<typeof setInterval> | null = null;
    private pwGen = 0;
    private statsTimer: ReturnType<typeof setInterval> | null = null;
    private sink: TimingSink | undefined;
    private readonly queues = new QueueFullWatch();
    /** Watches that served a bus edge: once its connection is gone, the input was removed. */
    private readonly edgeWatches = new Set<string>();
    private declared: TimingInputRef[] | undefined;
    /** Bus inputs seen this run, by connection, each with the number it got when first seen: a
     *  producer that stops releases its channel and leaves the router's list, and an input wired
     *  later takes the next number, so no input ever changes number within a run. */
    private readonly seen = new Map<string, { source: BusSourceRef; n: number }>();

    constructor(private readonly host: ModuleTimingHost) {
        this.reporter = new LatenessReporter({
            inputs: () => this.inputs(),
            alignerInput: (watch) => this.alignerInput(watch),
            branchInput: (element) => this.branchInput(element),
            intervalMs: TICK_MS,
            onHidden: (tap, w) => this.logHidden(tap, w),
        });
    }

    get publication(): TimingPublication {
        return this.pub;
    }

    /** The summary last published; undefined before the first tick and after a stop. */
    summary(): ModuleTimingSummary | undefined {
        return this.last ?? undefined;
    }

    /** Called with the description the runner is given (null: idle module). */
    start(desc: PipelineDescription | null): void {
        this.stop(false);
        this.sink = desc?.timingSink;
        this.declared = desc?.timingInputs;
        this.reporter.configure(desc?.pipeline);
        // Only modules on the bus carry taps; say so when theirs are missing.
        const onBus =
            !!desc &&
            (/unixfdsrc|tee name=busout_/.test(desc.pipeline) || !!desc.liveInputs?.length);
        this.reporter.setInstrument(!onBus || latenessTapAvailable());
        this.timer = setInterval(() => this.tick(), TICK_MS);
        this.timer.unref?.();
        if (this.sink?.displayStats) {
            this.statsTimer = setInterval(
                () => void this.readDisplayStats(),
                DISPLAY_STATS_POLL_MS,
            );
            this.statsTimer.unref?.();
        }
        this.tick();
    }

    /** Whether `element`'s queue-full warning stands (open, or closed under 30 s ago). */
    queueStanding(element: string, now = Date.now()): boolean {
        return this.queues.standing(now).some((p) => p.element === element);
    }

    /** The pipeline stopped or failed (its runner may respawn it): its open queue episodes go. */
    onPipelineGone(): void {
        this.queues.dropOpen();
    }

    /** Every PLAYING: the sink is read, and the warnings go back over the health it reset. */
    onPlaying(): void {
        void this.readSink();
        this.syncWarnings();
    }

    /** `mrlateness:`, `mralignwatch:` and `mrtsdemux:<element>` events, false for others; a state,
     *  full or warning change goes out at once. `mrasrc-*` and `mrvideopace:` are read and passed
     *  on (false): an ingest's card reads its capture ASRC's. A `queue_overrun` is logged here
     *  for every module, warned, and passed on. */
    onEvent(channel: string, payload: unknown): boolean {
        if (channel === QUEUE_OVERRUN_EVENT) {
            this.onQueueOverrun(payload);
            return false;
        }
        const egress = this.egress.onEvent(channel, payload);
        if (egress) {
            for (const l of egress) this.host.log?.(l.level, l.obj, l.msg);
            this.publish();
            return true;
        }
        const aligner = this.reporter.onAligner(channel, payload);
        const stream = aligner ? null : this.reporter.onStream(channel, payload);
        if (stream) {
            for (const e of stream.events) this.logStream(e);
            if (stream.changed) this.syncWarnings();
            return channel.startsWith(`${DEMUX_EVENT}:`);
        }
        if (!aligner) return this.reporter.onEvent(channel, payload);
        for (const e of aligner.events) this.logEvent(e);
        if (aligner.changed) this.publish();
        return true;
    }

    /** Put the aligners' warnings back after another health write (a description refresh). */
    reassertWarnings(): void {
        this.syncWarnings();
    }

    /** A sidecar stats-line window (`mrts::lateness_json_ms`: ms) from
     *  mr-tssplit or mr-bus-fanout, under the tap name it stands for. */
    addSidecarWindow(tap: string, json: unknown): void {
        const w = (json ?? {}) as Record<string, unknown>;
        const count = Number(w.count);
        const mean = Number(w.mean);
        if (!(count > 0) || !Number.isFinite(mean)) return;
        const window: LatenessWindowMs = {
            count,
            meanMs: mean,
            minMs: Number(w.min ?? mean),
            maxMs: Number(w.max ?? mean),
        };
        this.reporter.addWindow(tap, window);
    }

    /** PipeWire-graph modules (WI-P0-10) have no PTS: show the worst latency PipeWire reports
     *  for their nodes, polled every 10 s. Call after the module's start (start() clears it). */
    watchPipeWire(nodeNames: string[], read = readNodeLatency): void {
        this.stopPipeWire();
        const gen = this.pwGen;
        const poll = async (): Promise<void> => {
            const found = await read(nodeNames).catch(() => new Map());
            if (gen !== this.pwGen) return; // stopped while pw-dump ran
            const worst = Math.max(...[...found.values()].map((l) => l.latencyMs));
            this.reporter.setPipeWireLatency(found.size ? worst : undefined);
            this.tick();
        };
        void poll();
        this.pwTimer = setInterval(() => void poll(), PIPEWIRE_POLL_MS);
        this.pwTimer.unref?.();
    }

    /** What the module's processing delays its content by, past its PTS (OQ-22): the module
     *  reads it off its elements; shown from the next tick. Call after start (it clears it). */
    /** The module's A/V group as the engine set it (WI-P4-18), for the Latency target row. */
    setDrainGroup(view: DrainGroupView | undefined): void {
        this.reporter.setDrainGroup(view);
    }

    setProcessingLatency(ms: number | undefined): void {
        this.reporter.setProcessingLatency(ms);
    }

    private stopPipeWire(): void {
        if (this.pwTimer) clearInterval(this.pwTimer);
        this.pwTimer = null;
        this.pwGen++;
    }

    private inputs(): TimingInputRef[] {
        if (this.declared) return this.declared;
        this.noteSources();
        return [...this.seen.values()]
            .sort((a, b) => a.n - b.n)
            .map(({ source, n }) => ({
                tap: edgeTapName(source),
                n,
                label: busInputLabel(source),
            }));
    }

    /** The router's bus sources now, each new one numbered after those already seen (in the
     *  fixed order among themselves). */
    private noteSources(): BusSourceRef[] {
        const now = this.host.busSources();
        const fresh = now.filter((s) => !this.seen.has(s.connectionId));
        let next = this.seen.size;
        for (const s of now) {
            const had = this.seen.get(s.connectionId);
            if (had) had.source = s;
        }
        for (const s of fresh.sort(byPlace))
            this.seen.set(s.connectionId, { source: s, n: ++next });
        return now;
    }

    stop(emit = true): void {
        if (this.timer) clearInterval(this.timer);
        this.timer = null;
        if (this.statsTimer) clearInterval(this.statsTimer);
        this.statsTimer = null;
        this.stopPipeWire();
        this.reporter.reset();
        this.egress.reset();
        this.edgeWatches.clear();
        this.sink = undefined;
        this.declared = undefined;
        this.seen.clear();
        this.queues.clear();
        const had = visible(this.pub);
        this.pub = EMPTY;
        this.last = null;
        this.published = false;
        // The demuxes' first: what the module shows only loses parts, never shows an old one.
        this.host.streamWarnings?.([]);
        this.host.queueFull?.(null);
        this.host.alignerWarnings?.(null, null, null);
        this.host.offClock?.(null);
        this.host.egressWarnings?.(null);
        if (emit && had) this.host.emit();
    }

    tick(now = Date.now()): void {
        this.publish(now);
    }

    /** The display when it changed (≥ 1 ms or a row), then the warnings. */
    private publish(now = Date.now()): void {
        const s = this.reporter.summary(now);
        const egress = this.egress.summary(now, this.host.houseClock?.());
        if (egress) s.egress = egress;
        this.logDrain(s.drain);
        const published = s.drain?.publishedMs !== undefined;
        if (published && !this.published) this.host.drainPublished?.();
        this.published = published;
        if (timingChanged(this.last, s)) {
            const next = timingPublication(s);
            const show = visible(next) || visible(this.pub);
            this.last = s;
            this.pub = next;
            if (show) this.host.emit();
        }
        this.syncWarnings(now);
    }

    private syncWarnings(now = Date.now()): void {
        this.host.streamWarnings?.(this.reporter.streamWarnings(now));
        if (this.host.queueFull) {
            const texts = this.queues
                .standing(now)
                .map((p) => queueFullText(p, this.queueInput(p)));
            this.host.queueFull(texts.length ? texts.join('; ') : null);
        }
        if (this.host.alignerWarnings) {
            const w = this.reporter.alignerWarnings(now);
            this.host.alignerWarnings(w.absent, w.full, w.reanchored);
        }
        this.host.offClock?.(this.reporter.offClockWarning(now));
        this.host.egressWarnings?.(this.egress.warning(now, this.host.houseClock?.()));
    }

    /** The module's answer, else the engine's rule. A watch whose edge left the router's list
     *  but stands in the module's graph serves it still (its producer stopped: B-93); one whose
     *  edge is gone from the graph served an input that was removed: internal until it expires. */
    private alignerInput(watch: AlignerWatchRef): AlignerInputRef {
        const own = this.host.alignerInput?.(watch);
        if (own !== undefined) return own;
        let ref = alignerInputFor(watch, this.noteSources());
        const stopped = this.seen.get(watch.input)?.source;
        if (!(ref && 'tap' in ref) && stopped && this.host.wired?.(stopped))
            ref = { tap: edgeTapName(stopped) };
        if (ref && 'tap' in ref) this.edgeWatches.add(watch.name);
        else if (this.edgeWatches.has(watch.name)) return null;
        return ref;
    }

    /** The module's answer, a connection or a port's one connection resolved to its edge; else
     *  the engine's rule. Over the edges that stand, as a watch's are (B-93). */
    private branchInput(element: string): AlignerInputRef | undefined {
        const sources = this.standingSources();
        const own = this.host.demuxInput?.(element);
        if (own === undefined) return branchInputFor(element, sources);
        if (own === null || 'tap' in own || 'label' in own) return own;
        const on =
            'connection' in own
                ? sources.filter((x) => x.connectionId === own.connection)
                : sources.filter((x) => x.sinkPortId === own.port);
        return on.length === 1 ? { tap: edgeTapName(on[0]) } : undefined;
    }

    /** The router's bus sources, and each seen this run whose producer stopped while its edge
     *  stands in the module's graph (B-93). */
    private standingSources(): BusSourceRef[] {
        const now = this.noteSources();
        const listed = new Set(now.map((s) => s.connectionId));
        const stopped = [...this.seen.values()]
            .map(({ source }) => source)
            .filter((s) => !listed.has(s.connectionId) && !!this.host.wired?.(s));
        return [...now, ...stopped];
    }

    /** One episode of a queue at its bound (B-170): one WARN line, and the warning at once. */
    private onQueueOverrun(payload: unknown): void {
        const p = (payload ?? {}) as QueueOverrun;
        this.host.log?.('warn', { queueOverrun: payload }, queueOverrunText(p, this.queueInput(p)));
        this.queues.take(payload, Date.now());
        this.syncWarnings();
    }

    /** The bus input a queue serves, by its label: its `unixfdsrc`'s tap among the inputs, else
     *  the module's one input; none for an ingest's own queue. */
    private queueInput(p: QueueOverrun): string | undefined {
        if (!p.input) return undefined;
        const inputs = this.inputs();
        const tap = latInName(p.input);
        return (inputs.find((i) => i.tap === tap) ?? (inputs.length === 1 ? inputs[0] : undefined))
            ?.label;
    }

    /** A window off the house timeline is a fault since B-26 (the runners forward no unstamped
     *  egress window), so its hiding is said once per tap and run. */
    private logHidden(tap: string, w: LatenessWindowMs): void {
        const meanMs = Math.round(w.meanMs);
        this.host.log?.(
            'warn',
            { latenessOffTimeline: { tap, meanMs } },
            `Lateness tap ${tap} read ${meanMs} ms, off the house timeline: not shown`,
        );
    }

    private logEvent(e: LabelledAlignerEvent): void {
        const { name, aligner, input } = e.watch;
        if (e.kind === 'rejoin') {
            const absentMs = Math.round(e.absentMs);
            const discardedMs = Math.round(e.discardedMs);
            const stale = discardedMs > 0 ? `; ${discardedMs} ms discarded as stale` : '';
            this.host.log?.(
                'info',
                { alignerRejoin: { name, aligner, input, absentMs, discardedMs } },
                `Input ${e.label} back after ${absentMs} ms absent${stale}`,
            );
            return;
        }
        if (e.kind === 'pace-fell') {
            const fellMs = Math.round(e.fellMs);
            const steady = steadyFor(e.fallAfterMs);
            this.host.log?.(
                'info',
                { alignerPaceFell: { name, aligner, fellMs, fallAfterMs: e.fallAfterMs } },
                `Pace fell by ${fellMs} ms: every input steady for ${steady}`,
            );
            return;
        }
        if (e.kind === 'reanchored') {
            // One warning an episode, at its anchor; a move within it and its clear inform.
            const anchorMs = Math.round(e.anchorMs);
            const wasMs = Math.round(e.wasMs);
            this.host.log?.(
                e.wasMs === 0 && e.anchorMs !== 0 ? 'warn' : 'info',
                {
                    alignerReanchored: {
                        name,
                        aligner,
                        input,
                        anchorMs,
                        wasMs,
                        ceilingMs: e.ceilingMs,
                    },
                },
                reanchorEventText(e.label, e.anchorMs, e.wasMs, e.ceilingMs),
            );
            return;
        }
        const cueLatenessMs = Math.round(e.cueLatenessMs);
        const raisedMs = Math.round(e.raisedMs);
        this.host.log?.(
            'warn',
            { alignerLateCue: { name, aligner, input, cueLatenessMs, raisedMs } },
            `Input ${e.label}: cue after its time, forwarded late, pace raised by ${raisedMs} ms`,
        );
    }

    /** One INFO line as a drain starts and ends, and as a member is first held at its 1 s cap
     *  (WI-P4-18); the summary's, so the video outputs log as the audio ones do. */
    private logDrain(d: DrainSummary | undefined): void {
        const was = this.drainWas;
        this.drainWas = d && { state: d.state, capped: !!d.capped };
        if (!d) return;
        if (d.state === 'draining' && was?.state !== 'draining') {
            this.host.log?.('info', { drain: d }, drainStartText(d));
        } else if (was?.state === 'draining' && d.state !== 'draining') {
            this.host.log?.('info', { drain: d }, drainDoneText(d));
        }
        if (d.capped && !was?.capped) {
            this.host.log?.('info', { drain: d }, 'Latency held 1 s above its own target: its group plays later');
        }
    }

    /** A demux's new program; a consumer ASRC's event (an engage worded as part 10 words it). */
    private logStream(e: StreamLogEvent): void {
        if (e.source === 'display') {
            this.host.log?.(
                e.presenting ? 'info' : 'warn',
                { displayPresenting: { name: e.name, presenting: e.presenting } },
                e.presenting ? 'Display presenting again' : DISPLAY_NOT_PRESENTING_TEXT,
            );
            return;
        }
        if (e.source === 'demux') {
            const { name, generation, pads, pcrPid } = e.program;
            this.host.log?.(
                'info',
                { demuxProgram: { name, generation, pads, pcrPid } },
                `Input ${e.label}: program changed (generation ${generation})`,
            );
            return;
        }
        const { kind, reason, payload, sourcePpm, offMs } = e.event;
        // The drain's start and end are logged from the summary (logDrain), the video's alike.
        if (kind === 'drain-start' || kind === 'drain-done') return;
        if (kind === 'underrun') {
            // Posted at a raise only (B-240): a short starvation on a steady stream, the margin the limit.
            const len = Number(payload['length-ns']) / 1e6;
            const margin = Number(payload['margin-ns']) / 1e6;
            const steady = Number(payload['steady-ns']) / 1e9;
            const steadyText = Number.isFinite(steady) ? ` on a stream steady for ${Math.round(steady)} s` : '';
            this.host.log?.(
                'info',
                { asrcEvent: { name: e.event.name, ...payload } },
                `Buffer underrun (${Math.round(len)} ms)${steadyText}: its latency margin raised to ${Math.round(margin)} ms`,
            );
            return;
        }
        const who = e.label ? `Input ${e.label}: ` : '';
        const source = e.label ? `${who}source clock` : 'Source clock';
        const timeline = e.label ? `${who}source timeline` : 'Source timeline';
        // An engage before the rate is measured is no 0.0 ppm source (B-148); a release, its end (B-262).
        const text =
            kind === 'engaged' && offMs !== undefined
                ? `${timeline} ${offMs.toFixed(1)} ms off its sample count: resampling (rate not measured yet)`
                : kind === 'engaged' && sourcePpm !== undefined
                  ? `${source} ${signedPpm(sourcePpm)}: resampling`
                  : kind === 'relock' && reason === 'house-rate'
                    ? `${source} back on house rate: passing unchanged`
                    : `${who}mrasrc-event ${kind}${reason ? ` (${reason})` : ''}`;
        this.host.log?.(
            kind === 'ratio-out-of-bounds' ? 'warn' : 'info',
            { asrcEvent: { name: e.event.name, ...payload } },
            text,
        );
    }

    /** waylandsink's replaced and discarded frames (B-242); a failed read or a sink without the
     *  property reads nothing. */
    private async readDisplayStats(): Promise<void> {
        const sink = this.sink;
        if (!sink) return;
        const stats = await this.host
            .getProperty(sink.element, 'display-stats')
            .catch(() => undefined);
        if (this.sink !== sink) return; // stopped or restarted meanwhile
        this.reporter.takeDisplayStats(stats);
    }

    /** The device latency stand-in, at each PLAYING: the audio ring, or one display refresh. */
    private async readSink(): Promise<void> {
        const sink = this.sink;
        if (!sink) return;
        let device: number | undefined;
        let note: string | undefined;
        if (sink.kind === 'audio') {
            // Audio base sinks: the ring is `buffer-time` µs deep.
            const bufferUs = Number(await this.host.getProperty(sink.element, 'buffer-time'));
            device = Number.isFinite(bufferUs) ? bufferUs / 1000 : undefined;
        } else {
            // Video: one refresh of the output mode the module resolved.
            const hz = sink.refreshHz && sink.refreshHz > 0 ? sink.refreshHz : undefined;
            device = 1000 / (hz ?? ASSUMED_REFRESH_HZ);
            if (!hz) note = `${ASSUMED_REFRESH_HZ} Hz assumed`;
        }
        if (this.sink !== sink) return; // stopped or restarted meanwhile
        this.reporter.setDeviceStandIn({
            deviceLatencyMs: device,
            deviceLatencyNote: note,
        });
    }
}
