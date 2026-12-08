/**
 * The encode tail shared by every plugin that encodes video into MPEG-TS:
 *
 *   [queue] ! [scale/convert] ! <encoder branch> ! mpegtsmux ! <sink>
 *
 * The transcoder emits one of these per rendition off its shared decode tee;
 * the video-encoder emits exactly one off its V4L2 capture source. Everything
 * upstream of the tail (decode, capture, fan-out) stays with the plugin — this
 * builder holds only the part where the two were byte-identical.
 *
 * Pure string assembly: no probing, no defaults. `encoder` is already fully
 * resolved by the caller (`buildEncoderBranch` owns the encode defaults) and
 * `scaleStage`/`sink` are pre-built fragments, so this file never has to know
 * about renditions, ports or hardware availability.
 */

import { type ImplId, buildEncoderBranch, type EncoderBranchOptions } from './encoderElements.js';
import type { HwScalerAvailability } from './probedEncoders.js';

/**
 * Bounded NON-leaky queue at the head of a leaf fed from a shared decode tee: the leaf's thread
 * boundary, so scale + convert + encode of every branch runs on its own core. A slow encoder
 * fills it and holds the tee: the transcoder's lateness, never a lost frame (B-173).
 *
 * 4 buffers (80 ms @50 fps), not 2: vah264enc accepts frames in GPU batch
 * cycles, and with only 40 ms of slack every cycle shed frames (now it would
 * hold the tee) — measured on gate01 (file-paced replica, per-stage probes):
 * videorate feeds a clean 50/s, encoder-out was 38/s at buffers=2 vs 48.4/s
 * at buffers=4 (8/16 add nothing; encoder preset and vapostproc change
 * nothing — the 40 ms admission window was the choke). Kept BUFFERS-bounded
 * and small on purpose: these queues hold DECODER-POOL frames, and a deep
 * time-bound queue here (300 ms ≈ 15 frames × N leaves) exhausted avdec's
 * buffer pool and froze the whole transcode chain. 4 × 3 leaves = 12 refs is
 * well inside the pool.
 *
 * A software encoder holds its input frames too: x264 keeps max(lookahead,
 * B-frames) + 1 mapped (61 at a tuned VBR rendition's lookahead 60), and at
 * source size the scale stage is passthrough, so those are decoder frames.
 * Measured 2026-12-07 (GStreamer 1.28, 1080p50, a CBR sibling on the same tee,
 * 120 s): no stall — avdec_h264 sizes its fallback pool from the summed
 * allocation proposals with no maximum (min 63 at lookahead 60). The cost is
 * memory, ~3.1 MB per held 1080p frame (730 MB vs 154 MB untuned), and delay.
 */
const DECODER_POOL_QUEUE = 'queue leaky=0 max-size-buffers=4 max-size-time=0 max-size-bytes=0';

export interface EncodeLeafOptions {
    /** Fully-resolved encoder settings — forwarded to `buildEncoderBranch`. */
    encoder: EncoderBranchOptions;
    /**
     * Pre-built scale/convert fragment, or omitted when the source already
     * delivers the encoder's format and size. Hardware where the encoder impl
     * has its scaler installed (`vapostproc ! video/x-raw(memory:VAMemory),…`,
     * `v4l2convert ! video/x-raw,…`), else software
     * `videoscale ! video/x-raw,… ! videoconvert` — videoconvert AFTER the
     * scale so the pixel-format conversion runs on the small downscaled frame
     * instead of the full-size source.
     */
    scaleStage?: string;
    /**
     * Head-of-leaf queue.
     *
     * `'decoder-pool'` — leaf hangs off a decode tee and its buffers are frames
     * from the decoder's pool: emit the bounded non-leaky queue (see
     * {@link DECODER_POOL_QUEUE} for the buffer count and why it is
     * buffers-bounded rather than time-bounded).
     *
     * `'none'` — NO queue. A leaky queue anywhere on this path would drop a
     * mid-stream TS slice and corrupt decode at the receiver. Capture paths use
     * this: their source already has its own leaky queue immediately after
     * v4l2src, where it protects the V4L2 kernel ringbuffer from filling under
     * back-pressure, and a second one here would only add a drop point.
     */
    inputQueue: 'decoder-pool' | 'none';
    /** `name=` of the mpegtsmux (`mux`, or `mux_0`… when several coexist). */
    muxName: string;
    /** Pre-built sink fragment — `buildBusSink(port)`, or a fakesink when the
     *  module has no bus channel assigned yet. Follows the mux with nothing between,
     *  so a capture puts its restamp in front: `mrtsrestamp … ! <sink>` (video-encoder). */
    sink: string;
}

