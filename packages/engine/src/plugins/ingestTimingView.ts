// What an ingest card shows (house-clock plan ch. 5 part 8) and part 10's warnings, rendered from
// an IngestClock; plus the change test that throttles the publication.
import type { ModuleBadge, StatusValue } from '@media-router/shared-types';
import type { RestampMode } from './ingestTiming.js';
import {
    CORRUPTION_MS,
    type ClockState,
    type IngestClock,
    type PidClock,
} from './ingestTimingState.js';
import {
    TRUST_SECTION,
    trustBadge,
    trustRows,
    trustWarnings,
    type ProgramTrust,
} from './ingestTrust.js';

export const CLOCK_SECTION = 'clock';
export const CLOCK_BADGE = 'clock';
/** The Per-PID Trim setting's `x-optionsFrom`. */
export const PIDS_OPTIONS = 'pids';

// Part 10: more than 3 re-locks in the window; a rate or ratio past its bound for a minute.
const RELOCK_ALARM = 3;
const OFF_HOLD_MS = 60_000;
const NONE = '—';

// Part 8's badge; with several programs it shows the worst.
const CLOCK_STATES: Record<ClockState, { text: string; color: string; rank: number }> = {
    locked: { text: 'Locked', color: '#10b981', rank: 0 },
    acquiring: { text: 'Acquiring', color: '#6b7280', rank: 1 },
    degraded: { text: 'Degraded', color: '#f59e0b', rank: 2 },
    lost: { text: 'No PCR', color: '#f59e0b', rank: 3 },
};

// The core's reason codes (ts_stc.cpp: failing validator rows, re-lock triggers) as words.
const REASONS = new Map([
    ['cadence', 'PCR missing'],
    ['rate', 'PCR rate out of range'],
    ['freeze', 'PCR frozen'],
    ['leap', 'PCR jump'],
    ['lead', 'lead out of range'],
    ['discontinuity', 'PCR discontinuity'],
    ['envelope-step', 'network delay step'],
    ['external', 'PCR PID changed'],
    ['ref-change', 'reference PID changed'],
    ['backlog', 'reconnect backlog'],
]);
const reasonText = (code: string): string => REASONS.get(code) ?? code;

// PMT stream_type (ISO/IEC 13818-1 table 2-34). 0x06 carries teletext, subtitles, Opus and 302M
// alike: only descriptors tell them apart, and the PID message carries none.
const STREAM_TYPES = new Map([
    [0x01, 'MPEG-1 video'],
    [0x02, 'MPEG-2 video'],
    [0x03, 'MPEG-1 audio'],
    [0x04, 'MPEG-2 audio'],
    [0x06, 'private data'],
    [0x0f, 'AAC audio'],
    [0x11, 'AAC-LATM audio'],
    [0x15, 'metadata'],
    [0x1b, 'H.264 video'],
    [0x24, 'H.265 video'],
    [0x81, 'AC-3 audio'],
    [0x87, 'E-AC-3 audio'],
]);
const streamTypeLabel = (t: number): string =>
    STREAM_TYPES.get(t) ?? `stream type 0x${t.toString(16).padStart(2, '0')}`;

/** `0x0100`, as the card and the trim widget show a PID. */
const pidHex = (pid: number): string => `0x${pid.toString(16).toUpperCase().padStart(4, '0')}`;
/** "40 ms" under a second, "2.0 s" from one second: the PCR cadence and its gaps on the card. */
const spanText = (ms: number): string =>
    ms < 1000 ? `${Math.round(ms)} ms` : `${(ms / 1000).toFixed(1)} s`;
const PCR_SPEC_MS = 100; // ISO 13818-1's PCR spacing; a steady PCR above it shows its cadence

/** A displayed row. `cmp` holds its values unrounded, in units where 1 is the display step
 *  (1 ms, 0.01 ppm, one count): the throttle publishes a move of 1 or a changed text. */
export interface Row {
    key: string;
    label: string;
    unit?: string;
    value: StatusValue;
    cmp: Array<number | string>;
}

