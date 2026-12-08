import { describe, it, expect, vi } from 'vitest';
import { readFileSync } from 'fs';
import { join } from 'path';
import { VBR_TUNING_DEFAULTS, checkStartSettings } from '@media-router/engine';
import { TranscoderModule } from './TranscoderModule.js';
import { buildPipeline } from './transcoderPipeline.js';
import type { TranscoderOutput } from './transcoderPorts.js';

/**
 * Golden pipeline strings, captured VERBATIM from the pre-`buildEncodeLeaf`
 * builder (2026-08-31, v2.0.0.78) — the refactor onto the shared leaf is a pure
 * extraction, so the emitted gst-launch strings must not change by a byte.
 * If a deliberate pipeline change lands later, regenerate these strings and say
 * so in the commit; an unexplained diff here is a refactor regression.
 *
 * Deliberate regenerations since capture:
 *   - 2026-09-02: pre-tsparse jitter queue is now BACK-PRESSURING (leaky=0)
 *     — raw TS must never be shed mid-slice (buildTsUdpInput).
 *   - 2026-09-02: v4l2 extra-controls pin VBR (video_bitrate_mode=0) and add
 *     repeat_sequence_header + video_gop_size — CBR stalls the bcm2835
 *     encoder live (buildV4l2ExtraControls).
 *   - 2026-08-31: v4l2h264enc caps level 4 → 4.2 (for 1080p50).
 *   - 2026-09-01: reverted to level 4 on a "4.2 caps drop the encoder to
 *     ~13 fps" measurement — later shown to be the CBR confound above.
 *   - 2026-09-02: level 4.2 re-landed (full rate under pinned VBR; kernel 6.12
 *     rejects 1080p50 at level 4 at STREAMON).
 *   - 2026-10-28: `tsdemux latency=0` → `mrtsdemux media=video`, the formula
 *     demux (house-clock WI-P3-13).
 *   - 2026-10-28: videorate gains skip-to-first=true: its drop grid from the
 *     segment's 0 never reached house-time PTS, so it never dropped (B-186).
 *   - 2026-10-29: videorate's caps name the set rate, then a range up to it: a
 *     slower source ran into not-negotiated (B-188).
 *   - 2026-11-02: no `tsparse set-timestamps=false` before the demux, which
 *     re-frames itself (house-clock WI-P3-18, OQ-26).
 *   - 2026-11-09: the raw-frame queue and each leaf's decoder-pool queue are
 *     non-leaky: a slow encoder is lateness, not lost frames (B-173).
 *   - 2026-11-13: QVBR case added (a new string; the two above unchanged).
 *   - 2026-12-07: the same strings from module CONFIG after the start check
 *     fills the schema defaults (VBR tuning, Auto quality): unchanged.
 *   - 2026-12-08: VBR renditions default to B-frames 2, reference frames 3
 *     and trellis on (the VOD recipe), so from CONFIG their encoders gain
 *     exactly those ({@link withVbrDefaults}); the stored strings and the
 *     CBR rendition are unchanged.
 */

const outputs: TranscoderOutput[] = [
    {
        port: 40100,
        portId: 'out-0',
        rendition: { name: 'HD', width: 1920, height: 1080, bitrate: 5000 },
        encode: {
            codec: 'h264',
            impl: 'v4l2',
            rateControl: 'cbr',
            speedPreset: 'superfast',
            h264Profile: 'auto',
            sceneCut: 40,
            cpbSeconds: 1,
            quality: 25,
            vaQvbr: true,
            vaIcq: true,
            tuning: {},
        },
    },
    {
        port: 40101,
        portId: 'out-1',
        rendition: { name: 'SD', width: 854, height: 480, bitrate: 1200 },
        encode: {
            codec: 'h264',
            impl: 'software',
            rateControl: 'vbr',
            speedPreset: 'medium',
            h264Profile: 'baseline',
            sceneCut: 30,
            cpbSeconds: 0.5,
            quality: 25,
            vaQvbr: true,
            vaIcq: true,
            tuning: {},
        },
    },
];

