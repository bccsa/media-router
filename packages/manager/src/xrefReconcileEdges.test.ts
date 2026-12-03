import { describe, it, expect } from 'vitest';
import { reconcileEditor, portTypeResolver } from './xrefReconcile.js';
import { TS, conn, ports, profile, settle, types, unlink, xOf } from './testing/xrefProfile.js';

describe('reconcileEditor: folding back, removal and odd input', () => {
    it('a link folded back onto one page leaves; the rest of a fan-out stays; an empty one goes', () => {
        const p = profile(
            ['src', 's1', 's2'],
            ['s1', 's2'],
            [
                ['src', 's1'],
                ['src', 's2'],
            ],
        );
        settle(p);
        p.editor.refs['in:s1:in'].pos = { x: 5, y: 5 };
        delete p.editor.modulePages.s1;
        settle(p);
        expect(p.editor.refs['in:s1:in']).toBeUndefined();
        expect(xOf(p, 'out:src:out')).toBe('x1');
        delete p.editor.modulePages.s2;
        settle(p);
        expect(p.editor.refs).toEqual({});
        expect(p.editor.xrefs).toEqual({});
    });

    it('"Show as wire" folds a tagged link back too', () => {
        const p = profile(['a', 'b'], [], [['a', 'b']], { tagged: { 'a-b': true } });
        settle(p);
        expect(xOf(p, 'out:a:out')).toBe('x1');
        delete p.editor.tagged['a-b'];
        settle(p);
        expect(p.editor.xrefs).toEqual({});
    });

    it('a cross-reference goes with its last tag; a removed linked tag comes straight back', () => {
        const p = profile(['a', 'b'], ['b'], [['a', 'b']]);
        settle(p);
        unlink(p, 'a-b');
        settle(p);
        delete p.editor.refs['out:a:out'];
        settle(p);
        expect(p.editor.xrefs).toEqual({ x1: {} });
        delete p.editor.refs['in:b:in'];
        settle(p);
        expect(p.editor.xrefs).toEqual({});

        const q = profile(['a', 'b'], ['b'], [['a', 'b']]);
        settle(q);
        delete q.editor.refs['out:a:out'];
        settle(q);
        expect(xOf(q, 'out:a:out')).toBe('x1');
    });

    it('PipeWire links join nothing; a drawn grey tag keeps its place, a gone one loses it', () => {
        const p = profile(['a', 'b'], ['b'], [['a', 'b']], {
            refs: { 'out:a:out': { pos: { x: 1, y: 1 } }, 'in:gone:in': { pos: { x: 2, y: 2 } } },
        });
        (p.modules as Record<string, { ports: unknown }>).a.ports = ports('audio/pcm');
        settle(p);
        expect(p.editor.xrefs).toEqual({});
        expect(p.editor.refs).toEqual({ 'out:a:out': { pos: { x: 1, y: 1 } } });
    });

    it('keeps cross-references whatever order the connections come in', () => {
        const links: Array<[string, string]> = [
            ['a', 'mix'],
            ['b', 'z'],
            ['b', 'mix'],
        ];
        const one = profile(['a', 'mix', 'b', 'z'], ['mix', 'z'], links);
        const other = profile(['a', 'mix', 'b', 'z'], ['mix', 'z'], [...links].reverse());
        settle(one);
        settle(other);
        expect(Object.keys(one.editor.xrefs)).toHaveLength(1);
        expect(Object.keys(other.editor.xrefs)).toHaveLength(1);
    });

    it('nothing to do without a layout; an older layout is rewritten whole', () => {
        const none = profile(['a', 'b'], [], [['a', 'b']]);
        delete (none as Record<string, unknown>).editor;
        expect(reconcileEditor(none, types(none))).toEqual([]);

        const older = profile(['a', 'b'], ['b'], [['a', 'b']]);
        const stored = older.editor as unknown as Record<string, unknown>;
        delete stored.xrefs;
        stored.refs = { 'out:a:out': { n: 4, name: 'Old', pos: { x: 1, y: 2 } } };
        stored.nextRef = 5;
        const ops = settle(older);
        expect(ops).toHaveLength(1);
        expect(ops[0]).toMatchObject({ op: 'replace', path: '/editor' });
        expect(older.editor.refs['out:a:out']).toEqual({ x: 'x5', pos: { x: 1, y: 2 } });
    });
});

