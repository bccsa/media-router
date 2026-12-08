import { describe, expect, it } from 'vitest';

import {
    buildEncoderBranch,
    buildV4l2ExtraControls,
    effectiveRateControl,
    readQvbrQuality,
} from './encoderElements';

describe('buildEncoderBranch HRD/CPB bound (cpbSeconds)', () => {
    it('VA-API h264 CBR sets cpb-size = bitrate x cpbSeconds (default 1 s)', () => {
        const s = buildEncoderBranch({
            codec: 'h264',
            impl: 'va',
            bitrateKbps: 5000,
            kif: 50,
            name: 'venc_0',
        });
        // Without an explicit cpb-size the driver "auto-calculates" — in
        // practice unbounded scene-cut IDRs (measured 409 KB at 5 Mbps CBR)
        // that a fixed-rate link delivers hundreds of ms late.
        expect(s).toContain('cpb-size=5000');
    });

    it('VA-API h264 honours a tighter cpbSeconds', () => {
        const s = buildEncoderBranch({
            codec: 'h264',
            impl: 'va',
            bitrateKbps: 5000,
            kif: 50,
            name: 'venc_0',
            cpbSeconds: 0.4,
        });
        expect(s).toContain('cpb-size=2000');
    });

    it('VA-API h265 gets the same bound', () => {
        const s = buildEncoderBranch({
            codec: 'h265',
            impl: 'va',
            bitrateKbps: 2000,
            kif: 50,
            name: 'venc_1',
            cpbSeconds: 0.5,
        });
        expect(s).toContain('cpb-size=1000');
    });

    it('x264 CBR keeps vbv-maxrate = bitrate and scales vbv-bufsize', () => {
        const s = buildEncoderBranch({
            codec: 'h264',
            impl: 'software',
            bitrateKbps: 500,
            kif: 50,
            name: 'venc_2',
            cpbSeconds: 0.5,
        });
        expect(s).toContain('nal-hrd=cbr:vbv-maxrate=500:vbv-bufsize=250');
    });

    it('x264 CBR default (1 s) is unchanged from the historical string', () => {
        const s = buildEncoderBranch({
            codec: 'h264',
            impl: 'software',
            bitrateKbps: 500,
            kif: 50,
            name: 'venc_2',
        });
        expect(s).toContain('nal-hrd=cbr:vbv-maxrate=500:vbv-bufsize=500');
    });

    it('VBR scales the buffer from the 1.5x rate cap', () => {
        const s = buildEncoderBranch({
            codec: 'h264',
            impl: 'software',
            bitrateKbps: 1000,
            kif: 50,
            name: 'venc_3',
            rateControl: 'vbr',
            cpbSeconds: 0.5,
        });
        expect(s).toContain('vbv-maxrate=1500:vbv-bufsize=750');
    });
});

describe('buildV4l2ExtraControls', () => {
    it('pins VBR (mode=0) and sets both GOP controls plus repeat_sequence_header', () => {
        // mode=1 (CBR) throttles the bcm2835 encoder to ~10 fps on live input
        // — see buildV4l2ExtraControls. There is deliberately no way to ask
        // this helper for CBR.
        expect(buildV4l2ExtraControls('h264', 3_000_000, 60)).toBe(
            'controls,video_bitrate=3000000,video_bitrate_mode=0,' +
                'repeat_sequence_header=1,video_gop_size=60,h264_i_frame_period=60',
        );
    });

    it('h265 keys its own i-frame-period field', () => {
        expect(buildV4l2ExtraControls('h265', 1_500_000, 50)).toBe(
            'controls,video_bitrate=1500000,video_bitrate_mode=0,' +
                'repeat_sequence_header=1,video_gop_size=50,h265_i_frame_period=50',
        );
    });

    it('buildEncoderBranch embeds the helper output and declares level 4.2 (1080p50 passes STREAMON validation)', () => {
        const branch = buildEncoderBranch({
            codec: 'h264',
            impl: 'v4l2',
            bitrateKbps: 3000,
            kif: 60,
            name: 'venc0',
        });
        expect(branch).toContain(
            `extra-controls="${buildV4l2ExtraControls('h264', 3_000_000, 60)}"`,
        );
        expect(branch).toContain('video/x-h264,level=(string)4.2 ! h264parse');
    });

    it('rateControl=cbr does not reach the v4l2 driver (VBR stays pinned)', () => {
        const branch = buildEncoderBranch({
            codec: 'h264',
            impl: 'v4l2',
            bitrateKbps: 3000,
            kif: 60,
            name: 'venc0',
            rateControl: 'cbr',
        });
        expect(branch).toContain('video_bitrate_mode=0');
    });
});

