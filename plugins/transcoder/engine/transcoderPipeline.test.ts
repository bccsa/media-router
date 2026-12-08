import { describe, it, expect } from 'vitest';
import { buildPipeline, deinterlaceMethodForArch, DEMUX_NAME } from './transcoderPipeline.js';
import { buildBurninWatch } from './transcoderSubtitles.js';
import {
    buildDynamicPorts,
    outputPortId,
    readRenditions,
    renditionLabel,
    type Rendition,
    type ResolvedEncode,
    type TranscoderOutput,
} from './transcoderPorts.js';
import { VBR_TUNING_DEFAULTS, resolveImpl } from '@media-router/engine';

const r = (over: Partial<Rendition> = {}): Rendition => ({
    name: '',
    width: 1280,
    height: 720,
    bitrate: 2500,
    ...over,
});

/** Fully-resolved encode settings, as the module hands them to the pipeline. */
const enc = (over: Partial<ResolvedEncode> = {}): ResolvedEncode => ({
    codec: 'h264',
    impl: 'software',
    rateControl: 'cbr',
    speedPreset: 'ultrafast',
    h264Profile: 'auto',
    sceneCut: 40,
    cpbSeconds: 1,
    quality: 25,
    vaQvbr: true,
    vaIcq: true,
    tuning: {},
    ...over,
});

const out = (
    i: number,
    rendition: Rendition,
    encode: ResolvedEncode = enc(),
): TranscoderOutput => ({
    portId: outputPortId(i),
    port: 41000 + i,
    rendition,
    encode,
});

describe('readRenditions', () => {
    it('coerces numeric fields and keeps the name', () => {
        const res = readRenditions({
            renditions: [{ name: 'HD', width: '1920', height: '1080', bitrate: '5000' }],
        });
        expect(res[0]).toMatchObject({ name: 'HD', width: 1920, height: 1080, bitrate: 5000 });
    });

    it('falls back to defaults for missing/invalid fields', () => {
        const res = readRenditions({ renditions: [{}, { width: -5, height: 0, bitrate: 'x' }] });
        expect(res[0]).toMatchObject({ name: '', width: 1280, height: 720, bitrate: 2500 });
        expect(res[1]).toMatchObject({ name: '', width: 1280, height: 720, bitrate: 2500 });
    });

    it('falls back to one provisional rendition when the key is absent (pre-start)', () => {
        // Empty/unconfigured config → one default rendition so a port shows on add.
        expect(readRenditions({})).toEqual([
            { name: '720p', width: 1280, height: 720, bitrate: 2500, tuning: VBR_TUNING_DEFAULTS },
        ]);
        expect(readRenditions({ renditions: 'nope' })).toHaveLength(1);
    });

    it('honours an explicit empty array as "no outputs"', () => {
        expect(readRenditions({ renditions: [] })).toEqual([]);
    });

    it('clamps to a maximum of 8 renditions', () => {
        const many = Array.from({ length: 20 }, () => ({ width: 100, height: 100, bitrate: 100 }));
        expect(readRenditions({ renditions: many })).toHaveLength(8);
    });

    it('leaves per-rendition overrides undefined (inherit) when absent', () => {
        const res = readRenditions({ renditions: [{ width: 640, height: 360, bitrate: 800 }] });
        expect(res[0]).toEqual({
            name: '',
            width: 640,
            height: 360,
            bitrate: 800,
            codec: undefined,
            encoderImpl: undefined,
            rateControl: undefined,
            speedPreset: undefined,
            h264Profile: undefined,
            sceneCut: undefined,
            tuning: VBR_TUNING_DEFAULTS, // the VBR recipe; CBR ignores it
        });
    });

    it('parses valid per-rendition encoder overrides', () => {
        const res = readRenditions({
            renditions: [
                {
                    width: 1920,
                    height: 1080,
                    bitrate: 5000,
                    codec: 'h265',
                    encoderImpl: 'software',
                    rateControl: 'vbr',
                    speedPreset: 'medium',
                    h264Profile: 'high',
                    sceneCut: 0,
                },
            ],
        });
        expect(res[0]).toMatchObject({
            codec: 'h265',
            encoderImpl: 'software',
            rateControl: 'vbr',
            speedPreset: 'medium',
            h264Profile: 'high',
            sceneCut: 0,
        });
    });

    it('drops invalid override values back to inherit (undefined)', () => {
        const res = readRenditions({
            renditions: [
                {
                    width: 1280,
                    height: 720,
                    bitrate: 2500,
                    codec: 'vp9', // not a known codec
                    encoderImpl: 'nvenc', // not a known impl
                    rateControl: 'abr', // not cbr/vbr
                    speedPreset: 'warp', // not a known preset
                    h264Profile: 'ultra', // not a known profile
                },
            ],
        });
        expect(res[0].codec).toBeUndefined();
        expect(res[0].encoderImpl).toBeUndefined();
        expect(res[0].rateControl).toBeUndefined();
        expect(res[0].speedPreset).toBeUndefined();
        expect(res[0].h264Profile).toBeUndefined();
    });

    it('treats a blank sceneCut override as inherit and clamps a numeric one', () => {
        const blank = readRenditions({ renditions: [{ ...r(), sceneCut: '' }] });
        expect(blank[0].sceneCut).toBeUndefined();
        const clamped = readRenditions({ renditions: [{ ...r(), sceneCut: 250 }] });
        expect(clamped[0].sceneCut).toBe(100);
    });
});

