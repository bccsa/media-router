import { EventEmitter } from 'events';
import type { ModuleRuntimeState } from '@media-router/shared-types';
import { createLogger } from '@media-router/shared-types';
import type { PluginModule, ModuleServices } from '../plugins/PluginModule.js';
import type { PluginLoader } from '../plugins/PluginLoader.js';
import type { PipeWireManager } from '../audio/PipeWireManager.js';
import type { MediaRouter } from '../routing/MediaRouter.js';
import type { ProcessManager } from '../child-process/ProcessManager.js';
import type { DeviceProviderRegistry } from '../system/DeviceProviderRegistry.js';
import type { HouseClock } from '../clock/HouseClock.js';
import { ModuleInstance } from './ModuleInstance.js';
import { checkStartSettings } from './startSettings.js';
import { DrainGroupLoop, busOrigins, type DrainMember } from '../plugins/drainGroups.js';
import { senderTimelineId } from '../plugins/timelineId.js';
import { LatePlayLoop } from '../routing/latePlay.js';
import { randomBytes } from 'crypto';

const log = createLogger('ModuleManager');

/** The A/V groups' refresh (WI-P4-18): each member's target is taken every 2 s, the timing
 *  summaries' own interval; an element holds a target 10 s. */
export const DRAIN_GROUP_REFRESH_MS = 2000;
/** A member's first published target refreshes the groups this soon (fix B); what an ingest's feed
 *  carries, the inputs that play late (#919). */
export const DRAIN_SOON_MS = 50;

/**
 * Manages all module instances.
 *
 * Handles create/start/stop/delete lifecycle and forwards state
 * changes to the Engine (which forwards to manager + LCP).
 *
 * Emits:
 *   - 'stateChange' (instanceId, state) — when any module's state changes
 */
export class ModuleManager extends EventEmitter {
    private modules = new Map<string, ModuleInstance>();
    private pluginLoader: PluginLoader;
    private pipeWire: PipeWireManager | null = null;
    private mediaRouter: MediaRouter | null = null;
    private processManager: ProcessManager | null = null;
    private deviceProviders: DeviceProviderRegistry | null = null;
    private houseClock: HouseClock | null = null;
    private readonly drainGroups = new DrainGroupLoop({
        members: () => this.drainMembers(),
        edges: () => this.mediaRouter?.getConnections() ?? [],
        keyOf: (id) => {
            const key = this.receivedTimeline(id);
            return key ? `tl:${key}` : id;
        },
        log: (msg, obj) => log.info(obj, msg),
    });
    private readonly latePlay = new LatePlayLoop(
        (id) => this.mediaRouter?.getModuleBusSources(id) ?? [],
    );
    /** The engine's timeline salt (p5-20); the Engine sets the one it keeps on disk. */
    private timelineSalt = randomBytes(8).toString('hex');
    private drainTimer: ReturnType<typeof setInterval> | null = null;

    constructor(
        pluginLoader: PluginLoader,
        pipeWire?: PipeWireManager,
        mediaRouter?: MediaRouter,
        processManager?: ProcessManager,
        deviceProviders?: DeviceProviderRegistry,
        houseClock?: HouseClock,
    ) {
        super();
        this.pluginLoader = pluginLoader;
        this.pipeWire = pipeWire ?? null;
        this.mediaRouter = mediaRouter ?? null;
        this.processManager = processManager ?? null;
        this.deviceProviders = deviceProviders ?? null;
        this.houseClock = houseClock ?? null;
    }