describe('buildEncoderBranch QVBR (bitrate = ceiling)', () => {
    const base = { bitrateKbps: 4841, kif: 50, name: 'venc_0' } as const;

    it('VA-API h264: driver QVBR, target-percentage=100 so bitrate is the peak, cpb = bitrate x cpbSeconds', () => {
        expect(
            buildEncoderBranch({ ...base, codec: 'h264', impl: 'va', rateControl: 'qvbr' }),
        ).toBe(
            'vah264enc name=venc_0 bitrate=4841 rate-control=qvbr target-percentage=100 qpi=25 target-usage=7 key-int-max=50 b-frames=0 cpb-size=4841 ! h264parse config-interval=1',
        );
    });

    it('VA-API h265 carries the quality and a cpb from the 1x cap, not 1.5x', () => {
        const s = buildEncoderBranch({
            ...base,
            codec: 'h265',
            impl: 'va',
            bitrateKbps: 16000,
            rateControl: 'qvbr',
            quality: 20,
            cpbSeconds: 0.5,
        });
        expect(s).toContain('rate-control=qvbr target-percentage=100 qpi=20');
        expect(s).toContain('cpb-size=8000');
    });

    it('VA-API av1 runs capped VBR (its QVBR quality is a qindex, not 1–51)', () => {
        expect(buildEncoderBranch({ ...base, codec: 'av1', impl: 'va', rateControl: 'qvbr' })).toBe(
            'vaav1enc name=venc_0 bitrate=4841 rate-control=vbr target-percentage=100 target-usage=7 key-int-max=50 cpb-size=4841 ! av1parse',
        );
    });

    it('VA-API without QVBR in the driver: vbr target-percentage=100 keeps bitrate the peak', () => {
        const s = buildEncoderBranch({
            ...base,
            codec: 'h264',
            impl: 'va',
            rateControl: 'qvbr',
            vaQvbr: false,
        });
        expect(s).toBe(
            'vah264enc name=venc_0 bitrate=4841 rate-control=vbr target-percentage=100 target-usage=7 key-int-max=50 b-frames=0 cpb-size=4841 ! h264parse config-interval=1',
        );
    });

    it('VA-API capped modes floor cpb-size at max/2 (GStreamer resets a smaller one to 2 s)', () => {
        for (const vaQvbr of [true, false]) {
            const s = buildEncoderBranch({
                ...base,
                codec: 'h264',
                impl: 'va',
                rateControl: 'qvbr',
                cpbSeconds: 0.4,
                vaQvbr,
            });
            expect(s).toContain('cpb-size=2421'); // ceil(4841 / 2), not 1936
        }
        const odd = buildEncoderBranch({
            ...base,
            codec: 'h265',
            impl: 'va',
            bitrateKbps: 16001,
            rateControl: 'qvbr',
            cpbSeconds: 0.1,
        });
        expect(odd).toContain('cpb-size=8001');
        // CBR keeps its string (the same flaw there is a follow-up).
        expect(
            buildEncoderBranch({ ...base, codec: 'h264', impl: 'va', cpbSeconds: 0.4 }),
        ).toContain('cpb-size=1936');
    });

    it('a stray quality never reaches the string', () => {
        const s = buildEncoderBranch({
            ...base,
            codec: 'h264',
            impl: 'va',
            rateControl: 'qvbr',
            quality: '30; rm' as unknown as number,
        });
        expect(s).toContain('qpi=25 ');
    });

    it('x264: capped CRF through pass=qual, cap and buffer via properties', () => {
        expect(
            buildEncoderBranch({
                ...base,
                codec: 'h264',
                impl: 'software',
                rateControl: 'qvbr',
                quality: 23,
                cpbSeconds: 0.4,
                h264Profile: 'high',
            }),
        ).toBe(
            'x264enc name=venc_0 tune=zerolatency bitrate=4841 pass=qual quantizer=23 vbv-buf-capacity=400 speed-preset=ultrafast key-int-max=50 bframes=0 option-string="scenecut=40" ! video/x-h264,profile=high ! h264parse config-interval=1',
        );
    });

    it('x264 clamps the quality to x264enc quantizer max 50', () => {
        const s = buildEncoderBranch({
            ...base,
            codec: 'h264',
            impl: 'software',
            rateControl: 'qvbr',
            quality: 51,
        });
        expect(s).toContain('quantizer=50');
    });

    it('x265: capped CRF in the option-string', () => {
        const s = buildEncoderBranch({
            ...base,
            codec: 'h265',
            impl: 'software',
            rateControl: 'qvbr',
            quality: 28,
        });
        expect(s).toContain('option-string="crf=28:vbv-maxrate=4841:vbv-bufsize=4841:scenecut=40"');
        expect(s).not.toContain('strict-cbr');
    });

    it('v4l2 ignores QVBR exactly as it ignores CBR (VBR pinned)', () => {
        const opts = { ...base, codec: 'h264', impl: 'v4l2' } as const;
        expect(buildEncoderBranch({ ...opts, rateControl: 'qvbr' })).toBe(
            buildEncoderBranch({ ...opts, rateControl: 'cbr' }),
        );
    });

    it('svtav1: capped CRF (crf + mbr, no overshoot); CBR/VBR unchanged', () => {
        const opts = { ...base, codec: 'av1', impl: 'software' } as const;
        expect(buildEncoderBranch({ ...opts, rateControl: 'qvbr', quality: 30 })).toBe(
            'svtav1enc name=venc_0 crf=30 preset=10 parameters-string="mbr=4841:mbr-overshoot-pct=0" ! av1parse',
        );
        expect(buildEncoderBranch({ ...opts, rateControl: 'cbr' })).toBe(
            'svtav1enc name=venc_0 target-bitrate=4841 preset=10 ! av1parse',
        );
    });

    it('VA-API CBR and VBR strings are unchanged', () => {
        expect(buildEncoderBranch({ ...base, codec: 'h264', impl: 'va' })).toBe(
            'vah264enc name=venc_0 bitrate=4841 rate-control=cbr target-usage=7 key-int-max=50 b-frames=0 cpb-size=4841 ! h264parse config-interval=1',
        );
        expect(buildEncoderBranch({ ...base, codec: 'h264', impl: 'va', rateControl: 'vbr' })).toBe(
            'vah264enc name=venc_0 bitrate=4841 rate-control=vbr target-usage=7 key-int-max=50 b-frames=0 cpb-size=7262 ! h264parse config-interval=1',
        );
    });
});

