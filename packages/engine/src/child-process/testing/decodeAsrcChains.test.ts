import { describe, expect, it, vi } from 'vitest';
import { Aes67OutputModule } from '../../../../../plugins/aes67-output/engine/Aes67OutputModule.js';
import { AudioDecoderModule } from '../../../../../plugins/audio-decoder/engine/AudioDecoderModule.js';
import { AudioOutput302mModule } from '../../../../../plugins/audio-output-302m/engine/AudioOutput302mModule.js';
import { AudioProcessingModule } from '../../../../../plugins/audio-processing/engine/AudioProcessingModule.js';
import { stages } from '../../../../../plugins/audio-processing/engine/chainStages.fixture.js';
import { AudioTranscoderModule } from '../../../../../plugins/audio-transcoder/engine/AudioTranscoderModule.js';
import { AsrcWatches } from '../../plugins/asrcWatches.js';
import { launchWith } from '../busSocketGate.js';
import type { RunnerStartOptions } from '../PythonProcess.js';

/**
 * The strings gst_decode_asrc_chain_test.py runs (WI-P3-9/-15, -10, -12, #876), made by the real modules
 * into `fixtures/decode-asrc/pipelines.json` (`vitest -u`); `@SOCK@` is the harness's socket dir.
 * Modules are handled as plain objects, as in alignerConformance.test.ts.
 */

const SOCK = '@SOCK@';
const FIXTURE = '../../../../../plugins/mpegts-core/tests/fixtures/decode-asrc/pipelines.json';

function source(name: string, port: number) {
    return {
        port,
        connectionId: `conn-${name}`,
        sourceModuleId: `mod-${name}`,
        sourcePortId: 'out',
        sinkPortId: 'audio-in',
        streamType: 'audio/302m',
        socketPath: `${SOCK}/${name}.sock`,
    };
}

type Built = { pipeline: string } | null;

/** aes67-output on one 302M edge, free-running RTP timestamps (no epoch claimed). */
function aes67(): string {
    const m = new Aes67OutputModule() as unknown as Record<string, unknown>;
    m.services = {
        instanceId: 'aes67',
        mediaRouter: { getModuleBusSource: () => source('in0', 40400) },
    };
    m.setHealth = vi.fn();
    const built = (m.buildPipeline as (c: unknown) => Built)({ address: '239.69.0.1', port: 5004 });
    expect(built).not.toBeNull();
    return built!.pipeline;
}

/** audio-output-302m with `n` sources (no playout offset since B-167): the single-source arm or
 *  the mixer arm, its live inputs (B-192) linked in as the runner host launches it with every one there. */
function audioOutput302m(n: number): string {
    const m = new AudioOutput302mModule() as unknown as Record<string, unknown>;
    const sources = Array.from({ length: n }, (_, i) => source(`in${i}`, 40410 + i));
    m.services = {
        instanceId: `aout${n}`,
        mediaRouter: { getModuleBusSources: () => sources },
    };
    m.setHealth = vi.fn();
    m.setStatusData = vi.fn();
    const built = (m.buildPipeline as (c: unknown) => Built)({ device: 'alsa_output.test' });
    expect(built).not.toBeNull();
    const opts = built as unknown as RunnerStartOptions;
    return opts.liveInputs?.length ? launchWith(opts, opts.liveInputs).pipeline : opts.pipeline;
}

/** audio-decoder on one edge (no playout offset since B-168), its decoder branch picked by the
 *  probed `codec`. */
function audioDecoder(codec: string): string {
    const m = new AudioDecoderModule() as unknown as Record<string, unknown>;
    m.services = {
        instanceId: 'adec',
        mediaRouter: { getModuleBusSource: () => source('in0', 40420) },
    };
    m.probeResult = { codec, rawCaps: '' };
    m.setHealth = vi.fn();
    const built = (m.buildPipeline as (c: unknown) => Built)({});
    expect(built).not.toBeNull();
    return built!.pipeline;
}

/** The decoder branches by the codec the probe reports ('unknown': decodebin). */
const DECODER_CODECS = ['opus', 'aac', 'mp2', 'ac3', 'unknown'] as const;

/** audio-transcoder on one edge with an Opus, an AAC and a 302M rendition, its decoder branch
 *  picked by the probed `codec`. */