describe('reconcileEditor: tag keys no patch path can carry', () => {
    it.each(['a/b', 'a~b'])('a link on port %s is read-only: no op, no number', (portId) => {
        const p = profile(['a', 'b'], ['b'], [['a', 'b']]);
        (p.modules as Record<string, { ports: unknown }>).a.ports = [
            { id: portId, direction: 'output', streamType: TS },
        ];
        p.connections = [{ ...conn('a', 'b'), sourcePortId: portId }];
        for (let i = 0; i < 3; i++) expect(reconcileEditor(p, types(p))).toEqual([]);
        expect(p.editor.xrefs).toEqual({});
        expect(p.editor.nextRef).toBe(1);
    });

    it('a stored layout not whole is not rewritten for such a link alone', () => {
        const p = profile(['a', 'b'], ['b'], [['a', 'b']]);
        (p.modules as Record<string, { ports: unknown }>).a.ports = [
            { id: 'a/b', direction: 'output', streamType: TS },
        ];
        p.connections = [{ ...conn('a', 'b'), sourcePortId: 'a/b' }];
        (p.editor as unknown as Record<string, unknown>).tagged = { 'a-b': 'yes' };
        expect(reconcileEditor(p, types(p))).toEqual([]);
    });
});

describe('portTypeResolver', () => {
    it("a static-port plugin's manifest decides; a dynamic one keeps the engine's ports", () => {
        const modules = {
            enc: { pluginId: 'encoder', ports: [{ id: 'out', streamType: 'audio/pcm' }] },
            mix: { pluginId: 'mixer', ports: [{ id: 'in-0', streamType: 'audio/pcm' }] },
        };
        const manifests: Record<string, Array<{ id: string; streamType: string }>> = {
            encoder: [{ id: 'out', streamType: TS }],
            mixer: [],
        };
        const typeOf = portTypeResolver(modules, (id) => manifests[id]);
        expect(typeOf('enc', 'out')).toBe(TS);
        expect(typeOf('mix', 'in-0')).toBe('audio/pcm');
        expect(typeOf('mix', 'nope')).toBeUndefined();
        expect(typeOf('gone', 'out')).toBeUndefined();
    });

    it('folds back by the membership before the run too: a re-patch in the same batch keeps it out', () => {
        const p = profile(
            ['o9', 'i8', 'o1', 'i1'],
            ['i8', 'i1'],
            [
                ['o9', 'i8'],
                ['o1', 'i1'],
            ],
        );
        settle(p);
        expect([xOf(p, 'out:o1:out'), xOf(p, 'in:i1:in')]).toEqual(['x2', 'x2']);
        delete p.editor.modulePages.i1;
        p.connections.push(conn('o1', 'i8'));
        settle(p);
        expect(xOf(p, 'out:o1:out')).toBe('x1');
        expect(p.editor.refs['in:i1:in']).toBeUndefined();
    });

    it("a tag whose port is gone leaves (the UI can't draw it); its cross-reference stays while others do", () => {
        const p = profile(['a', 'b'], ['b'], [['a', 'b']]);
        settle(p);
        unlink(p, 'a-b');
        (p.modules as Record<string, { ports: unknown[] }>).b.ports = ports().slice(0, 1);
        settle(p);
        expect(p.editor.refs['in:b:in']).toBeUndefined();
        expect(xOf(p, 'out:a:out')).toBe('x1');
    });

    it('a link turned read-only keeps its tags in their cross-reference, back when the type is', () => {
        const p = profile(['a', 'b'], ['b'], [['a', 'b']]);
        settle(p);
        p.editor.xrefs.x1.name = 'Program';
        const a = (p.modules as Record<string, { ports: Array<{ streamType?: string }> }>).a;
        delete a.ports[0].streamType;
        expect(settle(p)).toEqual([]);
        a.ports[0].streamType = TS;
        expect(settle(p)).toEqual([]);
        expect(p.editor.xrefs).toEqual({ x1: { name: 'Program' } });
    });
});
