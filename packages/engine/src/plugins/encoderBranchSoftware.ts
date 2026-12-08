/**
 * The software encoder strings (x264 / x265 / SVT-AV1) for `buildEncoderBranch`.
 */

import type { ResolvedBranch } from './encoderElements.js';
import type { VbrTuning } from './encoderTuning.js';

/**
 * x264 CQ's ceiling (kbps). `pass=qual` always sets vbv-maxrate = `bitrate`, so
 * "no cap" is the transcoder's 50 Mbps rendition maximum: above any real need,
 * and x264's automatic level stays usable (1080p50 4.2, smaller rungs 4.1, as
 * the VBV raises it). Its 2 Gbps maximum would make x264 signal the top level,
 * which hardware decoders refuse.
 */
const X264_CQ_CEILING_KBPS = 50000;

/** x264enc / x265enc / svtav1enc fragment. */
export function buildSoftwareBranch(b: ResolvedBranch): string {
    const { codec, bitrateKbps, kif, name, rc, quality, sceneCut, speedPreset, tuning } = b;
    const { vbvMax, cpbKbit } = b;
    if (codec === 'h264') {
        // speed-preset trades CPU for quality. `tune=zerolatency` stays put to
        // hold latency down (no lookahead / B-frames) regardless of preset; a
        // tuned VBR rendition's explicit settings override it (x264Tuning).
        // `scenecut` inserts an adaptive keyframe at detected cuts (x264
        // default 40; 0 = off for strict fixed-GOP ABR alignment).
        // Force the profile via a src capsfilter (x264enc has no `profile`
        // property); x264 then drops CABAC / 8x8dct etc. to comply. 'auto'
        // adds no filter and leaves x264 to pick.
        const profCaps = b.h264Profile === 'auto' ? '' : ` ! video/x-h264,profile=${b.h264Profile}`;
        const ilace = b.interlacedOutput ? ' interlaced=true' : '';
        const { props, opts: tuneOpts } = x264Tuning(tuning);
        if (rc === 'cq') {
            // CRF without a working cap (see X264_CQ_CEILING_KBPS).
            return `x264enc name=${name} tune=zerolatency bitrate=${X264_CQ_CEILING_KBPS} pass=qual quantizer=${quality} speed-preset=${speedPreset} key-int-max=${kif} bframes=${tuning.bFrames}${props}${ilace} option-string="scenecut=${sceneCut}${tuneOpts}"${profCaps} ! h264parse config-interval=1`;
        }
        if (rc === 'qvbr') {
            // Capped CRF. x264enc applies option-string BEFORE its `pass`
            // switch, and `pass=qual` then sets vbv-maxrate = `bitrate` and
            // vbv-bufsize = bitrate x vbv-buf-capacity (ms) itself — so the
            // cap goes through those properties, not the option-string. The
            // buffer starts 90 % full: worst 1 s ≈ bitrate x (1 + 0.9 x cpbSeconds).
            // `quality` arrives capped at 50, x264enc's `quantizer` maximum.
            const vbvMs = Math.max(1, Math.round(b.cpbSeconds * 1000));
            return `x264enc name=${name} tune=zerolatency bitrate=${bitrateKbps} pass=qual quantizer=${quality} vbv-buf-capacity=${vbvMs} speed-preset=${speedPreset} key-int-max=${kif} bframes=${tuning.bFrames}${props}${ilace} option-string="scenecut=${sceneCut}${tuneOpts}"${profCaps} ! h264parse config-interval=1`;
        }
        // CBR/VBR: the option-string's `nal-hrd` and VBV are overwritten by
        // x264enc (see the RateControl doc) — a follow-up fixes it.
        const opts =
            (rc === 'cbr'
                ? `nal-hrd=cbr:vbv-maxrate=${bitrateKbps}:vbv-bufsize=${cpbKbit}`
                : `vbv-maxrate=${vbvMax}:vbv-bufsize=${cpbKbit}`) +
            `:scenecut=${sceneCut}${tuneOpts}`;
        return `x264enc name=${name} tune=zerolatency bitrate=${bitrateKbps} speed-preset=${speedPreset} key-int-max=${kif} bframes=${tuning.bFrames}${props}${ilace} option-string="${opts}"${profCaps} ! h264parse config-interval=1`;
    }
    if (codec === 'h265') {
        // QVBR = capped CRF: x265enc applies option-string AFTER its own
        // ABR setup, and `crf=` switches libx265 to CRF mode. CQ = the same
        // without the VBV, so nothing caps it.
        const rcOpts =
            rc === 'cq'
                ? `crf=${quality}`
                : rc === 'qvbr'
                  ? `crf=${quality}:vbv-maxrate=${bitrateKbps}:vbv-bufsize=${cpbKbit}`
                  : rc === 'cbr'
                    ? `vbv-maxrate=${bitrateKbps}:vbv-bufsize=${cpbKbit}:strict-cbr=1`
                    : `vbv-maxrate=${vbvMax}:vbv-bufsize=${cpbKbit}`;
        const opts = `${rcOpts}:scenecut=${sceneCut}${x265TuningOpts(tuning)}`;
        return `x265enc name=${name} bitrate=${bitrateKbps} tune=zerolatency speed-preset=${speedPreset} key-int-max=${kif} option-string="${opts}" ! h265parse config-interval=1`;
    }
    if (rc === 'qvbr') {
        // SVT capped CRF: `crf` (SVT's 1–63 scale) with target-bitrate left 0,
        // and the cap through parameters-string, which gstsvtav1enc applies
        // after its own rate-control setup. `mbr-overshoot-pct=0` holds the
        // cap: at the default, snow at mbr 2500 averaged 3.6 Mbps; at 0, 2.44.
        // (max-bitrate = target-bitrate would select SVT's CBR mode, which
        // fails to start with the default random-access prediction structure.)
        return `svtav1enc name=${name} crf=${quality} preset=10 parameters-string="mbr=${bitrateKbps}:mbr-overshoot-pct=0" ! av1parse`;
    }
    // CBR/VBR: svtav1enc gets the target only (as before).
    return `svtav1enc name=${name} target-bitrate=${bitrateKbps} preset=10 ! av1parse`;
}

