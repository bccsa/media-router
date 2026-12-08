/**
 * Dynamic-port + rendition config helpers for the video transcoder.
 *
 * Pure and dependency-free (plain inputs → plain outputs) so they unit-test on
 * their own and stay decoupled from the GStreamer pipeline assembly in
 * `transcoderPipeline.ts`. The only engine imports are the encoder enum
 * type/const definitions and the pure config readers used to validate
 * per-rendition override values — no runtime dependency on the pipeline.
 */

import { SUBTITLE_INPUT_PORT } from '@media-router/plugin-subtitle-core';
import type { DynamicPort } from '@media-router/engine';
import {
    SPEED_PRESETS,
    H264_PROFILES,
    RATE_CONTROLS,
    readClampedNumber,
    readEnum,
    readQualitySetting,
    readVbrTuning,
    VBR_TUNING_DEFAULTS,
    resolveQuality,
    type CodecId,
    type H264Profile,
    type ImplId,
    type RateControl,
    type SpeedPreset,
    type VbrTuning,
} from '@media-router/engine';

/** Encoder-impl selector as it appears in config — a concrete impl or 'auto'. */
export type ImplChoice = ImplId | 'auto';

const CODEC_IDS: readonly CodecId[] = ['h264', 'h265', 'av1'];
const ENCODER_IMPLS: readonly ImplChoice[] = ['auto', 'v4l2', 'va', 'software'];

export type { DynamicPort };

/**
 * Optional per-rendition encoder overrides. Every field is optional: an absent
 * value means "inherit the module-global setting". Only the encode-branch knobs
 * are overridable — framerate / GOP / buffer / decode-threading stay global
 * (single shared decoder + ABR keyframe alignment). Resolution of override ??
 * global happens in TranscoderModule, not here.
 */
export interface RenditionOverrides {
    codec?: CodecId;
    encoderImpl?: ImplChoice;
    rateControl?: RateControl;
    speedPreset?: SpeedPreset;
    h264Profile?: H264Profile;
    sceneCut?: number;
    cpbSeconds?: number;
    /** QVBR quality setting: 0 = Auto, else 1–51 (lower = better). */
    quality?: number;
}

/** One configured output rendition (size/bitrate + optional encoder overrides). */
export interface Rendition extends RenditionOverrides {
    name: string;
    width: number;
    height: number;
    bitrate: number;
    /** VBR tuning (rendition-only, no module twin), validated; absent = defaults. */
    tuning?: Partial<VbrTuning>;
}

/**
 * Fully-resolved per-rendition encoder settings (override ?? global, with the
 * impl resolved to a concrete element). Built by TranscoderModule and consumed
 * by the pipeline leaf builder — no `auto`, no undefined.
 */
export interface ResolvedEncode {
    codec: CodecId;
    impl: ImplId;
    rateControl: RateControl;
    speedPreset: SpeedPreset;
    h264Profile: H264Profile;
    sceneCut: number;
    /** HRD/CPB depth in seconds of the rate cap — bounds scene-cut IDR bursts
     *  (see buildEncoderBranch.cpbSeconds). */
    cpbSeconds: number;
    /** Quality target (1–51, lower = better), Auto already resolved; only
     *  read when `rateControl` is 'qvbr' or 'cq'. */
    quality: number;
    /** The VA driver offers QVBR for this codec (probed); false = QVBR on VA
     *  runs capped VBR. Ignored by the other impls. */
    vaQvbr: boolean;
    /** The VA driver offers ICQ for this codec (probed); false = CQ on VA runs
     *  QVBR (or capped VBR) at the bitrate. Ignored by the other impls. */
    vaIcq: boolean;
    /** VBR tuning as configured; the encoder runs `appliedTuning` of it. */
    tuning: Partial<VbrTuning>;
}

/** A rendition with its allocated bus channel + resolved encoder settings. */
export interface TranscoderOutput {
    portId: string;
    port: number;
    rendition: Rendition;
    encode: ResolvedEncode;
}

const INPUT_PORT_ID = 'mpegts-in';
const OUTPUT_PORT_PREFIX = 'out-';
const MAX_RENDITIONS = 8;

/**
 * Provisional rendition used only when config carries none. The engine resolves
 * `getDynamicPorts` once BEFORE the module starts — at which point the plugin's
 * `this.config` is still empty (config is applied in `onInit`, during start).
 * Returning at least one rendition here means the node shows an output port
 * immediately on add (the engine re-resolves with the real config once the
 * module is running, e.g. on connection-apply). Mirrors how the MPEG-TS muxer's
 * `?? 1` stream-count default keeps its ports visible pre-start. Kept in sync
 * with the first entry of the manifest's `renditions` default.
 */