describe('renditionLabel', () => {
    it('prefers the operator name, else WxH', () => {
        expect(renditionLabel(r({ name: ' Mobile ' }))).toBe('Mobile');
        expect(renditionLabel(r({ width: 854, height: 480 }))).toBe('854x480');
    });
});

describe('buildDynamicPorts', () => {
    it('always exposes one MPEG-TS input', () => {
        const ports = buildDynamicPorts([]);
        // the video input plus the (optional) subtitle input — no outputs yet
        expect(ports).toHaveLength(2);
        expect(ports[0]).toMatchObject({ id: 'mpegts-in', direction: 'input', maxConnections: 1 });
        expect(ports[1]).toMatchObject({
            id: 'subtitles-in',
            direction: 'input',
            maxConnections: 1,
        });
    });

    it('adds one ordered-apply output per rendition with a label', () => {
        const ports = buildDynamicPorts([r({ name: '1080p' }), r({ width: 640, height: 360 })]);
        expect(ports).toHaveLength(4);
        expect(ports[2]).toMatchObject({
            id: 'out-0',
            direction: 'output',
            label: '1080p',
            maxConnections: -1,
            requiresOrderedApply: true,
        });
        expect(ports[3]).toMatchObject({ id: 'out-1', label: '640x360' });
    });
});

