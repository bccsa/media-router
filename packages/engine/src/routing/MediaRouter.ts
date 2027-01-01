import type {
    ModulePort,
    StreamType,
    ChannelMapEntry,
    ModuleTimingSummary,
} from '@media-router/shared-types';
import { createLogger } from '@media-router/shared-types';
import type { PipeWireManager } from '../audio/PipeWireManager.js';
import type { ModuleInstance } from '../modules/ModuleInstance.js';
import { BusChannelManager } from './BusChannelManager.js';
import { PortRegistry, type PortEdge } from './PortRegistry.js';
import { ConnectionExecutor } from './ConnectionExecutor.js';
import { StreamTypeExecutorRegistry, makeConnLabel } from './StreamTypeExecutor.js';
import { PcmAudioExecutor } from './PcmAudioExecutor.js';
import { BusChannelPending, MpegTsBusExecutor } from './MpegTsBusExecutor.js';
import { BusFanoutCoordinator } from './BusFanoutCoordinator.js';
import { playsLate } from './latePlay.js';
import { busEdgeSocketPath, busSocketPort } from '../plugins/busHelpers.js';

const log = createLogger('MediaRouter');

/** How long a connection waits for its producer before the router checks on it, once (B-196). */
const WAIT_CHECK_MS = 10_000;

/** A module that runs a pipeline: a launched gst child, or a native producer's own fan-out. */
function runsPipeline(m: ModuleInstance | undefined): boolean {
    if (!m?.running) return false;
    const child = m.getChildProcess?.();
    return child ? child.pipelineLaunchedAt !== undefined : !!m.getBusAttachTarget?.();
}

/**
 * Stream types carried on the inter-module bus (unixfd fan-out).
 * `audio/302m` is SMPTE-302M PCM in a standard MPEG-TS — same wire format,
 * same executor, same per-edge sockets as `muxed/mpegts`.
 */
export const BUS_STREAM_TYPES: ReadonlySet<string> = new Set(['muxed/mpegts', 'audio/302m']);

export interface Connection {
    id: string;
    sourceModuleId: string;
    sourcePortId: string;
    sinkModuleId: string;
    sinkPortId: string;
    streamType: StreamType;
    channelMap?: ChannelMapEntry[];
}

export interface ActiveHandle {
    connectionId: string;
    type: 'bus' | 'pw-link';
    /** Bus channel (allocated port number) for bus-carried connections. */
    busChannel?: number;
    pwLinkIds?: number[];
    /** Port name pairs for pw-link teardown (fallback when link IDs are 0). */
    pwLinkPairs?: Array<{ src: string; dst: string }>;
}

/** One connected bus source of a sink module (`MediaRouter.getModuleBusSources`). */
export interface ModuleBusSource {
    port: number;
    connectionId: string;
    sourceModuleId: string;
    sourcePortId: string;
    sinkPortId: string;
    streamType: StreamType;
    socketPath: string;
    /** Per-connection channel map (audio/pcm and audio/302m edges). */
    channelMap?: ChannelMapEntry[];
    /** Channel count of the bus stream as DECLARED by the producer
     *  (`PluginModule.getBusStreamChannels`) — what a consumer's channel-map
     *  matrix needs as its input dimension. Undefined when the producer
     *  declares nothing; the consumer applies its own default. */
    sourceChannels?: number;
    /** The running producer's output lateness (ms, its timing summary): the consumer's
     *  aligner input starts its pace there (`seed-lateness`, house-clock WI-P2-13).
     *  Undefined while the producer is stopped or has shown none. */
    seedLatenessMs?: number;
    /** What comes late of it plays late, and the sink's other inputs never wait for it (#919,
     *  `playsLate`): no seed then. */
    playsLate?: true;
}

/** A producer's lateness on bus channel `port`: that output's own when it lists one per
 *  output, else its merged output. */
function outputLatenessMs(s: ModuleTimingSummary | undefined, port: number): number | undefined {
    const own = s?.outputs?.find((o) => o.port === String(port));
    return own ? own.lateness.meanMs : s?.output?.meanMs;
}

/**
 * Routing graph for module connections.
 *
 * Delegates to:
 * - PortRegistry — port registration and validation
 * - ConnectionExecutor — execution and teardown of audio/MPEG-TS links
 * - BusChannelManager — UDP port allocation for encoders
 */
