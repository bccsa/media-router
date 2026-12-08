import { describe, expect, it } from 'vitest';

import {
    UNTUNED,
    VBR_TUNING_DEFAULTS,
    appliedQuality,
    appliedTuning,
    encoderAsRun,
    readVbrTuning,
    tuningTags,
    type VbrTuning,
} from './encoderTuning';

const FULL: VbrTuning = {
    bFrames: 2,
    refFrames: 4,
    trellis: 'on',
    minQp: 10,
    maxQp: 40,
    lookahead: 20,
    psyTune: 'film',
};

describe('readVbrTuning', () => {
    it('reads nothing from an empty object (all defaults)', () => {
        expect(readVbrTuning({})).toEqual({});
    });

    it('keeps valid values', () => {
        expect(readVbrTuning({ ...FULL })).toEqual(FULL);
    });

    it('drops junk: words, NaN, null, blanks, unknown enum values, off-list lookaheads', () => {
        expect(
            readVbrTuning({
                bFrames: 'two',
                refFrames: NaN,
                trellis: 'max',
                minQp: null,
                maxQp: '',
                lookahead: 15,
                psyTune: 'psnr',
            }),
        ).toEqual({});
        expect(readVbrTuning({ trellis: true, psyTune: 3, lookahead: 'abc' })).toEqual({});
    });

    it('clamps out-of-range numbers', () => {
        expect(readVbrTuning({ bFrames: 9, refFrames: 8, minQp: 70, maxQp: 60 })).toEqual({
            bFrames: 3,
            refFrames: 5,
            minQp: 51,
            maxQp: 51,
        });
        expect(readVbrTuning({ bFrames: -1, refFrames: -2 })).toEqual({ bFrames: 0, refFrames: 0 });
    });

    it('reads a max QP of 0 or below as no limit (0 would blow far past the cap)', () => {
        expect(readVbrTuning({ maxQp: 0 })).toEqual({});
        expect(readVbrTuning({ maxQp: -5 })).toEqual({});
        expect(readVbrTuning({ maxQp: 0.4 })).toEqual({});
        expect(readVbrTuning({ maxQp: 1 })).toEqual({ maxQp: 1 });
    });

    it('accepts numeric strings (hand-edited profiles) and rounds', () => {
        expect(readVbrTuning({ bFrames: '2', lookahead: '40', maxQp: '38', minQp: 17.6 })).toEqual({
            bFrames: 2,
            lookahead: 40,
            maxQp: 38,
            minQp: 18,
        });
    });
});

describe('appliedTuning', () => {
    const base = { codec: 'h264', impl: 'software', rc: 'vbr' } as const;

    it('is all defaults when omitted', () => {
        expect(appliedTuning(base)).toEqual(UNTUNED);
    });

    it('keeps every setting on x264 VBR and QVBR', () => {
        expect(appliedTuning({ ...base, tuning: FULL })).toEqual(FULL);
        expect(appliedTuning({ ...base, rc: 'qvbr', tuning: FULL })).toEqual(FULL);
    });

    it('ignores the tuning under CBR, on V4L2 and on AV1', () => {
        expect(appliedTuning({ ...base, rc: 'cbr', tuning: FULL })).toEqual(UNTUNED);
        expect(appliedTuning({ ...base, impl: 'v4l2', tuning: FULL })).toEqual(UNTUNED);
        expect(appliedTuning({ ...base, codec: 'av1', tuning: FULL })).toEqual(UNTUNED);
        expect(appliedTuning({ ...base, codec: 'av1', impl: 'va', tuning: FULL })).toEqual(UNTUNED);
    });

    it('VA drops lookahead and psy tuning, also in capped VBR', () => {
        const va = appliedTuning({ ...base, impl: 'va', rc: 'capped-vbr', tuning: FULL });
        expect(va).toEqual({ ...FULL, lookahead: 0, psyTune: 'none' });
    });

    it('VA turns B-frames off at one reference frame (two keep them)', () => {
        const t = { ...FULL, refFrames: 1 };
        expect(appliedTuning({ ...base, impl: 'va', tuning: t }).bFrames).toBe(0);
        expect(appliedTuning({ ...base, tuning: t }).bFrames).toBe(2); // x264 keeps them
        const two = appliedTuning({ ...base, impl: 'va', tuning: { ...FULL, refFrames: 2 } });
        expect(two.bFrames).toBe(2);
    });

    it('VA H.265 has no trellis; VA H.264 and x265 keep it', () => {
        const h265 = { ...base, codec: 'h265' } as const;
        expect(appliedTuning({ ...h265, impl: 'va', tuning: FULL }).trellis).toBe('default');
        expect(appliedTuning({ ...base, impl: 'va', tuning: FULL }).trellis).toBe('on');
        expect(appliedTuning({ ...h265, tuning: FULL }).trellis).toBe('on');
    });

    it('x265 drops psy tuning but keeps lookahead', () => {
        const t = appliedTuning({ ...base, codec: 'h265', tuning: FULL });
        expect(t).toEqual({ ...FULL, psyTune: 'none' });
    });

    it('x265 B-frames deepen the lookahead to at least B-frames + 1 (x264 and VA untouched)', () => {
        const h265 = { ...base, codec: 'h265' } as const;
        expect(appliedTuning({ ...h265, tuning: { bFrames: 3 } }).lookahead).toBe(4);
        expect(appliedTuning({ ...h265, tuning: { bFrames: 3, lookahead: 10 } }).lookahead).toBe(
            10,
        );
        expect(appliedTuning({ ...base, tuning: { bFrames: 3 } }).lookahead).toBe(0);
        expect(appliedTuning({ ...h265, impl: 'va', tuning: { bFrames: 3 } }).lookahead).toBe(0);
    });

    it('H.264 baseline has no B-frames, on every impl; main keeps them', () => {
        for (const impl of ['software', 'va'] as const) {
            const t = appliedTuning({ ...base, impl, h264Profile: 'baseline', tuning: FULL });
            expect(t.bFrames).toBe(0);
        }
        expect(appliedTuning({ ...base, h264Profile: 'main', tuning: FULL }).bFrames).toBe(2);
        // H.265 has no H.264 profile.
        const h265 = appliedTuning({
            ...base,
            codec: 'h265',
            h264Profile: 'baseline',
            tuning: FULL,
        });
        expect(h265.bFrames).toBe(2);
    });

    it('drops a min QP above the max QP', () => {
        const t = appliedTuning({ ...base, tuning: { minQp: 40, maxQp: 30 } });
        expect(t.minQp).toBe(0);
        expect(t.maxQp).toBe(30);
    });

    it('re-reads its input: an explicit undefined or junk never reaches the result', () => {
        const junk = { bFrames: undefined, refFrames: 'x', maxQp: 99 } as unknown as VbrTuning;
        expect(appliedTuning({ ...base, tuning: junk })).toEqual({
            ...UNTUNED,
            maxQp: 51,
        });
    });

    it('never mutates the defaults', () => {
        appliedTuning({ ...base, impl: 'va', tuning: FULL });
        appliedTuning({ ...base, impl: 'va', tuning: VBR_TUNING_DEFAULTS });
        expect(VBR_TUNING_DEFAULTS).toEqual({
            ...UNTUNED,
            bFrames: 2,
            refFrames: 3,
            trellis: 'on',
        });
        expect(UNTUNED).toEqual({
            bFrames: 0,
            refFrames: 0,
            trellis: 'default',
            minQp: 0,
            maxQp: 51,
            lookahead: 0,
            psyTune: 'none',
        });
    });
});

