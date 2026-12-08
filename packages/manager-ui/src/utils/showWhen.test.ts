import { describe, it, expect } from 'vitest';
import { matchShowWhen, withAutoBy } from './showWhen';

const from = (values: Record<string, unknown>) => (key: string) => values[key];

describe('matchShowWhen', () => {
    it('always shows when there is no condition', () => {
        expect(matchShowWhen(undefined, from({}))).toBe(true);
        expect(matchShowWhen('', from({}))).toBe(true);
    });

    it('matches a single value', () => {
        expect(matchShowWhen('codec=h264', from({ codec: 'h264' }))).toBe(true);
        expect(matchShowWhen('codec=h264', from({ codec: 'h265' }))).toBe(false);
    });

    it('matches any of a comma-separated list', () => {
        const cond = 'encoderImpl=software,va,auto';
        expect(matchShowWhen(cond, from({ encoderImpl: 'va' }))).toBe(true);
        expect(matchShowWhen(cond, from({ encoderImpl: 'auto' }))).toBe(true);
        expect(matchShowWhen(cond, from({ encoderImpl: 'v4l2' }))).toBe(false);
    });

    it('treats a missing/undefined value as empty string', () => {
        expect(matchShowWhen('codec=h264', from({}))).toBe(false);
        expect(matchShowWhen('codec=', from({}))).toBe(true);
    });

    it('requires every &-joined clause', () => {
        const cond = 'rateControl=qvbr&encoderImpl=software,va,auto';
        expect(matchShowWhen(cond, from({ rateControl: 'qvbr', encoderImpl: 'va' }))).toBe(true);
        expect(matchShowWhen(cond, from({ rateControl: 'qvbr', encoderImpl: 'v4l2' }))).toBe(false);
        expect(matchShowWhen(cond, from({ rateControl: 'cbr', encoderImpl: 'va' }))).toBe(false);
    });

    it('matches when any |-joined alternative does', () => {
        const cond = 'encoderImpl=software&codec=h264,h265|encoderImpl=va&codec=h264';
        expect(matchShowWhen(cond, from({ encoderImpl: 'software', codec: 'h265' }))).toBe(true);
        expect(matchShowWhen(cond, from({ encoderImpl: 'va', codec: 'h264' }))).toBe(true);
        expect(matchShowWhen(cond, from({ encoderImpl: 'va', codec: 'h265' }))).toBe(false);
    });

    it('coerces non-string values before comparing', () => {
        expect(matchShowWhen('n=5', from({ n: 5 }))).toBe(true);
    });
});

describe('withAutoBy', () => {
    const autoBy = { 'x-autoBy': { field: 'codec', map: { h264: 'software', h265: 'va' } } };

    it('reads auto as what it resolves to for the controlling value', () => {
        const schema = { encoderImpl: autoBy };
        const h265 = withAutoBy(from({ encoderImpl: 'auto', codec: 'h265' }), schema);
        expect(h265('encoderImpl')).toBe('va');
        expect(
            withAutoBy(from({ encoderImpl: 'auto', codec: 'h264' }), schema)('encoderImpl'),
        ).toBe('software');
    });

    it('keeps auto when unmapped, and passes other values and keys through', () => {
        const schema = { encoderImpl: autoBy };
        expect(withAutoBy(from({ encoderImpl: 'auto', codec: 'av1' }), schema)('encoderImpl')).toBe(
            'auto',
        );
        const r = withAutoBy(from({ encoderImpl: 'v4l2', codec: 'h264', other: 'auto' }), schema);
        expect(r('encoderImpl')).toBe('v4l2');
        expect(r('other')).toBe('auto');
        expect(withAutoBy(from({ encoderImpl: 'auto' }))('encoderImpl')).toBe('auto');
    });

    it('reads an impl the host does not offer for the codec as auto (the engine replaces it)', () => {
        const enumBy = {
            field: 'codec',
            map: { h264: ['auto', 'software', 'va'], h265: ['auto', 'va'] },
        };
        const schema = { encoderImpl: { ...autoBy, 'x-enumBy': enumBy } };
        // Module set to software, rendition on H.265, no x265 on this box: VA runs.
        const r = withAutoBy(from({ encoderImpl: 'software', codec: 'h265' }), schema);
        expect(r('encoderImpl')).toBe('va');
        // Offered: kept as chosen.
        expect(withAutoBy(from({ encoderImpl: 'va', codec: 'h264' }), schema)('encoderImpl')).toBe(
            'va',
        );
    });

    it('feeds matchShowWhen', () => {
        const r = withAutoBy(from({ encoderImpl: 'auto', codec: 'h265' }), { encoderImpl: autoBy });
        expect(matchShowWhen('encoderImpl=software&codec=h264,h265', r)).toBe(false);
        expect(matchShowWhen('encoderImpl=va,software&codec=h264,h265', r)).toBe(true);
    });

    it('an unmapped auto still matches a rule that lists auto (nothing hidden before the probe)', () => {
        const r = withAutoBy(from({ encoderImpl: 'auto', codec: 'h264' }), {
            encoderImpl: { 'x-autoBy': { field: 'codec', map: {} } },
        });
        expect(matchShowWhen('encoderImpl=va,software,auto&codec=h264,h265', r)).toBe(true);
    });
});
