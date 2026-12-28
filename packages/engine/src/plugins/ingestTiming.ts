// Ingest timing (house-clock plan WI-P1-9; WI-P3-5; WI-P5-11): the `mrtsrestamp` and `mrasrc`
// fragments, their bus reports and the live edits of O, the trims, the cooldown, the PCR hold,
// Timing Mode and Trust Tolerance. The card is IngestTimingReporter; the settings are injected
// from shared-types.
import {
    INGEST_OFFSET_KEY,
    INGEST_OFFSET_MAX_MS,
    PCR_HOLD_RETRY_DEFAULT_MIN,
    PCR_HOLD_RETRY_KEY,
    PCR_HOLD_RETRY_MAX_MIN,
    PCR_HOLD_WINDOW_DEFAULT_MIN,
    PCR_HOLD_WINDOW_KEY,
    PCR_HOLD_WINDOW_MAX_MIN,
    PID_TRIMS_KEY,
    PID_TRIM_MAX_MS,
    SMOOTHING_COOLDOWN_DEFAULT_MIN,
    SMOOTHING_COOLDOWN_KEY,
    SMOOTHING_COOLDOWN_MAX_MIN,
    TIMING_MODE_KEY,
    TRUST_TOLERANCE_DEFAULT_MS,
    TRUST_TOLERANCE_KEY,
    TRUST_TOLERANCE_MAX_MS,
} from '@media-router/shared-types';
import { quoteGstString } from './busHelpers.js';
import { OUTPUT_MARGIN_MS } from './outputSink.js';
import type { BusReport } from './PluginModule.js';

export {
    INGEST_OFFSET_KEY,
    PCR_HOLD_RETRY_KEY,
    PCR_HOLD_WINDOW_KEY,
    PID_TRIMS_KEY,
    SMOOTHING_COOLDOWN_KEY,
    TIMING_MODE_KEY,
    TRUST_TOLERANCE_KEY,
};

export const RESTAMP_ELEMENT = 'restamp';
export const ASRC_ELEMENT = 'asrc';
/** Element messages (plan ch. 5 part 10); a bus report forwards each as `<structure>:<element>`. */
export const RESTAMP_STATS = 'mrtsrestamp-stats';
export const RESTAMP_PID = 'mrtsrestamp-pid';
export const RESTAMP_EVENT = 'mrtsrestamp-event';
/** Ch. 9 WI-P5-8: one program's Trust gate per stats interval. */
export const RESTAMP_TRUST = 'mrtsrestamp-trust';
export const ASRC_STATS = 'mrasrc-stats';
export const ASRC_EVENT = 'mrasrc-event';

/** `stc`: a network ingest locks a virtual STC to the PCR. `fixed`: a capture keeps PES − 1 h. */
export type RestampMode = 'stc' | 'fixed';

const NS_PER_MS = 1_000_000;
const NS_PER_MIN = 60_000_000_000;
const MAX_PID = 0x1fff;
const clampMs = (ms: number, max: number): number => Math.min(max, Math.max(-max, ms));

/** O as `offset-ns`; anything but a finite number is 0. Clamped here because a live edit skips
 *  the engine's schema check and the element applies whatever it is given. */
function ingestOffsetNs(ms: unknown): number {
    if (typeof ms !== 'number' || !Number.isFinite(ms)) return 0;
    return Math.round(clampMs(ms, INGEST_OFFSET_MAX_MS) * NS_PER_MS);
}

/** A setting in minutes as ns, clamped to 0..`maxMin` as O is; anything but a finite number is
 *  `defaultMin`, the element's own default. */
function minutesNs(min: unknown, defaultMin: number, maxMin: number): number {
    if (typeof min !== 'number' || !Number.isFinite(min)) return defaultMin * NS_PER_MIN;
    return Math.round(Math.min(maxMin, Math.max(0, min)) * NS_PER_MIN);
}

