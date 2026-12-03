import { describe, it, expect } from 'vitest';
import { emptyEditorLayout, type EditorLayout } from './editorLayout.js';
import {
    classifyConnections,
    foldedBack,
    pageOf,
    sortedPages,
    IMPLICIT_PAGE_ID,
} from './editorTags.js';

const conn = (src: string, sink: string) => ({
    id: `${src}-${sink}`,
    sourceModuleId: src,
    sourcePortId: 'out',
    sinkModuleId: sink,
    sinkPortId: 'in',
});
const types: Record<string, string> = { a: 'audio/302m', b: 'audio/302m', p: 'audio/pcm' };
const classify = (connections: ReturnType<typeof conn>[], editor: EditorLayout) =>
    classifyConnections(
        connections,
        editor,
        (id) => id in types || id === 'u',
        (id) => types[id],
    );
const twoPages = (over: Partial<EditorLayout> = {}): EditorLayout => ({
    ...emptyEditorLayout(),
    pages: { 'pg-a': { name: 'A', order: 0 }, 'pg-b': { name: 'B', order: 1 } },
    modulePages: { b: 'pg-b' },
    ...over,
});

describe('classifyConnections', () => {
    it('a wire across pages is a tag link; one on a page is direct unless tagged', () => {
        const { direct, links } = classify([conn('a', 'b'), conn('a', 'p')], twoPages());
        expect(direct.map((c) => c.id)).toEqual(['a-p']);
        expect(links).toEqual([
            expect.objectContaining({
                outKey: 'out:a:out',
                inKey: 'in:b:in',
                sourcePage: 'pg-a',
                sinkPage: 'pg-b',
                tagged: false,
                readOnly: false,
            }),
        ]);
        const tagged = classify([conn('a', 'a')], twoPages({ tagged: { 'a-a': true } }));
        expect(tagged.links[0]).toMatchObject({ tagged: true, readOnly: false });
    });

    it('PipeWire and unknown types: tagged is ignored, across pages read-only', () => {
        const editor = twoPages({ modulePages: { p: 'pg-b', u: 'pg-b' }, tagged: { 'a-a': true } });
        const { direct, links } = classify([conn('a', 'p'), conn('a', 'u')], editor);
        expect(direct).toEqual([]);
        expect(links.map((l) => l.readOnly)).toEqual([true, true]);
        const samePage = classify([conn('p', 'a')], {
            ...emptyEditorLayout(),
            tagged: { 'p-a': true },
        });
        expect(samePage.direct.map((c) => c.id)).toEqual(['p-a']);
    });

    it("a tag key that can't be a key ('/' or '~' in a port id): read-only, tagged ignored", () => {
        const bad = { ...conn('a', 'b'), id: 'bad', sinkPortId: 'in/x' };
        const { links } = classifyConnections(
            [bad, { ...bad, id: 'tilde', sourcePortId: 'o~1' }],
            twoPages(),
            () => true,
            (id) => types[id],
        );
        expect(links.map((l) => l.readOnly)).toEqual([true, true]);
        const samePage = classifyConnections(
            [{ ...conn('a', 'a'), sinkPortId: 'in/x' }],
            twoPages({ tagged: { 'a-a': true } }),
            () => true,
            (id) => types[id],
        );
        expect(samePage.direct.map((c) => c.id)).toEqual(['a-a']);
    });

    it('skips a connection with a missing module', () => {
        expect(classify([conn('a', 'gone')], twoPages())).toEqual({ direct: [], links: [] });
    });
});

describe('pages', () => {
    it('no pages: the implicit Page 1, where every module is', () => {
        expect(sortedPages(undefined)).toEqual([
            { id: IMPLICIT_PAGE_ID, name: 'Page 1', order: 0 },
        ]);
        expect(pageOf(undefined, 'a')).toBe(IMPLICIT_PAGE_ID);
    });

    it('a module on an unknown page is on the lowest-order page', () => {
        const editor = twoPages({ modulePages: { b: 'pg-gone' } });
        expect(pageOf(editor, 'b')).toBe('pg-a');
    });
});

describe('foldedBack', () => {
    it("a direct wire's ends sharing a cross-reference, less those with a live link", () => {
        const x: Record<string, string> = { 'out:a:out': 'x1', 'in:b:in': 'x1', 'in:p:in': 'x2' };
        const same = (o: string, i: string) => !!x[o] && x[o] === x[i];
        expect([...foldedBack([conn('a', 'b')], new Set(), same)]).toEqual([
            'out:a:out',
            'in:b:in',
        ]);
        expect([...foldedBack([conn('a', 'b')], new Set(['out:a:out']), same)]).toEqual([
            'in:b:in',
        ]);
        expect([...foldedBack([conn('a', 'p')], new Set(), same)]).toEqual([]);
    });
});
