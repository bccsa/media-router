/**
 * Pure pipeline-assembly helpers for the audio transcoder.
 *
 * PTS-preservation is THE design requirement here: everything stays inside
 * one GStreamer pipeline, so decoded buffers carry the source timeline
 * (302M/source PES PTS) straight into the encoders — no `pulsesrc`, no
 * `do-timestamp`, no `tsparse set-timestamps` anywhere. This is what removes
 * the PipeWire loop's 290–330 ms re-stamped dwell (and its per-restart
 * anchor lottery) from downstream A/V sync. The formula demux gives each
 * buffer its PES PTS on house time (house-clock part 4.1).
 */

import {
    DECODE_BYPASS_PPM,
    buildAsrc,
    buildBusDemux,
    buildBusSink,
    busTeeName,
    type ChannelMapEntry,
} from '@media-router/engine';
import {
    build302mEncodeBranch,
    mixMatrixClause,
    s302mFormatFor,
    type S302mFormat,
} from '@media-router/plugin-audio-302m-core';
import type { AudioTranscoderOutput } from './audioTranscoderPorts.js';

/** `name=` of the input demux: its counters on the module's input. */
const DEMUX_NAME = 'demux';
/** `name=` of the decode ASRC: its Clock correction on the module's timing section. */
const ASRC_NAME = 'asrc';

/** The single wired source — any TS-family stream; the probe picks the
 *  decoder. Summing multiple sources is the audio-mixer plugin's job. */
export interface TranscoderSource {
    port: number;
    socketPath?: string;
    /** Probed source codec — picks the parser+decoder chain. */
    probedCodec?: string;
    /** Post-demux non-leaky dejitter bound (ms). Keep LOW: there is no
     *  real-time sink in the encode path, so this queue's standing fill is
     *  pure arrival latency at downstream muxers (trapped fill in a
     *  non-leaky queue never drains — in-rate = out-rate). */
    bufferMs: number;
    /** Per-connection channel map (gain/routing), rendered inline as a
     *  `mix-matrix` on the trunk `audioconvert` — no mixer element needed
     *  for a gain map. */
    channelMap?: ChannelMapEntry[];
    /** Channel count of the source stream (matrix input dimension), from the
     *  runtime stream probe. Default 2 — 302M producers emit stereo unless
     *  they declare otherwise. */
    sourceChannels?: number;
}

export interface AudioTranscoderPipelineInputs {
    source: TranscoderSource;
    outputs: AudioTranscoderOutput[];
    /** Output width of every rendition: 1 = mono, anything else = stereo. */
    channels: number;
    volume: number; // 0..1.5 gst scale
    tsAlignment: number;
    /** 302M word length of PCM renditions (`pcmBitDepth`). Default 16-bit. */
    pcmFormat?: S302mFormat;
}

export interface AudioTranscoderPipelineResult {
    pipeline: string;
    /** Throughput counter elements, index-aligned with `renditionIndex` (the
     *  fan-out tee under unixfd, the named udpsink under UDP). */
    sinks: Array<{ sinkName: string; renditionIndex: number }>;
}

/**
 * Parser+decoder chain for a probed source codec — same mapping as the
 * audio-decoder. Each libav decoder is fed straight off a demux src pad,
 * which emits UNFRAMED elementary streams (one PES per buffer): a codec parser
 * MUST sit between the demux and the decoder or `avdec_aac`/`a52dec` crash-loop
 * on every buffer ("Input buffer exhausted before END element found"). Opus is
 * the exception (the demux emits decoder-ready caps); `decodebin` auto-plugs
 * its own parser.
 */
export function decoderChainFor(codec: string | undefined): string {
    switch (codec) {
        case 'opus':
            return 'opusdec';
        case 'aac':
            return 'aacparse ! avdec_aac';
        case 'mp2':
            return 'mpegaudioparse ! mpg123audiodec';
        case 'ac3':
            return 'ac3parse ! a52dec';
        case 's302m':
            return 'avdec_s302m';
        default:
            return 'decodebin';
    }
}

/** FFmpeg's lambda per qscale unit (`FF_QP2LAMBDA`). */
const FF_QP2LAMBDA = 118;

/**
 * `avenc_aac global-quality` for an AAC VBR rendition: the quality the Luminary
 * media converter gives `ffmpeg -q:a` for the same bitrate (kbps / 128, 0.1-2,
 * one decimal), as the lambda ffmpeg stores for it. 64 kbps -> q 0.5 -> 59;
 * the rate then follows the content (speech at q 0.5: about 88 kbps). The image's
 * gst-libav patch turns a global quality into FFmpeg's fixed-qscale (VBR) mode;
 * stock gst-libav keeps the rate control on and encodes at the encoder's default
 * rate (128 kbps stereo, 69 kbps mono).
 */
export function aacVbrGlobalQuality(bitrateKbps: number): number {
    const q = Number(Math.max(0.1, Math.min(2, bitrateKbps / 128)).toFixed(1));
    return Math.trunc(FF_QP2LAMBDA * q);
}

/** Opus/AAC/302M encode tail for one rendition (Opus and AAC: the audio-encoder's element settings —
 *  see issue #676 for the aac-is/aac-ms integer form).
 *
 *  `perfect-timestamp=true`: the first input PTS plus the sample count, floored to ns, so on the
 *  house-rate PCM from `asrc` sample count and PES PTS agree (P7); a DISCONT restarts the count.
 *  The mux floors to ticks: Opus AUs keep theirs, up to two in three AAC AUs land a tick low (S40).
 *  302M alike (`countStamps`, #876's follow-up): while `asrc` measures a source on its own clock it
 *  passes that rate in its PTS, and a 302M rendition that kept those stamps made the decode ASRC
 *  of an Audio Mixer input behind it engage too, resampling the house-rate PCM a second time. */