export class MediaRouter {
    private connections = new Map<string, Connection>();
    private handles = new Map<string, ActiveHandle>();
    /** Bus connections whose producer has no channel yet, by id: each runs when its producer's
     *  channel is assigned, however late (B-194), or at its sink's next start if the sink was
     *  stopped then (B-196). Never in `connections` meanwhile. */
    private readonly waiting = new Map<string, Connection>();
    /** The one check of each wait, `waitCheckMs` after it began (B-196). */
    private readonly waitChecks = new Map<string, NodeJS.Timeout>();
    /** Waits whose run is queued (one each; it reads the state when it runs). */
    private readonly wokenPending = new Set<string>();
    /** Runs a woken wait. ModuleLifecycle hands its lock in; alone, one at a time. */
    private runWoken: (task: () => Promise<void>) => void = (task) => {
        this.wokenChain = this.wokenChain.then(task, task);
    };
    private wokenChain: Promise<void> = Promise.resolve();
    private executor: ConnectionExecutor | null = null;
    /** The bus executor, kept for its live-branch verbs (channel-map replace). */
    private busExecutor: MpegTsBusExecutor | null = null;
    private moduleGetter: ((id: string) => ModuleInstance | undefined) | null = null;
    /** Display names for warning texts (the Engine passes its resolver). */
    private displayName: (id: string) => string = (id) => id;
    private connLabel: (conn: Connection) => string = makeConnLabel();
    readonly portRegistry = new PortRegistry();
    readonly busChannels = new BusChannelManager();
    /**
     * Per-consumer unixfd bus fan-out. Constructed in `setDependencies` once the
     * module getter is available; null until then. No-op under UDP transport.
     */
    private busFanout: BusFanoutCoordinator | null = null;
    /**
     * Pluggable per-stream-type executor registry. Pre-populated with the two
     * built-in executors (`audio/pcm`, `muxed/mpegts`) during `setDependencies`;
     * plugins can add more via `services.mediaRouter.streamExecutors.register(...)`
     * from their static `registerServices` hook.
     */
    readonly streamExecutors = new StreamTypeExecutorRegistry();

    constructor(private readonly waitCheckMs = WAIT_CHECK_MS) {
        // The event a waiting connection runs on: its producer's channel assigned (B-194).
        this.busChannels.onAcquired((owner) => this.wakeWaiting(owner));
    }

    // --- Setup ---

    /** How a woken wait runs: `ModuleLifecycle` passes its lock, so none runs inside a start,
     *  restart or engine start, nor two into one sink at once. */
    setWaitingScheduler(run: (task: () => Promise<void>) => void): void {
        this.runWoken = run;
    }

    /**
     * Optional hook invoked after `MpegTsBusExecutor` restarts a consumer
     * module. Registered (lazily) by `ModuleLifecycle` once it has its
     * `ConnectionApplier` constructed, so the consumer's outgoing
     * connections can be re-applied. See `MpegTsBusExecutor.onConsumerRestarted`.
     */
    private consumerRestartCallback: ((id: string) => Promise<void>) | null = null;

    setConsumerRestartCallback(cb: (id: string) => Promise<void>): void {
        this.consumerRestartCallback = cb;
    }

    /**
     * The PERSISTED graph edges (engine config `connections`), set by the
     * Engine. `connections` above only holds edges that are applied right
     * now: `ModuleLifecycle` removes a consumer's edges from it while that
     * consumer is disabled, stopped or mid-restart, so the live map cannot
     * answer "does anything still want this port".
     */
    private storedConnectionsProvider: (() => ReadonlyArray<PortEdge>) | null = null;

    setStoredConnectionsProvider(provider: () => ReadonlyArray<PortEdge>): void {
        this.storedConnectionsProvider = provider;
    }

    /**
     * True when the persisted graph has any edge on `moduleId:portId`, whether
     * or not that edge is applied at the moment (the far module may be
     * disabled). This is the query a plugin must use before retiring one of
     * its own dynamic ports — the ts-splitter pruning a PID that left the
     * source PMT — so a port that a stopped consumer still references
     * survives and its stored connection never dangles. Without a provider
     * (test harnesses) it falls back to the live map.
     */
    hasStoredConnection(moduleId: string, portId: string): boolean {
        const edges = this.storedConnectionsProvider?.() ?? this.getConnections();
        return this.portRegistry.getConnectionCount(moduleId, portId, edges) > 0;
    }

