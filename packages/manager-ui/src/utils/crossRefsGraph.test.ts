import { describe, it, expect } from 'vitest';
import { directOnPage, IMPLICIT_PAGE_ID } from './crossRefs';
import { IDLE_EDGE_COLOR } from './edgeStyle';
import {
    conn,
    CYAN,
    derive,
    fanConns,
    fanOut,
    layout,
    mod,
    port,
} from '@/testing/crossRefsFixture';

describe('deriveRefs: grey tags and the whole graph', () => {
    it('a PipeWire wire across pages is a grey read-only tag; tagged is ignored for PCM', () => {
        const modules = {
            mic: mod('mic', [port('out', 'output', 'audio/pcm')]),
            spk: mod('spk', [port('in', 'input', 'audio/pcm')]),
            mon: mod('mon', [port('in', 'input', 'audio/pcm')]),
        };
        const conns = [conn('mic', 'spk'), conn('mic', 'mon')];
        // A stale membership (the port turned PipeWire) is ignored too.
        const editor = layout(['spk'], {
            xrefs: { x3: { name: 'Old' } },
            refs: { 'out:mic:out': { x: 'x3' } },
            tagged: { 'mic-mon': true },
            nextRef: 4,
        });
        const d = derive(modules, conns, editor);
        expect(d.directConnectionIds).toEqual(['mic-mon']);
        expect(d.links[0]).toMatchObject({
            connectionId: 'mic-spk',
            readOnly: true,
            tagged: false,
        });
        expect(d.refs['out:mic:out']).toMatchObject({
            readOnly: true,
            color: IDLE_EDGE_COLOR,
            label: 'PCM',
            n: undefined,
            name: undefined,
        });
        expect(d.refs['in:spk:in']).toMatchObject({ readOnly: true, label: 'PCM' });
        expect(d.groups).toEqual({});
    });

    it('a vanished port: grey "?" tag across pages, an ordinary wire on one page', () => {
        const modules = { a: mod('a', [port('out', 'output')]), b: mod('b', []), c: mod('c', []) };
        const conns = [conn('a', 'b'), conn('a', 'c')];
        const d = derive(modules, conns, layout(['b'], { tagged: { 'a-c': true } }));
        expect(d.directConnectionIds).toEqual(['a-c']);
        expect(d.refs['in:b:in']).toMatchObject({
            readOnly: true,
            label: '?',
            color: IDLE_EDGE_COLOR,
            streamType: 'audio/302m',
        });
        // The output port is fine, but its only link is read-only.
        expect(d.refs['out:a:out']).toMatchObject({ readOnly: true, color: IDLE_EDGE_COLOR });
    });

    it('a tag with a read-only and a numbered link keeps its number and colour', () => {
        const modules = { ...fanOut, s3: mod('s3', []) };
        const editor = layout(['s2', 's3'], {
            xrefs: { x9: {} },
            refs: { 'out:src:out': { x: 'x9' } },
            nextRef: 10,
        });
        const tag = derive(modules, fanConns, editor).refs['out:src:out'];
        expect(tag).toMatchObject({ readOnly: false, n: 9, color: CYAN });
        expect(tag.links.map((l) => l.readOnly)).toEqual([false, true]);
    });

    it('is total: every connection between existing modules is a wire or a tag link; dangling ones are skipped', () => {
        const conns = [...fanConns, conn('src', 'gone'), conn('gone', 's1')];
        const d = derive(fanOut, conns, layout(['s1']));
        const drawn = [...d.directConnectionIds, ...d.links.map((l) => l.connectionId)].sort();
        expect(drawn).toEqual(['src-s1', 'src-s2', 'src-s3']);
    });

    it('with no layout everything is a direct wire on the implicit page', () => {
        const d = derive(fanOut, fanConns, undefined);
        expect(d.links).toEqual([]);
        expect(directOnPage(d, fanConns, undefined, IMPLICIT_PAGE_ID)).toEqual(fanConns);
    });

    it("directOnPage keeps the page's own wires", () => {
        const editor = layout(['s2', 'src']);
        const d = derive(fanOut, fanConns, editor);
        expect(directOnPage(d, fanConns, editor, 'pg-b').map((c) => c.id)).toEqual(['src-s2']);
        expect(directOnPage(d, fanConns, editor, 'pg-a')).toEqual([]);
    });
});

describe('dragged places', () => {
    it("a tag's place is its record's; a read-only tag never has one", () => {
        const editor = layout(['s1'], {
            xrefs: { x1: {} },
            refs: {
                'out:src:out': { x: 'x1', pos: { x: 1, y: 1 } },
                'in:s1:in': { pos: { x: 2, y: 2 } },
            },
            nextRef: 2,
        });
        const d = derive(fanOut, fanConns, editor);
        expect(d.refs['out:src:out'].pos).toEqual({ x: 1, y: 1 });
        // Not yet in the cross-reference (the manager adds it): its place shows already.
        expect(d.refs['in:s1:in'].pos).toEqual({ x: 2, y: 2 });
        const pcm = { ...fanOut, s1: mod('s1', [port('in', 'input', 'audio/pcm')]) };
        expect(derive(pcm, fanConns, editor).refs['in:s1:in'].pos).toBeUndefined();
    });
});
