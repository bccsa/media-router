import { EventEmitter } from 'node:events';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { bitrateBadge } from '@media-router/engine';
import { TranscoderModule } from './TranscoderModule.js';

// The start-time input probe (#858): answered by the test instead of gst-launch.
const probeVideoCodec = vi.hoisted(() => vi.fn());
vi.mock('./videoCodecProbe.js', () => ({ probeVideoCodec }));

function makeModule(opts: { upstream?: { port: number; socketPath: string } | undefined } = {}) {
    const module = new TranscoderModule();
    const getModuleBusSource = vi.fn((_id: string, portId?: string) =>
        portId === 'subtitles-in'
            ? undefined
            : 'upstream' in opts
              ? opts.upstream
              : { port: 5004, socketPath: '/tmp/mr-bus-5004-abc123.sock' },
    );
    let nextPort = 41000;
    const assignBusChannel = vi.fn((_id: string, _portId?: string) => ({
        port: nextPort++,
    }));
    (module as any).services = {
        instanceId: 'tc-1',
        mediaRouter: { getModuleBusSource, assignBusChannel },
    };
    (module as any).setHealth = vi.fn();
    (module as any).setStatusData = vi.fn();
    (module as any).setBadge = vi.fn();
    return { module, getModuleBusSource, assignBusChannel };
}

beforeEach(() => {
    TranscoderModule.setAvailableImpls({
        h264: ['software'],
        h265: ['software'],
        av1: ['software'],
    });
});

describe('getDynamicPorts', () => {
    it('one input + one output per configured rendition', () => {
        const { module } = makeModule();
        (module as any).config = {
            renditions: [
                { name: '1080p', width: 1920, height: 1080, bitrate: 5000 },
                { name: '720p', width: 1280, height: 720, bitrate: 2500 },
            ],
        };
        const ports = module.getDynamicPorts();
        expect(ports.map((p) => p.id)).toEqual(['mpegts-in', 'subtitles-in', 'out-0', 'out-1']);
        expect(ports[2].label).toBe('1080p');
    });

    it('input + one provisional output for empty (pre-start) config', () => {
        // The engine resolves ports before onInit populates config; a provisional
        // output keeps the node from rendering with no outputs at all.
        const { module } = makeModule();
        (module as any).config = {};
        const ports = module.getDynamicPorts();
        expect(ports.map((p) => p.id)).toEqual(['mpegts-in', 'subtitles-in', 'out-0']);
    });

    it('input only when renditions is an explicit empty array', () => {
        const { module } = makeModule();
        (module as any).config = { renditions: [] };
        const ports = module.getDynamicPorts();
        expect(ports.map((p) => p.id)).toEqual(['mpegts-in', 'subtitles-in']);
    });
});

