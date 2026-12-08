/**
 * Per-rendition VBR quality tuning: B-frames, reference frames, trellis, QP
 * limits, lookahead and psy tuning. They let a VBR or capped-quality rendition
 * be tuned for VOD-grade quality while still encoding in real time.
 *
 * {@link UNTUNED} is what the encoders ran before these settings existed, and
 * a builder emits a setting only when it differs from it, so CBR (and any
 * caller that passes no tuning) keeps a byte-identical launch string. A plugin
 * that offers the settings fills a rendition's blanks from
 * {@link VBR_TUNING_DEFAULTS}, the VOD recipe.
 *
 * They apply only to an effective `vbr` / `qvbr` / `cq` / `capped-vbr` rendition on
 * VA-API or software, for H.264 / H.265 ({@link appliedTuning}); elsewhere a
 * stored value is ignored (hiding a field in the UI doesn't clear it).
 *
 * Type-only imports from `encoderElements.ts`, which imports this file.
 */

import { readClampedNumber, readEnum } from './configNumber.js';
import type { CodecId, H264Profile, ImplId } from './encoderElements.js';
import {
    QVBR_QUALITY_DEFAULT,
    effectiveRateControl,
    readQvbrQuality,
    type EffectiveRateControl,
    type RateControl,
} from './encoderRateControl.js';

export type TrellisChoice = 'default' | 'off' | 'on';
export type PsyTune = 'none' | 'film' | 'animation' | 'grain';

export const TRELLIS_CHOICES: readonly TrellisChoice[] = ['default', 'off', 'on'];
export const PSY_TUNES: readonly PsyTune[] = ['none', 'film', 'animation', 'grain'];
/** Lookahead depths offered, in frames (0 = off, as `tune=zerolatency` sets). */
export const LOOKAHEADS: readonly number[] = [0, 10, 20, 40, 60];

export interface VbrTuning {
    /** B-frames between references, 0–3 (0 = none, today's behaviour). */
    bFrames: number;
    /** Reference frames, 1–5; 0 = the encoder's own default. */
    refFrames: number;
    /** Trellis quantisation; 'default' leaves the encoder's choice. */
    trellis: TrellisChoice;
    /** Lowest QP the encoder may use, 1–51; 0 = no limit. */
    minQp: number;
    /** Highest QP the encoder may use, 1–50; 51 = no limit. */
    maxQp: number;
    /** Rate-control lookahead in frames, one of {@link LOOKAHEADS}; software only. */
    lookahead: number;
    /** x264 psychovisual tuning; x264 only. */
    psyTune: PsyTune;
}

/** No tuning: what the encoders ran before these settings existed. CBR, V4L2
 *  and AV1 always run it, and `appliedTuning` fills a blank from it. */
export const UNTUNED: Readonly<VbrTuning> = {
    bFrames: 0,
    refFrames: 0,
    trellis: 'default',
    minQp: 0,
    maxQp: 51,
    lookahead: 0,
    psyTune: 'none',
};

/**
 * The defaults of a VBR / capped-quality rendition: B-frames 2, reference
 * frames 3, trellis on. Measured on an Intel iGPU (1080p50 ladder): the best
 * worst-frame quality per bit for no measurable GPU time and ~4 ms of delay.
 * They are the transcoder manifest's defaults; `appliedTuning` still drops
 * what an encoder or profile can't take.
 */
export const VBR_TUNING_DEFAULTS: Readonly<VbrTuning> = {
    ...UNTUNED,
    bFrames: 2,
    refFrames: 3,
    trellis: 'on',
};

/**
 * Read the tuning fields from one untrusted rendition object. A missing or
 * invalid value is left out (= its default), so junk never reaches a string.
 */
export function readVbrTuning(raw: Record<string, unknown>): Partial<VbrTuning> {
    const out: Partial<VbrTuning> = {
        bFrames: readClampedNumber(raw.bFrames, 0, 3, true),
        refFrames: readClampedNumber(raw.refFrames, 0, 5, true),
        trellis: readEnum(raw.trellis, TRELLIS_CHOICES),
        minQp: readClampedNumber(raw.minQp, 0, 51, true),
        // 0 would cap every frame at QP 0 (several times the rate cap): read
        // it, and anything below, as "no limit".
        maxQp: readClampedNumber(raw.maxQp, 0, 51, true) || undefined,
        lookahead: LOOKAHEADS.includes(Number(raw.lookahead)) ? Number(raw.lookahead) : undefined,
        psyTune: readEnum(raw.psyTune, PSY_TUNES),
    };
    for (const k of Object.keys(out) as Array<keyof VbrTuning>) {
        if (out[k] === undefined) delete out[k];
    }
    return out;
}