/** The cooldown as `smoothing-cooldown-ns`: 0-60 min, default 5 min (B-95's 300 s). */
const smoothingCooldownNs = (min: unknown): number =>
    minutesNs(min, SMOOTHING_COOLDOWN_DEFAULT_MIN, SMOOTHING_COOLDOWN_MAX_MIN);
/** The PCR hold (B-270) as `pcr-hold-window-ns`, 0-120 min, default 10 min, and
 *  `pcr-hold-retry-ns`, 0-24 h, default 30 min. 0 never holds, or never retries. */
const pcrHoldWindowNs = (min: unknown): number =>
    minutesNs(min, PCR_HOLD_WINDOW_DEFAULT_MIN, PCR_HOLD_WINDOW_MAX_MIN);
const pcrHoldRetryNs = (min: unknown): number =>
    minutesNs(min, PCR_HOLD_RETRY_DEFAULT_MIN, PCR_HOLD_RETRY_MAX_MIN);

/** Timing Mode as the element's enum value: 1 `trust`, anything else 0 `restamp` (the default).
 *  A number, which both runners set on an enum (the Python one only takes numbers). */
export function timingModeValue(mode: unknown): 0 | 1 {
    return mode === 'trust' ? 1 : 0;
}

/** τ as `trust-tolerance-ms`, clamped to 0-10 s; anything but a finite number is the 200 ms default. */
function trustToleranceMs(ms: unknown): number {
    if (typeof ms !== 'number' || !Number.isFinite(ms)) return TRUST_TOLERANCE_DEFAULT_MS;
    return Math.round(Math.min(TRUST_TOLERANCE_MAX_MS, Math.max(0, ms)));
}

/** L in whole ms for `transport-latency-ms` (a uint): negative or unknown is 0. */
export function transportLatencyValue(ms: unknown): number {
    return typeof ms === 'number' && Number.isFinite(ms) && ms > 0 ? Math.round(ms) : 0;
}

/** The trims as `pid-trims`: `<pid>=<ns>;…` in PID order, each clamped to ±2 s. Keys that are
 *  not a PID as the card writes it (plain decimal, so no two keys name one PID), values that
 *  are not numbers and zero trims are left out. */
function pidTrimsProperty(trims: unknown): string {
    if (!trims || typeof trims !== 'object' || Array.isArray(trims)) return '';
    const out: Array<[pid: number, ns: number]> = [];
    for (const [key, ms] of Object.entries(trims)) {
        const pid = /^(0|[1-9]\d{0,3})$/.test(key) ? Number(key) : -1;
        if (pid < 0 || pid > MAX_PID || typeof ms !== 'number' || !Number.isFinite(ms)) continue;
        const ns = Math.round(clampMs(ms, PID_TRIM_MAX_MS) * NS_PER_MS);
        if (ns !== 0) out.push([pid, ns]);
    }
    return out
        .sort(([a], [b]) => a - b)
        .map(([pid, ns]) => `${pid}=${ns}`)
        .join(';');
}

export interface RestampOptions {
    mode: RestampMode;
    /** `fixed` only: add the pipeline's base time (video-encoder's live capture clock, part 4.6). */
    addBaseTime?: boolean;
    /** The module's `ingestOffsetMs` as configured. */
    offsetMs?: unknown;
    /** The module's `pidTrimsMs` as configured. */
    pidTrimsMs?: unknown;
    /** `stc` only: the module's `smoothingCooldownMin` as configured. */
    smoothingCooldownMin?: unknown;
    /** `stc` only: the module's `pcrHoldWindowMin` and `pcrHoldRetryMin` as configured (B-270). */
    pcrHoldWindowMin?: unknown;
    pcrHoldRetryMin?: unknown;
    /** A network ingest (WI-P5-11): its `timingMode` as configured. Unset: no Trust properties. */
    timingMode?: unknown;
    /** L in ms (ch. 9 part 4.8): the SRT latency, the RIST buffer, the RTP jitter buffer, UDP 0. */
    transportLatencyMs?: unknown;
    /** τ: the module's `trustToleranceMs` as configured. */
    trustToleranceMs?: unknown;
    /** The `house-clock="…"` term from GstPluginBase.houseClockProperty(), as it stands. */
    houseClock?: string;
    name?: string;
}