    /** Create a new module instance. Does NOT start it. */
    createModule(
        instanceId: string,
        pluginId: string,
        config: Record<string, unknown>,
        plugin?: PluginModule,
    ): ModuleInstance {
        if (this.modules.has(instanceId)) {
            throw new Error(`Module already exists: ${instanceId}`);
        }

        // If no plugin provided, create from loader
        const loaded = this.pluginLoader.get(pluginId);
        if (!plugin) {
            if (loaded?.ModuleClass) {
                plugin = new loaded.ModuleClass();
            } else {
                // Fallback no-op plugin for testing
                plugin = createNoOpPlugin();
            }
        }

        // The plugin's schema with the manager's maxima: a value past a bound starts at that bound,
        // any other invalid one at its default (B-103).
        const schema = loaded?.manifest?.configSchema;
        if (schema && typeof schema === 'object' && Object.keys(schema).length > 0) {
            const fixes = checkStartSettings(schema, config);
            if (fixes) {
                log.warn(
                    { instanceId, pluginId, ...fixes },
                    'Config validation failed — values past a bound brought to it, other invalid values reset to defaults',
                );
            }
        }

        // Build services context for the plugin
        const services: ModuleServices | undefined =
            this.pipeWire && this.mediaRouter && this.processManager && this.deviceProviders
                ? {
                      pipeWire: this.pipeWire,
                      mediaRouter: this.mediaRouter,
                      processManager: this.processManager,
                      deviceProviders: this.deviceProviders,
                      ...(this.houseClock ? { houseClock: this.houseClock } : {}),
                      instanceId,
                      timelineId: () => this.timelineIdOf(instanceId),
                      drainChanged: () => this.drainSoon(),
                  }
                : undefined;

        const instance = new ModuleInstance(instanceId, pluginId, plugin, config, services, () =>
            this.pluginLoader.settle(pluginId),
        );

        // Forward state changes
        let ran = false;
        instance.on('stateChange', (id: string, state: ModuleRuntimeState) => {
            // A mixer started: which of its inputs play late, before its first sound (#919).
            if (state.running && !ran && plugin.latePlayWatch) this.drainSoon();
            ran = state.running;
            this.emit('stateChange', id, state);
        });

        // Forward VU data
        instance.on('vuData', (id: string, data: number[]) => {
            this.emit('vuData', id, data);
        });

        // Forward config updates (e.g. decoder auto-detected channels)
        instance.on('configUpdated', (id: string, changes: Record<string, unknown>) => {
            this.emit('configUpdated', id, changes);
        });

        // Forward clean self-stop requests (plugin ran to a natural end) —
        // the Engine routes these to ModuleLifecycle.disable().
        instance.on('selfStopRequested', (id: string, reason: string) => {
            this.emit('selfStopRequested', id, reason);
        });

        this.modules.set(instanceId, instance);
        return instance;
    }

    /** Start a module by instance ID. */
    async startModule(instanceId: string): Promise<void> {
        const mod = this.modules.get(instanceId);
        if (!mod) throw new Error(`Module not found: ${instanceId}`);
        await mod.start();
        if (this.mediaRouter && !this.drainTimer) {
            this.drainTimer = setInterval(() => this.refreshDrainGroups(), DRAIN_GROUP_REFRESH_MS);
            this.drainTimer.unref?.();
        }
    }

    /** The running device outputs that drain (WI-P4-18): the A/V groups' members. */
    private drainMembers(): DrainMember[] {
        const out: DrainMember[] = [];
        for (const [id, mod] of this.modules) {
            if (!mod.running) continue;
            const plugin = mod.getPlugin();
            if (!plugin.drainElementNames?.().length) continue;
            const drain = plugin.getTimingSummary?.()?.drain;
            const anchor = plugin.isLatencyGroupAnchor?.() ?? false;
            // Follow Video off (B-261): an output that keeps its own target, in no group.
            const own = !anchor && plugin.followsVideo?.() === false;
            out.push({
                id,
                name: this.mediaRouter?.moduleName(id) ?? id,
                anchor,
                ...(own ? { own: true } : {}),
                ...(drain?.publishedMs !== undefined ? { publishedMs: drain.publishedMs } : {}),
                ...(drain?.nowMs !== undefined ? { renderMs: drain.nowMs } : {}),
                apply: (ns, view) => {
                    plugin
                        .applyLatencyGroupTarget?.(ns, view)
                        .catch((err: unknown) => log.debug({ err, id }, 'group-target-ns not set'));
                },
            });
        }
        return out;
    }

    private drainSoonTimer: ReturnType<typeof setTimeout> | null = null;

    /** A member's first published target: the groups refreshed in a moment (several coalesce),
     *  so a player steps to its group within a second of it, not at the next 2 s (fix B). */
    private drainSoon(): void {
        if (this.drainSoonTimer || !this.mediaRouter) return;
        this.drainSoonTimer = setTimeout(() => {
            this.drainSoonTimer = null;
            this.refreshDrainGroups();
        }, DRAIN_SOON_MS);
        this.drainSoonTimer.unref?.();
    }

    /** One refresh of the A/V groups, the egress timeline ids and the inputs that play late now
     *  (the timer's; tests). */
    refreshDrainGroups(): void {
        this.drainGroups.tick();
        this.pushTimelineIds();
        this.latePlay.tick(this.modules);
    }

