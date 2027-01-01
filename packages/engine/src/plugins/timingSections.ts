// A module's timing summary as status sections and a face badge (ADR-0007: the plugin
// computes, the UI renders). Every row is labelled with its unit, so the operator reads a
// number, not a colour. House-clock plan WI-P0-9; the aligner rows WI-P2-13; the demux and
// ASRC rows WI-P3-6; the output rows WI-P4-12; the drain's rows WI-P4-18; a network egress's
// writer rows and its `net-time` badge WI-P5-10.
import type {
    ClockCorrection,
    EgressTimingSummary,
    LatenessStatsMs,
    ModuleBadge,
    ModuleTimingInput,
    ModuleTimingSummary,
    StatusValue,
} from '@media-router/shared-types';
import { clockCorrectionText, signedPpm } from './asrcWatches.js';
import { drainedText, latencyTargetText, underrunsText } from './drainSummary.js';
import { NET_TIME_BADGE } from './egressTiming.js';
import { latenessTrendText } from './latenessTrend.js';
import { rateMatchText } from './videoPaceWatches.js';

export const TIMING_SECTION = 'timing';
export const TIMING_BADGE = 'lateness';

export interface TimingSection {
    id: string;
    label: string;
    fields: Array<{ key: string; label: string; unit?: string }>;
}

export interface TimingPublication {
    sections: TimingSection[];
    data: Record<string, Record<string, StatusValue>>;
    badge: ModuleBadge | null;
    /** A network egress whose wire time is not traceable (WI-P5-10); null otherwise. */
    netTime: ModuleBadge | null;
}

const ms = (v: number): number => Math.round(v);
const range = (min: number, max: number): string => `${ms(min)} – ${ms(max)}`;

type Row = [key: string, label: string, value: StatusValue, unit?: string];

function section(id: string, label: string, rows: Row[], pub: TimingPublication): void {
    pub.sections.push({
        id,
        label,
        fields: rows.map(([key, l, , unit]) =>
            unit ? { key, label: l, unit } : { key, label: l },
        ),
    });
    pub.data[id] = Object.fromEntries(rows.map(([key, , value]) => [key, value]));
}

/** The rows an input or output section opens with. */
const latenessRows = (l: LatenessStatsMs): Row[] => [
    ['latenessMs', 'Lateness', ms(l.meanMs), 'ms'],
    ['latenessRange', 'Lateness min – max', range(l.minMs, l.maxMs), 'ms'],
];

/** An input's rows: its tap's lateness, then what its aligner watch reports. */
function inputRows(input: ModuleTimingInput): Row[] {
    const rows = input.lateness ? latenessRows(input.lateness) : [];
    if (input.addedMs !== undefined) rows.push(['addedMs', 'Added', ms(input.addedMs), 'ms']);
    if (input.state !== undefined) rows.push(['state', 'State', input.state]);
    if (input.silenceLimitMs !== undefined) {
        rows.push(['silenceLimitMs', 'Silence limit', ms(input.silenceLimitMs), 'ms']);
    }
    if (input.absences !== undefined) rows.push(['absences', 'Absences', input.absences]);
    if (input.staleMs !== undefined) {
        rows.push(['staleMs', 'Discarded on rejoin', ms(input.staleMs), 'ms']);
    }
    if (input.lateByMs !== undefined) {
        rows.push(['lateByMs', 'Plays late by', ms(input.lateByMs), 'ms']);
    }
    if (input.demux) {
        rows.push(
            ['demuxPesPerS', 'Demux rate', Math.round(input.demux.pesPerS), 'PES/s'],
            ['demuxGaps', 'Demux gaps', input.demux.gaps],
            ['demuxCcLost', 'Demux CC lost', input.demux.ccLost, 'packets'],
            ['demuxUnknownStreams', 'Demux unknown streams', input.demux.unknownStreams],
        );
    }
    if (input.clockCorrection) rows.push(correctionRow(input.clockCorrection));
    return rows;
}

/** A network egress's writer (plan ch. 9 part 8). */
const egressRows = (e: EgressTimingSummary): Row[] => [
    ['egressDelayMs', 'Egress delay', ms(e.delayMs), 'ms'],
    ['egressDelayChanges', 'Egress delay changes (10 min)', e.delayChanges],
    ...(e.pcrIntervalMaxMs !== undefined
        ? [['pcrIntervalMaxMs', 'PCR interval max', ms(e.pcrIntervalMaxMs), 'ms'] as Row]
        : []),
    ...(e.pcrInsertedPerS !== undefined
        ? [['pcrInsertedPerS', 'PCR packets inserted', ms(e.pcrInsertedPerS), '/s'] as Row]
        : []),
    ['pcrLateWindows', 'PCR intervals over 40 ms', e.pcrLateWindows],
    ['reEpochs', 'Re-epochs', e.reEpochs],
    ['netTime', 'Network time', e.netTime],
    ['pmtDescriptor', 'PMT descriptor', e.descriptor],
];

const correctionRow = (c: ClockCorrection): Row => [
    'clockCorrection',
    'Clock correction',
    clockCorrectionText(c),
];