/** The restamp goes right after the transport element, before any queue: it reads arrival
 *  itself (part 4.1). No trims leaves `pid-trims` at its empty default; a capture (`fixed`) has
 *  no clock lock, so no cooldown or PCR hold, and no Timing Mode. */
export function buildRestamp({
    mode,
    addBaseTime = false,
    offsetMs,
    pidTrimsMs,
    smoothingCooldownMin,
    pcrHoldWindowMin,
    pcrHoldRetryMin,
    timingMode,
    transportLatencyMs,
    trustToleranceMs: tolerance,
    houseClock,
    name = RESTAMP_ELEMENT,
}: RestampOptions): string {
    const props = [`name=${name}`, `clock-mode=${mode}`];
    if (addBaseTime) props.push('add-base-time=true');
    if (mode === 'stc') {
        props.push(
            `smoothing-cooldown-ns=${smoothingCooldownNs(smoothingCooldownMin)}`,
            `pcr-hold-window-ns=${pcrHoldWindowNs(pcrHoldWindowMin)}`,
            `pcr-hold-retry-ns=${pcrHoldRetryNs(pcrHoldRetryMin)}`,
        );
    }
    props.push(`offset-ns=${ingestOffsetNs(offsetMs)}`);
    const trims = pidTrimsProperty(pidTrimsMs);
    if (trims) props.push(`pid-trims=${quoteGstString(trims)}`);
    if (mode === 'stc' && timingMode !== undefined) {
        props.push(
            `timing-mode=${timingModeValue(timingMode) ? 'trust' : 'restamp'}`,
            `transport-latency-ms=${transportLatencyValue(transportLatencyMs)}`,
            `trust-tolerance-ms=${trustToleranceMs(tolerance)}`,
        );
        if (houseClock) props.push(houseClock);
    }
    return `mrtsrestamp ${props.join(' ')}`;
}

/** The element's bound on `bypass-below-ppm`. */
const BYPASS_MAX_PPM = 1000;
/** A decode ASRC's bound (C-7): a source within 0.5 ppm of house time passes untouched. */
export const DECODE_BYPASS_PPM = 0.5;

export interface AsrcOptions {
    name?: string;
    /** Unset or 0: the rate the caps after it negotiate (B-22). */
    outRate?: number;
    /** Decode mode above 0 (WI-P3-5): buffers pass unchanged while their source measures within
     *  this many ppm of house time; resampled once it does not. Unset or 0: capture mode. */
    bypassBelowPpm?: number;
    /** The `GstAudioBaseSink` downstream (run `sync=false`) whose clock the output follows, read on
     *  a timer (B-166); with no bypass, that device term alone (S17). It keeps the sink's margin too
     *  (`OUTPUT_MARGIN_MS`, B-249); its drain plays what is held past it back down (B-179). */
    deviceSink?: string;
    /** With `deviceSink`: a queue upstream whose level the drain counts as held too (the Audio Decoder's, before
     *  its decoder: a late start's or a device stall's backlog sits there, B-249). */
    upstreamQueue?: string;
    /** A `pipewiresrc` capture, one buffer per graph cycle, so lost cycles are a gap and no
     *  relock (B-180); capture mode only. */
    cycleInput?: boolean;
}