describe('buildPipeline', () => {
    it('warns and returns null with no upstream source', () => {
        const { module } = makeModule({ upstream: undefined });
        (module as any).config = { renditions: [{ width: 1280, height: 720, bitrate: 2500 }] };
        expect(module.buildPipeline((module as any).config)).toBeNull();
        expect((module as any).setHealth).toHaveBeenCalledWith(
            'warning',
            expect.stringContaining('No upstream'),
        );
    });

    it('warns and returns null with no renditions', () => {
        const { module } = makeModule();
        (module as any).config = { renditions: [] };
        expect(module.buildPipeline((module as any).config)).toBeNull();
        expect((module as any).setHealth).toHaveBeenCalledWith(
            'warning',
            expect.stringContaining('No renditions'),
        );
    });

    it('errors when no encoder impl is available for the codec', () => {
        TranscoderModule.setAvailableImpls({ h264: [], h265: [], av1: [] });
        const { module } = makeModule();
        (module as any).config = {
            codec: 'h264',
            renditions: [{ width: 1280, height: 720, bitrate: 2500 }],
        };
        expect(module.buildPipeline((module as any).config)).toBeNull();
        expect((module as any).setHealth).toHaveBeenCalledWith(
            'error',
            expect.stringContaining('No h264 encoder available'),
        );
    });

    it('allocates a distinct UDP port per rendition and builds the pipeline', () => {
        const { module, assignBusChannel } = makeModule();
        (module as any).config = {
            codec: 'h264',
            framerate: 50,
            gopFrames: 50,
            renditions: [
                { width: 1920, height: 1080, bitrate: 5000 },
                { width: 1280, height: 720, bitrate: 2500 },
            ],
        };
        const desc = module.buildPipeline((module as any).config)!;
        expect(desc).not.toBeNull();
        expect(assignBusChannel).toHaveBeenCalledWith('tc-1', 'out-0');
        expect(assignBusChannel).toHaveBeenCalledWith('tc-1', 'out-1');
        expect(desc.restartOnError).toBe(true);
        expect(desc.pipeline).toContain('tee name=t');
        expect((module as any).setStatusData).toHaveBeenCalledWith(
            'encoder',
            expect.objectContaining({ codec: 'h264', impl: 'software' }),
        );
    });

    it('decodes the probed H.265 input and shows the codec on the input status (#858)', async () => {
        const { module, getModuleBusSource } = makeModule();
        getModuleBusSource.mockImplementation((_id: string, portId?: string) =>
            portId === 'subtitles-in'
                ? undefined
                : ({ port: 5004, socketPath: '/tmp/e.sock', sourceModuleId: 'split-1' } as never),
        );
        (module as any).services.mediaRouter.moduleName = (id: string) => id;
        probeVideoCodec.mockResolvedValueOnce({ codec: 'h265', rawCaps: 'video/x-h265' });
        await (module as any).inputCodec.beforeStart();
        expect(probeVideoCodec).toHaveBeenCalledWith('/tmp/e.sock');
        const desc = module.buildPipeline({
            renditions: [{ width: 1280, height: 720, bitrate: 2500 }],
        })!;
        expect(desc.pipeline).toContain('capsfilter caps="video/x-h265" ! h265parse ! avdec_h265');
        expect((module as any).setStatusData).toHaveBeenCalledWith('input', {
            channel: 5004,
            codec: 'h265',
        });
    });

    it('builds the H.264 chain before any probe, and says the codec is assumed', () => {
        const { module } = makeModule();
        const desc = module.buildPipeline({
            renditions: [{ width: 1280, height: 720, bitrate: 2500 }],
        })!;
        expect(desc.pipeline).toContain('capsfilter caps="video/x-h264" ! h264parse ! avdec_h264');
        expect((module as any).setStatusData).toHaveBeenCalledWith('input', {
            channel: 5004,
            codec: 'h264 (assumed)',
        });
    });

    it('declares no stamper policy: every egress is stamped by identity (WI-P2-3)', () => {
        const { module } = makeModule();
        const desc = module.buildPipeline({
            renditions: [{ width: 1280, height: 720, bitrate: 2500 }],
        })!;
        expect(Object.keys(desc).sort()).toEqual(['pipeline', 'restartOnError', 'runnerHooks']);
    });

    it('demuxes its input on the formula, no stock tsdemux (WI-P3-13)', () => {
        const { module } = makeModule();
        const desc = module.buildPipeline({
            renditions: [{ width: 1280, height: 720, bitrate: 2500 }],
        })!;
        expect(desc.pipeline).toContain(
            'mrtsdemux name=demux media=video ! capsfilter caps="video/x-h264"',
        );
        expect(desc.pipeline).not.toMatch(/\btsdemux\b/);
    });

    it('with Subtitles In wired the video waits in the burn-in pace group, else no watch (WI-P3-13)', () => {
        const { module, getModuleBusSource } = makeModule();
        const config = { renditions: [{ width: 1280, height: 720, bitrate: 2500 }] };
        expect(module.buildPipeline(config)!.pipeline).not.toContain('mralignwatch');
        getModuleBusSource.mockImplementation((_id: string, portId?: string) =>
            portId === 'subtitles-in'
                ? { port: 5600, socketPath: '/tmp/mr-bus-5600-sub.sock' }
                : { port: 5004, socketPath: '/tmp/mr-bus-5004-abc123.sock' },
        );
        const desc = module.buildPipeline(config)!;
        // One watch in the string, on the compressed video; the bridge makes the cue member.
        expect(desc.pipeline.match(/\bmralignwatch\b/g)).toHaveLength(1);
        expect(desc.pipeline).toContain(
            'capsfilter caps="video/x-h264" ! mralignwatch name=aw_burnv aligner=burnin input=video ' +
                'max-size-bytes=40000000 ! h264parse ! ',
        );
        const bridge = desc.runnerHooks!.find((h) => h.module === 'subtitle_bridge')!;
        expect(bridge.config).toEqual({
            overlay: { demux: 'subdemux', overlay: 'subov', aligner: 'burnin' },
        });
    });

    it("the burn-in's watches join their inputs' rows: the video the TS input, the cues Subtitles In", () => {
        const { module, getModuleBusSource } = makeModule();
        getModuleBusSource.mockImplementation((_id: string, portId?: string) =>
            portId === 'subtitles-in'
                ? { port: 5600, socketPath: '/tmp/mr-bus-5600-sub.sock' }
                : { port: 5004, socketPath: '/tmp/mr-bus-5004-abc123.sock' },
        );
        const desc = module.buildPipeline({
            renditions: [{ width: 1280, height: 720, bitrate: 2500 }],
        })!;
        // The tap the string gives each input's bus source: the nearest ahead of its demux.
        const tap = (demux: string) => {
            const els = desc.pipeline.split(' ! ');
            const at = els.findIndex((e) => e.startsWith(`mrtsdemux name=${demux} `));
            const src = els
                .slice(0, at)
                .reverse()
                .find((e) => e.startsWith('mrlateness name=lat_busin_'));
            return src?.split(' ')[1].slice('name='.length);
        };
        const of = (input: string, aligner = 'burnin') =>
            (module as any).alignerInputOf({ name: 'aw', aligner, input });
        expect(tap('demux')).toMatch(/^lat_busin_5004_/);
        expect(of('video')).toEqual({ tap: tap('demux') });
        expect(of('cues')).toEqual({ tap: tap('subdemux') });
        expect(of('video', 'other')).toBeUndefined();
        expect(of('route')).toBeUndefined();
        // The edge gone (its producer stopped): the watch names nothing until it rejoins.
        getModuleBusSource.mockImplementation(() => undefined);
        expect(of('cues')).toBeNull();
    });

    it('pins the python runner only while a subtitle source is wired (python-only hook, ADR-0016 2026-10-09)', () => {
        const { module, getModuleBusSource } = makeModule();
        const config = { renditions: [{ width: 1280, height: 720, bitrate: 2500 }] };
        expect(module.buildPipeline(config)!.runner).toBeUndefined();
        getModuleBusSource.mockImplementation((_id: string, portId?: string) =>
            portId === 'subtitles-in'
                ? { port: 5600, socketPath: '/tmp/mr-bus-5600-sub.sock' }
                : { port: 5004, socketPath: '/tmp/mr-bus-5004-abc123.sock' },
        );
        expect(module.buildPipeline(config)!.runner).toBe('python');
    });

    it('exposes per-rendition target bitrates in the encoder stats', () => {
        const { module } = makeModule();
        module.buildPipeline({
            renditions: [
                { width: 1280, height: 720, bitrate: 2500 },
                { width: 640, height: 360, bitrate: 800 },
            ],
        });
        expect((module as any).setStatusData).toHaveBeenCalledWith(
            'encoder',
            expect.objectContaining({ renditions: '1280x720@2500k, 640x360@800k' }),
        );
    });

    it('applies a per-rendition override on top of the global default', () => {
        TranscoderModule.setAvailableImpls({ h264: ['software'], h265: ['software'], av1: [] });
        const { module } = makeModule();
        // Global codec is h264; only the second rendition overrides to h265.
        const desc = module.buildPipeline({
            codec: 'h264',
            speedPreset: 'ultrafast',
            renditions: [
                { width: 1920, height: 1080, bitrate: 5000, speedPreset: 'medium' },
                { width: 854, height: 480, bitrate: 1200, codec: 'h265' },
            ],
        })!;
        expect(desc.pipeline).toContain('x264enc'); // rendition 0 inherits global codec
        expect(desc.pipeline).toContain('speed-preset=medium'); // rendition 0 override
        expect(desc.pipeline).toContain('x265enc'); // rendition 1 codec override
    });

    it('flags overridden knobs in the encoder status summary', () => {
        const { module } = makeModule();
        module.buildPipeline({
            codec: 'h264',
            renditions: [
                { width: 1920, height: 1080, bitrate: 5000 },
                { width: 854, height: 480, bitrate: 1200, codec: 'h265', speedPreset: 'medium' },
            ],
        });
        expect((module as any).setStatusData).toHaveBeenCalledWith(
            'encoder',
            expect.objectContaining({
                renditions: '1920x1080@5000k, 854x480@1200k [h265, medium]',
            }),
        );
    });

    it('reports the shared codec/impl in the headline, else "mixed"', () => {
        const { module } = makeModule();
        // Uniform: both renditions inherit h264/software.
        module.buildPipeline({
            codec: 'h264',
            renditions: [
                { width: 1920, height: 1080, bitrate: 5000 },
                { width: 854, height: 480, bitrate: 1200 },
            ],
        });
        expect((module as any).setStatusData).toHaveBeenCalledWith(
            'encoder',
            expect.objectContaining({ codec: 'h264', impl: 'software' }),
        );
        // One rendition overrides the codec → headline collapses to 'mixed'.
        module.buildPipeline({
            codec: 'h264',
            renditions: [
                { width: 1920, height: 1080, bitrate: 5000 },
                { width: 854, height: 480, bitrate: 1200, codec: 'h265' },
            ],
        });
        expect((module as any).setStatusData).toHaveBeenCalledWith(
            'encoder',
            expect.objectContaining({ codec: 'mixed', impl: 'software' }),
        );
    });

    it('never names the unused global codec when every rendition overrides', () => {
        // Global codec av1 has NO encoder, but both renditions override to h264.
        TranscoderModule.setAvailableImpls({ h264: ['software'], h265: ['software'], av1: [] });
        const { module } = makeModule();
        const desc = module.buildPipeline({
            codec: 'av1',
            renditions: [
                { width: 1920, height: 1080, bitrate: 5000, codec: 'h264' },
                { width: 854, height: 480, bitrate: 1200, codec: 'h264' },
            ],
        });
        expect(desc).not.toBeNull();
        expect((module as any).setStatusData).toHaveBeenCalledWith(
            'encoder',
            expect.objectContaining({ codec: 'h264', impl: 'software' }),
        );
    });

    it('errors naming the rendition when its overridden codec has no encoder', () => {
        // av1 has no impl available; a rendition overriding to av1 must fail clearly.
        TranscoderModule.setAvailableImpls({ h264: ['software'], h265: ['software'], av1: [] });
        const { module } = makeModule();
        expect(
            module.buildPipeline({
                codec: 'h264',
                renditions: [
                    { name: 'HiQ', width: 1920, height: 1080, bitrate: 5000, codec: 'av1' },
                ],
            }),
        ).toBeNull();
        expect((module as any).setHealth).toHaveBeenCalledWith(
            'error',
            expect.stringContaining('No av1 encoder available for rendition "HiQ"'),
        );
    });
});