    /** True when the persisted graph has exactly `edge`, applied now or not: a consumer's timing
     *  keeps the row of a producer that stopped while still wired (B-93). */
    hasStoredEdge(edge: PortEdge): boolean {
        const edges = this.storedConnectionsProvider?.() ?? this.getConnections();
        return edges.some(
            (e) =>
                e.sourceModuleId === edge.sourceModuleId &&
                e.sourcePortId === edge.sourcePortId &&
                e.sinkModuleId === edge.sinkModuleId &&
                e.sinkPortId === edge.sinkPortId,
        );
    }

    setDependencies(
        pipeWire: PipeWireManager,
        moduleGetter: (id: string) => ModuleInstance | undefined,
        displayNameResolver?: (id: string) => string,
    ): void {
        this.moduleGetter = moduleGetter;
        if (displayNameResolver) this.displayName = displayNameResolver;
        const connLabel = makeConnLabel(displayNameResolver);
        this.connLabel = connLabel;
        const resolveProducerPort = (moduleId: string, portId?: string) =>
            this.busChannels.get(this.channelKey(moduleId, portId)) ??
            this.busChannels.get(moduleId);
        this.busFanout = new BusFanoutCoordinator(moduleGetter, resolveProducerPort, () =>
            this.getConnections(),
        );
        this.streamExecutors.register(new PcmAudioExecutor(pipeWire, moduleGetter, connLabel));
        // `audio/302m` (SMPTE 302M PCM-in-TS) is valid MPEG-TS on the wire —
        // it rides the exact same bus transport, so it aliases onto the SAME
        // MpegTsBusExecutor instance (see the register() doc for why not a
        // second instance).
        const busExecutor = new MpegTsBusExecutor(
            moduleGetter,
            resolveProducerPort,
            connLabel,
            (id) => this.consumerRestartCallback?.(id) ?? Promise.resolve(),
            this.busFanout,
            // Remaining bus edges on a sink port (the record under
            // teardown is already deleted) — the live-remove guard.
            (sinkModuleId, sinkPortId) =>
                this.getModuleBusSources(sinkModuleId).filter((s) => s.sinkPortId === sinkPortId)
                    .length,
        );
        this.streamExecutors.register(busExecutor, ['audio/302m']);
        this.busExecutor = busExecutor;
        // A producer back at PLAYING re-links one branch on a live-input
        // aggregator instead of relaunching the consumer, and a branch the
        // aggregator runs without joins once its producer plays (B-192).
        this.busFanout.setLiveRelink((conn) => busExecutor.relinkLiveInput(conn));
        this.busFanout.setLiveRejoin((conn) => busExecutor.rejoinLiveInput(conn));
        this.executor = new ConnectionExecutor(this.streamExecutors);
    }

    // --- Port delegation ---

    registerPorts(moduleId: string, ports: ModulePort[]): void {
        this.portRegistry.register(moduleId, ports);
    }

    async unregisterPorts(moduleId: string): Promise<void> {
        this.portRegistry.unregister(moduleId);
        // Its waits go with its ports: a start re-applies its connections.
        for (const [id, conn] of this.waiting) {
            if (conn.sourceModuleId === moduleId || conn.sinkModuleId === moduleId) {
                this.waiting.delete(id);
                this.clearWaitCheck(id);
            }
        }
        // Snapshot keys — removeConnection mutates this.connections during iteration
        const toRemove = Array.from(this.connections.entries())
            .filter(
                ([, conn]) => conn.sourceModuleId === moduleId || conn.sinkModuleId === moduleId,
            )
            .map(([id]) => id);
        for (const id of toRemove) {
            await this.removeConnection(id);
        }
    }

    unregisterAll(): void {
        this.portRegistry.unregisterAll();
    }

    getPort(moduleId: string, portId: string): ModulePort | undefined {
        return this.portRegistry.get(moduleId, portId);
    }

    // --- Connection CRUD ---