function encodeTail(
    r: AudioTranscoderOutput['rendition'],
    tsAlignment: number,
    pcmFormat: S302mFormat,
): string {
    if (r.codec === 'aac') {
        // A channel override re-pins this leaf's width; its audioconvert does
        // the mixdown (or up-mix) from the trunk.
        const pin = r.channels ? ` ! audio/x-raw,channels=${r.channels}` : '';
        // VBR leaves `bitrate` at the encoder's default, as `ffmpeg -q:a` does:
        // with a quality set, that default only feeds the psychoacoustic model.
        const rate = r.vbr
            ? `global-quality=${aacVbrGlobalQuality(r.bitrate)}`
            : `bitrate=${r.bitrate * 1000}`;
        return `audioconvert${pin} ! avenc_aac perfect-timestamp=true ${rate} aac-is=0 aac-ms=0 ! mpegtsmux latency=0 alignment=${tsAlignment}`;
    }
    if (r.codec === 'pcm') {
        return build302mEncodeBranch({ format: pcmFormat, countStamps: true });
    }
    const frameSize = r.frameSize ?? 20;
    const inbandFec = r.inbandFec ?? false;
    const packetLoss = r.packetLoss ?? 10;
    // audioType=0 is the "Auto" sentinel: restricted-lowdelay for low-latency
    // frame sizes, generic otherwise (matches the audio-encoder).
    const audioType = r.audioType && r.audioType !== 0 ? r.audioType : frameSize <= 5 ? 2051 : 2048;
    return (
        `opusenc perfect-timestamp=true bitrate=${r.bitrate * 1000} frame-size=${frameSize} dtx=false` +
        ` inband-fec=${inbandFec} packet-loss-percentage=${packetLoss} audio-type=${audioType}` +
        ` ! mpegtsmux latency=0 alignment=${tsAlignment}`
    );
}

/**
 * Assemble the full pipeline: demux+decode+ASRC front-end → shared trunk (convert,
 * volume, VU level, tee) → one encode leaf per rendition.
 */
export function buildPipeline(
    input: AudioTranscoderPipelineInputs,
): AudioTranscoderPipelineResult | null {
    if (input.outputs.length === 0) return null;

    const fe = input.source;
    const bufferNs = Math.max(50, Math.min(5000, fe.bufferMs)) * 1_000_000;
    // `media=audio`: the first audio stream only (OQ-28). `audioconvert` interleaves the decoder's
    // PCM for `asrc` (avdec_aac's is planar), which passes a house-rate source untouched, resamples
    // a foreign one once, and gives the rate the renditions negotiate (no out-rate; part 4.4).
    const frontEnd =
        buildBusDemux({
            port: fe.port,
            socketPath: fe.socketPath,
            name: DEMUX_NAME,
            media: 'audio',
        }) +
        ` ! queue leaky=0 max-size-time=${bufferNs} max-size-buffers=0 max-size-bytes=0` +
        ` ! ${decoderChainFor(fe.probedCodec)} ! audioconvert` +
        ` ! ${buildAsrc({ name: ASRC_NAME, bypassBelowPpm: DECODE_BYPASS_PPM })}`;
    // The trunk always pins the configured channel count, so every rendition
    // is encoded at that width (1 = mono downmix by audioconvert). Unpinned,
    // the encoders took the source's width and `channels` did nothing. A
    // connection channel map renders as a `mix-matrix` on the same
    // audioconvert; its row count must match the pinned count.
    const channels = input.channels === 1 ? 1 : 2;
    const trunkMatrix = fe.channelMap?.length
        ? mixMatrixClause(fe.channelMap, fe.sourceChannels ?? 2, channels)
        : '';

    const trunk =
        `audioconvert${trunkMatrix} ! audio/x-raw,channels=${channels}` +
        ` ! volume name=vol volume=${input.volume.toFixed(2)}` +
        ' ! level post-messages=true peak-falloff=120 peak-ttl=50000000 interval=100000000' +
        ' ! tee name=t';

    const sinks: AudioTranscoderPipelineResult['sinks'] = [];
    const pcmFormat = input.pcmFormat ?? s302mFormatFor(undefined);
    const leaves = input.outputs.map((out, i) => {
        // NON-leaky leaf queue, sized well past one source PES batch. The
        // decoder releases audio in bursts (~150 ms of 21 ms buffers at once —
        // source muxers batch audio PES), so a small leaky queue here sheds
        // most of every burst: measured on gate01 as severe stutter on every
        // rendition. The audio-encoder's 50 ms leaky leaf is NOT the right
        // template — its input is a real-time pulsesrc trickle. Non-leaky is
        // latency-free and deadlock-free in this pipeline: encoders drain at
        // CPU speed (≫ real-time) and the bus fan-out tee never blocks, so
        // back-pressure only holds the tee for the burst's processing time.
        const leafQueue =
            'queue leaky=0 max-size-time=500000000 max-size-buffers=0 max-size-bytes=0 flush-on-eos=true';
        const sink = buildBusSink(out.port);
        sinks.push({
            sinkName: busTeeName(out.port),
            renditionIndex: i,
        });
        return `t. ! ${leafQueue} ! ${encodeTail(out.rendition, input.tsAlignment, pcmFormat)} ! ${sink}`;
    });

    const pipeline = `${frontEnd} ! ${trunk} ${leaves.join(' ')}`;
    return { pipeline, sinks };
}