const base = {
    input: { port: 5000 },
    outputs,
    framerate: 25,
    gopFrames: 60,
    bufferMs: 700,
    decodeThreads: 'multi' as const,
    deinterlace: 'off' as const,
};

const GOLDEN_V4L2_SCALER =
    'unixfdsrc socket-path=/tmp/mr-bus-5000.sock ! mrlateness name=lat_busin_5000 reference=house ! queue leaky=2 max-size-time=5000000000 max-size-buffers=0 max-size-bytes=40000000 ! queue leaky=0 max-size-time=700000000 max-size-buffers=0 max-size-bytes=0 ! mrtsdemux name=demux media=video ! capsfilter caps="video/x-h264" ! h264parse ! avdec_h264 thread-type=frame max-threads=3 ! queue leaky=0 max-size-time=700000000 max-size-buffers=0 max-size-bytes=0 ! videorate drop-only=true skip-to-first=true ! video/x-raw,framerate=25/1;video/x-raw,framerate=[1/1,25/1] ! tee name=t t. ! queue leaky=0 max-size-buffers=4 max-size-time=0 max-size-bytes=0 ! v4l2convert ! video/x-raw,width=1920,height=1080 ! v4l2h264enc name=venc_0 extra-controls="controls,video_bitrate=5000000,video_bitrate_mode=0,repeat_sequence_header=1,video_gop_size=60,h264_i_frame_period=60" ! video/x-h264,level=(string)4.2 ! h264parse config-interval=1 ! mpegtsmux name=mux_0 latency=0 alignment=0 ! capssetter caps="video/mpegts, systemstream=(boolean)true, packetsize=(int)188" replace=true ! capsfilter caps="video/mpegts, systemstream=(boolean)true, packetsize=(int)188" ! mrlateness name=lat_busout_40100 reference=running-time ! tee name=busout_40100 allow-not-linked=true t. ! queue leaky=0 max-size-buffers=4 max-size-time=0 max-size-bytes=0 ! videoscale ! video/x-raw,width=854,height=480 ! videoconvert ! x264enc name=venc_1 tune=zerolatency bitrate=1200 speed-preset=medium key-int-max=60 bframes=0 interlaced=true option-string="vbv-maxrate=1800:vbv-bufsize=900:scenecut=30" ! video/x-h264,profile=baseline ! h264parse config-interval=1 ! mpegtsmux name=mux_1 latency=0 alignment=0 ! capssetter caps="video/mpegts, systemstream=(boolean)true, packetsize=(int)188" replace=true ! capsfilter caps="video/mpegts, systemstream=(boolean)true, packetsize=(int)188" ! mrlateness name=lat_busout_40101 reference=running-time ! tee name=busout_40101 allow-not-linked=true';

