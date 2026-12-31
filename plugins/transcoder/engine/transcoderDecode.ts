/**
 * The transcoder's shared decode chain, per input codec (#858): the caps guard on the
 * demux's video pad, the parser and the EXPLICIT software decoder with its threading.
 * The codec comes from the module's start-time probe (`videoCodecProbe.ts`); H.264 is
 * the default and the fallback while the probe has not identified the input.
 *
 * Threading is set INLINE — this is what actually spreads the decode across cores on a
 * LIVE feed. GStreamer single-threads live decode by default (gstavviddec.c demotes to
 * FF_THREAD_SLICE on a live latency query; broadcast frames are single-slice → one core
 * pins at 100%). `thread-type=frame` forces FFmpeg frame threading regardless of liveness
 * and MUST be set at element creation. The engine runner has a decoder-threads auto-plug
 * hook, but it only fires for decoders GStreamer auto-plugs (decodebin/decodebin3); this
 * pipeline names the decoder explicitly, so the threading is set here instead. Measured
 * (H.264): decode goes from one 44% thread to ~5 threads at 13-34% each, no core pinned.
 * max-threads=3 spreads it while bounding the per-thread frame latency. 'single' =
 * GStreamer's default one-core live decode. H.265 1080p50 on the x86 gate: 45% of one core.
 *
 * H.265 is pinned to 8-bit 4:2:0 once, ahead of the shared tee: a Main10 or 4:2:2 source
 * decodes to 10-bit / 4:2:2 frames, which would make x264enc emit High 10 / High 4:2:2 (the
 * MR-075 class) or fail the hardware scalers' negotiation. The pin sits AFTER the
 * deinterlacer, not after the decoder: field-coded HEVC decodes to
 * `video/x-raw(format:Interlaced), interlace-mode=alternate`, which `videoconvert` refuses
 * (not-negotiated) and `deinterlace` takes, in 10-bit too. An 8-bit 4:2:0 frame passes the
 * convert untouched. The H.264 chain is left as it was.
 */

import type { InputCodec } from './transcoderPipelineTypes.js';

interface DecodeChain {
    /** The demux pad's caps the chain takes: another codec's pad does not link. */
    caps: string;
    parser: string;
    decoder: string;
    /** After the deinterlacer (with a trailing ` ! `), or empty. */
    pin: string;
}

const INPUT_DECODE: Record<InputCodec, DecodeChain> = {
    h264: { caps: 'video/x-h264', parser: 'h264parse', decoder: 'avdec_h264', pin: '' },
    h265: {
        caps: 'video/x-h265',
        parser: 'h265parse',
        decoder: 'avdec_h265',
        pin: 'videoconvert ! video/x-raw,format=I420 ! ',
    },
};

/** A codec this transcoder has a decode chain for. */
export const isInputCodec = (codec: string | undefined): codec is InputCodec =>
    codec !== undefined && Object.hasOwn(INPUT_DECODE, codec);

/** The fragments the pipeline places around the burn-in watch and the deinterlacer:
 *  `<demux> ! <videoCaps> ! <watch><decoder> ! <buffer> ! <deinterlace><pin>videorate …`. */
export interface DecodeStages {
    videoCaps: string;
    decoder: string;
    pin: string;
}

export function buildDecodeChain(
    codec: InputCodec = 'h264',
    threads: 'multi' | 'single' = 'multi',
): DecodeStages {
    const c = INPUT_DECODE[codec] ?? INPUT_DECODE.h264;
    const threading = threads === 'single' ? '' : ' thread-type=frame max-threads=3';
    return {
        videoCaps: `capsfilter caps="${c.caps}"`,
        decoder: `${c.parser} ! ${c.decoder}${threading}`,
        pin: c.pin,
    };
}
