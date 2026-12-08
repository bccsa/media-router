import { describe, expect, it } from 'vitest';

import { QVBR_QUALITY_DEFAULT } from './encoderElements';
import { QUALITY_AUTO, autoQuality, readQualitySetting, resolveQuality } from './encoderQuality';

describe('readQualitySetting', () => {
    it('keeps 0 (Auto)', () => {
        expect(readQualitySetting(0)).toBe(QUALITY_AUTO);
        expect(readQualitySetting('0')).toBe(QUALITY_AUTO);
    });

    it('blank or non-numeric is undefined (inherit)', () => {
        expect(readQualitySetting('')).toBeUndefined();
        expect(readQualitySetting(undefined)).toBeUndefined();
        expect(readQualitySetting(null)).toBeUndefined();
        expect(readQualitySetting('abc')).toBeUndefined();
        expect(readQualitySetting(NaN)).toBeUndefined();
    });

    it('clamps to 0–51 and rounds', () => {
        expect(readQualitySetting(60)).toBe(51);
        expect(readQualitySetting(-3)).toBe(0);
        expect(readQualitySetting(23.6)).toBe(24);
        expect(readQualitySetting('30')).toBe(30);
    });
});

describe('autoQuality', () => {
    it('1080p50 at 4841 kbps: 26 on H.264, 23 on H.265', () => {
        expect(autoQuality('h264', 4841, 1920, 1080, 50)).toBe(26);
        expect(autoQuality('h265', 4841, 1920, 1080, 50)).toBe(23);
    });

    it('is 23 at 0.1 bits per pixel and moves 3 per doubling', () => {
        // 1280x720x25 = 23.04 Mpx/s: 2304 kbps = 0.1 bpp.
        expect(autoQuality('h264', 2304, 1280, 720, 25)).toBe(23);
        expect(autoQuality('h264', 4608, 1280, 720, 25)).toBe(20);
        expect(autoQuality('h264', 1152, 1280, 720, 25)).toBe(26);
    });

    it('limits H.264 to 16–34 (H.265 3 lower)', () => {
        expect(autoQuality('h264', 100_000, 640, 360, 25)).toBe(16);
        expect(autoQuality('h264', 100, 1920, 1080, 50)).toBe(34);
        expect(autoQuality('h265', 100_000, 640, 360, 25)).toBe(13);
        expect(autoQuality('h265', 100, 1920, 1080, 50)).toBe(31);
    });

    it('falls back to the default for AV1 and unusable sizes', () => {
        expect(QVBR_QUALITY_DEFAULT).toBe(25);
        expect(autoQuality('av1', 4841, 1920, 1080, 50)).toBe(25);
        expect(autoQuality('h264', 0, 1920, 1080, 50)).toBe(25);
        expect(autoQuality('h264', NaN, 1920, 1080, 50)).toBe(25);
        expect(autoQuality('h264', 4841, 0, 1080, 50)).toBe(25);
        expect(autoQuality('h265', 4841, 1920, 1080, 0)).toBe(25);
        expect(autoQuality('h264', -500, 1920, 1080, 50)).toBe(25);
    });
});

describe('resolveQuality', () => {
    it('resolves Auto per rendition, else keeps the setting', () => {
        expect(resolveQuality(QUALITY_AUTO, 'h264', 4841, 1920, 1080, 50)).toBe(26);
        expect(resolveQuality(QUALITY_AUTO, 'h265', 4841, 1920, 1080, 50)).toBe(23);
        expect(resolveQuality(30, 'h264', 4841, 1920, 1080, 50)).toBe(30);
    });
});
