import { describe, it, expect } from 'vitest';
import { emptyEditorLayout } from '@media-router/shared-types';
import { IMPLICIT_PAGE_ID, pageOf, refsOnPage, sortedPages, stubsOnPage } from './crossRefs';
import {
    AMBER,
    conn,
    CYAN,
    derive,
    fanConns,
    fanOut,
    layout,
    mod,
    port,
} from '@/testing/crossRefsFixture';

describe('pages', () => {
    it('an empty layout is one implicit "Page 1" holding every module', () => {
        expect(sortedPages(undefined)).toEqual([
            { id: IMPLICIT_PAGE_ID, name: 'Page 1', order: 0 },
        ]);
        expect(pageOf(emptyEditorLayout(), 'any')).toBe(IMPLICIT_PAGE_ID);
    });

    it('a missing or unknown stored page means the lowest-order page', () => {
        const editor = layout(['s1'], {
            pages: { 'pg-b': { name: 'Output', order: 1 }, 'pg-a': { name: 'Intake', order: 0 } },
        });
        editor.modulePages.s2 = 'pg-gone';
        expect(sortedPages(editor).map((p) => p.id)).toEqual(['pg-a', 'pg-b']);
        expect(pageOf(editor, 's1')).toBe('pg-b');
        expect(pageOf(editor, 's2')).toBe('pg-a');
        expect(pageOf(editor, 'unpinned')).toBe('pg-a');
    });
});