const GOLDEN_VA_SCALER =
    'unixfdsrc socket-path=/tmp/mr-bus-5000.sock ! mrlateness name=lat_busin_5000 reference=house ! queue leaky=2 max-size-time=5000000000 max-size-buffers=0 max-size-bytes=40000000 ! queue leaky=0 max-size-time=700000000 max-size-buffers=0 max-size-bytes=0 ! mrtsdemux name=demux media=video ! capsfilter caps="video/x-h264" ! h264parse ! avdec_h264 thread-type=frame max-threads=3 ! queue leaky=0 max-size-time=700000000 max-size-buffers=0 max-size-bytes=0 ! videorate drop-only=true skip-to-first=true ! video/x-raw,framerate=25/1;video/x-raw,framerate=[1/1,25/1] ! tee name=t t. ! queue leaky=0 max-size-buffers=4 max-size-time=0 max-size-bytes=0 ! videoscale ! video/x-raw,width=1920,height=1080 ! videoconvert ! v4l2h264enc name=venc_0 extra-controls="controls,video_bitrate=5000000,video_bitrate_mode=0,repeat_sequence_header=1,video_gop_size=60,h264_i_frame_period=60" ! video/x-h264,level=(string)4.2 ! h264parse config-interval=1 ! mpegtsmux name=mux_0 latency=0 alignment=0 ! capssetter caps="video/mpegts, systemstream=(boolean)true, packetsize=(int)188" replace=true ! capsfilter caps="video/mpegts, systemstream=(boolean)true, packetsize=(int)188" ! mrlateness name=lat_busout_40100 reference=running-time ! tee name=busout_40100 allow-not-linked=true t. ! queue leaky=0 max-size-buffers=4 max-size-time=0 max-size-bytes=0 ! videoscale ! video/x-raw,width=854,height=480 ! videoconvert ! x264enc name=venc_1 tune=zerolatency bitrate=1200 speed-preset=medium key-int-max=60 bframes=0 interlaced=true option-string="vbv-maxrate=1800:vbv-bufsize=900:scenecut=30" ! video/x-h264,profile=baseline ! h264parse config-interval=1 ! mpegtsmux name=mux_1 latency=0 alignment=0 ! capssetter caps="video/mpegts, systemstream=(boolean)true, packetsize=(int)188" replace=true ! capsfilter caps="video/mpegts, systemstream=(boolean)true, packetsize=(int)188" ! mrlateness name=lat_busout_40101 reference=running-time ! tee name=busout_40101 allow-not-linked=true';

const qvbrOutputs: TranscoderOutput[] = [
    {
        port: 40100,
        portId: 'out-0',
        rendition: { name: '1080p', width: 1920, height: 1080, bitrate: 4841 },
        encode: {
            codec: 'h264',
            impl: 'va',
            rateControl: 'qvbr',
            speedPreset: 'fast',
            h264Profile: 'auto',
            sceneCut: 40,
            cpbSeconds: 1,
            quality: 25,
            vaQvbr: true,
            vaIcq: true,
            tuning: {},
        },
    },
    {
        port: 40101,
        portId: 'out-1',
        rendition: { name: '480p', width: 854, height: 480, bitrate: 1200 },
        encode: {
            codec: 'h264',
            impl: 'software',
            rateControl: 'qvbr',
            speedPreset: 'veryfast',
            h264Profile: 'main',
            sceneCut: 0,
            cpbSeconds: 0.5,
            quality: 23,
            vaQvbr: true,
            vaIcq: true,
            tuning: {},
        },
    },
];

/** QVBR: VA-API driver QVBR with bitrate = peak; x264 capped CRF (pass=qual). */
const GOLDEN_QVBR =
    'unixfdsrc socket-path=/tmp/mr-bus-5000.sock ! mrlateness name=lat_busin_5000 reference=house ! queue leaky=2 max-size-time=5000000000 max-size-buffers=0 max-size-bytes=40000000 ! queue leaky=0 max-size-time=700000000 max-size-buffers=0 max-size-bytes=0 ! mrtsdemux name=demux media=video ! capsfilter caps="video/x-h264" ! h264parse ! avdec_h264 thread-type=frame max-threads=3 ! queue leaky=0 max-size-time=700000000 max-size-buffers=0 max-size-bytes=0 ! videorate drop-only=true skip-to-first=true ! video/x-raw,framerate=50/1;video/x-raw,framerate=[1/1,50/1] ! tee name=t t. ! queue leaky=0 max-size-buffers=4 max-size-time=0 max-size-bytes=0 ! vapostproc ! video/x-raw(memory:VAMemory),width=1920,height=1080 ! vah264enc name=venc_0 bitrate=4841 rate-control=qvbr target-percentage=100 qpi=25 target-usage=4 key-int-max=50 b-frames=0 cpb-size=4841 ! h264parse config-interval=1 ! mpegtsmux name=mux_0 latency=0 alignment=0 ! capssetter caps="video/mpegts, systemstream=(boolean)true, packetsize=(int)188" replace=true ! capsfilter caps="video/mpegts, systemstream=(boolean)true, packetsize=(int)188" ! mrlateness name=lat_busout_40100 reference=running-time ! tee name=busout_40100 allow-not-linked=true t. ! queue leaky=0 max-size-buffers=4 max-size-time=0 max-size-bytes=0 ! videoscale ! video/x-raw,width=854,height=480 ! videoconvert ! x264enc name=venc_1 tune=zerolatency bitrate=1200 pass=qual quantizer=23 vbv-buf-capacity=500 speed-preset=veryfast key-int-max=50 bframes=0 interlaced=true option-string="scenecut=0" ! video/x-h264,profile=main ! h264parse config-interval=1 ! mpegtsmux name=mux_1 latency=0 alignment=0 ! capssetter caps="video/mpegts, systemstream=(boolean)true, packetsize=(int)188" replace=true ! capsfilter caps="video/mpegts, systemstream=(boolean)true, packetsize=(int)188" ! mrlateness name=lat_busout_40101 reference=running-time ! tee name=busout_40101 allow-not-linked=true';