/**
 * x264 tuning, each setting only off its default. x264enc applies the
 * option-string, then the element properties set here (so they override what
 * `tune=zerolatency` disables: lookahead, mb-tree, B-frames). Trellis goes in
 * the option-string: the `trellis` property is a boolean (= trellis 1).
 */
function x264Tuning(t: VbrTuning): { props: string; opts: string } {
    let props = '';
    if (t.refFrames > 0) props += ` ref=${t.refFrames}`;
    if (t.minQp > 0) props += ` qp-min=${t.minQp}`;
    if (t.maxQp < 51) props += ` qp-max=${t.maxQp}`;
    if (t.lookahead > 0) props += ` rc-lookahead=${t.lookahead} mb-tree=true`;
    if (t.psyTune !== 'none') props += ` psy-tune=${t.psyTune}`;
    const opts = t.trellis === 'default' ? '' : `:trellis=${t.trellis === 'on' ? 2 : 0}`;
    return { props, opts };
}

/**
 * x265 tuning option-string keys, each only off its default (x265enc applies
 * its option-string last). B-frames bring closed GOPs, so every keyframe is an
 * IDR (HLS segment starts), and `appliedTuning` has already deepened the
 * lookahead past them (x265 won't start with B-frames ≥ rc-lookahead).
 */
function x265TuningOpts(t: VbrTuning): string {
    let s = t.bFrames > 0 ? `:bframes=${t.bFrames}:open-gop=0` : '';
    if (t.lookahead > 0) s += `:rc-lookahead=${t.lookahead}:cutree=1`;
    if (t.refFrames > 0) s += `:ref=${t.refFrames}`;
    if (t.trellis !== 'default') s += `:rdoq-level=${t.trellis === 'on' ? 2 : 0}`;
    if (t.minQp > 0) s += `:qpmin=${t.minQp}`;
    if (t.maxQp < 51) s += `:qpmax=${t.maxQp}`;
    return s;
}