export function timingPublication(s: ModuleTimingSummary): TimingPublication {
    const pub: TimingPublication = { sections: [], data: {}, badge: null, netTime: null };
    const rows: Row[] = [];
    if (!s.instrument) rows.push(['instrument', 'Lateness', 'lateness instrument missing']);
    if (s.output) {
        rows.push(['outputMs', 'Output lateness', ms(s.output.meanMs), 'ms']);
        rows.push([
            'outputRange',
            'Output lateness min – max',
            range(s.output.minMs, s.output.maxMs),
            'ms',
        ]);
    }
    const waitedOn =
        s.inputs.find((i) => i.label === s.slowest) ?? s.inputs.find((i) => i.lateness);
    if (waitedOn?.addedMs !== undefined) {
        rows.push(['addedMs', 'Added latency', ms(waitedOn.addedMs), 'ms']);
    }
    if (s.paceMs !== undefined) rows.push(['paceMs', 'Pace', ms(s.paceMs), 'ms']);
    if (s.processingLatencyMs !== undefined) {
        rows.push(['processingLatencyMs', 'Processing latency', ms(s.processingLatencyMs), 'ms']);
    }
    // Phase 0's stand-in for what the module waits for gives way to the aligners' answer.
    if (s.waitingFor !== undefined) rows.push(['waitingFor', 'Waiting for', s.waitingFor]);
    else if (s.slowest) rows.push(['slowest', 'Slowest input', s.slowest]);
    if (s.decodeMs !== undefined) rows.push(['decodeMs', 'Decode', ms(s.decodeMs), 'ms']);
    if (s.deviceLatencyMs !== undefined) {
        const note = s.deviceLatencyNote ? ` (${s.deviceLatencyNote})` : '';
        rows.push(['deviceLatencyMs', `Device latency${note}`, ms(s.deviceLatencyMs), 'ms']);
    }
    if (s.renderMs !== undefined) rows.push(['renderMs', 'Render lateness', ms(s.renderMs), 'ms']);
    if (s.drain) {
        rows.push(['latencyTarget', 'Latency target', latencyTargetText(s.drain)]);
        rows.push(['drained', 'Drained', drainedText(s.drain)]);
        rows.push(['underruns', 'Buffer underruns', underrunsText(s.drain)]);
    }
    if (s.latenessTrend) {
        rows.push(['latenessTrend', 'Lateness trend', latenessTrendText(s.latenessTrend, s.drain)]);
    }
    if (s.rateMatch) {
        rows.push([
            'rateMatch',
            'Rate match',
            rateMatchText(s.rateMatch, s.drain?.drainDropsPerMin, s.displayFrames),
        ]);
    }
    if (s.lateReleasesPerMin !== undefined) {
        rows.push(['lateReleases', 'Late releases', Math.round(s.lateReleasesPerMin), '/min']);
    }
    if (s.paceHoldMs !== undefined) rows.push(['paceHoldMs', 'Pace hold', ms(s.paceHoldMs), 'ms']);
    if (s.pipeWireLatencyMs !== undefined) {
        rows.push(['pipeWireLatencyMs', 'PipeWire latency', ms(s.pipeWireLatencyMs), 'ms']);
    }
    if (s.clockCorrection) rows.push(correctionRow(s.clockCorrection));
    if (s.deviceClockPpm !== undefined) {
        rows.push(['deviceClock', 'Device clock', signedPpm(s.deviceClockPpm)]);
    }
    if (s.deviceRelocks !== undefined)
        rows.push(['deviceRelocks', 'Device relocks', s.deviceRelocks]);
    if (s.deviceStalls !== undefined) rows.push(['deviceStalls', 'Device stalls', s.deviceStalls]);
    if (s.egress) rows.push(...egressRows(s.egress));
    if (rows.length) section(TIMING_SECTION, 'Timing', rows, pub);

    // Numbered by the input's fixed place, so one going dark never renumbers the rest.
    for (const input of s.inputs) {
        const label = `Input ${input.n} timing: ${input.label}`;
        section(`${TIMING_SECTION}-in-${input.n}`, label, inputRows(input), pub);
    }
    s.outputs?.forEach((output, n) => {
        const label = `Output ${n + 1} timing: ${output.port}`;
        section(`${TIMING_SECTION}-out-${n + 1}`, label, latenessRows(output.lateness), pub);
    });

    // Grey, never coloured: Phase 0 shows the number and sets no threshold (OQ-8).
    const face = s.renderMs ?? s.output?.meanMs ?? s.pipeWireLatencyMs;
    if (face !== undefined) {
        pub.badge = { id: TIMING_BADGE, icon: 'timer', text: `${ms(face)} ms`, color: '#6b7280' };
    }
    if (s.egress && !s.egress.traceable) {
        pub.netTime = { id: NET_TIME_BADGE, icon: 'clock', text: 'Untraceable', color: '#f59e0b' };
    }
    return pub;
}

