import { describe, it, expect, vi, afterEach } from 'vitest';
import { ModuleManager, DRAIN_GROUP_REFRESH_MS, DRAIN_SOON_MS } from './ModuleManager.js';
import { PluginLoader } from '../plugins/PluginLoader.js';
import { GstPluginBase } from '../plugins/GstPluginBase.js';
import type { PipelineDescription, PluginModule } from '../plugins/PluginModule.js';
import type { DrainGroupView } from '../plugins/drainGroups.js';
import type { MediaRouter } from '../routing/MediaRouter.js';
import type { PipeWireManager } from '../audio/PipeWireManager.js';
import type { ProcessManager } from '../child-process/ProcessManager.js';
import type { DeviceProviderRegistry } from '../system/DeviceProviderRegistry.js';

const ALONE = -3_600_000_000_000;

// The engine's half of the A/V groups (B-179; B-177 G4-3): the running drain members, their
// published targets, P = the max to each, refreshed every 2 s from the first start until destroyAll.
function output(publishedMs: number, anchor: boolean) {
    const apply = vi.fn(async (_ns: number, _view: unknown) => undefined);
    const plugin = {
        async onInit() {},
        async onStart() {},
        async onStop() {},
        async onDestroy() {},
        getState: () => ({
            running: true,
            ready: true,
            health: 'ok' as const,
            pendingRestart: false,
        }),
        getLiveUpdatableParams: () => [],
        async onLiveConfigUpdate() {},
        drainElementNames: () => ['outasrc'],
        isLatencyGroupAnchor: () => anchor,
        getTimingSummary: () => ({ drain: { publishedMs } }),
        applyLatencyGroupTarget: apply,
    } as unknown as PluginModule;
    return { plugin, apply };
}

function rig() {
    const router = {
        getConnections: () => [
            { sourceModuleId: 'gate', sinkModuleId: 'vp', streamType: 'muxed/mpegts' },
            { sourceModuleId: 'gate', sinkModuleId: 'dec', streamType: 'muxed/mpegts' },
        ],
        moduleName: (id: string) => id.toUpperCase(),
    } as unknown as MediaRouter;
    const manager = new ModuleManager(new PluginLoader('/nonexistent'), undefined, router);
    const vp = output(-520, true);
    const dec = output(-110, false);
    manager.createModule('vp', 'video-player', {}, vp.plugin);
    manager.createModule('dec', 'audio-decoder', {}, dec.plugin);
    return { manager, vp, dec };
}

afterEach(() => vi.useRealTimers());