describe('deinterlacer (#817)', () => {
    const arch = Object.getOwnPropertyDescriptor(process, 'arch')!;
    const setArch = (value: string) => Object.defineProperty(process, 'arch', { ...arch, value });
    afterEach(() => Object.defineProperty(process, 'arch', arch));

    const build = (config: Record<string, unknown> = {}) =>
        makeModule().module.buildPipeline({
            renditions: [{ width: 1280, height: 720, bitrate: 2500 }],
            ...config,
        })!;

    it.each([
        ['x64', 'yadif'],
        ['arm64', 'greedyl'],
        ['arm', 'greedyl'],
        ['riscv64', 'greedyl'],
    ])('on %s deinterlaces with method=%s', (value, method) => {
        setArch(value);
        expect(build().pipeline).toContain(
            `! deinterlace name=deint mode=auto method=${method} ! `,
        );
    });

    it('reads process.arch at build time, not at import', () => {
        const { module } = makeModule();
        const config = { renditions: [{ width: 1280, height: 720, bitrate: 2500 }] };
        setArch('x64');
        expect(module.buildPipeline(config)!.pipeline).toContain('method=yadif');
        setArch('arm64');
        expect(module.buildPipeline(config)!.pipeline).toContain('method=greedyl');
    });

    it('force keeps mode=interlaced with the same method', () => {
        setArch('x64');
        expect(build({ deinterlace: 'force' }).pipeline).toContain(
            'deinterlace name=deint mode=interlaced method=yadif ! ',
        );
    });

    it('declares the deinterlace_guard runner hook on the deinterlacer', () => {
        const guard = { module: 'deinterlace_guard', config: { element: 'deint' } };
        expect(build().runnerHooks).toEqual([guard]);
        expect(build({ deinterlace: 'force' }).runnerHooks).toEqual([guard]);
    });

    it('off: no deinterlacer, so no guard', () => {
        const desc = build({ deinterlace: 'off' });
        expect(desc.pipeline).not.toContain('deinterlace');
        expect(desc.runnerHooks).toBeUndefined();
    });
});

