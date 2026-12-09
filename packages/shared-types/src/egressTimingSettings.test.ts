import { describe, it, expect } from 'vitest';
import {
    EGRESS_DELAY_RECOVER_KEY,
    withEgressTimingSettings,
    withIngestTimingSettings,
    withTimingSettings,
    type ManifestTiming,
} from './index.js';

const base = () => ({
    type: 'object',
    properties: { port: { type: 'number', default: 9000 } },
});
const props = (schema: Record<string, unknown>) =>
    schema.properties as Record<string, Record<string, unknown>>;

describe('withEgressTimingSettings (B-265)', () => {
    it('adds Egress Delay Recovery: whole seconds, 0 (off) by default, up to 600 s, applied at start', () => {
        const schema = withEgressTimingSettings(base());
        expect(Object.keys(props(schema))).toEqual(['port', EGRESS_DELAY_RECOVER_KEY]);
        const p = props(schema)[EGRESS_DELAY_RECOVER_KEY];
        expect(p).toMatchObject({
            type: 'integer',
            default: 0,
            minimum: 0,
            maximum: 600,
            'x-unit': 's',
            title: 'Egress Delay Recovery',
        });
        // The element reads it at start only: a change restarts the module, never a live edit.
        expect(p['x-live']).toBeUndefined();
        const help = p.description as string;
        expect(help).toContain('in one step');
        expect(help).toContain('10–600 s; 60 suggested');
        expect(help).toContain('Receivers skip the amount it drops by, once');
        expect(help).toContain('talkback and return feeds');
        expect(help).toContain('0 = off');
    });

    it('copies: the manifest schema is untouched, and the key is defined once', () => {
        const schema = base();
        const a = withEgressTimingSettings(schema);
        expect(schema).toEqual(base());
        expect(props(a)[EGRESS_DELAY_RECOVER_KEY]).not.toBe(
            props(withEgressTimingSettings(schema))[EGRESS_DELAY_RECOVER_KEY],
        );
        const own = { properties: { [EGRESS_DELAY_RECOVER_KEY]: { type: 'number', default: 60 } } };
        expect(props(withEgressTimingSettings(own))[EGRESS_DELAY_RECOVER_KEY]).toEqual(
            props(a)[EGRESS_DELAY_RECOVER_KEY],
        );
    });
});

describe('withTimingSettings', () => {
    it("adds what the manifest's timing declares: an ingest's, an egress's, or nothing", () => {
        const ingest: ManifestTiming = {
            role: 'ingest',
            pidTrims: true,
            pcrLock: true,
            trust: true,
        };
        expect(withTimingSettings(base(), ingest)).toEqual(
            withIngestTimingSettings(base(), ingest),
        );
        expect(props(withTimingSettings(base(), ingest))[EGRESS_DELAY_RECOVER_KEY]).toBeUndefined();
        expect(withTimingSettings(base(), { role: 'egress' })).toEqual(
            withEgressTimingSettings(base()),
        );
        const schema = base();
        expect(withTimingSettings(schema, null)).toBe(schema);
    });
});
