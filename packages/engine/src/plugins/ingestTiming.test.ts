import { describe, it, expect } from 'vitest';
import {
    DECODE_BYPASS_PPM,
    INGEST_OFFSET_KEY,
    PCR_HOLD_RETRY_KEY,
    PCR_HOLD_WINDOW_KEY,
    PID_TRIMS_KEY,
    SMOOTHING_COOLDOWN_KEY,
    TIMING_MODE_KEY,
    TRUST_TOLERANCE_KEY,
    applyIngestTimingLiveUpdate,
    asrcBusReports,
    buildAsrc,
    buildRestamp,
    restampBusReports,
    timingModeValue,
    transportLatencyValue,
} from './ingestTiming.js';
import {
    CH,
    MS,
    event,
    pidMsg,
    setup,
    stats,
    trustEvent,
    trustMsg,
} from './testing/ingestTimingFixtures.js';

const MIN = 60_000 * MS;
// The PCR hold's defaults (B-270): a 10 min relapse window, a 30 min first retry.
const HOLD = `pcr-hold-window-ns=${10 * MIN} pcr-hold-retry-ns=${30 * MIN}`;
// The default cooldown, 5 min: B-95's 300 s.
const STC = `mrtsrestamp name=restamp clock-mode=stc smoothing-cooldown-ns=${5 * MIN} ${HOLD}`;