export interface ScaleStageOptions {
    width: number;
    height: number;
    /** The encoder impl this stage feeds — hardware scaling is only chosen for
     *  the scaler that PAIRS with it (`vapostproc`→vah26Xenc, `v4l2convert`→
     *  v4l2h26Xenc). */
    impl: ImplId;
    /** What the host has installed (`ProbedEncoders.hwScalers`). Omitted or
     *  partial = nothing installed — the software stage. */
    hwScalers?: Partial<HwScalerAvailability>;
    /** `n-threads` for the software videoscale/videoconvert; omitted = element
     *  default (1). Capture paths on a Pi set 2 — see the video-encoder. */
    threads?: number;
}

/**
 * The scale/convert fragment for `EncodeLeafOptions.scaleStage` (and the
 * video-encoder's capture tail). Hardware where the impl's own scaler is
 * installed:
 *   va   → vapostproc does scale + format-convert + GPU upload in one step
 *          and hands vah26Xenc frames already in VA memory. The software chain
 *          uploaded anyway (vah26Xenc needs the frames on the GPU) AFTER
 *          burning CPU on videoscale+videoconvert — strictly worse. Its caps
 *          carry `memory:VAMemory`, so nothing may sit between it and the
 *          encoder (a plain `video/x-raw` capsfilter would fail negotiation).
 *   v4l2 → v4l2convert, the Pi 4 ISP M2M scaler that pairs with v4l2h26Xenc
 *          (bcm2835; a Pi 5 exposes neither). Measured 2026-09-02 on the ATEM
 *          1080p→720p capture chain: 0.46 → 0.34 cores at a steady 25 fps.
 *   else → software videoscale, with videoconvert AFTER the scale so the
 *          pixel-format conversion runs on the small downscaled frame.
 */
export function buildScaleStage(opts: ScaleStageOptions): string {
    const { width, height, impl, hwScalers } = opts;
    if (impl === 'va' && hwScalers?.va) {
        return `vapostproc ! video/x-raw(memory:VAMemory),width=${width},height=${height}`;
    }
    if (impl === 'v4l2' && hwScalers?.v4l2) {
        return `v4l2convert ! video/x-raw,width=${width},height=${height}`;
    }
    const t = opts.threads ? ` n-threads=${opts.threads}` : '';
    return `videoscale${t} ! video/x-raw,width=${width},height=${height} ! videoconvert${t}`;
}

/** Assemble one encode leaf. */
export function buildEncodeLeaf(opts: EncodeLeafOptions): string {
    const stages: string[] = [];
    if (opts.inputQueue === 'decoder-pool') stages.push(DECODER_POOL_QUEUE);
    if (opts.scaleStage) stages.push(opts.scaleStage);
    stages.push(buildEncoderBranch(opts.encoder));
    // alignment=0: flush every TS packet of an access unit in the same push.
    // alignment=7 kept the last partial 7-packet group of each frame back
    // until the NEXT frame started (bus buffers were exact 1316 multiples), so
    // every downstream tsdemux could only complete a frame one frame late —
    // measured 41 ms at 25 fps into the mpegts-muxer, 2026-09-04. The bus
    // egress stamper coalesces the per-AU list into one buffer either way
    // (ADR-0011), and every datagram sink re-slices to 1316 itself, so
    // nothing downstream depends on the 7-packet grouping.
    stages.push(`mpegtsmux name=${opts.muxName} latency=0 alignment=0`);
    stages.push(opts.sink);
    return stages.join(' ! ');
}