describe('burn-in plan (WI-P3-13)', () => {
    const arch = Object.getOwnPropertyDescriptor(process, 'arch')!;
    afterEach(() => Object.defineProperty(process, 'arch', arch));

    it('tests/burnin-plan.json is the description protocol burnin-formula replays (`vitest -u` rewrites it)', async () => {
        // `@SOCK@` stands for the protocol case's socket directory; one small rendition at the
        // fixture's 25 fps, on the box's deinterlacer (arm64: greedyl) and no hardware scaler.
        Object.defineProperty(process, 'arch', { ...arch, value: 'arm64' });
        TranscoderModule.setHwScalers({ va: false, v4l2: false });
        const { module, getModuleBusSource } = makeModule();
        getModuleBusSource.mockImplementation((_id: string, portId?: string) =>
            portId === 'subtitles-in'
                ? { port: 40601, socketPath: '@SOCK@/subs.sock' }
                : { port: 40600, socketPath: '@SOCK@/video.sock' },
        );
        const { pipeline, runnerHooks, runner } = module.buildPipeline({
            framerate: 25,
            gopFrames: 25,
            renditions: [{ name: '180p', width: 320, height: 180, bitrate: 300 }],
        })!;
        await expect(
            `${JSON.stringify({ pipeline, runnerHooks, runner }, null, 2)}\n`,
        ).toMatchFileSnapshot('../tests/burnin-plan.json');
    });
});