describe('transcoderPipeline golden strings (pre-refactor capture)', () => {
    it('v4l2 hw scaler available: byte-identical to the pre-refactor builder', () => {
        const res = buildPipeline({ ...base, hwScalers: { va: false, v4l2: true } });
        expect(res!.pipeline).toBe(GOLDEN_V4L2_SCALER);
        expect(res!.sinkNames).toEqual(['busout_40100', 'busout_40101']);
    });

    it('va hw scaler available: byte-identical to the pre-refactor builder', () => {
        const res = buildPipeline({ ...base, hwScalers: { va: true, v4l2: false } });
        expect(res!.pipeline).toBe(GOLDEN_VA_SCALER);
        expect(res!.sinkNames).toEqual(['busout_40100', 'busout_40101']);
    });

    it('qvbr: VA-API QVBR (target-percentage=100, qpi) and x264 capped CRF', () => {
        const res = buildPipeline({
            ...base,
            framerate: 50,
            gopFrames: 50,
            outputs: qvbrOutputs,
            hwScalers: { va: true, v4l2: false },
        });
        expect(res!.pipeline).toBe(GOLDEN_QVBR);
    });

    it('no hold queue anywhere, a subtitle source wired or not (no subhold, min-threshold-time; OQ-24)', () => {
        const burnin = buildPipeline({
            ...base,
            hwScalers: { va: false, v4l2: true },
            subtitles: { port: 5600, config: {} },
        })!.pipeline;
        for (const p of [burnin, GOLDEN_V4L2_SCALER, GOLDEN_VA_SCALER]) {
            expect(p).not.toContain('subhold');
            expect(p).not.toContain('min-threshold-time');
        }
    });
});

/**
 * A golden string with the VBR defaults' additions: each `[from, to]` swaps
 * one encoder fragment, and must match exactly once.
 */
function withVbrDefaults(golden: string, ...swaps: Array<[string, string]>): string {
    let s = golden;
    for (const [from, to] of swaps) {
        expect(s.split(from).length - 1, from).toBe(1);
        s = s.replace(from, to);
    }
    return s;
}

/** x264 VBR on H.264 baseline: no B-frames, but refs 3 and trellis 2. */
const X264_VBR_BASELINE: [string, string] = [
    'bframes=0 interlaced=true option-string="vbv-maxrate=1800:vbv-bufsize=900:scenecut=30"',
    'bframes=0 ref=3 interlaced=true option-string="vbv-maxrate=1800:vbv-bufsize=900:scenecut=30:trellis=2"',
];

/**
 * The same goldens from module CONFIG, as a start runs it: `checkStartSettings`
 * first writes the schema's defaults into it (ajv `useDefaults`, an array
 * item's too), so every rendition carries the VBR tuning defaults (B-frames 2,
 * refs 3, trellis on, …) and the module quality is Auto. The CBR rendition
 * must not change; a VBR or capped-quality one gains exactly those.
 */
