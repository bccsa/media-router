/**
 * The QVBR quality setting and its "Auto" value: a quality worked out from the
 * rendition's bits per pixel, so each rung of a ladder gets a sensible target
 * without the operator picking one per rung.
 */

import { readClampedNumber } from './configNumber.js';
import type { CodecId } from './encoderElements.js';
import { QVBR_QUALITY_DEFAULT } from './encoderRateControl.js';

/** The `quality` value that means "Auto" (see {@link autoQuality}). */
export const QUALITY_AUTO = 0;

/**
 * Read a quality SETTING from untrusted config: 0 = Auto (kept as 0), else
 * rounded and clamped to 1–51; blank or non-numeric = `undefined` (inherit).
 * Use this where config is read; `readQvbrQuality` (1–51) stays the guard on
 * the value that reaches the encoder string.
 */
export function readQualitySetting(value: unknown): number | undefined {
    return readClampedNumber(value, QUALITY_AUTO, 51, true);
}

/**
 * The Auto quality for one rendition. H.264 follows the VOD workflow's
 * bits-per-pixel rule, `round(23 − 3·log2(bpp / 0.1))` limited to 16–34
 * (1080p50 at 4841 kbps → 26). H.265 is 3 lower (it needs about half the
 * H.264 rate at equal quality, and the rule moves 3 per doubling). AV1 and
 * unusable sizes fall back to {@link QVBR_QUALITY_DEFAULT}.
 *
 * `fps` is the frame rate actually encoded (the module framerate is a ceiling:
 * videorate only drops frames).
 */
export function autoQuality(
    codec: CodecId,
    bitrateKbps: number,
    width: number,
    height: number,
    fps: number,
): number {
    const bpp = (bitrateKbps * 1000) / (width * height * fps);
    if (codec === 'av1' || !Number.isFinite(bpp) || bpp <= 0) return QVBR_QUALITY_DEFAULT;
    const h264 = Math.min(34, Math.max(16, Math.round(23 - 3 * Math.log2(bpp / 0.1))));
    return codec === 'h265' ? h264 - 3 : h264;
}

/** The quality a rendition runs at: Auto (0) resolved, else the setting. */
export function resolveQuality(
    setting: number,
    codec: CodecId,
    bitrateKbps: number,
    width: number,
    height: number,
    fps: number,
): number {
    return setting === QUALITY_AUTO ? autoQuality(codec, bitrateKbps, width, height, fps) : setting;
}
