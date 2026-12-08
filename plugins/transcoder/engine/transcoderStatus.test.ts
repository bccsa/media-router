import { describe, expect, it } from 'vitest';
import {
    rcFallbackWarning,
    renditionStatLabel,
    renditionSummary,
    throughputSection,
} from './transcoderStatus.js';

const sample = (kbps: number, bytes = 0) =>
    ({ bitrateKbps: kbps, totalBytes: bytes, intervalMs: 1000 }) as any;

describe('renditionSummary', () => {
    it('lists resolution@bitrate and flags only overridden knobs', () => {
        const outputs: any = [
            {
                rendition: {
                    width: 1920,
                    height: 1080,
                    bitrate: 5000,
                    encoderImpl: 'v4l2',
                    rateControl: 'cbr',
                },
                encode: {
                    codec: 'h264',
                    impl: 'v4l2',
                    rateControl: 'cbr',
                    speedPreset: 'superfast',
                    h264Profile: 'auto',
                    sceneCut: 40,
                },
            },
            {
                rendition: { width: 854, height: 480, bitrate: 1200 },
                encode: {
                    codec: 'h264',
                    impl: 'software',
                    rateControl: 'vbr',
                    speedPreset: 'medium',
                    h264Profile: 'baseline',
                    sceneCut: 30,
                },
            },
        ];
        // The tag is what runs: V4L2 pins VBR, so a cbr override reads vbr.
        expect(renditionSummary(outputs)).toBe('1920x1080@5000k [v4l2, vbr], 854x480@1200k');
    });

    it('tags a quality override only when the rendition really runs QVBR', () => {
        const row = (rateControl: string, codec = 'h264', impl = 'va', vaQvbr = true): any => ({
            rendition: { width: 1280, height: 720, bitrate: 2500, rateControl, quality: 20 },
            encode: { codec, impl, rateControl, quality: 20, vaQvbr },
        });
        expect(
            renditionSummary([
                row('qvbr'),
                row('cbr'),
                row('qvbr', 'h264', 'va', false),
                row('qvbr', 'av1', 'va'),
                row('qvbr', 'av1', 'software'),
                row('qvbr', 'h264', 'v4l2'),
                row('qvbr', 'h265', 'software'),
            ])
                .split(/, (?=1280x720)/)
                .map((s) => s.replace('1280x720@2500k ', '')),
        ).toEqual([
            '[qvbr, q20]',
            '[cbr]',
            '[capped-vbr]',
            '[capped-vbr]',
            '[qvbr, q20]',
            '[vbr]',
            '[qvbr, q20]',
        ]);
    });

    it('shows the resolved quality on every QVBR rendition, set or Auto, override or inherited', () => {
        const row = (rendition: object, encode: object): any => ({
            rendition: { width: 1920, height: 1080, bitrate: 4841, ...rendition },
            encode: {
                codec: 'h264',
                impl: 'software',
                rateControl: 'qvbr',
                quality: 26,
                ...encode,
            },
        });
        expect(
            renditionSummary([
                row({}, {}), // the module's Auto, inherited
                row({ rateControl: 'qvbr' }, { quality: 18 }),
                row({}, { rateControl: 'vbr' }),
            ]),
        ).toBe('1920x1080@4841k [q26], 1920x1080@4841k [qvbr, q18], 1920x1080@4841k');
    });

    it('tags the VBR tuning as applied, not as stored', () => {
        const tuning = { bFrames: 2, refFrames: 4, trellis: 'on', minQp: 0, maxQp: 51 };
        const row = (encode: object, rendition: object = {}): any => ({
            rendition: { width: 1920, height: 1080, bitrate: 4841, ...rendition },
            encode: {
                codec: 'h264',
                impl: 'va',
                rateControl: 'qvbr',
                h264Profile: 'auto',
                quality: 26,
                vaQvbr: true,
                vaIcq: true,
                tuning,
                ...encode,
            },
        });
        const tags = (o: any) => renditionSummary([o]).replace('1920x1080@4841k', '').trim();
        expect(tags(row({}, { encoderImpl: 'va', rateControl: 'qvbr' }))).toBe(
            '[va, qvbr, q26, b2, ref4, trellis]',
        );
        // VA turns B-frames off at one reference frame; baseline has none.
        expect(tags(row({ tuning: { ...tuning, refFrames: 1 } }))).toBe('[q26, ref1, trellis]');
        expect(tags(row({ h264Profile: 'baseline' }))).toBe('[q26, ref4, trellis]');
        // A CBR rendition runs no tuning, whatever is stored; V4L2 / AV1 neither.
        expect(tags(row({ rateControl: 'cbr' }))).toBe('');
        expect(tags(row({ impl: 'v4l2' }))).toBe('');
        expect(tags(row({ codec: 'av1', impl: 'software' }))).toBe('[q26]');
        // VA holds qpi inside min/max QP (x264's CRF is not a QP).
        const bounded = { tuning: { minQp: 28, maxQp: 40 } };
        expect(tags(row(bounded))).toBe('[q28, qp28-40]');
        expect(tags(row({ ...bounded, impl: 'software' }))).toBe('[q26, qp28-40]');
        // x264-only knobs: lookahead and psy tuning.
        const sw = { impl: 'software', tuning: { lookahead: 40, psyTune: 'film' } };
        expect(tags(row(sw))).toBe('[q26, la40, film]');
        expect(tags(row({ ...sw, impl: 'va' }))).toBe('[q26]');
        // As the encoder runs it: x264's quantizer stops at 50, x265 B-frames
        // deepen the lookahead past them.
        expect(tags(row({ impl: 'software', quality: 51, tuning: {} }))).toBe('[q50]');
        const x265 = { codec: 'h265', impl: 'software', quality: 23, tuning: { bFrames: 3 } };
        expect(tags(row(x265))).toBe('[q23, b3, la4]');
    });

    it('tags a CQ rendition with its rate control and quality, fallback included', () => {
        const cq = (encode: Record<string, unknown>): any => [
            {
                rendition: { width: 1920, height: 1080, bitrate: 4841, rateControl: 'cq' },
                encode: {
                    codec: 'h264',
                    impl: 'va',
                    rateControl: 'cq',
                    quality: 26,
                    vaQvbr: true,
                    vaIcq: true,
                    tuning: { bFrames: 2, refFrames: 3, trellis: 'on' },
                    ...encode,
                },
            },
        ];
        expect(renditionSummary(cq({}))).toBe('1920x1080@4841k [cq, q26, b2, ref3, trellis]');
        expect(renditionSummary(cq({ impl: 'software' }))).toBe(
            '1920x1080@4841k [cq, q26, b2, ref3, trellis]',
        );
        // No ICQ in the driver: capped quality at the bitrate.
        expect(renditionSummary(cq({ vaIcq: false }))).toBe(
            '1920x1080@4841k [qvbr, q26, b2, ref3, trellis]',
        );
    });

    it('warns only for quality renditions that fell back', () => {
        const out = (
            name: string,
            codec: string,
            vaQvbr: boolean,
            rateControl = 'qvbr',
            vaIcq = true,
            impl = 'va',
        ): any => ({
            rendition: { name, width: 1280, height: 720, bitrate: 2500 },
            encode: { codec, impl, rateControl, quality: 25, vaQvbr, vaIcq },
        });
        expect(rcFallbackWarning([out('HD', 'h264', true), out('SD', 'h264', false, 'cbr')])).toBe(
            null,
        );
        expect(rcFallbackWarning([out('HD', 'h264', false), out('AV1', 'av1', true)])).toBe(
            'No VA-API QVBR for HD, AV1: VBR capped at the bitrate, quality ignored',
        );
        // CQ: ICQ present = no warning; without it QVBR at the bitrate; without
        // both capped VBR (one warning, not two). x264/x265 never fall back;
        // AV1 and V4L2 keep a cap.
        expect(rcFallbackWarning([out('HD', 'h264', true, 'cq')])).toBe(null);
        expect(rcFallbackWarning([out('SW', 'h264', false, 'cq', false, 'software')])).toBe(null);
        expect(rcFallbackWarning([out('HD', 'h264', true, 'cq', false)])).toBe(
            'No uncapped quality for HD: held to the bitrate',
        );
        expect(
            rcFallbackWarning([
                out('HD', 'h264', false, 'cq', false),
                out('UHD', 'h265', true, 'cq', false),
            ]),
        ).toBe(
            'No VA-API QVBR for HD: VBR capped at the bitrate, quality ignored; No uncapped quality for UHD: held to the bitrate',
        );
        expect(
            rcFallbackWarning([
                out('AV1', 'av1', true, 'cq', true, 'software'),
                out('Pi', 'h264', true, 'cq', true, 'v4l2'),
            ]),
        ).toBe('No uncapped quality for AV1, Pi: held to the bitrate');
    });
});

describe('renditionStatLabel', () => {
    it('formats a known rendition and falls back to an ordinal', () => {
        expect(renditionStatLabel({ width: 1280, height: 720, bitrate: 2500 } as any, 0)).toBe(
            '1280x720 @ 2500k',
        );
        expect(renditionStatLabel(undefined, 2)).toBe('Rendition 3');
    });
});

describe('throughputSection', () => {
    it('emits one Mbps row per sink with a sample, then Total and Total Bytes', () => {
        const { fields, data } = throughputSection(
            ['busout_40100', 'busout_40101'],
            [{ width: 1920, height: 1080, bitrate: 5000 } as any, undefined],
            sample(6250, 2 * 1024 * 1024),
            { busout_40100: sample(5010) },
        );
        expect(fields.map((f) => f.key)).toEqual(['r0', 'total', 'totalBytes']);
        expect(fields[0].label).toBe('1920x1080 @ 5000k');
        expect(data).toEqual({ r0: 5.01, total: 6.25, totalBytes: '2.0 MB' });
    });
});