    async createConnection(
        sourceModuleId: string,
        sourcePortId: string,
        sinkModuleId: string,
        sinkPortId: string,
        channelMap?: ChannelMapEntry[],
    ): Promise<string> {
        const connId = `${sourceModuleId}:${sourcePortId}-${sinkModuleId}:${sinkPortId}`;
        // Every attempt decides afresh: applied, waiting again, or failed.
        const wasWaiting = this.waiting.delete(connId);
        const sourcePort = this.portRegistry.get(sourceModuleId, sourcePortId);
        const sinkPort = this.portRegistry.get(sinkModuleId, sinkPortId);

        if (!sourcePort)
            throw new Error(`Source port not found: ${sourceModuleId}:${sourcePortId}`);
        if (!sinkPort) throw new Error(`Sink port not found: ${sinkModuleId}:${sinkPortId}`);

        if (sourcePort.direction !== 'output')
            throw new Error(`Source port ${sourcePortId} is not an output`);
        if (sinkPort.direction !== 'input')
            throw new Error(`Sink port ${sinkPortId} is not an input`);

        const compat = this.portRegistry.validateCompatibility(sourcePort, sinkPort);
        if (!compat.compatible) throw new Error(`Incompatible ports: ${compat.reason}`);

        // If this exact connection already exists, skip (idempotent). This must
        // run BEFORE the maxConnections check: a re-apply of an existing edge
        // would otherwise trip the capacity guard on single-slot ports (e.g.
        // mpegts-in, cap 1), throwing "already has 1/1 connections" instead of
        // being recognised as a harmless duplicate.
        if (this.connections.has(connId)) {
            log.info({ connectionId: connId }, 'Connection already exists — skipping');
            return connId;
        }

        // Validate maxConnections
        const sourceMax = sourcePort.maxConnections ?? -1;
        const sinkMax = sinkPort.maxConnections ?? -1;
        if (sourceMax === 0) throw new Error(`Port ${sourcePortId} does not allow connections`);
        if (sinkMax === 0) throw new Error(`Port ${sinkPortId} does not allow connections`);

        if (sourceMax > 0) {
            const count = this.portRegistry.getConnectionCount(
                sourceModuleId,
                sourcePortId,
                this.connections.values(),
            );
            if (count >= sourceMax)
                throw new Error(
                    `Port ${sourcePortId} already has ${count}/${sourceMax} connections`,
                );
        }
        if (sinkMax > 0) {
            const count = this.portRegistry.getConnectionCount(
                sinkModuleId,
                sinkPortId,
                this.connections.values(),
            );
            if (count >= sinkMax)
                throw new Error(`Port ${sinkPortId} already has ${count}/${sinkMax} connections`);
        }

        const conn: Connection = {
            id: connId,
            sourceModuleId,
            sourcePortId,
            sinkModuleId,
            sinkPortId,
            streamType: sourcePort.streamType,
            channelMap: channelMap?.length ? channelMap : undefined,
        };
        this.connections.set(connId, conn);

        if (this.executor) {
            try {
                const handle = await this.executor.execute(conn);
                if (handle) {
                    this.handles.set(connId, handle);
                } else {
                    // Execution returned null — remove the zombie connection
                    this.connections.delete(connId);
                    log.warn(
                        { connectionId: connId },
                        'Connection execution returned null — removed',
                    );
                }
            } catch (err) {
                // Execution threw — remove the zombie connection. A producer without its
                // channel yet is waited for; anything else is re-thrown for the caller's
                // retry (ConnectionApplier.connectWithRetry), never an orphaned sink.
                this.connections.delete(connId);
                if (err instanceof BusChannelPending) {
                    this.waitForProducer(conn, !wasWaiting);
                    return connId;
                }
                log.error({ err, connectionId: connId }, 'Failed to execute connection — removed');
                throw err;
            }
        }

        return connId;
    }

    /** True while the connection waits for its producer's bus channel (B-194). */
    isConnectionWaiting(connId: string): boolean {
        return this.waiting.has(connId);
    }

    /** The channel port of a connection's producer output, if assigned. */
    private producerPort(conn: Connection): number | undefined {
        return (
            this.busChannels.get(this.channelKey(conn.sourceModuleId, conn.sourcePortId)) ??
            this.busChannels.get(conn.sourceModuleId)
        );
    }