/** The displayed numbers, unrounded, for the change test. */
function values(s: ModuleTimingSummary): Map<string, number | string> {
    const v = new Map<string, number | string>([['instrument', String(s.instrument)]]);
    const put = (k: string, x: number | string | undefined): void => {
        if (x !== undefined) v.set(k, x);
    };
    put('out.mean', s.output?.meanMs);
    put('out.min', s.output?.minMs);
    put('out.max', s.output?.maxMs);
    put('slowest', s.slowest);
    put('pace', s.paceMs);
    put('waitingFor', s.waitingFor);
    put('decode', s.decodeMs);
    put('device', s.deviceLatencyMs);
    put('device.note', s.deviceLatencyNote);
    put('render', s.renderMs);
    put('pw', s.pipeWireLatencyMs);
    put('proc', s.processingLatencyMs);
    // The trend at its display step (1 ms/min), the rates at theirs (0.01 fps or Hz, 1 /min).
    const trend = s.latenessTrend;
    put('trend', trend && (trend.msPerMin === undefined ? 'measuring' : trend.msPerMin));
    put('trend.load', trend?.underLoad ? 'load' : undefined);
    put('rate.fps', s.rateMatch && s.rateMatch.contentFps * 100);
    put('rate.hz', s.rateMatch && s.rateMatch.displayHz * 100);
    put('rate.source', s.rateMatch?.displaySource);
    put('rate.drops', s.rateMatch?.dropsPerMin);
    put('display.replaced', s.displayFrames?.replaced);
    put('display.discarded', s.displayFrames?.discarded);
    put('display.replacedPerMin', s.displayFrames?.replacedPerMin);
    put('display.discardedPerMin', s.displayFrames?.discardedPerMin);
    put('late', s.lateReleasesPerMin);
    put('hold', s.paceHoldMs);
    put('relocks', s.deviceRelocks);
    put('stalls', s.deviceStalls);
    // The egress rows at their display step (1 ms, 1 /s), the counts and texts as they are.
    const e = s.egress;
    put('egress.delay', e?.delayMs);
    put('egress.changes', e?.delayChanges);
    put('egress.pcrMax', e?.pcrIntervalMaxMs);
    put('egress.inserted', e?.pcrInsertedPerS);
    put('egress.late', e?.pcrLateWindows);
    put('egress.reEpochs', e?.reEpochs);
    put('egress.netTime', e?.netTime);
    put('egress.descriptor', e?.descriptor);
    // The drain's rows as shown: the texts carry their own rounding (WI-P4-18).
    if (s.drain) {
        put('drain.target', latencyTargetText(s.drain));
        put('drain.drained', drainedText(s.drain));
        put('drain.underruns', underrunsText(s.drain));
        put('drain.drops', s.drain.drainDropsPerMin);
        put('drain.state', s.drain.state);
    }
    // ppm in tenths, its display step; a correction's `none` and `measuring` are values of their own.
    const tenths = (c: ClockCorrection | undefined): number | string | undefined =>
        c && (c.measuring ? 'measuring' : c.sourcePpm === undefined ? 'none' : c.sourcePpm * 10);
    put('cc', tenths(s.clockCorrection));
    put('deviceClock', s.deviceClockPpm === undefined ? undefined : s.deviceClockPpm * 10);
    for (const i of s.inputs) {
        put(`${i.tap}.n`, i.n);
        put(`${i.tap}.label`, i.label);
        put(`${i.tap}.mean`, i.lateness?.meanMs);
        put(`${i.tap}.min`, i.lateness?.minMs);
        put(`${i.tap}.max`, i.lateness?.maxMs);
        put(`${i.tap}.added`, i.addedMs);
        put(`${i.tap}.state`, i.state);
        put(`${i.tap}.w`, i.silenceLimitMs);
        put(`${i.tap}.absences`, i.absences); // a count: each new absence moves it by 1
        put(`${i.tap}.stale`, i.staleMs);
        put(`${i.tap}.lateBy`, i.lateByMs);
        put(`${i.tap}.pesPerS`, i.demux?.pesPerS);
        put(`${i.tap}.gaps`, i.demux?.gaps);
        put(`${i.tap}.ccLost`, i.demux?.ccLost);
        put(`${i.tap}.unknownStreams`, i.demux?.unknownStreams);
        put(`${i.tap}.cc`, tenths(i.clockCorrection));
    }
    for (const o of s.outputs ?? []) {
        put(`${o.tap}.mean`, o.lateness.meanMs);
        put(`${o.tap}.min`, o.lateness.minMs);
        put(`${o.tap}.max`, o.lateness.maxMs);
    }
    return v;
}

/** True when a displayed value moved by ≥ `minMs` or a row came or went: the throttle that
 *  bounds manager traffic with many modules (R-P0-6). */
export function timingChanged(
    prev: ModuleTimingSummary | null,
    next: ModuleTimingSummary,
    minMs = 1,
): boolean {
    if (!prev) return true;
    const a = values(prev);
    const b = values(next);
    if (a.size !== b.size) return true;
    for (const [k, x] of b) {
        const y = a.get(k);
        if (y === undefined) return true;
        if (typeof x === 'number' && typeof y === 'number') {
            if (Math.abs(x - y) >= minMs) return true;
        } else if (x !== y) return true;
    }
    return false;
}
