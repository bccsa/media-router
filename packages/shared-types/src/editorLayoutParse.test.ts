import { describe, it, expect } from 'vitest';
import { EditorLayoutSchema, emptyEditorLayout, type EditorLayout } from './editorLayout.js';
import { isWholeLayout, parseStoredEditorLayout } from './editorLayoutParse.js';

const layout = (over: Partial<EditorLayout> = {}): EditorLayout => ({
    ...emptyEditorLayout(),
    ...over,
});

describe('parseStoredEditorLayout', () => {
    it('missing → defaults with nothing dropped; not an object → defaults, named', () => {
        expect(parseStoredEditorLayout(undefined)).toEqual({
            layout: emptyEditorLayout(),
            dropped: [],
        });
        expect(parseStoredEditorLayout('junk')).toEqual({
            layout: emptyEditorLayout(),
            dropped: ['editor'],
        });
        expect(parseStoredEditorLayout([])).toEqual({
            layout: emptyEditorLayout(),
            dropped: ['editor'],
        });
    });

    it('fills missing records and keeps a valid layout as it is', () => {
        const stored = {
            pages: { 'pg-a': { name: 'A', order: 0 } },
            xrefs: { x4: { name: 'Program' } },
            refs: { 'in:m1:p': { x: 'x4' } },
            nextRef: 9,
        };
        const { layout: l, dropped } = parseStoredEditorLayout(stored);
        expect(dropped).toEqual([]);
        expect(l).toEqual({
            pages: stored.pages,
            modulePages: {},
            xrefs: stored.xrefs,
            refs: stored.refs,
            tagged: {},
            nextRef: 9,
        });
        expect(EditorLayoutSchema.safeParse(l).success).toBe(true);
    });

    it('strips unknown keys at every level, and an older layout’s per-tag number and name', () => {
        const { layout: l, dropped } = parseStoredEditorLayout({
            future: 1,
            pages: { 'pg-a': { name: 'A', order: 0, colour: 'red' } },
            xrefs: { x1: { name: 'Mic', extra: true } },
            refs: { 'out:m1:p': { n: 1, name: 'Old', pos: { x: 1, y: 2 } } },
            nextRef: 2,
        });
        expect(dropped).toEqual([]);
        expect(l).toEqual(
            layout({
                pages: { 'pg-a': { name: 'A', order: 0 } },
                xrefs: { x1: { name: 'Mic' } },
                refs: { 'out:m1:p': { pos: { x: 1, y: 2 } } },
                nextRef: 2,
            }),
        );
    });

    it('drops each invalid entry on its own, never the whole layout', () => {
        const { layout: l, dropped } = parseStoredEditorLayout({
            pages: {
                'pg-a': { name: 'Main', order: 0 },
                'pg-b': { name: 'MAIN', order: 1 },
                Page7: { name: 'Seven', order: 2 },
                'pg-c': { name: '', order: 3 },
            },
            modulePages: { m1: 'pg-a', m2: 42, 'x:y': 'pg-a' },
            xrefs: { x2: {}, '3': {}, x4: { name: 7 } },
            refs: {
                'out:m1:p': { x: 'x2' },
                'out:m2:p': { x: 'x9', pos: { x: 0, y: 0 } },
                'bad-key': {},
                'in:m1:p': { pos: 'here' },
            },
            tagged: { c1: true, c2: 'yes' },
            nextRef: 3,
        });
        expect(dropped).toEqual([
            'pages/pg-b',
            'pages/Page7',
            'pages/pg-c',
            'modulePages/m2',
            'modulePages/x:y',
            'xrefs/3',
            'xrefs/x4',
            'refs/out:m2:p/x',
            'refs/bad-key',
            'refs/in:m1:p',
            'tagged/c2',
        ]);
        expect(l).toEqual({
            pages: { 'pg-a': { name: 'Main', order: 0 } },
            modulePages: { m1: 'pg-a' },
            xrefs: { x2: {} },
            refs: { 'out:m1:p': { x: 'x2' }, 'out:m2:p': { pos: { x: 0, y: 0 } } },
            tagged: { c1: true },
            nextRef: 3,
        });
        expect(EditorLayoutSchema.safeParse(l).success).toBe(true);
    });

    it('a record that is not an object is dropped by name; the rest survives', () => {
        const { layout: l, dropped } = parseStoredEditorLayout({
            pages: [1, 2],
            modulePages: { m1: 'pg-a' },
            nextRef: 5,
        });
        expect(dropped).toEqual(['pages']);
        expect(l.modulePages).toEqual({ m1: 'pg-a' });
        expect(l.nextRef).toBe(5);
    });

    it('raises nextRef above every kept number; a missing one is no drop', () => {
        expect(parseStoredEditorLayout({ xrefs: { x7: {} } })).toMatchObject({
            layout: { nextRef: 8 },
            dropped: [],
        });
        expect(parseStoredEditorLayout({ xrefs: { x7: {} }, nextRef: 3 })).toMatchObject({
            layout: { nextRef: 8 },
            dropped: ['nextRef'],
        });
        expect(parseStoredEditorLayout({ nextRef: 1.5 })).toMatchObject({
            layout: { nextRef: 1 },
            dropped: ['nextRef'],
        });
    });
});

describe('isWholeLayout', () => {
    it('is a stored object with every record and nothing dropped', () => {
        const whole = emptyEditorLayout();
        expect(isWholeLayout(whole, [])).toBe(true);
        expect(isWholeLayout(whole, ['refs/x'])).toBe(false);
        const { xrefs: _gone, ...older } = whole;
        expect(isWholeLayout(older, [])).toBe(false);
        expect(isWholeLayout(undefined, [])).toBe(false);
    });
});