    /** Hold `conn` until its producer's channel is assigned: one info line as it starts waiting,
     *  and one check `waitCheckMs` later. */
    private waitForProducer(conn: Connection, announce: boolean): void {
        this.waiting.set(conn.id, conn);
        if (announce) {
            log.info(
                { connectionId: conn.id },
                `Connection ${this.connLabel(conn)} waits for ${this.displayName(conn.sourceModuleId)}: its output is not up yet`,
            );
            this.clearWaitCheck(conn.id);
            // It runs where a woken wait runs: behind any lifecycle operation, and any run, queued.
            const check = setTimeout(
                () => this.runWoken(async () => this.checkWait(conn.id, check)),
                this.waitCheckMs,
            );
            check.unref?.();
            this.waitChecks.set(conn.id, check);
        }
        // The channel may have come while this attempt ran.
        if (this.producerPort(conn) !== undefined) this.scheduleWaiting(conn.id);
    }

    private clearWaitCheck(connId: string): void {
        clearTimeout(this.waitChecks.get(connId));
        this.waitChecks.delete(connId);
    }

    /** A wait still on after `waitCheckMs`, into a running sink: a producer up with its channel
     *  (its wake missed) gets it run now; one that runs but has no channel for this output is
     *  named. One warning. */
    private checkWait(connId: string, check: NodeJS.Timeout): void {
        if (this.waitChecks.get(connId) !== check) return;
        this.waitChecks.delete(connId);
        const conn = this.waiting.get(connId);
        // Ended, its run queued, or its sink stopped (that sink's start runs it).
        if (!conn || this.wokenPending.has(connId)) return;
        if (!this.moduleGetter?.(conn.sinkModuleId)?.running) return;
        if (this.producerPort(conn) !== undefined) {
            log.warn(
                { connectionId: connId },
                `Connection ${this.connLabel(conn)} still waits with ${this.displayName(conn.sourceModuleId)} up — applying it now`,
            );
            this.scheduleWaiting(connId);
        } else if (runsPipeline(this.moduleGetter?.(conn.sourceModuleId))) {
            log.warn(
                { connectionId: connId, port: conn.sourcePortId },
                `Connection ${this.connLabel(conn)} still waits for ${this.displayName(conn.sourceModuleId)}: it runs, but its output ${conn.sourcePortId} is not up`,
            );
        }
    }

    /** A channel was assigned: the waits on it run once the producer's build that took it is done. */
    private wakeWaiting(owner: string): void {
        for (const conn of this.waiting.values()) {
            if (
                owner === conn.sourceModuleId ||
                owner === this.channelKey(conn.sourceModuleId, conn.sourcePortId)
            ) {
                this.scheduleWaiting(conn.id);
            }
        }
    }

    /** A module started, by any path (lifecycle, a consumer restart, a re-enable): the waits
     *  into it whose producer is up run, also one skipped while it was stopped (B-196). */
    noteModuleStarted(moduleId: string): void {
        for (const conn of this.waiting.values()) {
            if (conn.sinkModuleId === moduleId && this.producerPort(conn) !== undefined) {
                this.scheduleWaiting(conn.id);
            }
        }
    }

    private scheduleWaiting(connId: string): void {
        if (this.wokenPending.has(connId)) return;
        this.wokenPending.add(connId);
        setImmediate(() =>
            this.runWoken(() => {
                this.wokenPending.delete(connId);
                return this.applyWaiting(connId);
            }),
        );
    }

    private async applyWaiting(connId: string): Promise<void> {
        const conn = this.waiting.get(connId);
        // Applied or dropped meanwhile, or the channel gone again (its next assignment wakes it).
        if (!conn || this.producerPort(conn) === undefined) return;
        // A sink stopped meanwhile (disabled, or restarting outside the lifecycle) gets it at its
        // next start (`noteModuleStarted`); never started from here.
        if (!this.moduleGetter?.(conn.sinkModuleId)?.running) return;
        try {
            await this.createConnection(
                conn.sourceModuleId,
                conn.sourcePortId,
                conn.sinkModuleId,
                conn.sinkPortId,
                conn.channelMap,
            );
            if (this.connections.has(connId)) {
                log.info(
                    { connectionId: connId },
                    `Connected ${this.connLabel(conn)}: its producer is up`,
                );
            }
        } catch (err) {
            log.warn(
                { connectionId: connId, err: err instanceof Error ? err.message : String(err) },
                `Connection ${this.connLabel(conn)} not applied`,
            );
        }
    }