describe('frame-rate conform plan (B-186, B-188)', () => {
    const arch = Object.getOwnPropertyDescriptor(process, 'arch')!;
    afterEach(() => {
        Object.defineProperty(process, 'arch', arch);
        TranscoderModule.setHwScalers({ va: false, v4l2: false });
    });

    it('tests/videorate-plan.json is the description videorate_conform_test.py and protocol case TR run (`vitest -u` rewrites it)', async () => {
        // `@SOCK@` stands for the protocol case's socket directory; one small rendition at 25,
        // 30 and 50 fps, on the box's deinterlacer (arm64: greedyl) and no hardware scaler.
        Object.defineProperty(process, 'arch', { ...arch, value: 'arm64' });
        TranscoderModule.setHwScalers({ va: false, v4l2: false });
        const plan = (framerate: number) => {
            const { module } = makeModule({
                upstream: { port: 40600, socketPath: '@SOCK@/video.sock' },
            });
            const { pipeline, runnerHooks } = module.buildPipeline({
                framerate,
                gopFrames: framerate,
                renditions: [{ name: '180p', width: 320, height: 180, bitrate: 300 }],
            })!;
            return { pipeline, runnerHooks };
        };
        await expect(
            `${JSON.stringify({ rendition25: plan(25), rendition30: plan(30), rendition50: plan(50) }, null, 2)}\n`,
        ).toMatchFileSnapshot('../tests/videorate-plan.json');
    });
});