describe('ModuleManager: the A/V groups', () => {
    it('an output whose followsVideo() is false keeps its own target: alone, told so (B-261)', async () => {
        const { manager, vp, dec } = rig();
        (dec.plugin as any).followsVideo = () => false;
        // A player's own answer is not asked: it anchors.
        (vp.plugin as any).followsVideo = () => false;
        await manager.startModule('vp');
        await manager.startModule('dec');
        manager.refreshDrainGroups();
        expect(dec.apply).toHaveBeenLastCalledWith(-3_600_000_000_000, { own: true });
        expect(vp.apply).toHaveBeenLastCalledWith(-3_600_000_000_000, {});
        (dec.plugin as any).followsVideo = () => true;
        manager.refreshDrainGroups();
        expect(dec.apply).toHaveBeenLastCalledWith(-110_000_000, { with: ['VP'] });
        await manager.destroyAll();
    });

    it('a start-all (destroyAll, the same ids made again) or a delete and re-create tells an own output again (#874 review)', async () => {
        const { manager, dec } = rig();
        (dec.plugin as any).followsVideo = () => false;
        await manager.startModule('vp');
        await manager.startModule('dec');
        manager.refreshDrainGroups();
        expect(dec.apply).toHaveBeenLastCalledWith(ALONE, { own: true });
        // The lifecycle's start-all: destroyAll, then createModule with the same ids.
        await manager.destroyAll();
        const vp2 = output(-520, true);
        const dec2 = output(-110, false);
        (dec2.plugin as any).followsVideo = () => false;
        manager.createModule('vp', 'video-player', {}, vp2.plugin);
        manager.createModule('dec', 'audio-decoder', {}, dec2.plugin);
        await manager.startModule('vp');
        await manager.startModule('dec');
        manager.refreshDrainGroups();
        expect(dec2.apply).toHaveBeenCalledWith(ALONE, { own: true });
        expect(vp2.apply).toHaveBeenCalledWith(ALONE, {});
        // A delete and re-create of the one module, with no refresh between.
        await manager.deleteModule('dec');
        const dec3 = output(-110, false);
        (dec3.plugin as any).followsVideo = () => false;
        manager.createModule('dec', 'audio-decoder', {}, dec3.plugin);
        await manager.startModule('dec');
        manager.refreshDrainGroups();
        expect(dec3.apply).toHaveBeenCalledWith(ALONE, { own: true });
        await manager.destroyAll();
    });

    it("P = the max of the running members' published targets, to each, with the others named", async () => {
        const { manager, vp, dec } = rig();
        await manager.startModule('vp');
        await manager.startModule('dec');
        manager.refreshDrainGroups();
        expect(vp.apply).toHaveBeenLastCalledWith(-110_000_000, { with: ['DEC'] });
        expect(dec.apply).toHaveBeenLastCalledWith(-110_000_000, { with: ['VP'] });
        await manager.destroyAll();
    });

    it("the others' render lateness from their drains goes with the names (B-241)", async () => {
        const { manager, vp, dec } = rig();
        const summary = (publishedMs: number, nowMs: number) => () => ({
            drain: { publishedMs, nowMs },
        });
        (vp.plugin as any).getTimingSummary = summary(-520, 4800);
        (dec.plugin as any).getTimingSummary = summary(-110, 300);
        await manager.startModule('vp');
        await manager.startModule('dec');
        manager.refreshDrainGroups();
        expect(vp.apply).toHaveBeenLastCalledWith(-110_000_000, {
            with: ['DEC'],
            withRenderMs: [300],
        });
        expect(dec.apply).toHaveBeenLastCalledWith(-110_000_000, {
            with: ['VP'],
            withRenderMs: [4800],
        });
        await manager.destroyAll();
    });

    it('a stopped module is left out: the other drains alone', async () => {
        const { manager, vp, dec } = rig();
        await manager.startModule('vp');
        await manager.startModule('dec');
        await manager.stopModule('dec');
        dec.apply.mockClear();
        manager.refreshDrainGroups();
        expect(dec.apply).not.toHaveBeenCalled();
        expect(vp.apply.mock.calls.at(-1)?.[1]).toEqual({});
        await manager.destroyAll();
    });

    it('the 2 s refresh runs from the first start, and not after destroyAll', async () => {
        vi.useFakeTimers();
        const { manager, vp } = rig();
        await vi.advanceTimersByTimeAsync(DRAIN_GROUP_REFRESH_MS * 2);
        expect(vp.apply).not.toHaveBeenCalled();
        await manager.startModule('vp');
        await manager.startModule('dec');
        await vi.advanceTimersByTimeAsync(DRAIN_GROUP_REFRESH_MS);
        expect(vp.apply).toHaveBeenCalledWith(-110_000_000, { with: ['DEC'] });
        await manager.destroyAll();
        // destroyAll also drops the members, so the loop's tick is what shows the timer is gone.
        const tick = vi.spyOn((manager as any).drainGroups, 'tick');
        await vi.advanceTimersByTimeAsync(DRAIN_GROUP_REFRESH_MS * 3);
        expect(tick).not.toHaveBeenCalled();
    });
});

describe('ModuleManager: a first published target refreshes the groups at once (fix B)', () => {
    it('drainChanged refreshes within DRAIN_SOON_MS, several calls coalesce, not waiting for the 2 s', async () => {
        vi.useFakeTimers();
        const { manager, vp, dec } = rig();
        await manager.startModule('vp');
        await manager.startModule('dec');
        vp.apply.mockClear();
        const soon = (manager as unknown as { drainSoon(): void }).drainSoon.bind(manager);
        soon();
        soon();
        vi.advanceTimersByTime(DRAIN_SOON_MS);
        expect(vp.apply).toHaveBeenCalledTimes(1);
        expect(vp.apply).toHaveBeenLastCalledWith(-110_000_000, { with: ['DEC'] });
        expect(DRAIN_SOON_MS).toBeLessThan(DRAIN_GROUP_REFRESH_MS);
        await manager.destroyAll();
    });
});

