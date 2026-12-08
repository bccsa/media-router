/**
 * The VBR tuning in the encoder strings (`buildEncoderBranch` with `tuning`).
 * The untuned strings are pinned in encoderElements.test.ts and the goldens.
 */

import { describe, expect, it } from 'vitest';

import {
    buildEncoderBranch,
    type CodecId,
    type EncoderBranchOptions,
    type ImplId,
    type RateControl,
} from './encoderElements';
import { UNTUNED, type VbrTuning } from './encoderTuning';

const FULL: VbrTuning = {
    bFrames: 2,
    refFrames: 4,
    trellis: 'on',
    minQp: 10,
    maxQp: 40,
    lookahead: 20,
    psyTune: 'film',
};

const BASE = { bitrateKbps: 4000, kif: 50, name: 'venc_0', quality: 26 } as const;

function branch(
    codec: CodecId,
    impl: ImplId,
    rateControl: RateControl,
    tuning?: Partial<VbrTuning>,
    extra: Partial<EncoderBranchOptions> = {},
): string {
    return buildEncoderBranch({ ...BASE, codec, impl, rateControl, tuning, ...extra });
}

/** Every codec × impl × rate control the builder accepts (AV1 has no V4L2). */
const COMBOS = (['h264', 'h265', 'av1'] as const).flatMap((codec) =>
    (['v4l2', 'va', 'software'] as const)
        .filter((impl) => !(codec === 'av1' && impl === 'v4l2'))
        .flatMap((impl) =>
            (['cbr', 'vbr', 'qvbr'] as const).map((rc) => [codec, impl, rc] as const),
        ),
);

describe('VBR tuning: untuned is byte-identical', () => {
    it.each(COMBOS)('%s / %s / %s', (codec, impl, rc) => {
        const plain = branch(codec, impl, rc);
        expect(branch(codec, impl, rc, UNTUNED)).toBe(plain);
        expect(branch(codec, impl, rc, {})).toBe(plain);
        const noQvbr = { vaQvbr: false };
        expect(branch(codec, impl, rc, UNTUNED, noQvbr)).toBe(
            branch(codec, impl, rc, undefined, noQvbr),
        );
    });
});

describe('VBR tuning: ignored where it does not apply', () => {
    it.each(
        COMBOS.filter(([codec, impl, rc]) => rc === 'cbr' || impl === 'v4l2' || codec === 'av1'),
    )('%s / %s / %s', (codec, impl, rc) => {
        expect(branch(codec, impl, rc, FULL)).toBe(branch(codec, impl, rc));
    });
});