export interface View {
    sections: Array<{ id: string; label: string; rows: Row[] }>;
    badge: Omit<ModuleBadge, 'id'> | null;
    /** The `timing` badge: Trust, Converging, Deciding, Fallback; none in Restamp (WI-P5-11). */
    trustBadge: Omit<ModuleBadge, 'id'> | null;
    options: Array<{ value: string; label: string }>;
    warnings: string[];
}

export const EMPTY_VIEW: View = {
    sections: [],
    badge: null,
    trustBadge: null,
    options: [],
    warnings: [],
};

const unitOf = (unit?: string) => (unit ? { unit } : {});
function numRow(key: string, label: string, raw: number | undefined, unit?: string): Row {
    if (raw === undefined) return { key, label, ...unitOf(unit), value: NONE, cmp: [NONE] };
    return { key, label, ...unitOf(unit), value: Math.round(raw), cmp: [raw] };
}
/** ppm to two decimals (part 8), compared in hundredths of a ppm. */
function ppmRow(key: string, label: string, ppb: number | undefined): Row {
    const row = numRow(key, label, ppb === undefined ? undefined : ppb / 10, 'ppm');
    return typeof row.value === 'number' ? { ...row, value: row.value / 100 } : row;
}
const textRow = (key: string, label: string, text: string): Row => ({
    key,
    label,
    value: text,
    cmp: [text],
});
function leadRow(lead: PidClock['lead']): Row {
    const row = numRow('lead', 'Lead min / median / max', undefined, 'ms');
    return lead ? { ...row, value: lead.map((v) => Math.round(v)).join(' / '), cmp: lead } : row;
}

// Minute buckets: the text is the row's compare key, so a finer age would republish every tick.
function ago(ms: number): string {
    const min = Math.max(0, Math.floor(ms / 60_000));
    if (min < 1) return 'just now';
    return min < 60 ? `${min} min ago` : `${Math.floor(min / 60)} h ago`;
}
const ppmOff = (ppb: number): number => Math.round(Math.abs(ppb) / 1000);
const held = (since: number | undefined, now: number): boolean =>
    since !== undefined && now - since >= OFF_HOLD_MS;
const sorted = <T>(m: Map<number, T>): Array<[number, T]> => [...m].sort(([a], [b]) => a - b);
/** Reported within `staleMs`, on a transport that has not dropped since (B-118). */
const isFresh = (r: { at?: number; down?: boolean }, now: number, staleMs: number): boolean =>
    r.at !== undefined && now - r.at <= staleMs && !r.down;

/** The card and its warnings; a program without stats for `staleMs` reads "No PCR", and its Trust
 *  "No stream". `lSource` names where a network ingest's L comes from, for its Trust section. */
export function ingestView(
    c: IngestClock,
    mode: RestampMode,
    now: number,
    staleMs: number,
    lSource = '',
): View {
    const v: View = { ...EMPTY_VIEW, sections: [], options: [], warnings: [] };
    if (mode === 'stc') {
        trustView(v, c, now, staleMs, lSource);
        networkView(v, c, now, staleMs);
    } else captureView(v, c, now, staleMs);
    const rising = Math.max(c.ccLost.risingFor(now), c.desyncBytes.risingFor(now));
    if (rising >= CORRUPTION_MS) {
        const cc = c.ccLost.over(now);
        const bytes = c.desyncBytes.over(now);
        const what = [
            cc > 0 ? `${cc} continuity error${cc === 1 ? '' : 's'}` : '',
            bytes > 0 ? `${bytes} bytes out of sync` : '',
        ].filter(Boolean);
        v.warnings.push(`Transport errors: ${what.join(', ')} in 10 s`);
    }
    return v;
}