describe('buildRestamp', () => {
    it('a network ingest: STC mode, O and the trims in ns, in PID order', () => {
        expect(
            buildRestamp({ mode: 'stc', offsetMs: 250, pidTrimsMs: { 257: -40, 256: 120 } }),
        ).toBe(`${STC} offset-ns=250000000 pid-trims="256=120000000;257=-40000000"`);
    });

    it('defaults: O = 0 and no trims', () => {
        expect(buildRestamp({ mode: 'stc' })).toBe(`${STC} offset-ns=0`);
        expect(buildRestamp({ mode: 'stc', pidTrimsMs: {} })).toBe(`${STC} offset-ns=0`);
    });

    it('a capture: fixed mode, and the base time for the video-encoder; no clock lock, no cooldown or PCR hold', () => {
        expect(buildRestamp({ mode: 'fixed', offsetMs: -20 })).toBe(
            'mrtsrestamp name=restamp clock-mode=fixed offset-ns=-20000000',
        );
        expect(
            buildRestamp({
                mode: 'fixed',
                smoothingCooldownMin: 2,
                pcrHoldWindowMin: 20,
                pcrHoldRetryMin: 60,
            }),
        ).toBe('mrtsrestamp name=restamp clock-mode=fixed offset-ns=0');
        expect(buildRestamp({ mode: 'fixed', addBaseTime: true, name: 'rs' })).toBe(
            'mrtsrestamp name=rs clock-mode=fixed add-base-time=true offset-ns=0',
        );
    });

    it('clamps O to ±10 s and each trim to ±2 s', () => {
        expect(
            buildRestamp({ mode: 'stc', offsetMs: 25_000, pidTrimsMs: { 256: 5000, 257: -9000 } }),
        ).toBe(`${STC} offset-ns=10000000000 pid-trims="256=2000000000;257=-2000000000"`);
        expect(buildRestamp({ mode: 'stc', offsetMs: -10_001 })).toBe(
            `${STC} offset-ns=-10000000000`,
        );
    });

    it('the smoothing cooldown in ns, clamped to 0-60 min; 0 is off', () => {
        const cooldown = (smoothingCooldownMin: unknown) =>
            buildRestamp({ mode: 'stc', smoothingCooldownMin }).replace(
                /.* smoothing-cooldown-ns=(\d+) .*/,
                '$1',
            );
        expect(cooldown(2)).toBe(String(2 * MIN));
        expect(cooldown(2.5)).toBe(String(150_000 * MS));
        expect(cooldown(0)).toBe('0');
        expect(cooldown(60)).toBe(String(60 * MIN));
        expect(cooldown(90)).toBe(String(60 * MIN));
        expect(cooldown(-5)).toBe('0');
        expect(buildRestamp({ mode: 'stc', smoothingCooldownMin: 10, offsetMs: 5 })).toBe(
            `mrtsrestamp name=restamp clock-mode=stc smoothing-cooldown-ns=${10 * MIN} ${HOLD} offset-ns=5000000`,
        );
    });

    it('the PCR hold in ns after the cooldown: the window clamped to 0-120 min, the retry to 0-24 h; 0 is never (B-270)', () => {
        const term = (o: Record<string, unknown>, key: string) =>
            buildRestamp({ mode: 'stc', ...o }).replace(new RegExp(`.* ${key}=(\\d+) .*`), '$1');
        const window = (pcrHoldWindowMin: unknown) =>
            term({ pcrHoldWindowMin }, 'pcr-hold-window-ns');
        const retry = (pcrHoldRetryMin: unknown) => term({ pcrHoldRetryMin }, 'pcr-hold-retry-ns');
        expect(window(20)).toBe(String(20 * MIN));
        expect(window(0.5)).toBe(String(30_000 * MS));
        expect(window(0)).toBe('0');
        expect(window(120)).toBe(String(120 * MIN));
        expect(window(121)).toBe(String(120 * MIN));
        expect(window(-1)).toBe('0');
        expect(retry(45)).toBe(String(45 * MIN));
        expect(retry(0)).toBe('0');
        expect(retry(1440)).toBe(String(1440 * MIN));
        expect(retry(5000)).toBe(String(1440 * MIN));
        expect(retry(-30)).toBe('0');
        expect(
            buildRestamp({
                mode: 'stc',
                smoothingCooldownMin: 2,
                pcrHoldWindowMin: 15,
                pcrHoldRetryMin: 60,
                offsetMs: 5,
            }),
        ).toBe(
            `mrtsrestamp name=restamp clock-mode=stc smoothing-cooldown-ns=${2 * MIN} ` +
                `pcr-hold-window-ns=${15 * MIN} pcr-hold-retry-ns=${60 * MIN} offset-ns=5000000`,
        );
    });

    it('anything but a finite number is the default: the cooldown 5 min, the window 10, the retry 30', () => {
        for (const v of [undefined, null, '2', NaN, Infinity, -Infinity, {}]) {
            expect(buildRestamp({ mode: 'stc', smoothingCooldownMin: v })).toBe(
                `${STC} offset-ns=0`,
            );
            expect(buildRestamp({ mode: 'stc', pcrHoldWindowMin: v, pcrHoldRetryMin: v })).toBe(
                `${STC} offset-ns=0`,
            );
        }
    });

    it('drops what is not a setting: junk O is 0; bad keys, values and zero trims go', () => {
        for (const offsetMs of [undefined, null, '250', NaN, Infinity, {}]) {
            expect(buildRestamp({ mode: 'stc', offsetMs })).toBe(`${STC} offset-ns=0`);
        }
        const trims = {
            ...{ '0x100': 5, '0256': 5, abc: 5, '8192': 5, '-1': 5 },
            ...{ 256: '5', 257: 0, 8191: 1.5 },
        };
        expect(buildRestamp({ mode: 'stc', pidTrimsMs: trims })).toBe(
            `${STC} offset-ns=0 pid-trims="8191=1500000"`,
        );
        expect(buildRestamp({ mode: 'stc', pidTrimsMs: [1, 2] })).toBe(`${STC} offset-ns=0`);
    });
});

