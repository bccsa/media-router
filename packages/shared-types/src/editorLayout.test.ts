import { describe, it, expect } from 'vitest';
import {
    EDITOR_MAX_BYTES,
    EditorLayoutSchema,
    emptyEditorLayout,
    isEditorPath,
    isRefKey,
    xrefId,
    xrefNumber,
    type EditorLayout,
} from './editorLayout.js';

const layout = (over: Partial<EditorLayout> = {}): EditorLayout => ({
    ...emptyEditorLayout(),
    ...over,
});
const firstIssue = (value: unknown) =>
    EditorLayoutSchema.safeParse(value).error?.issues[0]?.message;

describe('EditorLayoutSchema', () => {
    it('accepts the defaults and a full layout', () => {
        expect(EditorLayoutSchema.safeParse(emptyEditorLayout()).success).toBe(true);
        const full = layout({
            pages: { 'pg-a': { name: 'Inputs', order: 0 }, 'pg-b': { name: 'Outputs', order: 1 } },
            modulePages: { 'audio-input-1': 'pg-a' },
            xrefs: { x1: { name: 'Mic' } },
            refs: {
                'out:audio-input-1:out-0': { x: 'x1', pos: { x: 10, y: -4 } },
                'in:m2:in': { pos: { x: 0, y: 0 } },
            },
            tagged: { 'c-1': true },
            nextRef: 2,
        });
        expect(EditorLayoutSchema.safeParse(full).success).toBe(true);
    });

    it('page names: trimmed, 1–40 characters, unique ignoring case', () => {
        const pages = (...names: string[]) =>
            layout({
                pages: Object.fromEntries(names.map((name, i) => [`pg-${i}`, { name, order: i }])),
            });
        expect(firstIssue(pages(''))).toBe('A page needs a name');
        expect(firstIssue(pages(' A'))).toMatch(/spaces/);
        expect(firstIssue(pages('x'.repeat(41)))).toBe('At most 40 characters');
        expect(firstIssue(pages('Main', 'main'))).toBe('Another page already has this name');
        expect(EditorLayoutSchema.safeParse(pages('x'.repeat(40), 'Main')).success).toBe(true);
    });

    it('ids and keys: page ids pg-…, ref keys out|in:<module>:<port>, no / or ~', () => {
        expect(
            EditorLayoutSchema.safeParse(layout({ pages: { '1': { name: 'A', order: 0 } } }))
                .success,
        ).toBe(false);
        expect(
            EditorLayoutSchema.safeParse(layout({ modulePages: { m1: 'page-1' } })).success,
        ).toBe(false);
        expect(EditorLayoutSchema.safeParse(layout({ refs: { 'side:m1:p': {} } })).success).toBe(
            false,
        );
        expect(
            EditorLayoutSchema.safeParse(layout({ xrefs: { '1': {} }, nextRef: 2 })).success,
        ).toBe(false);
        expect(EditorLayoutSchema.safeParse(layout({ tagged: { 'a/b': true } })).success).toBe(
            false,
        );
        expect(isRefKey('in:m1:port:with:colons')).toBe(true);
        expect(isRefKey('in:m1:a/b')).toBe(false);
    });

    it('cross-references: numbers below nextRef, names ≤ 40; a tag names one that exists', () => {
        expect(firstIssue(layout({ xrefs: { x3: {} }, nextRef: 3 }))).toMatch(/nextRef/);
        expect(
            EditorLayoutSchema.safeParse(
                layout({ xrefs: { x1: { name: 'x'.repeat(41) } }, nextRef: 2 }),
            ).success,
        ).toBe(false);
        expect(firstIssue(layout({ refs: { 'out:m1:a': { x: 'x1' } } }))).toBe(
            'no such cross-reference',
        );
        expect(
            EditorLayoutSchema.safeParse(
                layout({ refs: { 'out:m1:a': { pos: { x: Infinity, y: 0 } } } }),
            ).success,
        ).toBe(false);
    });

    it('a cross-reference id is its number', () => {
        expect(xrefId(12)).toBe('x12');
        expect(xrefNumber('x12')).toBe(12);
    });

    it('caps the overall size', () => {
        const modulePages: Record<string, string> = {};
        for (let i = 0; i * 30 < EDITOR_MAX_BYTES; i++)
            modulePages[`module-${i}-${'x'.repeat(10)}`] = 'pg-a';
        expect(firstIssue(layout({ modulePages }))).toBe('The page layout is too large');
    });
});

describe('isEditorPath', () => {
    it('is the editor namespace only', () => {
        expect(isEditorPath('/editor')).toBe(true);
        expect(isEditorPath('/editor/pages/pg-a')).toBe(true);
        expect(isEditorPath('/editorial')).toBe(false);
        expect(isEditorPath('/modules/editor')).toBe(false);
    });
});
