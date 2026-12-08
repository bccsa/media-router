/**
 * The encoders' rate-control modes and the QVBR quality value: what each mode
 * means, how untrusted config is read, and what actually runs per impl. Split
 * from `encoderElements.ts` so the tuning helpers can use it without a cycle.
 */

import { readClampedNumber } from './configNumber.js';
import type { CodecId, ImplId } from './encoderElements.js';

/**
 * CBR (constant bitrate): fixed-bandwidth UDP/MPEG-TS can't absorb the bursts a
 * VBR encoder emits on fast motion — they overrun the downstream jitter buffer
 * and read as packet loss. CBR caps the peak at the target and, on VA-API and
 * x265 (`strict-cbr`), pads to hold the rate. `cpbSeconds` sets the buffer. VBR
 * targets the bitrate as the AVERAGE with a 1.5x peak. The V4L2 (bcm2835) path
 * pins VBR — see `buildV4l2ExtraControls`.
 *
 * x264 exception (GStreamer >= 1.26, a follow-up fixes it): x264enc assigns its
 * own `nal-hrd` property after the option-string (so `nal-hrd=cbr` there is
 * dead) and its `pass` switch overwrites the option-string VBV with vbv-maxrate
 * = bitrate, vbv-bufsize = 600 ms. x264 CBR and VBR are therefore one config
 * today: no padding, peak 1.0x, 600 ms buffer, `cpbSeconds` ignored.
 *
 * QVBR (quality-targeted VBR): the bitrate is a CEILING, not a target — the
 * encoder aims at a quality level (`quality`, CRF-like, lower = better) and
 * spends less than the ceiling on easy content. Peak = bitrate, buffer =
 * bitrate x cpbSeconds, no padding. VA-API maps it to the driver's QVBR mode
 * (or capped VBR without it), x264/x265/svtav1 to capped CRF; V4L2 stays VBR.
 * Intel's QVBR treats the bitrate as a target as much as a cap: with the cap
 * far above what the quality needs it still climbs toward it (measured: q28
 * under a 12000k cap averaged 8.7 Mbps where uncapped q28 took 4.2).
 *
 * CQ (constant quality, no cap): the encoder spends what `quality` needs, so
 * hard scenes can run far above the bitrate, which then only sets Auto's
 * quality. VA-API maps it to the driver's ICQ (QVBR at the bitrate where the
 * driver lacks ICQ, capped VBR without either), x264/x265 to uncapped CRF.
 * AV1 keeps the cap and runs as QVBR: Auto has no AV1 model (it would run
 * every rung at the same CRF) and vaav1enc has no usable ICQ. V4L2 stays
 * VBR. For VOD/recording paths that can take unbounded peaks.
 * See {@link effectiveRateControl}.
 */
export type RateControl = 'cbr' | 'vbr' | 'qvbr' | 'cq';

/** Allowed rate-control modes — also used to validate untrusted config. */
export const RATE_CONTROLS: RateControl[] = ['cbr', 'vbr', 'qvbr', 'cq'];

/** Does this mode encode to a quality (`quality` applies, Auto resolves)? */
export function isQualityMode(rc: RateControl | EffectiveRateControl | undefined): boolean {
    return rc === 'qvbr' || rc === 'cq';
}

/** QVBR quality when none is configured (CRF-like scale, lower = better). */
export const QVBR_QUALITY_DEFAULT = 25;

/**
 * Read a QVBR quality value from untrusted config: rounded and clamped to 1–51
 * (VA-API `qpi` / x265 CRF range); blank or non-numeric = `undefined`.
 */
export function readQvbrQuality(value: unknown): number | undefined {
    return readClampedNumber(value, 1, 51, true);
}

/**
 * The rate control the encoder actually runs — what status text must show.
 * `capped-vbr` is VA-API VBR with target-percentage=100 (peak = bitrate): QVBR
 * where the driver lacks it, and always on `vaav1enc` (its QVBR quality is a
 * 0–255 qindex, not this 1–51 scale). V4L2 is always VBR. CQ on VA-API runs
 * ICQ where the driver has it (`vaIcq`), else falls back as QVBR does, so it
 * keeps a cap at the bitrate; AV1 CQ runs as QVBR on every impl.
 */
export type EffectiveRateControl = RateControl | 'capped-vbr';

export function effectiveRateControl(opts: {
    codec: CodecId;
    impl: ImplId;
    rateControl?: RateControl;
    vaQvbr?: boolean;
    vaIcq?: boolean;
}): EffectiveRateControl {
    const { codec, impl, rateControl, vaQvbr = true, vaIcq = true } = opts;
    if (impl === 'v4l2') return 'vbr';
    if (rateControl === 'vbr') return 'vbr';
    if (!isQualityMode(rateControl)) return 'cbr';
    if (impl !== 'va') return codec === 'av1' ? 'qvbr' : (rateControl as RateControl);
    if (rateControl === 'cq' && vaIcq && codec !== 'av1') return 'cq';
    return vaQvbr && codec !== 'av1' ? 'qvbr' : 'capped-vbr';
}