describe('buildRestamp: Timing Mode, L, τ and the house clock (WI-P5-11)', () => {
    const CLOCK = 'house-clock="house-clock, e-ns=(gint64)5, seq=(uint)2"';

    it('a network ingest carries the mode, L, τ and the house-clock term after its O and trims', () => {
        expect(
            buildRestamp({
                mode: 'stc',
                pidTrimsMs: { 256: 1 },
                timingMode: 'trust',
                transportLatencyMs: 2000,
                trustToleranceMs: 300,
                houseClock: CLOCK,
            }),
        ).toBe(
            `${STC} offset-ns=0 pid-trims="256=1000000" timing-mode=trust ` +
                `transport-latency-ms=2000 trust-tolerance-ms=300 ${CLOCK}`,
        );
        expect(buildRestamp({ mode: 'stc', timingMode: 'restamp' })).toBe(
            `${STC} offset-ns=0 timing-mode=restamp transport-latency-ms=0 trust-tolerance-ms=200`,
        );
    });

    it('anything but trust is Restamp; τ clamped to 0-10 s, junk the 200 ms default; L whole ms, never negative', () => {
        const term = (o: Record<string, unknown>, key: string) =>
            buildRestamp({ mode: 'stc', timingMode: 'restamp', ...o }).replace(
                new RegExp(`.* ${key}=(\\S+).*`),
                '$1',
            );
        for (const timingMode of ['Trust', 'TRUST', 1, true, null, 'x']) {
            expect(term({ timingMode }, 'timing-mode')).toBe('restamp');
        }
        expect(term({ trustToleranceMs: 20_000 }, 'trust-tolerance-ms')).toBe('10000');
        expect(term({ trustToleranceMs: -5 }, 'trust-tolerance-ms')).toBe('0');
        expect(term({ trustToleranceMs: 12.6 }, 'trust-tolerance-ms')).toBe('13');
        expect(term({ trustToleranceMs: '50' }, 'trust-tolerance-ms')).toBe('200');
        expect(term({ transportLatencyMs: 125.4 }, 'transport-latency-ms')).toBe('125');
        expect(term({ transportLatencyMs: -1 }, 'transport-latency-ms')).toBe('0');
        expect(timingModeValue('trust')).toBe(1);
        expect(timingModeValue('restamp')).toBe(0);
        expect(transportLatencyValue(Number.NaN)).toBe(0);
    });

    it('a capture, or a module passing no mode, gets none of them', () => {
        expect(
            buildRestamp({
                mode: 'fixed',
                timingMode: 'trust',
                transportLatencyMs: 5,
                houseClock: CLOCK,
            }),
        ).toBe('mrtsrestamp name=restamp clock-mode=fixed offset-ns=0');
        expect(buildRestamp({ mode: 'stc', houseClock: CLOCK })).toBe(`${STC} offset-ns=0`);
    });
});