describe('TranscoderModule throughput (multi-counter ThroughputPoller)', () => {
    afterEach(() => vi.useRealTimers());

    function setup() {
        vi.useFakeTimers();
        vi.setSystemTime(new Date(10_000));
        const module = makeModule().module as any;
        module.running = true;
        module.sinkNames = ['busout_41000', 'busout_41001'];
        module.renditions = [
            { width: 1280, height: 720, bitrate: 2500 },
            { width: 640, height: 360, bitrate: 800 },
        ];
        return module;
    }

    /** Baseline at t=10s, one tick at t=12s — deterministic 2.0s elapsed.
     *  The tick is awaited directly (not via the interval) so the assertion
     *  can't race the poller's async publish chain. */
    async function runOneTick(module: any) {
        module.throughput.start();
        vi.setSystemTime(new Date(12_000));
        await (module.throughput as any).tick();
        module.throughput.stop();
    }

    it('publishes a PER-RENDITION live bitrate section, not a single sum', async () => {
        const module = setup();
        // Over the first 2s tick: 625 kB → 2.5 Mbps; 200 kB → 0.8 Mbps.
        module.readBusSinkBytes = vi.fn(async (name: string) =>
            name === 'busout_41000' ? 625_000 : 200_000,
        );
        await runOneTick(module);

        expect(module.dynamicStatusSections).toEqual([
            {
                id: 'throughput',
                label: 'Live Throughput',
                fields: [
                    { key: 'r0', label: '1280x720 @ 2500k', unit: 'Mbps' },
                    { key: 'r1', label: '640x360 @ 800k', unit: 'Mbps' },
                    { key: 'total', label: 'Total', unit: 'Mbps' },
                    { key: 'totalBytes', label: 'Total Bytes' },
                ],
            },
        ]);
        expect(module.setStatusData).toHaveBeenCalledWith(
            'throughput',
            expect.objectContaining({ r0: 2.5, r1: 0.8, total: 3.3 }),
        );
        // Face badge stays the aggregate headline.
        expect(module.setBadge).toHaveBeenCalledWith('bitrate', bitrateBadge(3300));
        expect(bitrateBadge(3300)).toEqual({
            icon: 'activity',
            text: '3.3 Mbps',
            color: '#10b981',
        });
    });

    it('skips the tick when a sink counter is unavailable (idle / not playing)', async () => {
        const module = setup();
        module.readBusSinkBytes = vi.fn(async (name: string) =>
            name === 'busout_41000' ? 625_000 : undefined,
        );
        await runOneTick(module);
        expect(module.setStatusData).not.toHaveBeenCalledWith('throughput', expect.anything());
        expect(module.setBadge).not.toHaveBeenCalled();
    });
});