describe('buildPipeline', () => {
    const base = {
        input: { port: 5004, socketPath: '/tmp/mr-bus-5004-abc123.sock' },
        framerate: 50,
        gopFrames: 50,
    };

    it('returns null with no outputs', () => {
        expect(buildPipeline({ ...base, outputs: [] })).toBeNull();
    });

    it('decodes once into a single static pipeline that tees per rendition', () => {
        const outputs = [
            out(0, r({ width: 1920, height: 1080, bitrate: 5000 })),
            out(1, r({ width: 1280, height: 720, bitrate: 2500 })),
        ];
        const res = buildPipeline({ ...base, outputs })!;
        expect(res).not.toBeNull();

        const p = res.pipeline;
        // Single static pipeline (no linkOnPadAdded): unixfdsrc → jitter queue →
        // the formula demux → decode once → conform framerate → tee → one leaf
        // per rendition.
        // Named demux — its counters show on the TS input (WI-P3-6).
        expect(p).toContain(`mrtsdemux name=${DEMUX_NAME} media=video`);
        expect(p).not.toMatch(/\btsdemux\b/);
        // No tsparse before it: the demux re-frames (WI-P3-18).
        expect(p).toMatch(/ ! queue leaky=0 [^!]* ! mrtsdemux /);
        expect(p).not.toContain('tsparse');
        expect(p).toContain(`unixfdsrc socket-path=${base.input.socketPath}`);
        expect(p.match(/avdec_h264/g)).toHaveLength(1); // decoded exactly once
        expect(p).toContain('framerate=50/1');
        expect(p).toContain('tee name=t');
        expect(p.match(/t\. !/g)).toHaveLength(2); // one tee branch per rendition

        // Per-rendition scale + bitrate + its own mux + bus-egress tee.
        expect(p).toContain('video/x-raw,width=1920,height=1080');
        expect(p).toContain('video/x-raw,width=1280,height=720');
        expect(p).toContain('bitrate=5000');
        expect(p).toContain('bitrate=2500');
        expect(p).toContain('mux_0');
        expect(p).toContain('mux_1');
        expect(p).toContain('tee name=busout_41000 allow-not-linked=true');
        expect(p).toContain('tee name=busout_41001 allow-not-linked=true');
        expect(p).not.toContain('udpsink');

        // sinkNames is the single source of truth for the throughput-probe
        // elements the module polls — the per-rendition fan-out tees, in order.
        expect(res.sinkNames).toEqual(['busout_41000', 'busout_41001']);
    });

    it('conforms the rate with one drop-only videorate whose grid starts at the first frame (B-186)', () => {
        // House-time PTS on tsdemux's segment from 0: a grid from the segment's 0 never drops.
        const subtitles = { port: 5600, socketPath: '/tmp/mr-bus-5600-edge.sock', config: {} };
        for (const extra of [
            {},
            { deinterlace: 'force' as const },
            { deinterlace: 'off' as const },
            { subtitles },
        ]) {
            const p = buildPipeline({
                ...base,
                ...extra,
                outputs: [out(0, r()), out(1, r())],
            })!.pipeline;
            expect(p.match(/videorate[^!]*/g)).toEqual([
                'videorate drop-only=true skip-to-first=true ',
            ]);
            expect(p).toContain(
                'videorate drop-only=true skip-to-first=true ! video/x-raw,framerate=50/1;video/x-raw,framerate=[1/1,50/1] ! ',
            );
        }
    });

    it('caps the rate with the set rate, then a range up to it, and pins it nowhere else (B-188)', () => {
        // A slower source keeps its own rate; listed first, the set rate holds a source without one (0/1).
        for (const framerate of [24, 25, 30, 50, 60]) {
            const p = buildPipeline({
                ...base,
                framerate,
                outputs: [out(0, r()), out(1, r({ width: 640, height: 360 }))],
            })!.pipeline;
            expect(p.match(/framerate=[^ ]*/g)).toEqual([
                `framerate=${framerate}/1;video/x-raw,framerate=[1/1,${framerate}/1]`,
            ]);
        }
    });

    it('buffers raw frames in a non-leaky queue after the decoder, and drops none (B-173)', () => {
        const res = buildPipeline({ ...base, bufferMs: 300, outputs: [out(0, r()), out(1, r())] })!;
        // A slow rendition fills it and holds the decoder: transcoder lateness, never lost frames.
        expect(res.pipeline).toContain(
            ' ! avdec_h264 thread-type=frame max-threads=3 ! ' +
                'queue leaky=0 max-size-time=300000000 max-size-buffers=0 max-size-bytes=0 ! ',
        );
        // Each leaf's decoder-pool head queue holds too; only the bus ingress backstop leaks.
        expect(res.pipeline.match(/leaky=2/g)).toHaveLength(1);
        expect(res.pipeline.match(/queue leaky=0 max-size-buffers=4 /g)).toHaveLength(2);
    });

    it('floors bufferMs at 100 ms: a single-frame raw buffer held the input at every scene cut', () => {
        const res = buildPipeline({ ...base, bufferMs: 0, outputs: [out(0, r())] })!;
        // Both the jitter queue and the raw-frame queue must carry the floor.
        expect(res.pipeline).not.toContain('max-size-time=20000000 ');
        expect(res.pipeline).toContain('max-size-time=100000000');
    });

    it('demuxes video only and links H.264 alone into the decoder (WI-P3-13)', () => {
        const res = buildPipeline({ ...base, outputs: [out(0, r())] })!;
        // `media=video`: an audio stream gets no pad, so it can never reach videoconvert and
        // die with "Internal data stream error"; the capsfilter on the demux's output, before
        // any queue, keeps the input H.264-only.
        expect(res.pipeline).toMatch(
            / ! mrtsdemux name=demux media=video ! capsfilter caps="video\/x-h264" ! h264parse ! avdec_h264 /,
        );
    });

    it('reads a qvbr override and its quality, 0 (Auto) kept, else clamped to 1–51; junk quality inherits', () => {
        const res = readRenditions({
            renditions: [
                { width: 1920, height: 1080, bitrate: 4841, rateControl: 'qvbr', quality: 22 },
                { width: 1280, height: 720, bitrate: 2500, quality: 99 },
                { width: 854, height: 480, bitrate: 1200, quality: 'best' },
                { width: 640, height: 360, bitrate: 800, quality: '' },
                { width: 640, height: 360, bitrate: 800, quality: 0 },
                { width: 640, height: 360, bitrate: 800, quality: -3 },
            ],
        });
        expect(res[0]).toMatchObject({ rateControl: 'qvbr', quality: 22 });
        expect(res[1].quality).toBe(51);
        expect(res[2].quality).toBeUndefined();
        expect(res[3].quality).toBeUndefined();
        expect(res[4].quality).toBe(0); // Auto, not clamped to 1
        expect(res[5].quality).toBe(0);
    });

    it('keeps valid VBR tuning and drops junk to its default', () => {
        const [good, junk] = readRenditions({
            renditions: [
                {
                    ...r(),
                    bFrames: 2,
                    refFrames: '4',
                    trellis: 'on',
                    minQp: 18,
                    maxQp: 40,
                    lookahead: 20,
                    psyTune: 'film',
                },
                {
                    ...r(),
                    bFrames: 'x',
                    refFrames: 9,
                    trellis: 'max',
                    minQp: '',
                    maxQp: null,
                    lookahead: 15,
                    psyTune: 'touhou',
                },
            ],
        });
        expect(good.tuning).toEqual({
            bFrames: 2,
            refFrames: 4,
            trellis: 'on',
            minQp: 18,
            maxQp: 40,
            lookahead: 20,
            psyTune: 'film',
        });
        // Out of range numbers clamp (refFrames 9 → 5); anything else takes the VBR default.
        expect(junk.tuning).toEqual({ ...VBR_TUNING_DEFAULTS, refFrames: 5 });
    });

    it('passes the GOP frame count straight through as key-int-max', () => {
        const res = buildPipeline({ ...base, gopFrames: 60, outputs: [out(0, r())] })!;
        expect(res.pipeline).toContain('key-int-max=60');
    });

    it("applies each rendition's own rate control", () => {
        const cbr = buildPipeline({
            ...base,
            outputs: [out(0, r(), enc({ rateControl: 'cbr' }))],
        })!;
        expect(cbr.pipeline).toContain('nal-hrd=cbr');
        const vbr = buildPipeline({
            ...base,
            outputs: [out(0, r(), enc({ rateControl: 'vbr' }))],
        })!;
        expect(vbr.pipeline).not.toContain('nal-hrd=cbr');
        expect(vbr.pipeline).toContain('vbv-maxrate'); // VBV-capped VBR
        const qvbr = buildPipeline({
            ...base,
            outputs: [out(0, r(), enc({ rateControl: 'qvbr', quality: 21 }))],
        })!;
        expect(qvbr.pipeline).toContain('pass=qual quantizer=21');
    });

    it("applies each rendition's own speed preset", () => {
        const def = buildPipeline({ ...base, outputs: [out(0, r())] })!;
        expect(def.pipeline).toContain('speed-preset=ultrafast');
        const med = buildPipeline({
            ...base,
            outputs: [out(0, r(), enc({ speedPreset: 'medium' }))],
        })!;
        expect(med.pipeline).toContain('speed-preset=medium');
        expect(med.pipeline).not.toContain('speed-preset=ultrafast');
    });

    it('forces the H.264 profile only when not "auto"', () => {
        const auto = buildPipeline({ ...base, outputs: [out(0, r())] })!;
        expect(auto.pipeline).not.toContain('profile=');
        const baseline = buildPipeline({
            ...base,
            outputs: [out(0, r(), enc({ h264Profile: 'baseline' }))],
        })!;
        expect(baseline.pipeline).toContain('video/x-h264,profile=baseline');
        expect(baseline.pipeline).toMatch(/profile=baseline ! h264parse/);
    });

    it("applies each rendition's own scenecut (incl. 0 = off)", () => {
        const def = buildPipeline({ ...base, outputs: [out(0, r())] })!;
        expect(def.pipeline).toContain('scenecut=40');
        const off = buildPipeline({ ...base, outputs: [out(0, r(), enc({ sceneCut: 0 }))] })!;
        expect(off.pipeline).toContain('scenecut=0');
    });

    it('emits codec-specific encoder elements', () => {
        const h265 = buildPipeline({ ...base, outputs: [out(0, r(), enc({ codec: 'h265' }))] })!;
        expect(h265.pipeline).toContain('x265enc');
    });

    it('builds an Intel VA-API hardware branch for H.265', () => {
        const res = buildPipeline({
            ...base,
            outputs: [out(0, r(), enc({ impl: 'va', codec: 'h265' }))],
        })!;
        expect(res.pipeline).toContain('vah265enc');
        expect(res.pipeline).toContain('rate-control=cbr');
        expect(res.pipeline).toMatch(/target-usage=\d/);
        expect(res.pipeline).not.toContain('x265enc');
    });

    it('mixes different codecs/presets across renditions in one pipeline', () => {
        const outputs = [
            out(0, r({ width: 1920, height: 1080, bitrate: 5000 }), enc({ speedPreset: 'medium' })),
            out(1, r({ width: 854, height: 480, bitrate: 1200 }), enc({ codec: 'h265' })),
        ];
        const p = buildPipeline({ ...base, outputs })!.pipeline;
        // Rendition 0 stays H.264 at its overridden preset; rendition 1 is H.265.
        expect(p).toContain('x264enc');
        expect(p).toContain('speed-preset=medium');
        expect(p).toContain('x265enc');
    });
});

