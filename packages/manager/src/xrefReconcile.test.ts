import { describe, it, expect } from 'vitest';
import { conn, profile, settle, unlink, xOf } from './testing/xrefProfile.js';

// The manager's cross-reference rules (ADR-0030); the rest: xrefReconcileEdges.test.ts.

describe('reconcileEditor', () => {
    it('a new link across pages: one new cross-reference, both tags in it', () => {
        const p = profile(['a', 'b'], ['b'], [['a', 'b']]);
        expect(settle(p)).toEqual([
            { op: 'add', path: '/editor/xrefs/x1', value: {} },
            { op: 'replace', path: '/editor/nextRef', value: 2 },
            { op: 'add', path: '/editor/refs/out:a:out', value: { x: 'x1' } },
            { op: 'add', path: '/editor/refs/in:b:in', value: { x: 'x1' } },
        ]);
    });

    it('a fan-out keeps its number and name when an input leaves; that tag stays unlinked', () => {
        const p = profile(
            ['src', 's1', 's2', 's3'],
            ['s1', 's2', 's3'],
            [
                ['src', 's1'],
                ['src', 's2'],
                ['src', 's3'],
            ],
        );
        settle(p);
        p.editor.xrefs.x1.name = 'Program';
        unlink(p, 'src-s1');
        expect(settle(p)).toEqual([]);
        expect(xOf(p, 'in:s1:in')).toBe('x1');
        expect(p.editor.xrefs.x1).toEqual({ name: 'Program' });
    });

    it('re-patching an unlinked tag to a cross-reference moves it there', () => {
        const p = profile(
            ['src', 's1', 'cam', 'mon'],
            ['s1', 'mon'],
            [
                ['src', 's1'],
                ['cam', 'mon'],
            ],
        );
        settle(p);
        p.editor.xrefs.x1.name = 'Program';
        p.editor.xrefs.x2.name = 'Camera 2';
        unlink(p, 'src-s1');
        settle(p);
        p.connections.push(conn('cam', 's1'));
        settle(p);
        expect(xOf(p, 'in:s1:in')).toBe('x2');
        expect(xOf(p, 'out:src:out')).toBe('x1');
        expect(p.editor.xrefs).toEqual({ x1: { name: 'Program' }, x2: { name: 'Camera 2' } });
    });

    it('a repair: a new feed into an unlinked tag joins its cross-reference', () => {
        const p = profile(['src', 's1', 'src2'], ['s1'], [['src', 's1']]);
        settle(p);
        p.editor.xrefs.x1.name = 'Program';
        delete (p.modules as Record<string, unknown>).src;
        unlink(p, 'src-s1');
        settle(p);
        expect(xOf(p, 'out:src:out')).toBeUndefined();
        expect(xOf(p, 'in:s1:in')).toBe('x1');
        p.connections.push(conn('src2', 's1'));
        settle(p);
        expect(xOf(p, 'out:src2:out')).toBe('x1');
        expect(p.editor.nextRef).toBe(2);
    });

    it('an input fed live from two merges them into the older, for good', () => {
        const p = profile(
            ['a', 'mix', 'b', 'z'],
            ['mix', 'z'],
            [
                ['a', 'mix'],
                ['b', 'z'],
            ],
        );
        settle(p);
        p.editor.xrefs.x2.name = 'Camera 2';
        p.connections.push(conn('b', 'mix'));
        settle(p);
        expect(p.editor.xrefs).toEqual({ x1: { name: 'Camera 2' } });
        expect(['out:a:out', 'in:mix:in', 'out:b:out', 'in:z:in'].map((k) => xOf(p, k))).toEqual([
            'x1',
            'x1',
            'x1',
            'x1',
        ]);
        unlink(p, 'b-mix');
        expect(settle(p)).toEqual([]);
        expect(xOf(p, 'out:b:out')).toBe('x1');
    });

    it('of two names in a merge the older one stays', () => {
        const p = profile(
            ['a', 'mix', 'b', 'z'],
            ['mix', 'z'],
            [
                ['a', 'mix'],
                ['b', 'z'],
            ],
        );
        settle(p);
        p.editor.xrefs.x1.name = 'Program';
        p.editor.xrefs.x2.name = 'Camera 2';
        p.connections.push(conn('b', 'mix'));
        settle(p);
        expect(p.editor.xrefs).toEqual({ x1: { name: 'Program' } });
    });

    it('from the output side: re-patched to a cross-reference it moves there; to none, it repairs', () => {
        const p = profile(
            ['o1', 'o2', 'i1', 'i2', 'i3'],
            ['i1', 'i2', 'i3'],
            [
                ['o1', 'i1'],
                ['o2', 'i2'],
            ],
        );
        settle(p);
        unlink(p, 'o1-i1');
        settle(p);
        p.connections.push(conn('o1', 'i2'));
        settle(p);
        expect(xOf(p, 'out:o1:out')).toBe('x2');
        expect(xOf(p, 'in:i1:in')).toBe('x1');

        const q = profile(['o1', 'i1', 'i3'], ['i1', 'i3'], [['o1', 'i1']]);
        settle(q);
        unlink(q, 'o1-i1');
        settle(q);
        q.connections.push(conn('o1', 'i3'));
        settle(q);
        expect(xOf(q, 'in:i3:in')).toBe('x1');
        expect(q.editor.nextRef).toBe(2);
    });

    it('two unlinked tags of different cross-references linked together: the older wins', () => {
        const p = profile(
            ['o1', 'i1', 'o2', 'i2'],
            ['i1', 'i2'],
            [
                ['o1', 'i1'],
                ['o2', 'i2'],
            ],
        );
        settle(p);
        unlink(p, 'o1-i1');
        unlink(p, 'o2-i2');
        delete (p.modules as Record<string, unknown>).i1;
        delete (p.modules as Record<string, unknown>).o2;
        settle(p);
        p.connections.push(conn('o1', 'i2'));
        settle(p);
        expect([xOf(p, 'out:o1:out'), xOf(p, 'in:i2:in')]).toEqual(['x1', 'x1']);
        expect(Object.keys(p.editor.xrefs)).toEqual(['x1']);
    });

    it('three fed into one input merge into the oldest, which takes the oldest other name', () => {
        const p = profile(
            ['a', 'b', 'c', 'z1', 'z2', 'z3', 'mix'],
            ['z1', 'z2', 'z3', 'mix'],
            [
                ['a', 'z1'],
                ['b', 'z2'],
                ['c', 'z3'],
            ],
        );
        settle(p);
        p.editor.xrefs.x2.name = 'Two';
        p.editor.xrefs.x3.name = 'Three';
        p.connections.push(conn('a', 'mix'), conn('b', 'mix'), conn('c', 'mix'));
        settle(p);
        expect(p.editor.xrefs).toEqual({ x1: { name: 'Two' } });
        expect(Object.values(p.editor.refs).every((r) => r.x === 'x1')).toBe(true);
    });
});