describe('deriveRefs', () => {
    it('a port with two nearby wires and one cross-page link draws 2 wires and 1 tag', () => {
        const editor = layout(['s3'], {
            xrefs: { x4: {} },
            refs: { 'out:src:out': { x: 'x4' }, 'in:s3:in': { x: 'x4' } },
            nextRef: 5,
        });
        const d = derive(fanOut, fanConns, editor);
        expect(d.directConnectionIds).toEqual(['src-s1', 'src-s2']);
        expect(d.links.map((l) => l.connectionId)).toEqual(['src-s3']);
        expect(Object.keys(d.refs)).toEqual(['out:src:out', 'in:s3:in']);
        expect(d.refs['out:src:out']).toMatchObject({
            kind: 'out',
            page: 'pg-a',
            n: 4,
            label: '#4',
            hint: '→ Output',
            color: CYAN,
            streamType: 'audio/302m',
            readOnly: false,
            capacity: -1,
        });
        // The input tag is of the same cross-reference: same number.
        expect(d.refs['in:s3:in']).toMatchObject({
            kind: 'in',
            page: 'pg-b',
            n: 4,
            label: '#4',
            hint: '← Intake',
        });
        expect(d.groups.x4.keys).toEqual(['in:s3:in', 'out:src:out']);
    });

    it('a second far module moved to another page joins the same tag (key and number)', () => {
        const stored = {
            xrefs: { x4: { name: 'Feed' } },
            refs: { 'out:src:out': { x: 'x4' }, 'in:s3:in': { x: 'x4' } },
            nextRef: 5,
        };
        const before = derive(fanOut, fanConns, layout(['s3'], stored));
        const after = derive(fanOut, fanConns, layout(['s2', 's3'], stored));
        expect(Object.keys(after.refs).filter((k) => k.startsWith('out:'))).toEqual([
            'out:src:out',
        ]);
        expect(after.refs['out:src:out']).toMatchObject({
            n: 4,
            label: '#4 Feed',
            name: 'Feed',
            hint: '→ Output',
        });
        expect(after.refs['out:src:out'].links.map((l) => l.connectionId)).toEqual([
            'src-s2',
            'src-s3',
        ]);
        expect(after.directConnectionIds).toEqual(['src-s1']);
        expect(before.refs['out:src:out'].n).toBe(after.refs['out:src:out'].n);
    });

    it('"Show as cross-reference" on a wire from a tagged port joins the existing tag', () => {
        const editor = layout(['s3'], {
            xrefs: { x1: {} },
            refs: { 'out:src:out': { x: 'x1' } },
            tagged: { 'src-s1': true },
            nextRef: 2,
        });
        const d = derive(fanOut, fanConns, editor);
        expect(d.directConnectionIds).toEqual(['src-s2']);
        const tag = d.refs['out:src:out'];
        expect(tag.links.map((l) => [l.connectionId, l.tagged])).toEqual([
            ['src-s1', true],
            ['src-s3', false],
        ]);
        // The tagged wire's input tag sits on the same page as the output tag.
        expect(d.refs['in:s1:in']).toMatchObject({ page: 'pg-a', hint: '← Intake' });
        expect(stubsOnPage(d, 'pg-a').map((s) => s.id)).toEqual([
            'ref:out:src:out',
            'ref:in:s1:in',
        ]);
        expect(stubsOnPage(d, 'pg-a')[0].connectionIds).toEqual(['src-s1', 'src-s3']);
    });

    it('a mixer input with nearby and cross-page feeds: one input tag, coloured by the feed', () => {
        const mixer = mod('mix', [port('in', 'input', 'audio/302m', 8)]);
        const feeds = ['f1', 'f2', 'f3'].map((id) => mod(id, [port('out', 'output')]));
        const modules = { mix: mixer, ...Object.fromEntries(feeds.map((m) => [m.instanceId, m])) };
        const conns = feeds.map((f) => conn(f.instanceId, 'mix'));
        const d = derive(modules, conns, layout(['f2', 'f3']));
        expect(d.directConnectionIds).toEqual(['f1-mix']);
        expect(d.refs['in:mix:in']).toMatchObject({
            capacity: 8,
            color: CYAN,
            hint: '← Output',
            page: 'pg-a',
        });
        expect(d.refs['in:mix:in'].links).toHaveLength(2);
        expect(refsOnPage(d, 'pg-b').map((r) => r.key)).toEqual(['out:f2:out', 'out:f3:out']);
    });

    it('an input tag takes its feed type: MPEG-TS into an any-TS input is amber', () => {
        const modules = {
            a: mod('a', [port('out', 'output', 'muxed/mpegts')]),
            b: mod('b', [port('in', 'input', 'audio/302m')]),
        };
        const d = derive(modules, [conn('a', 'b')], layout(['b']));
        expect(d.refs['in:b:in']).toMatchObject({ streamType: 'muxed/mpegts', color: AMBER });
    });

    it("a tag on a port id the manager can't key ('/'): read-only, grey, not '…'", () => {
        const modules = {
            a: mod('a', [port('o/1', 'output')]),
            b: mod('b', [port('in', 'input')]),
        };
        const d = derive(modules, [conn('a', 'b', 'o/1')], layout(['b']));
        expect(d.refs['out:a:o/1']).toMatchObject({ readOnly: true, label: '?', pos: undefined });
        expect(d.refs['in:b:in']).toMatchObject({ readOnly: true, label: '?' });
    });

    it("carries the connection's label on its link, for the tags to show", () => {
        const labelled = [{ ...conn('src', 's3'), label: 'Program' }, ...fanConns.slice(0, 2)];
        const d = derive(fanOut, labelled, layout(['s3']));
        expect(d.links).toEqual([expect.objectContaining({ label: 'Program' })]);
        expect(d.refs['in:s3:in'].wireLabel).toBe('Program');
        expect(stubsOnPage(d, 'pg-b')[0]).toMatchObject({ refKey: 'in:s3:in', label: 'Program' });
        expect(derive(fanOut, fanConns, layout(['s3'])).refs['in:s3:in'].wireLabel).toBeUndefined();
    });

    it("joins a fan-out's labels once each, capped at 40 characters", () => {
        const named = (sink: string, label: string) => ({ ...conn('src', sink), label });
        const d = derive(
            fanOut,
            [named('s1', 'Program'), named('s2', 'Program'), named('s3', 'Backup')],
            layout(['s1', 's2', 's3']),
        );
        expect(d.refs['out:src:out'].wireLabel).toBe('Program · Backup');
        const long = derive(fanOut, [named('s3', 'x'.repeat(60))], layout(['s3']));
        expect(long.refs['out:src:out'].wireLabel).toBe(`${'x'.repeat(39)}…`);
    });
});