describe('VBR tuning: VA-API', () => {
    it('H.264 VBR: b-frames in its slot, the rest after cpb-size', () => {
        expect(branch('h264', 'va', 'vbr', FULL)).toBe(
            'vah264enc name=venc_0 bitrate=4000 rate-control=vbr target-usage=7 key-int-max=50 ' +
                'b-frames=2 cpb-size=6000 ref-frames=4 trellis=true min-qp=10 max-qp=40 ' +
                '! h264parse config-interval=1',
        );
    });

    it('H.265 QVBR: same properties but no trellis, qpi inside the QP limits', () => {
        expect(branch('h265', 'va', 'qvbr', FULL)).toBe(
            'vah265enc name=venc_0 bitrate=4000 rate-control=qvbr target-percentage=100 qpi=26 ' +
                'target-usage=7 key-int-max=50 b-frames=2 cpb-size=4000 ref-frames=4 ' +
                'min-qp=10 max-qp=40 ! h265parse config-interval=1',
        );
        for (const trellis of ['on', 'off'] as const)
            expect(branch('h265', 'va', 'vbr', { trellis })).toBe(branch('h265', 'va', 'vbr'));
    });

    it('min/max QP bound qpi', () => {
        expect(branch('h264', 'va', 'qvbr', { maxQp: 35 }, { quality: 45 })).toContain('qpi=35 ');
        expect(branch('h265', 'va', 'qvbr', { minQp: 18 }, { quality: 5 })).toContain('qpi=18 ');
        // A min above the max is dropped, so only the max bounds qpi.
        const s = branch('h264', 'va', 'qvbr', { minQp: 40, maxQp: 30 }, { quality: 35 });
        expect(s).toContain('qpi=30 ');
        expect(s).not.toContain('min-qp');
        expect(s).toContain('max-qp=30');
    });

    it('each setting alone', () => {
        const va = (t: Partial<VbrTuning>) => branch('h264', 'va', 'vbr', t);
        expect(va({ bFrames: 3 })).toContain('b-frames=3 cpb-size=6000 !');
        expect(va({ refFrames: 2 })).toContain('b-frames=0 cpb-size=6000 ref-frames=2 !');
        expect(va({ trellis: 'off' })).toContain('cpb-size=6000 trellis=false !');
        expect(va({ minQp: 12 })).toContain('cpb-size=6000 min-qp=12 !');
        expect(va({ maxQp: 44 })).toContain('cpb-size=6000 max-qp=44 !');
    });

    it('one reference frame turns B-frames off', () => {
        expect(branch('h265', 'va', 'vbr', { bFrames: 2, refFrames: 1 })).toContain(
            'b-frames=0 cpb-size=6000 ref-frames=1 !',
        );
    });

    it('has no lookahead or psy tuning', () => {
        const s = branch('h264', 'va', 'vbr', { lookahead: 40, psyTune: 'grain' });
        expect(s).toBe(branch('h264', 'va', 'vbr'));
    });

    it('H.264 baseline: no B-frames, the profile caps stay last', () => {
        expect(branch('h264', 'va', 'vbr', FULL, { h264Profile: 'baseline' })).toContain(
            'b-frames=0 cpb-size=6000 ref-frames=4 trellis=true min-qp=10 max-qp=40 ' +
                '! video/x-h264,profile=baseline ! h264parse',
        );
    });

    it('capped VBR (driver without QVBR) is tuned too', () => {
        const s = branch('h264', 'va', 'qvbr', { bFrames: 1 }, { vaQvbr: false });
        expect(s).toContain('rate-control=vbr target-percentage=100');
        expect(s).toContain('b-frames=1 ');
    });
});

describe('VBR tuning: x264', () => {
    it('QVBR: bframes in its slot, element properties, trellis in the option-string', () => {
        expect(branch('h264', 'software', 'qvbr', FULL)).toBe(
            'x264enc name=venc_0 tune=zerolatency bitrate=4000 pass=qual quantizer=26 ' +
                'vbv-buf-capacity=1000 speed-preset=ultrafast key-int-max=50 bframes=2 ref=4 ' +
                'qp-min=10 qp-max=40 rc-lookahead=20 mb-tree=true psy-tune=film ' +
                'option-string="scenecut=40:trellis=2" ! h264parse config-interval=1',
        );
    });

    it('VBR: the same, trellis after the VBV option-string', () => {
        expect(branch('h264', 'software', 'vbr', FULL)).toBe(
            'x264enc name=venc_0 tune=zerolatency bitrate=4000 speed-preset=ultrafast ' +
                'key-int-max=50 bframes=2 ref=4 qp-min=10 qp-max=40 rc-lookahead=20 mb-tree=true ' +
                'psy-tune=film option-string="vbv-maxrate=6000:vbv-bufsize=6000:scenecut=40:trellis=2" ' +
                '! h264parse config-interval=1',
        );
    });

    it('each setting alone', () => {
        const x = (t: Partial<VbrTuning>) => branch('h264', 'software', 'vbr', t);
        expect(x({ bFrames: 3 })).toContain(' bframes=3 option-string=');
        expect(x({ refFrames: 1 })).toContain(' bframes=0 ref=1 option-string=');
        expect(x({ trellis: 'off' })).toContain('scenecut=40:trellis=0"');
        expect(x({ minQp: 12 })).toContain(' bframes=0 qp-min=12 option-string=');
        expect(x({ maxQp: 44 })).toContain(' bframes=0 qp-max=44 option-string=');
        expect(x({ lookahead: 60 })).toContain(
            ' bframes=0 rc-lookahead=60 mb-tree=true option-string=',
        );
        expect(x({ psyTune: 'animation' })).toContain(
            ' bframes=0 psy-tune=animation option-string=',
        );
    });

    it('keeps tune=zerolatency and the interlaced flag after the tuning', () => {
        const s = branch('h264', 'software', 'qvbr', { bFrames: 1 }, { interlacedOutput: true });
        expect(s).toContain('tune=zerolatency');
        expect(s).toContain(' bframes=1 interlaced=true option-string=');
    });

    it('H.264 baseline: no B-frames', () => {
        const s = branch('h264', 'software', 'vbr', FULL, { h264Profile: 'baseline' });
        expect(s).toContain(' bframes=0 ref=4 ');
        expect(s).toContain('! video/x-h264,profile=baseline ! h264parse');
    });
});