describe('buildAsrc and the bus reports', () => {
    it('builds the ASRC with an optional fixed output rate', () => {
        expect(buildAsrc()).toBe('mrasrc name=asrc');
        expect(buildAsrc({ outRate: 48000 })).toBe('mrasrc name=asrc out-rate=48000');
        expect(buildAsrc({ name: 'asrc2', outRate: 0 })).toBe('mrasrc name=asrc2');
    });

    it('a pipewiresrc capture names its cycle input; any other input does not (B-180)', () => {
        expect(buildAsrc({ cycleInput: true })).toBe('mrasrc name=asrc cycle-input=true');
        expect(buildAsrc({ outRate: 48000, cycleInput: true })).toBe(
            'mrasrc name=asrc out-rate=48000 cycle-input=true',
        );
        expect(buildAsrc({ cycleInput: false })).toBe('mrasrc name=asrc');
    });

    it('builds the decode and device modes (WI-P3-5) in the consumer strings', () => {
        // The consumers' decode bound: C-7's 0.5 ppm.
        expect(buildAsrc({ bypassBelowPpm: DECODE_BYPASS_PPM, outRate: 48000 })).toBe(
            'mrasrc name=asrc bypass-below-ppm=0.5 out-rate=48000',
        );
        expect(buildAsrc({ bypassBelowPpm: 0.5, deviceSink: 'sink' })).toBe(
            'mrasrc name=asrc bypass-below-ppm=0.5 device-sink=sink margin-ms=60',
        );
        expect(buildAsrc({ name: 'outasrc', deviceSink: 'sink' })).toBe(
            'mrasrc name=outasrc device-sink=sink margin-ms=60',
        );
    });

    it('leaves out a bypass that is no number above 0, holds it to 1000 ppm, quotes an odd sink name', () => {
        for (const bypassBelowPpm of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
            expect(buildAsrc({ bypassBelowPpm })).toBe('mrasrc name=asrc');
        }
        expect(buildAsrc({ bypassBelowPpm: 5000 })).toBe('mrasrc name=asrc bypass-below-ppm=1000');
        expect(buildAsrc({ deviceSink: '' })).toBe('mrasrc name=asrc');
        expect(buildAsrc({ deviceSink: 'out sink' })).toBe(
            'mrasrc name=asrc device-sink="out sink" margin-ms=60',
        );
    });

    it('subscribes to the three restamp messages and the two ASRC messages', () => {
        expect(restampBusReports()).toEqual([
            { element: 'restamp', structure: 'mrtsrestamp-stats' },
            { element: 'restamp', structure: 'mrtsrestamp-pid' },
            { element: 'restamp', structure: 'mrtsrestamp-event' },
        ]);
        // A network ingest also takes its Trust gate (WI-P5-11).
        expect(restampBusReports('rs', { trust: true })).toEqual([
            { element: 'rs', structure: 'mrtsrestamp-stats' },
            { element: 'rs', structure: 'mrtsrestamp-pid' },
            { element: 'rs', structure: 'mrtsrestamp-event' },
            { element: 'rs', structure: 'mrtsrestamp-trust' },
        ]);
        expect(asrcBusReports('a1')).toEqual([
            { element: 'a1', structure: 'mrasrc-stats' },
            { element: 'a1', structure: 'mrasrc-event' },
        ]);
    });
});

describe('applyIngestTimingLiveUpdate', () => {
    const control = () => {
        const calls: unknown[][] = [];
        return { calls, setElementProperty: async (...a: unknown[]) => void calls.push(a) };
    };

    it('O goes to offset-ns on the restamp, clamped to ±10 s', async () => {
        const m = control();
        await applyIngestTimingLiveUpdate(m, { [INGEST_OFFSET_KEY]: 500 });
        await applyIngestTimingLiveUpdate(m, { [INGEST_OFFSET_KEY]: -25_000 });
        expect(m.calls).toEqual([
            ['restamp', 'offset-ns', 500 * MS],
            ['restamp', 'offset-ns', -10_000 * MS],
        ]);
    });

    it('the trim map goes whole to pid-trims, clamped; an emptied map clears them', async () => {
        const m = control();
        await applyIngestTimingLiveUpdate(m, { [PID_TRIMS_KEY]: { 256: 3000, 257: -12 } });
        await applyIngestTimingLiveUpdate(m, { [PID_TRIMS_KEY]: {} }, 'rs');
        expect(m.calls).toEqual([
            ['restamp', 'pid-trims', '256=2000000000;257=-12000000'],
            ['rs', 'pid-trims', ''],
        ]);
    });

    it('the cooldown goes to smoothing-cooldown-ns in ns, clamped to 0-60 min, junk the default', async () => {
        const m = control();
        for (const v of [10, 0, 120, 'x']) {
            await applyIngestTimingLiveUpdate(m, { [SMOOTHING_COOLDOWN_KEY]: v });
        }
        expect(m.calls).toEqual([
            ['restamp', 'smoothing-cooldown-ns', 10 * MIN],
            ['restamp', 'smoothing-cooldown-ns', 0],
            ['restamp', 'smoothing-cooldown-ns', 60 * MIN],
            ['restamp', 'smoothing-cooldown-ns', 5 * MIN],
        ]);
    });

    it('the PCR hold: each key to its own property in ns, clamped, junk the default; one key sets one (B-270)', async () => {
        const m = control();
        for (const v of [20, 0, 500, 'x']) {
            await applyIngestTimingLiveUpdate(m, { [PCR_HOLD_WINDOW_KEY]: v });
        }
        for (const v of [60, 0, 2000, null]) {
            await applyIngestTimingLiveUpdate(m, { [PCR_HOLD_RETRY_KEY]: v });
        }
        await applyIngestTimingLiveUpdate(
            m,
            { [PCR_HOLD_WINDOW_KEY]: 5, [PCR_HOLD_RETRY_KEY]: 15 },
            'rs',
        );
        expect(m.calls).toEqual([
            ['restamp', 'pcr-hold-window-ns', 20 * MIN],
            ['restamp', 'pcr-hold-window-ns', 0],
            ['restamp', 'pcr-hold-window-ns', 120 * MIN],
            ['restamp', 'pcr-hold-window-ns', 10 * MIN],
            ['restamp', 'pcr-hold-retry-ns', 60 * MIN],
            ['restamp', 'pcr-hold-retry-ns', 0],
            ['restamp', 'pcr-hold-retry-ns', 1440 * MIN],
            ['restamp', 'pcr-hold-retry-ns', 30 * MIN],
            ['rs', 'pcr-hold-window-ns', 5 * MIN],
            ['rs', 'pcr-hold-retry-ns', 15 * MIN],
        ]);
    });

    it('Timing Mode goes to timing-mode as the enum number, τ to trust-tolerance-ms (WI-P5-11)', async () => {
        const m = control();
        await applyIngestTimingLiveUpdate(m, { [TIMING_MODE_KEY]: 'trust' });
        await applyIngestTimingLiveUpdate(m, { [TIMING_MODE_KEY]: 'restamp' });
        await applyIngestTimingLiveUpdate(m, { [TRUST_TOLERANCE_KEY]: 350 });
        await applyIngestTimingLiveUpdate(m, { [TRUST_TOLERANCE_KEY]: 99_999 });
        expect(m.calls).toEqual([
            ['restamp', 'timing-mode', 1],
            ['restamp', 'timing-mode', 0],
            ['restamp', 'trust-tolerance-ms', 350],
            ['restamp', 'trust-tolerance-ms', 10_000],
        ]);
    });

    it('other keys set nothing', async () => {
        const m = control();
        await applyIngestTimingLiveUpdate(m, { latency: 80, volume: 50 });
        expect(m.calls).toEqual([]);
    });
});