    async removeConnection(connId: string, skipModuleRestart = false): Promise<boolean> {
        const waited = this.waiting.delete(connId);
        this.clearWaitCheck(connId);
        const conn = this.connections.get(connId);
        const existed = this.connections.delete(connId) || waited;
        const handle = this.handles.get(connId);
        if (handle && this.executor) {
            await this.executor.teardown(handle, conn, skipModuleRestart);
            this.handles.delete(connId);
        }
        return existed;
    }

    /**
     * Tear down live pw-link handles (and drop their connection records) for
     * every edge where `moduleId` is the SOURCE, so a subsequent re-apply
     * re-executes them instead of hitting `createConnection`'s idempotent
     * "connection already exists" short-circuit.
     *
     * Called from the MPEG-TS consumer-restart cascade
     * (`ConnectionApplier.reapplyModuleConnections`, outgoing-only): when a
     * consumer is stopped/started to pick up a producer's `udpsrc` it destroys
     * and recreates its own PipeWire null-sink, so every downstream pw-link is
     * now bound to a node that no longer exists. Without this the short-circuit
     * skips the re-link and the downstream module (e.g. an audio-encoder fed by
     * an audio-decoder) stays wired to the dead node — silent until an operator
     * manually restarts it, then its downstream in turn (the exact cascade of
     * manual restarts operators hit after restarting an SRT input mid-chain).
     *
     * Scope is deliberately pw-link only: `muxed/mpegts` edges keep working
     * across a source restart (the multicast port is preserved by
     * `BusChannelManager`) and re-executing them would needlessly bounce the sink.
     */
    async invalidateOutgoingPwLinks(moduleId: string): Promise<void> {
        const stale = this.getConnections().filter(
            (c) => c.sourceModuleId === moduleId && this.handles.get(c.id)?.type === 'pw-link',
        );
        for (const conn of stale) {
            log.info(
                { connectionId: conn.id },
                'Invalidating stale pw-link after consumer restart',
            );
            await this.removeConnection(conn.id, true);
        }
    }

    /**
     * Re-execute live pw-link edges INTO `moduleId` after it rebuilt its
     * PipeWire node. A device hot-plug recreates a remap-sink as a NEW node,
     * and the pw-links from upstream monitors died with the old one — the
     * connection records are still live, so re-run the executor in place
     * (same teardown/execute pattern as updateChannelMap). Field case
     * 2026-08-02: HDMI monitor power-cycle → audio-output remap-sink
     * recreated → decoder→output link never re-created → silent output with
     * every module reporting running.
     */
    async reexecuteIncomingPwLinks(moduleId: string): Promise<void> {
        await this.reexecutePwLinks((c) => c.sinkModuleId === moduleId);
    }

    /** The same for the pw-link edges OUT of `moduleId`: a capture's rebuilt remap-source (B-195). */
    async reexecuteOutgoingPwLinks(moduleId: string): Promise<void> {
        await this.reexecutePwLinks((c) => c.sourceModuleId === moduleId);
    }

    private async reexecutePwLinks(touches: (c: Connection) => boolean): Promise<void> {
        const conns = this.getConnections().filter(
            (c) => touches(c) && this.handles.get(c.id)?.type === 'pw-link',
        );
        for (const conn of conns) {
            const handle = this.handles.get(conn.id);
            log.info({ connectionId: conn.id }, 'Re-executing pw-link into rebuilt node');
            if (handle && this.executor) {
                // Best-effort: the old node is gone, so the unlink usually fails.
                await this.executor.teardown(handle, conn, true);
                this.handles.delete(conn.id);
            }
            try {
                const newHandle = await this.executor?.execute(conn);
                if (newHandle) this.handles.set(conn.id, newHandle);
            } catch (err) {
                // The other end is not back yet (its ports not within the executor's poll):
                // keep the edge a pw-link, so that end's own re-link makes it (v104 F1).
                if (handle) this.handles.set(conn.id, handle);
                log.error(
                    { err, connectionId: conn.id },
                    'Failed to re-execute pw-link after node rebuild',
                );
            }
        }
    }