function networkView(v: View, c: IngestClock, now: number, staleMs: number): void {
    const programs = sorted(c.programs).filter(([, p]) => p.at !== undefined);
    let worst: ClockState | undefined;
    for (const [n, p] of programs) {
        // On a silent feed the element reports on, the clock `lost` after 5 s; a stopped one is stale.
        const fresh = isFresh(p, now, staleMs);
        const state: ClockState = fresh ? p.state : 'lost';
        if (!worst || CLOCK_STATES[state].rank > CLOCK_STATES[worst].rank) worst = state;
        const why = p.reason ? ` (${reasonText(p.reason)})` : '';
        // A steady PCR sparser than the spec locks (B-86): the State row says how sparse.
        const sparse =
            (state === 'locked' || state === 'acquiring') &&
            p.pcrCadenceMs !== undefined &&
            p.pcrCadenceMs > PCR_SPEC_MS
                ? ` (PCR every ${spanText(p.pcrCadenceMs)})`
                : '';
        const e = p.lastEvent;
        const eventWhy = e?.reason ? ` (${reasonText(e.reason)})` : '';
        const one = programs.length === 1;
        v.sections.push({
            id: one ? CLOCK_SECTION : `${CLOCK_SECTION}-${n}`,
            label: one ? 'Clock' : `Clock · program ${n}`,
            rows: [
                textRow(
                    'state',
                    'State',
                    CLOCK_STATES[state].text + (state === 'degraded' ? why : sparse),
                ),
                ppmRow('sourceRate', 'Source rate', p.ppb),
                numRow('residualP99', 'Residual p99', p.residualMs, 'ms'),
                numRow('relocks', 'Re-locks', p.relocks),
                textRow(
                    'lastEvent',
                    'Last event',
                    e ? `${e.kind.replace(/-/g, ' ')}${eventWhy}, ${ago(now - e.at)}` : NONE,
                ),
            ],
        });
        if (!fresh) continue;
        const from = p.refPid === undefined ? "the reference PID's" : `PID ${pidHex(p.refPid)}`;
        if (state === 'degraded') {
            const cause = p.reason ? reasonText(p.reason) : 'PCR unusable';
            v.warnings.push(`Degraded clock: ${cause} — timing from ${from} PTS against arrival`);
        }
        // Degraded, the rate and the re-locks are the reference lock's, not the PCR's (B-90).
        const subject = state === 'degraded' ? `Timing from ${from} PTS` : 'Source clock';
        const relocks = p.relockLog.length;
        if (relocks > RELOCK_ALARM) {
            const last = reasonText(p.relockLog[relocks - 1].reason) || 'unknown';
            v.warnings.push(`${subject} unstable: ${relocks} re-locks in 10 min (last: ${last})`);
        }
        if (p.ppb !== undefined && held(p.rateOffSince, now)) {
            v.warnings.push(`${subject} off by ${ppmOff(p.ppb)} ppm`);
        }
        // One or two late PCR intervals in the last minute (three degrade); while degraded for that
        // very reason the Degraded warning already says it.
        if (p.cadence && p.reason !== 'cadence' && p.pcrGapMaxMs !== undefined) {
            const usual =
                p.pcrCadenceMs !== undefined ? `, normally every ${spanText(p.pcrCadenceMs)}` : '';
            v.warnings.push(`PCR comes irregularly: gaps up to ${spanText(p.pcrGapMaxMs)}${usual}`);
        }
    }
    if (worst) {
        const { text, color } = CLOCK_STATES[worst];
        v.badge = { icon: 'clock', text, color };
    }
    for (const [pid, pc] of sorted(c.pids)) {
        const type = streamTypeLabel(pc.streamType);
        v.sections.push({
            id: `pid-${pid}`,
            label: `PID ${pidHex(pid)} · ${type}`,
            rows: [
                leadRow(pc.lead),
                numRow('trim', 'Trim', pc.trimMs, 'ms'),
                numRow('shift', 'Shift O + trim', pc.shiftMs, 'ms'),
                numRow('dropped', 'Dropped (last 10 min)', pc.dropped.over(now), 'PES'),
            ],
        });
        v.options.push({ value: String(pid), label: `${pidHex(pid)} ${type}` });
    }
    if (c.leadClamps.size) {
        const pids = sorted(c.leadClamps).map(([pid]) => pidHex(pid));
        v.warnings.push(`Source lead above 4 s on PID ${pids.join(', ')} — clamped`);
    }
}

