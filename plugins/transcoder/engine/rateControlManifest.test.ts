import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { join } from 'path';
import {
    LOOKAHEADS,
    PSY_TUNES,
    QUALITY_AUTO,
    RATE_CONTROLS,
    TRELLIS_CHOICES,
    VBR_TUNING_DEFAULTS,
} from '@media-router/engine';

/** The manifest's rate-control enums and quality range are copies of the
 *  engine's; this pins them so a new mode can't land in one and not the other. */
const props = JSON.parse(
    readFileSync(join(process.cwd(), 'plugins', 'transcoder', 'package.json'), 'utf8'),
).mediaRouter.configSchema.properties;
const item = props.renditions.items.properties;

const TUNING_KEYS = Object.keys(VBR_TUNING_DEFAULTS);
const VA_OR_SOFTWARE = 'encoderImpl=va,software,auto&codec=h264,h265';

describe('transcoder manifest rate control', () => {
    it('global and per-rendition rateControl enums are RATE_CONTROLS, each labelled', () => {
        for (const rc of [props.rateControl, item.rateControl]) {
            expect(rc.enum).toEqual(RATE_CONTROLS);
            expect(rc['x-enumLabels']).toEqual({
                cbr: 'CBR',
                vbr: 'VBR (average)',
                qvbr: 'VBR (capped quality)',
                cq: 'VBR (quality, no cap)',
            });
        }
    });

    it('quality is 0 (Auto) to 51, Auto by default; the override shows only under qvbr / cq', () => {
        expect(props.quality).toMatchObject({ minimum: 0, maximum: 51, default: QUALITY_AUTO });
        expect(item.quality).toMatchObject({
            minimum: 0,
            maximum: 51,
            'x-showWhen': 'rateControl=qvbr,cq',
            'x-requires': 'encoderImpl=va,software,auto',
        });
        expect(item.quality.default).toBeUndefined(); // blank = inherit
    });
});

describe('transcoder manifest VBR tuning', () => {
    it("the rendition fields' defaults are the engine's VBR defaults (the VOD recipe)", () => {
        const defaults = Object.fromEntries(TUNING_KEYS.map((k) => [k, item[k]?.default]));
        expect(defaults).toEqual(VBR_TUNING_DEFAULTS);
        // Rendition-only: no module twin, so no inherit semantics in the UI.
        for (const k of TUNING_KEYS) expect(props[k], k).toBeUndefined();
    });

    it('choices are the engine sets; numeric choices are type number so the select stores numbers', () => {
        expect(item.bFrames.enum).toEqual([0, 1, 2, 3]);
        expect(item.refFrames.enum).toEqual([0, 1, 2, 3, 4, 5]);
        expect(item.lookahead.enum).toEqual(LOOKAHEADS);
        expect(item.trellis.enum).toEqual(TRELLIS_CHOICES);
        expect(item.psyTune.enum).toEqual(PSY_TUNES);
        // MrArrayItemField maps an option back to a number only for type 'number'.
        for (const k of ['bFrames', 'refFrames', 'lookahead'])
            expect(item[k].type, k).toBe('number');
        expect(item.minQp).toMatchObject({ type: 'number', minimum: 0, maximum: 51 });
        expect(item.maxQp).toMatchObject({ type: 'number', minimum: 1, maximum: 51 });
    });

    it('shows only under the VBR modes, and only where its encoder takes it', () => {
        for (const k of TUNING_KEYS) {
            expect(item[k]['x-advanced'], k).toBe(true);
            // Old single-clause grammar: older manager UIs parse only `key=v1,v2`.
            expect(item[k]['x-showWhen'], k).toBe('rateControl=vbr,qvbr,cq');
        }
        expect(Object.fromEntries(TUNING_KEYS.map((k) => [k, item[k]['x-requires']]))).toEqual({
            bFrames: VA_OR_SOFTWARE,
            refFrames: VA_OR_SOFTWARE,
            // VA H.265 drivers have no trellis.
            trellis: 'encoderImpl=software,auto&codec=h264,h265|encoderImpl=va&codec=h264',
            minQp: VA_OR_SOFTWARE,
            maxQp: VA_OR_SOFTWARE,
            lookahead: 'encoderImpl=software,auto&codec=h264,h265',
            psyTune: 'encoderImpl=software,auto&codec=h264',
        });
    });
});

describe('transcoder manifest help text', () => {
    it('every setting has a description of at most 120 chars and a title of at most 40', () => {
        const all: Array<[string, { title?: string; description?: string }]> = [
            ...Object.entries<any>(props),
            ...Object.entries<any>(item).map(([k, p]): [string, any] => [`renditions.${k}`, p]),
        ];
        for (const [key, p] of all) {
            expect(p.description?.length ?? 0, key).toBeLessThanOrEqual(120);
            expect(p.title?.length ?? 0, key).toBeLessThanOrEqual(40);
        }
    });

    it('scene cut says 0 gives constant GOPs (HLS/VOD)', () => {
        for (const p of [props.sceneCut, item.sceneCut]) {
            expect(p.description).toMatch(/0 = off.*constant GOPs.*HLS\/VOD/);
        }
    });
});