describe('IngestTimingReporter: a recorded locked → degraded → recovered sequence', () => {
    it('maps to the Clock and PID sections, the badge and the warning, throttled', () => {
        const { rep, card } = setup();
        const audio = pidMsg(257, 0x0f, [280, 300, 330], {
            'trim-ns': -40 * MS,
            'shift-ns': -40 * MS,
        });
        const report = (t: number, s: Record<string, unknown>, lead: number[]) => {
            rep.onEvent(CH.stats, stats(s), t);
            rep.onEvent(CH.pid, pidMsg(256, 0x1b, lead), t);
            rep.onEvent(CH.pid, audio, t);
            rep.tick(t);
        };

        report(2000, { state: 'acquiring', ppb: 0 }, [300, 340, 420]);
        expect(card.sections.map((s) => [s.id, s.label])).toEqual([
            ['clock', 'Clock'],
            ['pid-256', 'PID 0x0100 · H.264 video'],
            ['pid-257', 'PID 0x0101 · AAC audio'],
        ]);
        expect(card.sections[0].fields).toEqual([
            { key: 'state', label: 'State' },
            { key: 'sourceRate', label: 'Source rate', unit: 'ppm' },
            { key: 'residualP99', label: 'Residual p99', unit: 'ms' },
            { key: 'relocks', label: 'Re-locks' },
            { key: 'lastEvent', label: 'Last event' },
        ]);
        expect(card.sections[1].fields).toEqual([
            { key: 'lead', label: 'Lead min / median / max', unit: 'ms' },
            { key: 'trim', label: 'Trim', unit: 'ms' },
            { key: 'shift', label: 'Shift O + trim', unit: 'ms' },
            { key: 'dropped', label: 'Dropped (last 10 min)', unit: 'PES' },
        ]);
        expect(card.badges.clock).toEqual({ icon: 'clock', text: 'Acquiring', color: '#6b7280' });
        expect(card.options.pids).toEqual([
            { value: '256', label: '0x0100 H.264 video' },
            { value: '257', label: '0x0101 AAC audio' },
        ]);
        expect(card.data['pid-257']).toEqual({
            lead: '280 / 300 / 330',
            trim: -40,
            shift: -40,
            dropped: 0,
        });

        report(4000, {}, [300, 340, 420]);
        expect(card.badges.clock).toEqual({ icon: 'clock', text: 'Locked', color: '#10b981' });
        expect(card.data.clock).toEqual({
            state: 'Locked',
            sourceRate: 1.23,
            residualP99: 4,
            relocks: 0,
            lastEvent: '—',
        });

        // Moves under 1 ms and 0.01 ppm from what is shown publish nothing ...
        const emits = card.emits;
        report(6000, { ppb: 1238, 'residual-p99-ns': 4.9 * MS }, [300.4, 340.9, 419.2]);
        expect(card.emits).toBe(emits);
        // ... a median 1 ms off it does.
        report(8000, { ppb: 1238, 'residual-p99-ns': 4.9 * MS }, [300.4, 341, 419.2]);
        expect(card.emits).toBeGreaterThan(emits);
        expect(card.data['pid-256'].lead).toBe('300 / 341 / 419');
        expect(card.data.clock.residualP99).toBe(5);

        const degraded = event('degraded', { reason: 'freeze', pid: 256 });
        rep.onEvent(CH.event, degraded, 9000);
        report(10_000, { state: 'degraded', reason: 'freeze' }, [0, 0, 1]);
        expect(card.badges.clock).toEqual({ icon: 'clock', text: 'Degraded', color: '#f59e0b' });
        expect(card.data.clock.state).toBe('Degraded (PCR frozen)');
        expect(card.data.clock.lastEvent).toBe('degraded (PCR frozen), just now');
        expect(card.warning).toBe(
            'Degraded clock: PCR frozen — timing from PID 0x0100 PTS against arrival',
        );
        // A steady degraded stream, the event's age included, publishes nothing more.
        const degradedEmits = card.emits;
        for (let t = 12_000; t <= 40_000; t += 2000) {
            report(t, { state: 'degraded', reason: 'freeze' }, [0, 0, 1]);
        }
        expect(card.emits).toBe(degradedEmits);
        expect(card.warns).toBe(1);

        rep.onEvent(CH.event, event('recovered', { reason: 'freeze' }), 41_000);
        report(42_000, {}, [300, 340, 420]);
        expect(card.badges.clock).toEqual({ icon: 'clock', text: 'Locked', color: '#10b981' });
        expect(card.data.clock.lastEvent).toBe('recovered (PCR frozen), just now');
        expect(card.warning).toBeNull();
        expect([card.warns, card.clears]).toEqual([1, 1]);
        expect(card.logs).toEqual([
            ['warn', { 'mrtsrestamp-event': degraded }, 'mrtsrestamp-event degraded (freeze)'],
            [
                'info',
                { 'mrtsrestamp-event': event('recovered', { reason: 'freeze' }) },
                'mrtsrestamp-event recovered (freeze)',
            ],
        ]);
    });
});

