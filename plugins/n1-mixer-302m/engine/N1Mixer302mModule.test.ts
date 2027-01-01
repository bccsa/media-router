import { describe, it, expect, vi, beforeEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { liveMixInputBranch } from '@media-router/plugin-audio-302m-core';
import { N1Mixer302mModule } from './N1Mixer302mModule.js';

interface FakeSource {
    port: number;
    connectionId: string;
    sourceModuleId: string;
    sourcePortId: string;
    sinkPortId: string;
    streamType: string;
    socketPath: string;
}

function mkSource(sinkPortId: string, n = 0): FakeSource {
    return {
        port: 40100 + n,
        connectionId: `c-${sinkPortId}-${n}`,
        sourceModuleId: `src-${n}`,
        sourcePortId: 'out-0',
        sinkPortId,
        streamType: 'audio/302m',
        socketPath: `/tmp/mr-bus-${40100 + n}-x.sock`,
    };
}

function makeModule(sources: FakeSource[] = []) {
    const module = new N1Mixer302mModule() as any;
    let nextPort = 40200;
    const assignBusChannel = vi.fn(() => ({ port: nextPort++ }));
    module.services = {
        instanceId: 'n1m-1',
        mediaRouter: {
            getModuleBusSources: vi.fn(() => sources),
            assignBusChannel,
        },
    };
    module.config = {};
    const setHealth = vi.fn();
    module.setHealth = setHealth;
    module.setStatusData = vi.fn();
    return { module, setHealth, assignBusChannel };
}

beforeEach(() => {
    vi.clearAllMocks();
    N1Mixer302mModule.setS302mSupported(true);
});

describe('N1Mixer302mModule.latePlayWatch (#919)', () => {
    it("names a fan-in's watch, which alone plays late: the matrix behind it gets sound on time", () => {
        const { module } = makeModule([
            mkSource('in-0', 0),
            Object.assign(mkSource('in-1', 1), { playsLate: true }),
        ]);
        const desc = module.buildPipeline({ pairCount: 3, channels: 2 })!;
        const fanIns = desc.liveInputs.map((l: any) => l.description as string);
        const name = module.latePlayWatch('in-1', 'c-in-1-1');
        expect(name).toMatch(/^inmix1_aw_[0-9a-f]{6}$/);
        expect(fanIns.filter((t: string) => t.includes('plays-late'))).toEqual([
            expect.stringMatching(new RegExp(`name=${name} .* plays-late=true$`)),
        ]);
        expect(desc.pipeline).not.toContain('plays-late');
        expect(module.latePlayWatch('out-1', 'c-in-1-1')).toBeUndefined();
    });
});

describe('N1Mixer302mModule.getLiveInputBranch (#787)', () => {
    it('a wired source on in-<i> gets a branch into that input fan-in', () => {
        const { module } = makeModule([mkSource('in-1', 0), mkSource('in-1', 1)]);
        module.config = { pairCount: 3, channels: 2 };
        module.buildPipeline(module.config); // the start's build: in-1 has its fan-in
        const b = module.getLiveInputBranch('in-1', 'c-in-1-1');
        expect(b).toMatchObject({ element: 'inmix1' });
        expect(b.name).toMatch(/^inmix1_in_[0-9a-f]{6}$/);
        expect(b.description).toContain('unixfdsrc socket-path=/tmp/mr-bus-40101-x.sock');
        // The helper's live branch: mrtsdemux, then the watchdog into inmix1's pace group.
        expect(b).toEqual(liveMixInputBranch('inmix1', mkSource('in-1', 1), { channels: 2 }));
        expect(b.description).toMatch(/ ! mralignwatch name=inmix1_aw_[0-9a-f]{6} aligner=inmix1 /);
        // The same bin name the start's live inputs give that source (B-197).
        expect(module.buildPipeline(module.config)!.liveInputs.map((l: any) => l.name)).toContain(
            b.name,
        );
    });

    it('the branch converts to the configured mix width', () => {
        const { module } = makeModule([mkSource('in-1', 0), mkSource('in-1', 1)]);
        module.config = { pairCount: 3, channels: 8 };
        module.buildPipeline(module.config);
        const b = module.getLiveInputBranch('in-1', 'c-in-1-1');
        expect(b).toEqual(liveMixInputBranch('inmix1', mkSource('in-1', 1), { channels: 8 }));
        expect(b.description).toContain(' ! audio/x-raw,rate=48000,channels=8 ! mralignwatch ');
        expect(module.buildPipeline(module.config)!.liveInputs).toContainEqual(b);
    });

    it('a source already gone (remove) still names its branch, without a description', () => {
        const { module } = makeModule([mkSource('in-0', 0)]);
        module.config = { pairCount: 2 };
        module.buildPipeline(module.config);
        expect(module.getLiveInputBranch('in-0', 'c-gone')).toEqual({
            element: 'inmix0',
            name: expect.stringMatching(/^inmix0_in_/),
        });
    });

    it('no branch for an input without a fan-in in the running pipeline: the engine restarts the mixer into one (B-196, MR-027)', () => {
        // .103: N1 In 2 wired to in-1 while the mixer ran in-0 alone; the add was refused and
        // the mixer never rebuilt, so out-0 (fed by in-1, in-2) never came.
        const sources = [mkSource('in-0', 0)];
        const { module } = makeModule(sources);
        module.config = { pairCount: 3 };
        module.buildPipeline(module.config);
        expect(module.getLiveInputBranch('in-0', 'c-in-0-0')).toMatchObject({ element: 'inmix0' });
        sources.push(mkSource('in-1', 1));
        expect(module.getLiveInputBranch('in-1', 'c-in-1-1')).toBeNull();

        // A refresh (a runner is up) leaves them as launched; the next start's build takes in-1.
        module.childProcess = {};
        module.buildPipeline(module.config);
        expect(module.getLiveInputBranch('in-1', 'c-in-1-1')).toBeNull();
        module.childProcess = null;
        module.buildPipeline(module.config);
        expect(module.getLiveInputBranch('in-1', 'c-in-1-1')).toMatchObject({ element: 'inmix1' });

        // A start with no source left launches nothing: no branch anywhere.
        sources.length = 0;
        module.buildPipeline(module.config);
        expect(module.getLiveInputBranch('in-0', 'c-in-0-0')).toBeNull();
    });

    it('declines ports that are not inputs or lie past pairCount', () => {
        const { module } = makeModule([mkSource('in-0', 0)]);
        module.config = { pairCount: 2 };
        expect(module.getLiveInputBranch('out-0', 'c-in-0-0')).toBeNull();
        expect(module.getLiveInputBranch('in-5', 'c-in-0-0')).toBeNull();
    });

    it('opts the pipeline out of the EOS drain (#787)', () => {
        const { module } = makeModule([mkSource('in-0', 0)]);
        module.config = { pairCount: 2 };
        expect(module.buildPipeline(module.config)!.eosDrain).toBe(false);
    });
});

describe('N1Mixer302mModule.getDynamicPorts', () => {
    it('resolves from the PASSED config (pre-start, this.config still empty)', () => {
        const { module } = makeModule();
        expect(module.getDynamicPorts({ pairCount: 3 })).toHaveLength(6);
        expect(module.getDynamicPorts({})).toHaveLength(8); // default 4 pairs
    });
});

describe('N1Mixer302mModule.getBusStreamChannels', () => {
    it('declares the 302M wire width of every output, never of an input', () => {
        const { module } = makeModule();
        expect(module.getBusStreamChannels('out-0')).toBe(2);
        expect(module.getBusStreamChannels('in-0')).toBeUndefined();
        module.config = { channels: 8 };
        expect(module.getBusStreamChannels('out-3')).toBe(8);
        // A mono mix leaves as dual-mono stereo — the wire is never 1 wide.
        module.config = { channels: 1 };
        expect(module.getBusStreamChannels('out-0')).toBe(2);
    });
});

describe('N1Mixer302mModule.buildPipeline', () => {
    it('errors on runtimes without 302M support', () => {
        N1Mixer302mModule.setS302mSupported(false);
        const { module, setHealth } = makeModule([mkSource('in-0')]);
        expect(module.buildPipeline({})).toBeNull();
        expect(setHealth).toHaveBeenCalledWith('error', expect.stringContaining('GStreamer'));
    });

    it('returns null + warning with no 302M sources', () => {
        const { module, setHealth } = makeModule();
        expect(module.buildPipeline({})).toBeNull();
        expect(setHealth).toHaveBeenCalledWith('warning', expect.stringContaining('No 302M'));
    });

    it('ignores stale out-of-range and foreign sink ports', () => {
        const { module, setHealth } = makeModule([mkSource('in-9'), mkSource('audio-in', 1)]);
        expect(module.buildPipeline({ pairCount: 4 })).toBeNull();
        expect(setHealth).toHaveBeenCalledWith('warning', expect.stringContaining('No 302M'));
    });

    it('allocates bus ports only for outputs with a contributing input', () => {
        const { module, assignBusChannel } = makeModule([mkSource('in-0')]);
        const desc = module.buildPipeline({ pairCount: 2 });
        expect(desc).not.toBeNull();
        expect(assignBusChannel).toHaveBeenCalledTimes(1);
        expect(assignBusChannel).toHaveBeenCalledWith('n1m-1', 'out-1');
        expect(desc!.pipeline).not.toContain('omix0');
        expect(desc!.pipeline).toContain(
            'in0t. ! mralignwatch name=omix1_aw0 aligner=omix1 input=in0 silence-floor=500000000' +
                ' ! omix1.',
        );
    });

    it('errors when the UDP port pool is exhausted', () => {
        const { module, setHealth } = makeModule([mkSource('in-0'), mkSource('in-1', 1)]);
        module.services.mediaRouter.assignBusChannel = vi.fn(() => null);
        expect(module.buildPipeline({ pairCount: 2 })).toBeNull();
        expect(setHealth).toHaveBeenCalledWith('error', expect.stringContaining('port pool'));
    });

    it('builds the mix-minus pipeline and reports routing status', () => {
        const { module, setHealth } = makeModule([mkSource('in-0'), mkSource('in-1', 1)]);
        const desc = module.buildPipeline({ pairCount: 2 });
        expect(desc).not.toBeNull();
        // One source per input still builds the input fan-in (live inputs, #787).
        expect(desc!.pipeline).toContain('audiomixer name=inmix0 latency=0');
        expect(desc!.pipeline).toContain('capsfilter name=inmix0_out ');
        // Its sources are live inputs, started with those that run (B-197).
        expect(desc!.pipeline).not.toContain('unixfdsrc');
        expect(desc!.liveInputs.map((b: any) => b.element)).toEqual(['inmix0', 'inmix1']);
        expect(desc!.liveInputs[1].description).toContain('mralignwatch name=inmix1_aw_');
        expect(desc!.pipeline).toContain(
            'audiomixer name=omix0 latency=0 start-time-selection=first',
        );
        expect(desc!.pipeline).toContain(
            'audiomixer name=omix1 latency=0 start-time-selection=first',
        );
        expect(desc!.pipeline).not.toContain('force-live');
        expect(desc!.pipeline).not.toMatch(/\bidentity\b/);
        expect(desc!.pipeline).toContain('avenc_s302m strict=experimental');
        expect(desc!.pipeline).toContain('tee name=busout_40200 allow-not-linked=true');
        expect(desc!.pipeline).toContain('tee name=busout_40201 allow-not-linked=true');
        expect(desc!.restartOnError).toBe(true);
        expect(module.setStatusData).toHaveBeenCalledWith('routing', {
            pairCount: 2,
            channels: 2,
            connectedInputs: 2,
            activeOutputs: 2,
        });
        expect(setHealth).toHaveBeenCalledWith('ok');
    });

    it('builds the whole matrix at the configured channel width', () => {
        const { module } = makeModule([mkSource('in-0'), mkSource('in-1', 1)]);
        const desc = module.buildPipeline({ pairCount: 2, channels: 6 });
        expect(desc!.pipeline).toContain(
            'capsfilter name=inmix0_out caps="audio/x-raw,rate=48000,channels=6"',
        );
        expect(desc!.pipeline).toContain(
            'capsfilter name=omix0_out caps="audio/x-raw,rate=48000,channels=6" ! audioconvert mix-matrix=',
        );
        expect(desc!.pipeline).toContain('audio/x-raw,channels=6,channel-mask=(bitmask)0x3f');
        expect(desc!.pipeline).toContain('rate=48000,channels=6 ! avenc_s302m');
        expect(module.setStatusData).toHaveBeenCalledWith(
            'routing',
            expect.objectContaining({ channels: 6 }),
        );
    });

    it('has no mix budget setting: every mixer waits for data or a gap (WI-P2-9)', () => {
        const manifest = JSON.parse(readFileSync(join(__dirname, '..', 'package.json'), 'utf8'));
        expect(Object.keys(manifest.mediaRouter.configSchema.properties)).toEqual([
            'pairCount',
            'channels',
            'pcmBitDepth',
        ]);
        const { module } = makeModule([mkSource('in-0'), mkSource('in-1', 1)]);
        const p = module.buildPipeline({ pairCount: 2 })!.pipeline;
        expect(p.match(/audiomixer name=\w+ latency=0 start-time-selection=first /g)).toHaveLength(
            4,
        );
        expect(p).not.toMatch(/audiomixer [^!]*latency=[1-9]/);
    });
});

describe('N1Mixer302mModule timing rows (B-70)', () => {
    it("a matrix link's watch is internal; a fan-in's watch is the engine's rule", () => {
        const of = (aligner: string, input: string) =>
            (new N1Mixer302mModule() as any).alignerInputOf({ name: 'x', aligner, input });
        expect(of('omix0', 'in1')).toBeNull();
        expect(of('omix12', 'in3')).toBeNull();
        expect(of('inmix1', 'enc-a:out:in-1')).toBeUndefined();
    });
});