describe('appliedQuality', () => {
    const qp = { ...UNTUNED, minQp: 20, maxQp: 30 };

    it('VA holds qpi inside min/max QP', () => {
        expect(appliedQuality(15, 'h264', 'va', qp)).toBe(20);
        expect(appliedQuality(35, 'h265', 'va', qp)).toBe(30);
        expect(appliedQuality(25, 'h264', 'va', qp)).toBe(25);
    });

    it('never sends VA a quality factor below 1', () => {
        expect(appliedQuality(1, 'h264', 'va', UNTUNED)).toBe(1);
        expect(appliedQuality(0, 'h264', 'va', UNTUNED)).toBe(1);
    });

    it('leaves the quality alone at default QP limits and in software (CRF is not a QP)', () => {
        expect(appliedQuality(51, 'h264', 'va', UNTUNED)).toBe(51);
        expect(appliedQuality(15, 'h264', 'software', qp)).toBe(15);
        expect(appliedQuality(51, 'h265', 'software', qp)).toBe(51);
    });

    it("caps x264 at 50, its quantizer's maximum", () => {
        expect(appliedQuality(51, 'h264', 'software', UNTUNED)).toBe(50);
    });
});

describe('tuningTags', () => {
    it('has no tags at defaults', () => {
        expect(tuningTags(UNTUNED)).toEqual([]);
    });

    it('tags every setting off its default', () => {
        expect(tuningTags(FULL)).toEqual(['b2', 'ref4', 'trellis', 'qp10-40', 'la20', 'film']);
    });

    it('tags trellis off and a one-sided QP range', () => {
        const t = { ...UNTUNED, trellis: 'off', minQp: 18 } as const;
        expect(tuningTags(t)).toEqual(['no-trellis', 'qp18-51']);
        expect(tuningTags({ ...UNTUNED, maxQp: 44 })).toEqual(['qp0-44']);
    });
});

describe('encoderAsRun', () => {
    it('gives the rate control, tuning and quality the launch string runs', () => {
        expect(
            encoderAsRun({
                codec: 'h264',
                impl: 'va',
                rateControl: 'qvbr',
                quality: 45,
                tuning: { bFrames: 2, maxQp: 35 },
            }),
        ).toEqual({
            rc: 'qvbr',
            tuning: { ...UNTUNED, bFrames: 2, maxQp: 35 },
            quality: 35,
        });
    });

    it('ignores tuning under CBR, on V4L2 and on VA without QVBR keeps it (capped VBR)', () => {
        const tuning = { bFrames: 2 };
        expect(encoderAsRun({ codec: 'h264', impl: 'va', tuning }).tuning.bFrames).toBe(0);
        const v4l2 = encoderAsRun({ codec: 'h264', impl: 'v4l2', rateControl: 'qvbr', tuning });
        expect(v4l2).toMatchObject({ rc: 'vbr', tuning: UNTUNED });
        const capped = { codec: 'h264', impl: 'va', rateControl: 'qvbr', vaQvbr: false } as const;
        expect(encoderAsRun({ ...capped, tuning })).toMatchObject({ rc: 'capped-vbr' });
        expect(encoderAsRun({ ...capped, tuning }).tuning.bFrames).toBe(2);
    });

    it('re-validates quality: blank or junk is the default 25, x264 runs at most 50', () => {
        expect(encoderAsRun({ codec: 'h264', impl: 'software' }).quality).toBe(25);
        const junk = 'x' as unknown as number;
        expect(encoderAsRun({ codec: 'h264', impl: 'software', quality: junk }).quality).toBe(25);
        expect(encoderAsRun({ codec: 'h264', impl: 'software', quality: 51 }).quality).toBe(50);
        expect(encoderAsRun({ codec: 'h265', impl: 'software', quality: 51 }).quality).toBe(51);
    });
});