    async updateChannelMap(connId: string, channelMap?: ChannelMapEntry[]): Promise<void> {
        // A waiting connection takes the map with it when it runs.
        const waiting = this.waiting.get(connId);
        if (waiting) waiting.channelMap = channelMap?.length ? channelMap : undefined;
        const conn = this.connections.get(connId);
        if (!conn) {
            if (waiting) return;
            log.warn({ connectionId: connId }, 'Cannot update channel map — connection not found');
            return;
        }
        // audio/pcm: re-executing rewires the pw-links per the map.
        // audio/302m: re-executing restarts the consumer, whose mix branch
        // renders the map as an `audioconvert mix-matrix` (see
        // buildAudioMixInput) — per-channel gain included.
        if (conn.streamType !== 'audio/pcm' && conn.streamType !== 'audio/302m') {
            log.warn(
                { connectionId: connId },
                'Channel map only applies to audio/pcm and audio/302m connections',
            );
            return;
        }

        conn.channelMap = channelMap?.length ? channelMap : undefined;

        // Aggregator sink with the edge live: replace the one branch in place.
        if (this.handles.has(connId) && (await this.busExecutor?.replaceLiveInput(conn))) return;

        const handle = this.handles.get(connId);
        if (handle && this.executor) {
            await this.executor.teardown(handle, conn, true);
            this.handles.delete(connId);
        }

        try {
            const newHandle = await this.executor?.execute(conn);
            if (newHandle) this.handles.set(connId, newHandle);
        } catch (err) {
            log.error(
                { err, connectionId: connId },
                'Failed to re-execute connection with new channel map',
            );
        }
    }

    async removeAllConnections(skipModuleRestart = false): Promise<void> {
        this.waiting.clear();
        for (const id of [...this.waitChecks.keys()]) this.clearWaitCheck(id);
        for (const connId of Array.from(this.connections.keys())) {
            await this.removeConnection(connId, skipModuleRestart);
        }
    }

    // --- UDP port management ---
    //
    // The UDP port pool is generic infrastructure used by any plugin that
    // needs an allocated multicast port for muxed/mpegts traffic — MPEG-TS
    // muxers/demuxers, SRT in/out, RIST in/out, video/audio encoders. Plugins
    // call `assignBusChannel(instanceId[, portId])` during pipeline build and
    // `releaseBusChannel` / `releaseAllBusChannelsFor` on teardown.

    /**
     * Owner key for the UDP port pool. When a module exposes multiple muxed/mpegts
     * outputs (e.g. an MPEG-TS demuxer with one port per program), each output port
     * gets its own multicast port keyed by `${moduleId}:${portId}`. The legacy
     * single-port case (no portId) keeps the bare `moduleId` key.
     *
     * INVARIANT: module ids must not contain a colon — they're generated by
     * `${pluginId}-${nanoid}` (see `ModuleManager.createModule`), so this holds
     * naturally. If a future plugin id ever introduces colons, this key shape
     * will collide with the per-port form.
     */
    private channelKey(moduleId: string, portId?: string): string {
        return portId ? `${moduleId}:${portId}` : moduleId;
    }

    assignBusChannel(moduleId: string, portId?: string): { port: number } | null {
        const port = this.busChannels.acquire(this.channelKey(moduleId, portId));
        return port !== null ? { port } : null;
    }

    getBusChannel(moduleId: string, portId?: string): { port: number } | undefined {
        const port = this.busChannels.get(this.channelKey(moduleId, portId));
        return port !== undefined ? { port } : undefined;
    }

    releaseBusChannel(moduleId: string, portId?: string): void {
        this.busChannels.release(this.channelKey(moduleId, portId));
    }

    /** Release every UDP port owned by a module — primary slot plus any per-port sub-slots. */
    releaseAllBusChannelsFor(moduleId: string): void {
        this.busChannels.releaseAllForOwner(moduleId);
    }

    // --- Queries ---

    getConnections(): Connection[] {
        return Array.from(this.connections.values());
    }

    getModuleConnections(moduleId: string): Connection[] {
        return this.getConnections().filter(
            (c) => c.sourceModuleId === moduleId || c.sinkModuleId === moduleId,
        );
    }

    getPortConnectionCount(moduleId: string, portId: string): number {
        return this.portRegistry.getConnectionCount(moduleId, portId, this.connections.values());
    }

    /** A module's display name, for status texts (its id when it has none). */
    moduleName(id: string): string {
        return this.displayName(id);
    }

    /** The module whose bus channel a socket path is on: its holder, else its last (a stale
     *  gate's socket, the connection gone). Undefined for a path no channel names. */
    busSocketProducer(socketPath: string): string | undefined {
        const port = busSocketPort(socketPath);
        const owner = port === undefined ? undefined : this.busChannels.ownerOf(port);
        // The owner key is `moduleId` or `moduleId:portId` (module ids hold no colon).
        return owner?.split(':')[0];
    }