describe('transcoder golden strings from defaults-filled config', () => {
    const schema = JSON.parse(
        readFileSync(join(process.cwd(), 'plugins', 'transcoder', 'package.json'), 'utf8'),
    ).mediaRouter.configSchema;

    const started = (config: Record<string, unknown>): string => {
        expect(checkStartSettings(schema, config)).toBeNull();
        const renditions = config.renditions as Array<Record<string, unknown>>;
        for (const r of renditions) expect(r).toMatchObject(VBR_TUNING_DEFAULTS);
        expect(config.quality).toBe(0);
        const m = new TranscoderModule() as any;
        let port = 40100;
        m.services = {
            instanceId: 'tc',
            mediaRouter: {
                getModuleBusSource: (_id: string, portId?: string) =>
                    portId === 'subtitles-in' ? undefined : { port: 5000 },
                assignBusChannel: () => ({ port: port++ }),
            },
        };
        m.setHealth = vi.fn();
        m.setStatusData = vi.fn();
        return m.buildPipeline(config).pipeline;
    };
    const settings = { framerate: 25, gopFrames: 60, bufferMs: 700, deinterlace: 'off' };
    const hd = { name: 'HD', width: 1920, height: 1080, bitrate: 5000, encoderImpl: 'v4l2' };
    const sd = { name: 'SD', width: 854, height: 480, bitrate: 1200, encoderImpl: 'software' };
    const ladder = () => [
        { ...hd, rateControl: 'cbr', speedPreset: 'superfast', sceneCut: 40, cpbSeconds: 1 },
        {
            ...sd,
            rateControl: 'vbr',
            speedPreset: 'medium',
            h264Profile: 'baseline',
            sceneCut: 30,
            cpbSeconds: 0.5,
        },
    ];

    it('v4l2 + software VBR ladder, either scaler', () => {
        TranscoderModule.setAvailableImpls({ h264: ['v4l2', 'software'], h265: [], av1: [] });
        TranscoderModule.setHwScalers({ va: false, v4l2: true });
        expect(started({ ...settings, renditions: ladder() })).toBe(
            withVbrDefaults(GOLDEN_V4L2_SCALER, X264_VBR_BASELINE),
        );
        TranscoderModule.setHwScalers({ va: true, v4l2: false });
        expect(started({ ...settings, renditions: ladder() })).toBe(
            withVbrDefaults(GOLDEN_VA_SCALER, X264_VBR_BASELINE),
        );
    });

    it('qvbr: VA-API QVBR and x264 capped CRF at their set qualities', () => {
        TranscoderModule.setAvailableImpls(
            { h264: ['va', 'software'], h265: [], av1: [] },
            { h264: true },
        );
        TranscoderModule.setHwScalers({ va: true, v4l2: false });
        const renditions = [
            {
                ...hd,
                name: '1080p',
                bitrate: 4841,
                encoderImpl: 'va',
                rateControl: 'qvbr',
                speedPreset: 'fast',
                quality: 25,
            },
            {
                ...sd,
                name: '480p',
                rateControl: 'qvbr',
                speedPreset: 'veryfast',
                h264Profile: 'main',
                sceneCut: 0,
                cpbSeconds: 0.5,
                quality: 23,
            },
        ];
        const config = { ...settings, framerate: 50, gopFrames: 50, renditions };
        expect(started(config)).toBe(
            withVbrDefaults(
                GOLDEN_QVBR,
                [
                    'b-frames=0 cpb-size=4841 !',
                    'b-frames=2 cpb-size=4841 ref-frames=3 trellis=true !',
                ],
                [
                    'bframes=0 interlaced=true option-string="scenecut=0"',
                    'bframes=2 ref=3 interlaced=true option-string="scenecut=0:trellis=2"',
                ],
            ),
        );
    });
});