function audioTranscoder(codec: string): string {
    AudioTranscoderModule.setS302mSupported(true);
    const m = new AudioTranscoderModule() as unknown as Record<string, unknown>;
    let port = 40430;
    m.services = {
        instanceId: 'atx',
        mediaRouter: {
            getModuleBusSources: () => [{ ...source('in0', 40425), sinkPortId: 'mpegts-in' }],
            assignBusChannel: () => ({ port: port++ }),
        },
    };
    m.probeResult = { codec, rawCaps: '' };
    m.setHealth = vi.fn();
    m.setStatusData = vi.fn();
    const built = (m.buildPipeline as (c: unknown) => Built)({
        renditions: [{ codec: 'opus' }, { codec: 'aac' }, { codec: 'pcm' }],
    });
    expect(built).not.toBeNull();
    return built!.pipeline;
}

const TRANSCODER_CODECS = ['opus', 'aac', 'mp2', 'ac3', 's302m', 'unknown'] as const;

/** audio-processing on one programme edge, every stage off: the direct branch into its encoder. */
function audioProcessing(): string {
    AudioProcessingModule.setS302mSupported(true);
    const m = new AudioProcessingModule() as unknown as Record<string, unknown>;
    m.services = {
        instanceId: 'aproc',
        mediaRouter: {
            getModuleBusSources: () => [{ ...source('in0', 40440), sinkPortId: 'program-in' }],
            assignBusChannel: () => ({ port: 40445 }),
        },
    };
    m.stages = stages();
    m.setHealth = vi.fn();
    m.setStatusData = vi.fn();
    const built = (m.buildPipeline as (c: unknown) => Built)({});
    expect(built).not.toBeNull();
    return built!.pipeline;
}

describe('the decode ASRC chains', () => {
    it('fixtures/decode-asrc/pipelines.json is what the modules make (`vitest -u` rewrites it)', async () => {
        const out: Record<string, string> = {
            aes67: aes67(),
            aout1: audioOutput302m(1),
            aout2: audioOutput302m(2),
        };
        for (const codec of DECODER_CODECS) out[`adec_${codec}`] = audioDecoder(codec);
        for (const codec of TRANSCODER_CODECS) out[`atx_${codec}`] = audioTranscoder(codec);
        out.aproc = audioProcessing();
        await expect(`${JSON.stringify(out, null, 2)}\n`).toMatchFileSnapshot(FIXTURE);
    });

    it("the audio decoder's ASRC shows a clock correction and a device clock (WI-P3-6's reader)", () => {
        // Both terms are read off the string: `bypass-below-ppm` above 0, `device-sink` set.
        const w = new AsrcWatches();
        w.configure(audioDecoder('aac'));
        const stats = (mode: string, sourcePpb: number) => ({
            state: 'locked',
            relocks: 0,
            'in-frames': 96_000,
            mode,
            'source-ppb': sourcePpb,
            'device-ppb': -12_100,
        });
        w.take('mrasrc-stats', 'asrc', stats('device', 0), 0);
        // With the device term's counts (WI-P4-12).
        const device = { deviceRelocks: 0, deviceStalls: 0, stalled: false };
        expect(w.list()).toMatchObject([
            { name: 'asrc', correction: {}, devicePpm: -12.1, ...device },
        ]);
        w.take('mrasrc-stats', 'asrc', stats('decode+device', 40_000), 2000);
        expect(w.list()).toMatchObject([
            { name: 'asrc', correction: { sourcePpm: 40 }, devicePpm: -12.1, ...device },
        ]);
    });

    it("the audio transcoder's ASRC shows a clock correction and no device clock", () => {
        const w = new AsrcWatches();
        w.configure(audioTranscoder('aac'));
        const stats = (mode: string, sourcePpb: number) => ({
            state: 'locked',
            relocks: 0,
            'in-frames': 96_000,
            mode,
            'source-ppb': sourcePpb,
            'device-ppb': 0,
        });
        // No device term: no device clock, render lateness or counts.
        const only = (correction: object) => [
            { name: 'asrc', correction, gapMark: { reset: '0/0/0', step: '0/0' } },
        ];
        w.take('mrasrc-stats', 'asrc', stats('bypass', 0), 0);
        expect(w.list()).toEqual(only({}));
        w.take('mrasrc-stats', 'asrc', stats('decode', -40_000), 2000);
        expect(w.list()).toEqual(only({ sourcePpm: -40 }));
    });
});