describe('deinterlacing', () => {
    const base = {
        input: { port: 5004, socketPath: '/tmp/mr-bus-5004-abc123.sock' },
        framerate: 50,
        gopFrames: 50,
    };

    it('inserts an auto deinterlacer between the raw buffer and videorate by default', () => {
        const p = buildPipeline({ ...base, outputs: [out(0, r())] })!.pipeline;
        // mode=auto self-detects from decoded buffer flags: interlaced content is
        // deinterlaced, progressive passes through — the "auto by default" contract.
        // Never the default `linear` method: a bob, burnt-in text jumps a line (#817).
        expect(p).toMatch(
            /! deinterlace name=deint mode=auto method=greedyl ! videorate drop-only=true skip-to-first=true ! video\/x-raw,framerate=50\/1;video\/x-raw,framerate=\[1\/1,50\/1\] ! /,
        );
    });

    it('force mode deinterlaces unconditionally', () => {
        const p = buildPipeline({
            ...base,
            deinterlace: 'force',
            outputs: [out(0, r())],
        })!.pipeline;
        expect(p).toContain(
            'deinterlace name=deint mode=interlaced method=greedyl ! videorate drop-only=true skip-to-first=true',
        );
        expect(p).not.toContain('mode=auto');
    });

    it('uses the method the module resolved', () => {
        const p = buildPipeline({
            ...base,
            deinterlaceMethod: 'yadif',
            outputs: [out(0, r())],
        })!.pipeline;
        expect(p).toContain('deinterlace name=deint mode=auto method=yadif ! ');
    });

    it('picks yadif on x86-64 and greedyl everywhere else (#817)', () => {
        expect(deinterlaceMethodForArch('x64')).toBe('yadif');
        expect(deinterlaceMethodForArch('arm64')).toBe('greedyl');
        expect(deinterlaceMethodForArch('arm')).toBe('greedyl');
        expect(deinterlaceMethodForArch('ia32')).toBe('greedyl');
    });

    it('guards the deinterlacer against its re-sent frames (#817)', () => {
        const guard = [{ module: 'deinterlace_guard', config: { element: 'deint' } }];
        expect(buildPipeline({ ...base, outputs: [out(0, r())] })!.runnerHooks).toEqual(guard);
        expect(
            buildPipeline({ ...base, deinterlace: 'force', outputs: [out(0, r())] })!.runnerHooks,
        ).toEqual(guard);
    });

    it('off omits the deinterlacer entirely (interlaced pass-through)', () => {
        const res = buildPipeline({ ...base, deinterlace: 'off', outputs: [out(0, r())] })!;
        expect(res.pipeline).not.toContain('deinterlace');
        // ... and with it the guard: no element to guard.
        expect(res.runnerHooks).toBeUndefined();
    });

    it('off flags interlaced output on the software x264 branch only', () => {
        const sw = buildPipeline({ ...base, deinterlace: 'off', outputs: [out(0, r())] })!.pipeline;
        expect(sw).toMatch(/x264enc [^!]*interlaced=true/);
        // VA-API has no interlaced encode mode — flag must not leak there.
        const va = buildPipeline({
            ...base,
            deinterlace: 'off',
            outputs: [out(0, r(), enc({ impl: 'va' }))],
        })!.pipeline;
        expect(va).not.toContain('interlaced=true');
        // And deinterlaced modes never set it.
        const auto = buildPipeline({ ...base, outputs: [out(0, r())] })!.pipeline;
        expect(auto).not.toContain('interlaced=true');
    });
});