/**
 * The tuning the encoder actually runs. {@link UNTUNED} when the rendition is
 * not tunable (CBR, V4L2, AV1). Otherwise the settings (a blank = untuned),
 * minus what this encoder or profile can't take:
 * - VA has no lookahead or psy tuning; x265 has no psy tuning;
 * - VA turns B-frames off at one reference frame, and its H.265 drivers
 *   have no trellis (vah265enc drops it: measured on Intel iHD);
 * - H.264 baseline has no B-frames;
 * - x265 needs a lookahead deeper than its B-frames (it won't start
 *   otherwise), so B-frames raise it to at least B-frames + 1;
 * - a min QP above the max QP is dropped.
 */
export function appliedTuning(opts: {
    codec: CodecId;
    impl: ImplId;
    rc: EffectiveRateControl;
    h264Profile?: H264Profile;
    tuning?: Partial<VbrTuning>;
}): VbrTuning {
    const { codec, impl, rc, h264Profile } = opts;
    const tunable = rc !== 'cbr' && (impl === 'va' || impl === 'software') && codec !== 'av1';
    if (!tunable) return { ...UNTUNED };
    // Re-read: an explicit `undefined` (or junk) must never reach a string.
    const t: VbrTuning = { ...UNTUNED, ...readVbrTuning(opts.tuning ?? {}) };
    if (impl === 'va') {
        t.lookahead = 0;
        t.psyTune = 'none';
        if (t.refFrames === 1) t.bFrames = 0;
        if (codec === 'h265') t.trellis = 'default';
    }
    if (codec === 'h265') t.psyTune = 'none';
    if (codec === 'h264' && h264Profile === 'baseline') t.bFrames = 0;
    if (impl === 'software' && codec === 'h265' && t.bFrames > 0) {
        t.lookahead = Math.max(t.lookahead, t.bFrames + 1);
    }
    if (t.minQp > t.maxQp) t.minQp = 0;
    return t;
}

/**
 * The QVBR / CQ quality as run: VA-API holds its quality factor (`qpi`, ≥ 1) inside
 * min-qp/max-qp; x264enc's `quantizer` stops at 50. The software encoders'
 * CRF is not a QP, so QP limits don't move it.
 */
export function appliedQuality(
    quality: number,
    codec: CodecId,
    impl: ImplId,
    applied: VbrTuning,
): number {
    if (impl === 'va') return Math.min(applied.maxQp, Math.max(1, applied.minQp, quality));
    if (impl === 'software' && codec === 'h264') return Math.min(50, quality);
    return quality;
}

/** What an encoder branch runs: rate control, tuning and QVBR / CQ quality. */
export interface EncoderAsRun {
    rc: EffectiveRateControl;
    tuning: VbrTuning;
    quality: number;
}

/**
 * Resolve what runs from the configured values: the one place both the launch
 * string (`buildEncoderBranch`) and status text read, so they can't disagree.
 * `quality` is re-validated (1–51, else the default) — Auto must be resolved
 * before this.
 */
export function encoderAsRun(opts: {
    codec: CodecId;
    impl: ImplId;
    rateControl?: RateControl;
    vaQvbr?: boolean;
    vaIcq?: boolean;
    h264Profile?: H264Profile;
    quality?: number;
    tuning?: Partial<VbrTuning>;
}): EncoderAsRun {
    const { codec, impl, h264Profile } = opts;
    const rc = effectiveRateControl({
        codec,
        impl,
        rateControl: opts.rateControl,
        vaQvbr: opts.vaQvbr,
        vaIcq: opts.vaIcq,
    });
    const tuning = appliedTuning({ codec, impl, rc, h264Profile, tuning: opts.tuning });
    const quality = readQvbrQuality(opts.quality) ?? QVBR_QUALITY_DEFAULT;
    return { rc, tuning, quality: appliedQuality(quality, codec, impl, tuning) };
}

/** Status tags for the applied tuning, e.g. `['b2', 'ref4', 'trellis']`;
 *  none when untuned. */
export function tuningTags(applied: VbrTuning): string[] {
    const tags: string[] = [];
    if (applied.bFrames > 0) tags.push(`b${applied.bFrames}`);
    if (applied.refFrames > 0) tags.push(`ref${applied.refFrames}`);
    if (applied.trellis === 'on') tags.push('trellis');
    if (applied.trellis === 'off') tags.push('no-trellis');
    if (applied.minQp > 0 || applied.maxQp < 51) tags.push(`qp${applied.minQp}-${applied.maxQp}`);
    if (applied.lookahead > 0) tags.push(`la${applied.lookahead}`);
    if (applied.psyTune !== 'none') tags.push(applied.psyTune);
    return tags;
}