describe('readQvbrQuality', () => {
    it('rounds and clamps to 1–51; blank or junk is undefined', () => {
        expect(readQvbrQuality(24.6)).toBe(25);
        expect(readQvbrQuality('30')).toBe(30);
        expect(readQvbrQuality(0)).toBe(1);
        expect(readQvbrQuality(80)).toBe(51);
        expect(readQvbrQuality('')).toBeUndefined();
        expect(readQvbrQuality(undefined)).toBeUndefined();
        expect(readQvbrQuality('abc')).toBeUndefined();
    });
});

describe('buildEncoderBranch CQ (quality, no cap)', () => {
    const base = {
        bitrateKbps: 4841,
        kif: 50,
        name: 'venc_0',
        rateControl: 'cq',
        quality: 26,
    } as const;

    it('VA-API runs ICQ: qpi alone, no bitrate and no CPB', () => {
        expect(buildEncoderBranch({ ...base, codec: 'h264', impl: 'va' })).toBe(
            'vah264enc name=venc_0 rate-control=icq qpi=26 target-usage=7 key-int-max=50 b-frames=0 ! h264parse config-interval=1',
        );
        expect(
            buildEncoderBranch({ ...base, codec: 'h264', impl: 'va', h264Profile: 'main' }),
        ).toContain('b-frames=0 ! video/x-h264,profile=main ! h264parse');
        expect(buildEncoderBranch({ ...base, codec: 'h265', impl: 'va', cpbSeconds: 0.4 })).toBe(
            'vah265enc name=venc_0 rate-control=icq qpi=26 target-usage=7 key-int-max=50 b-frames=0 ! h265parse config-interval=1',
        );
    });

    it('VA-API without ICQ falls back to QVBR at the bitrate (and capped VBR without that)', () => {
        const va = { ...base, codec: 'h264', impl: 'va', vaIcq: false } as const;
        expect(buildEncoderBranch(va)).toContain(
            'bitrate=4841 rate-control=qvbr target-percentage=100 qpi=26',
        );
        expect(buildEncoderBranch({ ...va, vaQvbr: false })).toContain(
            'bitrate=4841 rate-control=vbr target-percentage=100',
        );
        expect(buildEncoderBranch({ ...base, codec: 'av1', impl: 'va' })).toContain(
            'rate-control=vbr target-percentage=100',
        );
    });

    it('x264/x265 run CRF with no working cap; AV1 keeps the cap', () => {
        // x264enc's pass=qual always sets a VBV cap: 50 Mbps keeps the level sane.
        expect(buildEncoderBranch({ ...base, codec: 'h264', impl: 'software' })).toBe(
            'x264enc name=venc_0 tune=zerolatency bitrate=50000 pass=qual quantizer=26 speed-preset=ultrafast key-int-max=50 bframes=0 option-string="scenecut=40" ! h264parse config-interval=1',
        );
        expect(buildEncoderBranch({ ...base, codec: 'h265', impl: 'software' })).toBe(
            'x265enc name=venc_0 bitrate=4841 tune=zerolatency speed-preset=ultrafast key-int-max=50 option-string="crf=26:scenecut=40" ! h265parse config-interval=1',
        );
        // Auto has no AV1 model: CQ there runs as capped quality.
        expect(buildEncoderBranch({ ...base, codec: 'av1', impl: 'software' })).toBe(
            'svtav1enc name=venc_0 crf=26 preset=10 parameters-string="mbr=4841:mbr-overshoot-pct=0" ! av1parse',
        );
    });

    it('takes the VBR tuning like the capped mode', () => {
        const tuning = { bFrames: 2, refFrames: 3, trellis: 'on' } as const;
        expect(buildEncoderBranch({ ...base, codec: 'h264', impl: 'va', tuning })).toContain(
            'rate-control=icq qpi=26 target-usage=7 key-int-max=50 b-frames=2 ref-frames=3 trellis=true !',
        );
        expect(buildEncoderBranch({ ...base, codec: 'h265', impl: 'software', tuning })).toContain(
            'option-string="crf=26:scenecut=40:bframes=2:open-gop=0:rc-lookahead=3:cutree=1:ref=3:rdoq-level=2"',
        );
    });
});