describe('hardware scaling', () => {
    const base = {
        input: { port: 5004, socketPath: '/tmp/mr-bus-5004-abc123.sock' },
        framerate: 50,
        gopFrames: 50,
    };

    it('va renditions scale on the GPU via vapostproc when available', () => {
        const p = buildPipeline({
            ...base,
            hwScalers: { va: true },
            outputs: [out(0, r(), enc({ impl: 'va' }))],
        })!.pipeline;
        expect(p).toContain('vapostproc ! video/x-raw(memory:VAMemory),width=1280,height=720');
        expect(p).not.toContain('videoscale');
        expect(p).not.toContain('videoconvert');
    });

    it('va renditions fall back to the software chain when vapostproc is absent', () => {
        const p = buildPipeline({
            ...base,
            outputs: [out(0, r(), enc({ impl: 'va' }))],
        })!.pipeline;
        expect(p).not.toContain('vapostproc');
        expect(p).toMatch(/videoscale ! video\/x-raw,width=1280,height=720 ! videoconvert/);
    });

    it('v4l2 renditions scale on the Pi ISP via v4l2convert when available', () => {
        const p = buildPipeline({
            ...base,
            hwScalers: { v4l2: true },
            outputs: [out(0, r(), enc({ impl: 'v4l2' }))],
        })!.pipeline;
        expect(p).toContain('v4l2convert ! video/x-raw,width=1280,height=720');
        expect(p).not.toContain('videoscale');
    });

    it('v4l2 renditions fall back to the software chain when v4l2convert is absent', () => {
        const p = buildPipeline({
            ...base,
            hwScalers: { va: true }, // va scaler present, v4l2 not
            outputs: [out(0, r(), enc({ impl: 'v4l2' }))],
        })!.pipeline;
        expect(p).not.toContain('v4l2convert');
        expect(p).toContain('videoscale');
    });

    it('mixes hardware and software scaling across renditions', () => {
        const p = buildPipeline({
            ...base,
            hwScalers: { va: true },
            outputs: [
                out(0, r({ width: 1920, height: 1080 }), enc({ impl: 'va' })),
                out(1, r({ width: 854, height: 480 })),
            ],
        })!.pipeline;
        expect(p).toContain('vapostproc ! video/x-raw(memory:VAMemory),width=1920,height=1080');
        expect(p).toMatch(/videoscale ! video\/x-raw,width=854,height=480 ! videoconvert/);
    });
});