    getModuleBusSource(
        moduleId: string,
        sinkPortId?: string,
    ):
        | {
              port: number;
              connectionId: string;
              channels?: number;
              sourceModuleId: string;
              sourcePortId: string;
              /** Bus stream type of the connection (muxed/mpegts or audio/302m). */
              streamType: StreamType;
              /** Per-consumer edge socket — the consumer reads its own fan-out
               *  branch, not the shared channel. */
              socketPath: string;
          }
        | undefined {
        for (const [connId, conn] of this.connections) {
            if (conn.sinkModuleId !== moduleId || !BUS_STREAM_TYPES.has(conn.streamType)) continue;
            if (sinkPortId !== undefined && conn.sinkPortId !== sinkPortId) continue;
            // Prefer per-output port allocation, fall back to module-level (legacy single-port encoders)
            const port =
                this.busChannels.get(this.channelKey(conn.sourceModuleId, conn.sourcePortId)) ??
                this.busChannels.get(conn.sourceModuleId);
            if (port !== undefined) {
                const srcModule = this.moduleGetter?.(conn.sourceModuleId);
                const channels = srcModule?.config?.channels as number | undefined;
                return {
                    port,
                    connectionId: connId,
                    channels,
                    sourceModuleId: conn.sourceModuleId,
                    sourcePortId: conn.sourcePortId,
                    streamType: conn.streamType,
                    socketPath: this.edgeSocketPath(port, connId),
                };
            }
        }
        return undefined;
    }

    /**
     * Per-consumer edge socket for a connection. The producer's
     * `BusFanoutCoordinator` serves the identical path, so both ends derive it
     * from (channel port, connection id) via `busEdgeSocketPath`.
     */
    private edgeSocketPath(port: number, connectionId: string): string {
        return busEdgeSocketPath(port, connectionId);
    }

    /**
     * A module reached PLAYING — (re)attach its per-consumer bus fan-out
     * branches. Called by `GstPluginBase` on every PLAYING edge so a runner
     * respawn (which rebuilds the tee with no branches) is healed. No-op on UDP.
     * As a consumer, it takes the live inputs it runs without whose producers
     * already play (B-192).
     */
    onProducerPlaying(moduleId: string): void {
        this.busFanout?.reattachProducer(moduleId);
        this.busFanout?.rejoinLostInputs(moduleId);
    }

    /** Resolve every connected bus-carried source (muxed/mpegts or audio/302m)
     *  feeding a given sink module. */
    getModuleBusSources(moduleId: string): ModuleBusSource[] {
        const out: ModuleBusSource[] = [];
        const pluginOf = (id: string) => this.moduleGetter?.(id)?.getPlugin?.();
        const edges = pluginOf(moduleId)?.latePlayWatch ? [...this.connections.values()] : [];
        for (const [connId, conn] of this.connections) {
            if (conn.sinkModuleId !== moduleId || !BUS_STREAM_TYPES.has(conn.streamType)) continue;
            const port =
                this.busChannels.get(this.channelKey(conn.sourceModuleId, conn.sourcePortId)) ??
                this.busChannels.get(conn.sourceModuleId);
            if (port !== undefined) {
                const producer = this.moduleGetter?.(conn.sourceModuleId);
                const sourceChannels = producer?.getBusStreamChannels?.(conn.sourcePortId);
                const late = edges.length > 0 && playsLate(conn, edges, pluginOf);
                const seedLatenessMs =
                    producer?.running && !late
                        ? outputLatenessMs(producer.getTimingSummary?.(), port)
                        : undefined;
                out.push({
                    port,
                    connectionId: connId,
                    sourceModuleId: conn.sourceModuleId,
                    sourcePortId: conn.sourcePortId,
                    sinkPortId: conn.sinkPortId,
                    streamType: conn.streamType,
                    socketPath: this.edgeSocketPath(port, connId),
                    channelMap: conn.channelMap,
                    ...(sourceChannels !== undefined ? { sourceChannels } : {}),
                    ...(seedLatenessMs !== undefined ? { seedLatenessMs } : {}),
                    ...(late ? { playsLate: true as const } : {}),
                });
            }
        }
        return out;
    }
}