describe('ModuleManager: the inputs that play late (#919)', () => {
    it('a mixer that starts has its answer within DRAIN_SOON_MS, and another when a feed shows what it carries', async () => {
        vi.useFakeTimers();
        let late = false;
        const source = () => ({
            connectionId: 'c1',
            sinkPortId: 'audio-in',
            ...(late ? { playsLate: true } : {}),
        });
        const router = {
            getConnections: () => [],
            getModuleBusSources: () => [source()],
            moduleName: (id: string) => id,
        } as unknown as MediaRouter;
        const manager = new ModuleManager(new PluginLoader('/nonexistent'), undefined, router);
        const { plugin } = output(-100, false);
        const setProperty = vi.fn(async () => undefined);
        let graph = 0;
        let running = false;
        Object.assign(plugin, {
            onStart: async () => void ((running = true), graph++),
            onStop: async () => void (running = false),
            getState: () => ({ running, ready: true, health: 'ok', pendingRestart: false }),
            latePlayWatch: (_port: string, conn: string) => `aw_${conn}`,
            getChildProcess: () => ({ graph, setProperty }),
        });
        manager.createModule('mix', 'audio-mixer', {}, plugin);
        await manager.startModule('mix');
        expect(setProperty).not.toHaveBeenCalled();
        vi.advanceTimersByTime(DRAIN_SOON_MS);
        expect(setProperty).toHaveBeenCalledWith('aw_c1', 'plays-late', false);
        late = true;
        (manager as unknown as { drainSoon(): void }).drainSoon();
        vi.advanceTimersByTime(DRAIN_SOON_MS);
        expect(setProperty).toHaveBeenLastCalledWith('aw_c1', 'plays-late', true);
        expect(setProperty).toHaveBeenCalledTimes(2);
        await manager.stopModule('mix');
        vi.advanceTimersByTime(DRAIN_SOON_MS);
        expect(setProperty).toHaveBeenCalledTimes(2);
        await manager.startModule('mix'); // a new graph: told again
        vi.advanceTimersByTime(DRAIN_SOON_MS);
        expect(setProperty).toHaveBeenCalledTimes(3);
        await manager.destroyAll();
    });
});

/** A device output on the real GstPluginBase: its own followsVideo() and live Follow Video. */
class FollowingOutput extends GstPluginBase {
    protected liveUpdatableParams = ['followVideo'];
    readonly applied: Array<[number, DrainGroupView | undefined]> = [];
    constructor(
        private readonly publishedMs: number,
        private readonly anchor: boolean,
    ) {
        super();
    }
    buildPipeline(): PipelineDescription | null {
        return null;
    }
    async onStart(): Promise<void> {}
    async onStop(): Promise<void> {}
    drainElementNames(): string[] {
        return ['outasrc'];
    }
    isLatencyGroupAnchor(): boolean {
        return this.anchor;
    }
    getTimingSummary() {
        return { drain: { publishedMs: this.publishedMs } } as any;
    }
    async applyLatencyGroupTarget(ns: number, view?: DrainGroupView): Promise<void> {
        this.applied.push([ns, view]);
    }
    async onLiveConfigUpdate(changes: Record<string, unknown>): Promise<void> {
        this.applyFollowVideoLiveUpdate(changes);
    }
}

describe('ModuleManager: a live Follow Video change regroups after the 50 ms coalescing (#874 review)', () => {
    it('applyConfigUpdate({ followVideo }) off: alone and told own within DRAIN_SOON_MS; on: grouped again', async () => {
        vi.useFakeTimers();
        const router = {
            getConnections: () => [
                { sourceModuleId: 'gate', sinkModuleId: 'vp', streamType: 'muxed/mpegts' },
                { sourceModuleId: 'gate', sinkModuleId: 'dec', streamType: 'muxed/mpegts' },
            ],
            moduleName: (id: string) => id.toUpperCase(),
            releaseAllBusChannelsFor: () => undefined,
        } as unknown as MediaRouter;
        // Services need all four, so the plugin gets drainChanged.
        const manager = new ModuleManager(
            new PluginLoader('/nonexistent'),
            {} as PipeWireManager,
            router,
            {} as ProcessManager,
            {} as DeviceProviderRegistry,
        );
        const vp = new FollowingOutput(-520, true);
        const dec = new FollowingOutput(-110, false);
        manager.createModule('vp', 'video-player', {}, vp);
        manager.createModule('dec', 'audio-decoder', { followVideo: true }, dec);
        await manager.startModule('vp');
        await manager.startModule('dec');
        manager.refreshDrainGroups();
        expect(dec.applied.at(-1)).toEqual([-110_000_000, { with: ['VP'] }]);
        const tick = vi.spyOn((manager as any).drainGroups, 'tick');

        await manager.applyConfigUpdate('dec', { followVideo: false });
        expect(dec.followsVideo()).toBe(false);
        expect(manager.get('dec')!.getState().pendingRestart).toBe(false);
        expect(tick).not.toHaveBeenCalled(); // coalescing: not yet
        await vi.advanceTimersByTimeAsync(DRAIN_SOON_MS);
        expect(tick).toHaveBeenCalledTimes(1);
        expect(dec.applied.at(-1)).toEqual([ALONE, { own: true }]);
        expect(vp.applied.at(-1)).toEqual([ALONE, {}]);

        await manager.applyConfigUpdate('dec', { followVideo: true });
        await vi.advanceTimersByTimeAsync(DRAIN_SOON_MS);
        expect(tick).toHaveBeenCalledTimes(2);
        expect(dec.applied.at(-1)).toEqual([-110_000_000, { with: ['VP'] }]);
        expect(vp.applied.at(-1)).toEqual([-110_000_000, { with: ['DEC'] }]);
        await manager.destroyAll();
    });
});