describe('resolveImpl', () => {
    it('auto prefers v4l2, then software, then whatever remains', () => {
        expect(resolveImpl('h264', 'auto', ['software', 'va'])).toBe('software');
        expect(resolveImpl('h264', 'auto', ['va', 'software', 'v4l2'])).toBe('v4l2');
        // H.265 on an Intel box: VA-API is the only encoder → auto must pick it.
        expect(resolveImpl('h265', 'auto', ['va'])).toBe('va');
        expect(resolveImpl('h265', 'auto', [])).toBeNull();
    });

    it('honours an explicit impl when available', () => {
        expect(resolveImpl('h265', 'va', ['va'])).toBe('va');
    });
});

describe('subtitle burn-in', () => {
    const outputs = [
        {
            port: 40100,
            portId: 'out-0',
            rendition: { name: 'HD', width: 1920, height: 1080, bitrate: 5000 },
            encode: {
                codec: 'h264' as const,
                impl: 'software' as const,
                rateControl: 'cbr' as const,
                speedPreset: 'ultrafast' as const,
                h264Profile: 'auto' as const,
                sceneCut: 40,
                cpbSeconds: 1,
                quality: 25,
                vaQvbr: true,
                vaIcq: true,
                tuning: {},
            },
        },
    ];
    const base = { input: { port: 5000 }, outputs, framerate: 25, gopFrames: 50 };

    it('is absent unless a subtitle source is wired', () => {
        const r = buildPipeline(base)!;
        expect(r.pipeline).not.toContain('textoverlay');
        expect(r.runnerHooks?.map((h) => h.module)).toEqual(['deinterlace_guard']);
    });

    it('draws once on the shared frame ahead of the tee and reads cues from its own bus edge', () => {
        const r = buildPipeline({
            ...base,
            subtitles: {
                port: 5600,
                socketPath: '/tmp/mr-bus-5600-edge.sock',
                config: { subtitleAlign: 'left' },
            },
        })!;
        expect(r.pipeline).toContain(
            'videorate drop-only=true skip-to-first=true ! video/x-raw,framerate=25/1;video/x-raw,framerate=[1/1,25/1] ! textoverlay name=subov wait-text=false text="" ' +
                'valignment=bottom halignment=left font-desc="Sans Bold 36" ypad=40 shaded-background=true shading-value=153 ! tee name=t ',
        );
        expect(r.pipeline).toMatch(/ mrtsdemux name=subdemux media=private$/);
        expect(r.pipeline).toContain('/tmp/mr-bus-5600-edge.sock');
        expect(r.runnerHooks).toEqual([
            { module: 'deinterlace_guard', config: { element: 'deint' } },
            {
                module: 'subtitle_bridge',
                config: { overlay: { demux: 'subdemux', overlay: 'subov', aligner: 'burnin' } },
            },
        ]);
    });

    describe('burn-in pace group (WI-P3-13, OQ-24)', () => {
        const subtitles = { port: 5600, socketPath: '/tmp/mr-bus-5600-edge.sock', config: {} };

        it('holds the compressed video in the pace group before h264parse, one watch in the string', () => {
            const r = buildPipeline({ ...base, subtitles })!;
            expect(r.pipeline).toContain(
                `mrtsdemux name=demux media=video ! capsfilter caps="video/x-h264" ! ${buildBurninWatch()}h264parse ! avdec_h264`,
            );
            // The cue member is made by the bridge at pad-added (S36): one watch here.
            expect(r.pipeline.match(/\bmralignwatch\b/g)).toHaveLength(1);
            expect(r.pipeline.match(/aligner=burnin input=video/g)).toHaveLength(1);
            expect(r.runnerHooks?.[1]).toEqual({
                module: 'subtitle_bridge',
                config: { overlay: { demux: 'subdemux', overlay: 'subov', aligner: 'burnin' } },
            });
            // No hold queue survives (OQ-24).
            expect(r.pipeline).not.toContain('subhold');
            expect(r.pipeline).not.toContain('min-threshold-time');
        });

        it('nothing else moved: removing the watch, the overlay and the cue input gives the plain string', () => {
            const r = buildPipeline({ ...base, subtitles })!;
            const plain = buildPipeline(base)!.pipeline;
            expect(
                r.pipeline
                    .replace(buildBurninWatch(), '')
                    .replace(/textoverlay[^!]*! /, '')
                    .replace(/ unixfdsrc .*$/, ''),
            ).toBe(plain);
        });

        it('no watch without a subtitle source', () => {
            const r = buildPipeline(base)!;
            expect(r.pipeline).not.toContain('mralignwatch');
            expect(r.pipeline).not.toContain('subhold');
            expect(r.pipeline).not.toContain('min-threshold-time');
        });
    });
});