describe('input-codec self-heal, wired through onStart / onStop (#858)', () => {
    const NOT_LINKED = {
        message: 'Internal data stream error.',
        debug: 'gstbasesrc.c(3187): gst_base_src_loop (): streaming stopped, reason not-linked (-1)',
    };
    const RENDITIONS = { renditions: [{ width: 1280, height: 720, bitrate: 2500 }] };
    const base = Object.getPrototypeOf(TranscoderModule.prototype);
    const spies: { mockRestore(): void }[] = [];
    afterEach(() => spies.splice(0).forEach((s) => s.mockRestore()));

    const flush = async (): Promise<void> => {
        for (let i = 0; i < 20; i++) await Promise.resolve();
    };

    /** The real module over a stubbed base: each start builds and gets a fresh pipeline. */
    function wired(answers: (string | Promise<unknown>)[]) {
        probeVideoCodec.mockReset();
        for (const a of answers)
            probeVideoCodec.mockReturnValueOnce(
                typeof a === 'string' ? Promise.resolve({ codec: a, rawCaps: '' }) : a,
            );
        const { module, getModuleBusSource } = makeModule();
        getModuleBusSource.mockImplementation((_id: string, portId?: string) =>
            portId === 'subtitles-in'
                ? undefined
                : ({ port: 5004, socketPath: '/tmp/e.sock', sourceModuleId: 'split-1' } as never),
        );
        const m = module as any;
        m.services.mediaRouter.moduleName = (id: string) => id;
        m.config = RENDITIONS;
        m.throughput = { start: vi.fn(), stop: vi.fn() };
        const pipelines: string[] = [];
        let child: EventEmitter | null = null;
        const baseStart = vi.spyOn(base, 'onStart').mockImplementation(async function (this: any) {
            pipelines.push(this.buildPipeline(this.config).pipeline);
            child = new EventEmitter();
            // The base class's own handler is first, with the generic text.
            child.on('error', (d: { message: string }) => this.setHealth('error', d.message));
            this.childProcess = child;
        });
        const baseStop = vi.spyOn(base, 'onStop').mockImplementation(async function (this: any) {
            this.childProcess = null;
        });
        spies.push(baseStart, baseStop);
        return {
            module,
            m,
            pipelines,
            baseStart,
            baseStop,
            error: () => child?.emit('error', NOT_LINKED),
        };
    }

    it('restarts the H.264 fallback onto H.265 on its not-linked error', async () => {
        const w = wired(['unknown', 'h265']);
        await w.module.onStart();
        expect(w.pipelines[0]).toContain('h264parse ! avdec_h264');
        expect(w.m.throughput.start).toHaveBeenCalledTimes(1);

        w.error();
        await flush();
        expect(w.baseStop).toHaveBeenCalledTimes(1);
        expect(w.baseStart).toHaveBeenCalledTimes(2);
        expect(w.pipelines[1]).toContain('h265parse ! avdec_h265');
        expect(probeVideoCodec).toHaveBeenCalledTimes(2); // the restart reused the answer
        const inputStatus = w.m.setStatusData.mock.calls.filter((c: unknown[]) => c[0] === 'input');
        expect(inputStatus.at(-1)).toEqual(['input', { channel: 5004, codec: 'h265' }]);
    });

    it('an engine stop during the re-probe leaves the module stopped', async () => {
        let answer!: (r: unknown) => void;
        const w = wired(['h264', new Promise((r) => (answer = r))]);
        await w.module.onStart();
        w.error();
        await w.module.onStop(); // the operator disables it
        answer({ codec: 'h265', rawCaps: '' });
        await flush();
        expect(w.baseStart).toHaveBeenCalledTimes(1);
        expect(w.baseStop).toHaveBeenCalledTimes(1);
    });

    it("an engine stop during the restart's teardown is not undone", async () => {
        const w = wired(['h264', 'h265']);
        let teardown!: () => void;
        w.baseStop.mockImplementationOnce(() => new Promise<void>((r) => (teardown = r)));
        await w.module.onStart();
        w.error();
        await flush();
        expect(w.baseStop).toHaveBeenCalledTimes(1); // our own stop, still tearing down
        await w.module.onStop(); // the engine's, landing meanwhile
        teardown();
        await flush();
        expect(w.baseStart).toHaveBeenCalledTimes(1);
    });

    it("names an undecodable codec over the base class's generic error, without restarting", async () => {
        const w = wired(['h264', 'mpeg2']);
        await w.module.onStart();
        const diagnosis = [
            'error',
            'Input video is MPEG-2 — the Transcoder decodes H.264 and H.265',
        ];
        w.error();
        await flush();
        expect(w.m.setHealth.mock.calls.at(-1)).toEqual(diagnosis);
        w.error(); // the runner's replay: the base sets the generic text, the watch sets it back
        expect(w.m.setHealth.mock.calls.at(-1)).toEqual(diagnosis);
        expect(w.baseStop).not.toHaveBeenCalled();
    });

    it('a stop that lands during the start leaves no poller or watch armed', async () => {
        const w = wired(['h264', 'h265']);
        w.baseStart.mockImplementationOnce(async function (this: any) {
            this.childProcess = new EventEmitter();
            await w.module.onStop();
        });
        await w.module.onStart();
        expect(w.m.throughput.start).not.toHaveBeenCalled();
        w.m.childProcess?.emit('error', NOT_LINKED);
        await flush();
        expect(probeVideoCodec).toHaveBeenCalledTimes(1);
    });
});