/** Part 8's `trust` section per program the gate reports, first on the card; part 10's warnings. */
function trustView(v: View, c: IngestClock, now: number, staleMs: number, lSource: string): void {
    // The restamp reports through a silence, but its gate steps on packets only: the last state comes
    // again every 2 s, never stale (#914). The program's clock tells the silence. Marked on a copy:
    // the drain key follows the gate itself.
    const programs = sorted(c.trust.programs).map(([n, t]): [number, ProgramTrust] => {
        const p = c.programs.get(n);
        // Lost with PES still coming is a clock fault (its reference PID went, another flows): no silence.
        const flows = [...c.pids.values()].some(
            (q) => q.program === n && q.flowAt !== undefined && now - q.flowAt <= staleMs,
        );
        const clockGone =
            p?.at !== undefined && (!isFresh(p, now, staleMs) || (p.state === 'lost' && !flows));
        return [n, clockGone || !isFresh(t, now, staleMs) ? { ...t, down: true } : t];
    });
    const one = programs.length === 1;
    for (const [n, t] of programs) {
        v.sections.push({
            id: one ? TRUST_SECTION : `${TRUST_SECTION}-${n}`,
            label: one ? 'Trust' : `Trust · program ${n}`,
            rows: trustRows(t, now, lSource).map(({ key, label, unit, value, triple }) => {
                if (triple) {
                    const row = numRow(key, label, undefined, unit);
                    return {
                        ...row,
                        value: triple.map((x) => Math.round(x)).join(' / '),
                        cmp: triple,
                    };
                }
                return typeof value === 'string'
                    ? textRow(key, label, value)
                    : numRow(key, label, value, unit);
            }),
        });
        const prefix = one ? '' : `Program ${n}: `;
        for (const w of trustWarnings(t, now)) v.warnings.push(prefix + w);
    }
    v.trustBadge = trustBadge(programs.map(([, t]) => t));
}

function captureView(v: View, c: IngestClock, now: number, staleMs: number): void {
    const rows: Row[] = [];
    const a = c.asrc;
    if (a) {
        rows.push(
            ppmRow('asrcRatio', 'ASRC ratio', a.ratioPpb),
            numRow('phaseError', 'Phase error', a.phaseMs, 'ms'),
            numRow('relocks', 'Re-locks', a.relocks),
        );
        if (a.ratioPpb !== undefined && now - a.at <= staleMs && held(a.offSince, now)) {
            const ppm = ppmOff(a.ratioPpb);
            v.warnings.push(`Device clock off by ${ppm} ppm — check the device's sample rate`);
        }
    }
    // A capture has no trim (OQ-15): its PID's shift is O as the restamp applies it.
    const shift = sorted(c.pids)[0]?.[1].shiftMs;
    if (shift !== undefined) rows.push(numRow('ingestOffset', 'Ingest offset', shift, 'ms'));
    if (rows.length) v.sections.push({ id: CLOCK_SECTION, label: 'Clock', rows });
}

/** True when a section, row, badge, option or warning came, went or changed, or a number moved
 *  by its display step: changes ≥ 1 ms or a state flip, like Phase 0's LatenessReporter. */
export function viewChanged(prev: View, next: View): boolean {
    const shape = (v: View) =>
        JSON.stringify([
            v.sections.map((s) => [s.id, s.label, s.rows.map((r) => [r.key, r.label, r.unit])]),
            v.badge,
            v.trustBadge,
            v.options,
            v.warnings,
        ]);
    if (shape(prev) !== shape(next)) return true;
    return next.sections.some((s, i) =>
        s.rows.some((r, j) => {
            const was = prev.sections[i].rows[j].cmp;
            return r.cmp.some((x, k) => {
                const y = was[k];
                return typeof x === 'number' && typeof y === 'number'
                    ? Math.abs(x - y) >= 1
                    : x !== y;
            });
        }),
    );
}