describe('IngestTimingReporter: a recorded deciding → trust → fallback → returning → trust sequence (WI-P5-11)', () => {
    it('maps to the Trust section, the timing badge, one warning raised and cleared, and the events in the log', () => {
        const { rep, card } = setup();
        rep.setLatencySource('SRT negotiated');
        const report = (t: number, o: Record<string, unknown>) => {
            rep.onEvent(CH.trust, trustMsg(o), t);
            rep.tick(t);
        };
        // Deciding, before its PMT: no PCR judged yet, so no transit.
        const deciding = {
            effective: 'deciding',
            qualifies: false,
            failed: 'no-descriptor',
            'decl-present': false,
            'transit-min-ns': undefined,
            'transit-median-ns': undefined,
            'transit-max-ns': undefined,
        };
        report(2000, deciding);
        expect(card.sections.map((s) => [s.id, s.label])).toEqual([['trust', 'Trust']]);
        expect(card.data.trust).toMatchObject({
            mode: 'Trust',
            effective: 'Deciding',
            transit: '—',
            failed: 'No house-time descriptor from the sender',
        });
        expect(card.badges.timing).toEqual({ icon: 'clock', text: 'Deciding', color: '#6b7280' });
        expect(card.badges.clock).toBeUndefined();

        const released = { reason: 'release-trust' };
        rep.onEvent(CH.event, trustEvent('trust-state', 'trust', 'deciding', released), 2600);
        rep.onEvent(CH.event, trustEvent('trust-qualified', 'trust', 'deciding', released), 2600);
        report(4000, {});
        expect(card.data.trust).toMatchObject({ effective: 'Trust', failed: '—' });
        expect(card.badges.timing).toEqual({ icon: 'clock', text: 'Trust', color: '#10b981' });
        expect(rep.drainOriginKey()).toBe('0123456789abcdef');

        const fb = { reason: 'switch-to-restamp', failed: 'transit-high', 'gap-ns': 90 * MS };
        rep.onEvent(CH.event, trustEvent('trust-switch', 'fallback', 'trust', fb), 9000);
        rep.onEvent(CH.event, trustEvent('trust-fallback', 'fallback', 'trust', fb), 9000);
        // The key moved on the event; the badge and warning at the next tick.
        expect(rep.drainOriginKey()).toBeUndefined();
        rep.tick(10_000);
        expect(card.badges.timing).toEqual({ icon: 'clock', text: 'Fallback', color: '#f59e0b' });
        expect(card.warning).toBe('Trust fallback: transit above the 2.2 s bound; restamping');
        const high = {
            effective: 'fallback',
            qualifies: false,
            failed: 'transit-high',
            'transit-max-ns': 37_000 * MS,
        };
        report(12_000, high);
        expect(card.data.trust).toMatchObject({
            effective: 'Restamp — fallback',
            failed: 'Transit 37.0 s above the 2.2 s bound',
            transit: '40 / 52 / 37000',
            lastSwitch: 'to Restamp, gap 90 ms, just now',
        });

        rep.onEvent(CH.event, trustEvent('trust-state', 'returning', 'fallback'), 21_000);
        rep.onEvent(CH.event, trustEvent('trust-qualified', 'returning', 'fallback'), 21_000);
        report(22_000, { effective: 'returning' });
        expect(card.data.trust.effective).toBe('Returning');
        // Still restamping while it returns: the same warning, raised once.
        expect(card.warning).toBe('Trust fallback: transit above the 2.2 s bound; restamping');

        const back = { reason: 'switch-to-trust', 'converging-ns': 352 * MS };
        rep.onEvent(CH.event, trustEvent('trust-switch', 'converging', 'returning', back), 29_000);
        rep.onEvent(CH.event, trustEvent('trust-return', 'converging', 'returning', back), 29_000);
        report(30_000, { effective: 'converging', 'converging-remaining-ns': 200 * MS });
        expect(card.data.trust.effective).toBe('Converging (200 ms left)');
        expect(card.warning).toBeNull();
        report(32_000, {});
        expect(card.badges.timing).toMatchObject({ text: 'Trust' });
        expect([card.warns, card.clears]).toEqual([1, 1]);
        expect(
            card.logs.map(([level, obj]) => [level, (obj['mrtsrestamp-event'] as any).kind]),
        ).toEqual([
            ['info', 'trust-state'],
            ['info', 'trust-qualified'],
            ['info', 'trust-switch'],
            ['warn', 'trust-fallback'],
            ['info', 'trust-state'],
            ['info', 'trust-qualified'],
            ['info', 'trust-switch'],
            ['info', 'trust-return'],
        ]);
    });
});