describe('VBR tuning: x265 (option-string)', () => {
    const opts = (s: string) => /option-string="([^"]*)"/.exec(s)?.[1];

    it('QVBR: every setting after the rate control', () => {
        expect(branch('h265', 'software', 'qvbr', FULL)).toBe(
            'x265enc name=venc_0 bitrate=4000 tune=zerolatency speed-preset=ultrafast key-int-max=50 ' +
                'option-string="crf=26:vbv-maxrate=4000:vbv-bufsize=4000:scenecut=40:bframes=2:' +
                'open-gop=0:rc-lookahead=20:cutree=1:ref=4:rdoq-level=2:qpmin=10:qpmax=40" ' +
                '! h265parse config-interval=1',
        );
    });

    it('B-frames alone: closed GOPs and a lookahead of bframes + 1 (with cutree)', () => {
        expect(opts(branch('h265', 'software', 'vbr', { bFrames: 3 }))).toBe(
            'vbv-maxrate=6000:vbv-bufsize=6000:scenecut=40:bframes=3:open-gop=0:rc-lookahead=4:cutree=1',
        );
        expect(opts(branch('h265', 'software', 'qvbr', { bFrames: 1 }))).toMatch(
            /:bframes=1:open-gop=0:rc-lookahead=2:cutree=1$/,
        );
    });

    it('B-frames with a lookahead: one rc-lookahead key, at least bframes + 1, cutree on', () => {
        const s = opts(branch('h265', 'software', 'vbr', { bFrames: 3, lookahead: 10 }))!;
        expect(s).toMatch(/:bframes=3:open-gop=0:rc-lookahead=10:cutree=1$/);
        expect(s.match(/rc-lookahead=/g)).toHaveLength(1);
    });

    it('lookahead alone: cutree on, GOPs untouched', () => {
        expect(opts(branch('h265', 'software', 'vbr', { lookahead: 40 }))).toMatch(
            /:scenecut=40:rc-lookahead=40:cutree=1$/,
        );
    });

    it('each other setting alone; no psy tuning', () => {
        const x = (t: Partial<VbrTuning>) => opts(branch('h265', 'software', 'vbr', t));
        expect(x({ refFrames: 5 })).toMatch(/:scenecut=40:ref=5$/);
        expect(x({ trellis: 'on' })).toMatch(/:scenecut=40:rdoq-level=2$/);
        expect(x({ trellis: 'off' })).toMatch(/:scenecut=40:rdoq-level=0$/);
        expect(x({ minQp: 12 })).toMatch(/:scenecut=40:qpmin=12$/);
        expect(x({ maxQp: 44 })).toMatch(/:scenecut=40:qpmax=44$/);
        expect(x({ psyTune: 'grain' })).toMatch(/:scenecut=40$/);
    });
});