describe('effectiveRateControl', () => {
    const qvbr = { rateControl: 'qvbr' } as const;
    it('names what each impl runs for CQ', () => {
        const cq = { rateControl: 'cq' } as const;
        expect(effectiveRateControl({ ...cq, codec: 'h264', impl: 'va' })).toBe('cq');
        expect(effectiveRateControl({ ...cq, codec: 'h265', impl: 'va', vaIcq: false })).toBe(
            'qvbr',
        );
        expect(
            effectiveRateControl({ ...cq, codec: 'h265', impl: 'va', vaIcq: false, vaQvbr: false }),
        ).toBe('capped-vbr');
        expect(effectiveRateControl({ ...cq, codec: 'av1', impl: 'va' })).toBe('capped-vbr');
        expect(effectiveRateControl({ ...cq, codec: 'h264', impl: 'software' })).toBe('cq');
        expect(effectiveRateControl({ ...cq, codec: 'av1', impl: 'software' })).toBe('qvbr');
        expect(effectiveRateControl({ ...cq, codec: 'h264', impl: 'v4l2' })).toBe('vbr');
    });
    it('names what each impl runs for QVBR', () => {
        expect(effectiveRateControl({ ...qvbr, codec: 'h264', impl: 'va' })).toBe('qvbr');
        expect(effectiveRateControl({ ...qvbr, codec: 'h265', impl: 'va', vaQvbr: false })).toBe(
            'capped-vbr',
        );
        expect(effectiveRateControl({ ...qvbr, codec: 'av1', impl: 'va' })).toBe('capped-vbr');
        expect(effectiveRateControl({ ...qvbr, codec: 'h264', impl: 'software' })).toBe('qvbr');
        expect(effectiveRateControl({ ...qvbr, codec: 'av1', impl: 'software' })).toBe('qvbr');
        expect(effectiveRateControl({ ...qvbr, codec: 'h264', impl: 'v4l2' })).toBe('vbr');
    });
    it('V4L2 is VBR whatever is asked; CBR is the default elsewhere', () => {
        expect(effectiveRateControl({ codec: 'h264', impl: 'v4l2', rateControl: 'cbr' })).toBe(
            'vbr',
        );
        expect(effectiveRateControl({ codec: 'h264', impl: 'va' })).toBe('cbr');
        expect(effectiveRateControl({ codec: 'h264', impl: 'va', rateControl: 'vbr' })).toBe('vbr');
    });
});