/** `mrasrc` with its mode: capture (no option), decode (`bypassBelowPpm`), device (`deviceSink`). */
export function buildAsrc({
    name = ASRC_ELEMENT,
    outRate,
    bypassBelowPpm,
    deviceSink,
    upstreamQueue,
    cycleInput = false,
}: AsrcOptions = {}): string {
    const props = [`name=${name}`];
    if (
        typeof bypassBelowPpm === 'number' &&
        Number.isFinite(bypassBelowPpm) &&
        bypassBelowPpm > 0
    ) {
        props.push(`bypass-below-ppm=${Math.min(bypassBelowPpm, BYPASS_MAX_PPM)}`);
    }
    if (deviceSink) {
        props.push(
            `device-sink=${/^[\w.-]+$/.test(deviceSink) ? deviceSink : quoteGstString(deviceSink)}`,
            `margin-ms=${OUTPUT_MARGIN_MS}`,
        );
        if (upstreamQueue) props.push(`upstream-queue=${upstreamQueue}`);
    }
    if (outRate && outRate > 0) props.push(`out-rate=${Math.round(outRate)}`);
    if (cycleInput) props.push('cycle-input=true');
    return `mrasrc ${props.join(' ')}`;
}

/** `trust`: a network ingest's restamp also reports its Trust gate (`mrtsrestamp-trust`). */
export function restampBusReports(name = RESTAMP_ELEMENT, { trust = false } = {}): BusReport[] {
    const structures = [RESTAMP_STATS, RESTAMP_PID, RESTAMP_EVENT];
    if (trust) structures.push(RESTAMP_TRUST);
    return structures.map((structure) => ({ element: name, structure }));
}

export function asrcBusReports(name = ASRC_ELEMENT): BusReport[] {
    return [ASRC_STATS, ASRC_EVENT].map((structure) => ({ element: name, structure }));
}

/** GstPluginBase keeps `setElementProperty` protected, so a module passes
 *  `{ setElementProperty: (e, p, v) => this.setElementProperty(e, p, v) }`. */
export interface RestampControl {
    setElementProperty(element: string, property: string, value: unknown): Promise<void>;
}

/** Live edits of O, the trims, the cooldown, the PCR hold, Timing Mode and τ, from
 *  `onLiveConfigUpdate`; other keys are ignored. The restamp applies O and the trims from each
 *  PID's next PES: a gap, or a dropped overlap (§5.5); the cooldown from each clock's next 1 s
 *  close; the PCR hold's window at each program's next degraded entry and its retry at once to a
 *  hold in force, a window of 0 ending one (B-270); the mode and τ at its next buffer. */
export async function applyIngestTimingLiveUpdate(
    module: RestampControl,
    changes: Record<string, unknown>,
    name = RESTAMP_ELEMENT,
): Promise<void> {
    if (INGEST_OFFSET_KEY in changes) {
        await module.setElementProperty(
            name,
            'offset-ns',
            ingestOffsetNs(changes[INGEST_OFFSET_KEY]),
        );
    }
    if (PID_TRIMS_KEY in changes) {
        await module.setElementProperty(
            name,
            'pid-trims',
            pidTrimsProperty(changes[PID_TRIMS_KEY]),
        );
    }
    if (SMOOTHING_COOLDOWN_KEY in changes) {
        await module.setElementProperty(
            name,
            'smoothing-cooldown-ns',
            smoothingCooldownNs(changes[SMOOTHING_COOLDOWN_KEY]),
        );
    }
    // Each its own property: the element hands both to the core together at its next buffer.
    if (PCR_HOLD_WINDOW_KEY in changes) {
        await module.setElementProperty(
            name,
            'pcr-hold-window-ns',
            pcrHoldWindowNs(changes[PCR_HOLD_WINDOW_KEY]),
        );
    }
    if (PCR_HOLD_RETRY_KEY in changes) {
        await module.setElementProperty(
            name,
            'pcr-hold-retry-ns',
            pcrHoldRetryNs(changes[PCR_HOLD_RETRY_KEY]),
        );
    }
    if (TIMING_MODE_KEY in changes) {
        await module.setElementProperty(
            name,
            'timing-mode',
            timingModeValue(changes[TIMING_MODE_KEY]),
        );
    }
    if (TRUST_TOLERANCE_KEY in changes) {
        await module.setElementProperty(
            name,
            'trust-tolerance-ms',
            trustToleranceMs(changes[TRUST_TOLERANCE_KEY]),
        );
    }
}
