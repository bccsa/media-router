import { describe, it, expect } from 'vitest';
import { missingRefKeys, renameGroupOps } from './xrefGroups';
import type { RefGroup } from './crossRefTypes';
import { conn, derive, fanConns, fanOut, layout, mod, port } from '@/testing/crossRefsFixture';

/** Outputs a and b on page A; inputs x and y on page B. */
const pair = {
    a: mod('a', [port('out', 'output')]),
    b: mod('b', [port('out', 'output')]),
    x: mod('x', [port('in', 'input')]),
    y: mod('y', [port('in', 'input')]),
};
const numbered = (refs: Record<string, { n: number; name?: string }>) =>
    layout(['x', 'y'], { refs, nextRef: 10 });

describe('cross-references', () => {
    it('every tag linked together shows one number and name', () => {
        const refs = { 'in:s3:in': { n: 9 }, 'out:src:out': { n: 4, name: 'Program' } };
        const d = derive(fanOut, fanConns, layout(['s2', 's3'], { refs, nextRef: 10 }));
        expect(Object.values(d.groups)).toEqual([
            expect.objectContaining({
                id: 'in:s2:in',
                keys: ['in:s2:in', 'in:s3:in', 'out:src:out'],
                n: 4,
                name: 'Program',
                anchor: 'out:src:out',
            }),
        ]);
        for (const key of ['out:src:out', 'in:s2:in', 'in:s3:in']) {
            expect(d.refs[key]).toMatchObject({ group: 'in:s2:in', n: 4, label: '#4 Program' });
        }
        expect(missingRefKeys(d)).toEqual([]);
    });

    it('a new cross-reference asks for one number, on its smallest tag key', () => {
        const d = derive(fanOut, fanConns, layout(['s2', 's3']));
        expect(missingRefKeys(d)).toEqual(['in:s2:in']);
        expect(d.refs['out:src:out'].label).toBe('…');
    });

    it('a mixer input fed from two pages joins its feeds and their other inputs', () => {
        const modules = { ...pair, x: mod('x', [port('in', 'input', 'audio/302m', 8)]) };
        const d = derive(modules, [conn('a', 'x'), conn('a', 'y'), conn('b', 'x')], numbered({}));
        expect(Object.values(d.groups).map((g) => g.keys)).toEqual([
            ['in:x:in', 'in:y:in', 'out:a:out', 'out:b:out'],
        ]);
        expect(Object.values(d.groups)[0].links.map((l) => l.connectionId)).toEqual([
            'a-x',
            'a-y',
            'b-x',
        ]);
    });

    it('a merge keeps the older number, and the name either side had', () => {
        const refs = { 'out:a:out': { n: 4 }, 'out:b:out': { n: 7, name: 'Backup' } };
        const apart = derive(pair, [conn('a', 'x'), conn('b', 'y')], numbered(refs));
        expect(apart.refs['in:x:in'].label).toBe('#4');
        expect(apart.refs['in:y:in'].label).toBe('#7 Backup');

        const merged = derive(
            pair,
            [conn('a', 'x'), conn('b', 'y'), conn('a', 'y')],
            numbered(refs),
        );
        for (const key of ['out:a:out', 'out:b:out', 'in:x:in', 'in:y:in']) {
            expect(merged.refs[key].label).toBe('#4 Backup');
        }
        const group = merged.groups[merged.refs['in:x:in'].group!];
        expect(group).toMatchObject({ anchor: 'out:a:out', named: ['out:b:out'] });
    });

    it('of two names the older one shows; a split gives each part its own back', () => {
        const refs = {
            'out:a:out': { n: 4, name: 'Program' },
            'out:b:out': { n: 7, name: 'Backup' },
        };
        const merged = derive(
            pair,
            [conn('a', 'x'), conn('b', 'y'), conn('a', 'y')],
            numbered(refs),
        );
        expect(merged.refs['in:y:in'].label).toBe('#4 Program');
        const split = derive(pair, [conn('a', 'x'), conn('b', 'y')], numbered(refs));
        expect(split.refs['in:x:in'].label).toBe('#4 Program');
        expect(split.refs['in:y:in'].label).toBe('#7 Backup');
    });

    it('a read-only (PipeWire) link joins nothing', () => {
        const modules = {
            ...pair,
            p: mod('p', [port('out', 'output', 'audio/pcm')]),
            q: mod('q', [port('in', 'input', 'audio/pcm')]),
        };
        const d = derive(modules, [conn('a', 'x'), conn('p', 'q')], layout(['x', 'q']));
        expect(Object.keys(d.groups)).toEqual(['in:x:in']);
        expect(d.refs['out:p:out'].group).toBeUndefined();
        expect(missingRefKeys(d)).toEqual(['in:x:in']);
    });

    it("a tag's hint counts the pages its links go to", () => {
        const editor = layout([], {
            pages: {
                'pg-a': { name: 'Intake', order: 0 },
                'pg-b': { name: 'Output', order: 1 },
                'pg-c': { name: 'Monitor', order: 2 },
            },
            modulePages: { s1: 'pg-b', s2: 'pg-b', s3: 'pg-c' },
        });
        const d = derive(fanOut, fanConns, editor);
        expect(d.refs['out:src:out'].hint).toBe('→ 2 pages');
        expect(d.refs['in:s3:in'].hint).toBe('← Intake');
    });
});

describe('renameGroupOps', () => {
    const group = (over: Partial<RefGroup>): RefGroup => ({
        id: 'in:x:in',
        keys: ['in:x:in', 'out:a:out', 'out:b:out'],
        links: [],
        named: [],
        ...over,
    });
    const at = (key: string) => `/editor/refs/${key}/name`;

    it('names the record holding the number and clears the other names', () => {
        const g = group({ n: 4, anchor: 'out:a:out', named: ['out:b:out'] });
        expect(renameGroupOps(g, 'in:x:in', 'Main')).toEqual([
            { op: 'remove', path: at('out:b:out') },
            { op: 'add', path: at('out:a:out'), value: 'Main' },
        ]);
        const own = group({ n: 4, anchor: 'out:a:out', named: ['out:a:out'] });
        expect(renameGroupOps(own, 'in:x:in', 'Main')).toEqual([
            { op: 'add', path: at('out:a:out'), value: 'Main' },
        ]);
    });

    it('clears every name, so the number shows again', () => {
        const g = group({ n: 4, anchor: 'out:a:out', named: ['out:a:out', 'out:b:out'] });
        expect(renameGroupOps(g, 'in:x:in', null)).toEqual([
            { op: 'remove', path: at('out:a:out') },
            { op: 'remove', path: at('out:b:out') },
        ]);
    });

    it('names the tag renamed from while nothing is numbered (the manager numbers it)', () => {
        expect(renameGroupOps(group({}), 'in:x:in', 'Main')).toEqual([
            { op: 'add', path: at('in:x:in'), value: 'Main' },
        ]);
    });
});