const DEFAULT_RENDITION: Rendition = {
    name: '720p',
    width: 1280,
    height: 720,
    bitrate: 2500,
    tuning: VBR_TUNING_DEFAULTS,
};

export function outputPortId(index: number): string {
    return `${OUTPUT_PORT_PREFIX}${index}`;
}

/**
 * Read + sanitise the rendition list from config. Coerces the numeric fields
 * and clamps the count, so a malformed config can never splice junk into the
 * gst-launch string. A blank/missing name is left empty (the caller falls back
 * to the `WxH` resolution as the label).
 */
export function readRenditions(config: Record<string, unknown>): Rendition[] {
    const arr = config.renditions;
    // Key absent → unconfigured/pre-start: surface one provisional rendition so a
    // port exists (see DEFAULT_RENDITION). An explicit array (even empty) is the
    // operator's real choice and is honoured as-is.
    if (!Array.isArray(arr)) return [{ ...DEFAULT_RENDITION }];
    return arr.slice(0, MAX_RENDITIONS).map((raw) => {
        const e = (raw ?? {}) as Record<string, unknown>;
        // Overrides are strictly validated: a value not in the known enum set (or
        // a blank "inherit" sentinel) collapses to undefined = inherit global, so
        // a malformed config can never splice junk into the gst-launch string.
        return {
            name: typeof e.name === 'string' ? e.name : '',
            width: toPositiveInt(e.width, 1280),
            height: toPositiveInt(e.height, 720),
            bitrate: toPositiveInt(e.bitrate, 2500),
            codec: readEnum(e.codec, CODEC_IDS),
            encoderImpl: readEnum(e.encoderImpl, ENCODER_IMPLS),
            rateControl: readEnum(e.rateControl, RATE_CONTROLS),
            speedPreset: readEnum(e.speedPreset, SPEED_PRESETS),
            h264Profile: readEnum(e.h264Profile, H264_PROFILES),
            // Scene cut: x264's 0–100; CPB depth: a sane 0.1–2 s.
            sceneCut: readClampedNumber(e.sceneCut, 0, 100, true),
            cpbSeconds: readClampedNumber(e.cpbSeconds, 0.1, 2),
            quality: readQualitySetting(e.quality),
            // A blank takes the VBR default (the VOD recipe); CBR ignores it.
            tuning: { ...VBR_TUNING_DEFAULTS, ...readVbrTuning(e) },
        };
    });
}

function toPositiveInt(value: unknown, fallback: number): number {
    const n = Math.round(Number(value));
    return Number.isFinite(n) && n > 0 ? n : fallback;
}

/**
 * The QVBR quality a rendition runs at: its own setting, else the module's;
 * Auto (0) worked out from THIS rendition's bits per pixel, so each rung of
 * the ladder gets its own target. `fps` is the module framerate (a ceiling).
 */
export function renditionQuality(
    r: Rendition,
    moduleSetting: number,
    codec: CodecId,
    fps: number,
): number {
    return resolveQuality(r.quality ?? moduleSetting, codec, r.bitrate, r.width, r.height, fps);
}

/** Display label for a rendition's port: operator name, else `WxH`. */
export function renditionLabel(r: Rendition): string {
    if (r.name.trim()) return r.name.trim();
    return `${r.width}x${r.height}`;
}

/**
 * Build the dynamic port list: one MPEG-TS input + one output per rendition.
 * The input is always present so a source can be wired before any rendition is
 * configured.
 */
export function buildDynamicPorts(renditions: Rendition[]): DynamicPort[] {
    const ports: DynamicPort[] = [
        {
            id: INPUT_PORT_ID,
            direction: 'input',
            streamType: 'muxed/mpegts',
            label: 'MPEG-TS In',
            maxConnections: 1,
        },
        // Optional subtitle input: burned into every rendition ahead of the tee
        // (subtitle-core carrier; same controls as the video-player).
        { ...SUBTITLE_INPUT_PORT },
    ];
    renditions.forEach((r, i) => {
        ports.push({
            id: outputPortId(i),
            direction: 'output',
            streamType: 'muxed/mpegts',
            label: renditionLabel(r),
            maxConnections: -1,
            requiresOrderedApply: true,
        });
    });
    return ports;
}