    /** The salt the senders' timeline ids hash under (p5-20): the Engine's, read from disk. */
    setTimelineSalt(salt: string): void {
        this.timelineSalt = salt;
    }

    /** A Trust ingest's received sender timeline (16 hex digits); undefined for any other module. */
    private receivedTimeline(id: string): string | undefined {
        return this.modules.get(id)?.getPlugin().drainOriginKey?.();
    }

    /** The sender timeline id of a module's bus origins over the routing now (p5-20). */
    timelineIdOf(instanceId: string): string {
        const edges = this.mediaRouter?.getConnections() ?? [];
        return senderTimelineId(
            busOrigins(instanceId, edges),
            (id) => this.receivedTimeline(id),
            this.timelineSalt,
        );
    }

    /** Each running egress writer's id: a routing change, or an upstream Trust ingest reaching or
     *  leaving its sender's timeline, goes out live (the plugin sends only a change). */
    private pushTimelineIds(): void {
        for (const [id, mod] of this.modules) {
            const plugin = mod.getPlugin();
            if (!mod.running || !plugin.applyTimelineId) continue;
            plugin
                .applyTimelineId(this.timelineIdOf(id))
                .catch((err: unknown) => log.debug({ err, id }, 'timeline-id not set'));
        }
    }

    /** Stop a module by instance ID. */
    async stopModule(instanceId: string): Promise<void> {
        const mod = this.modules.get(instanceId);
        if (!mod) throw new Error(`Module not found: ${instanceId}`);
        await mod.stop();
    }

    /** Delete a module (stop + destroy + remove). */
    async deleteModule(instanceId: string): Promise<void> {
        const mod = this.modules.get(instanceId);
        if (!mod) return;
        await mod.destroy();
        this.modules.delete(instanceId);
        this.drainGroups.forget(instanceId);
        this.emit('moduleDeleted', instanceId);
    }

    /**
     * Stop all modules.
     *
     * Deliberately unfiltered: a module whose `running` is false can still own
     * live processes (a start that threw after spawning), and `stop()` guards
     * `onStop` internally, so a not-running module costs only its resource
     * sweep. Filtering on `running` here is what let those processes survive
     * every stop.
     */
    async stopAll(): Promise<void> {
        const promises = Array.from(this.modules.values()).map((m) => m.stop());
        await Promise.allSettled(promises);
    }

    /** Destroy all modules. */
    async destroyAll(): Promise<void> {
        if (this.drainTimer) clearInterval(this.drainTimer);
        this.drainTimer = null;
        if (this.drainSoonTimer) clearTimeout(this.drainSoonTimer);
        this.drainSoonTimer = null;
        const promises = Array.from(this.modules.values()).map((m) => m.destroy());
        await Promise.allSettled(promises);
        this.modules.clear();
        this.drainGroups.forget();
    }

    /** Get a module instance. */
    get(instanceId: string): ModuleInstance | undefined {
        return this.modules.get(instanceId);
    }

    /** Get all module states. */
    getAllStates(): Record<string, ModuleRuntimeState> {
        const states: Record<string, ModuleRuntimeState> = {};
        for (const [id, mod] of this.modules) {
            states[id] = mod.getState();
        }
        return states;
    }

    /** Get count of modules. */
    get size(): number {
        return this.modules.size;
    }

    /** Count of all running GStreamer processes across all modules. */
    get gstProcessCount(): number {
        let count = 0;
        for (const mod of this.modules.values()) {
            count += mod.getProcessCount();
        }
        return count;
    }

    /** Apply config update to a module. */
    async applyConfigUpdate(instanceId: string, changes: Record<string, unknown>): Promise<void> {
        const mod = this.modules.get(instanceId);
        if (!mod) throw new Error(`Module not found: ${instanceId}`);
        await mod.applyConfigUpdate(changes);
    }
}

/** Create a minimal no-op plugin for testing. */
function createNoOpPlugin(): PluginModule {
    return {
        async onInit() {},
        async onStart() {},
        async onStop() {},
        async onDestroy() {},
        getState: () => ({
            running: false,
            ready: false,
            health: 'stopped' as const,
            pendingRestart: false,
        }),
        getLiveUpdatableParams: () => [],
        async onLiveConfigUpdate() {},
    };
}
