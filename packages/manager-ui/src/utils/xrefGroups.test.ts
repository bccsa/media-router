import { describe, it, expect } from 'vitest';
import { unlinkedByPage } from './crossRefs';
import { conn, derive, fanConns, fanOut, layout, mod, port } from '@/testing/crossRefsFixture';

/** The fan-out src → s1, s2, s3 with s2 and s3 on page B, in cross-reference x4 'Program'. */
const program = (extra: Parameters<typeof layout>[1] = {}) =>
    layout(['s2', 's3'], {
        xrefs: { x4: { name: 'Program' } },
        refs: {
            'out:src:out': { x: 'x4' },
            'in:s2:in': { x: 'x4' },
            'in:s3:in': { x: 'x4' },
        },
        nextRef: 5,
        ...extra,
    });

describe('cross-references, as the manager keeps them', () => {
    it('every tag of one shows its number and name; it lists its tags and live links', () => {
        const d = derive(fanOut, fanConns, program());
        expect(d.groups).toEqual({
            x4: {
                id: 'x4',
                keys: ['in:s2:in', 'in:s3:in', 'out:src:out'],
                links: d.links,
                n: 4,
                name: 'Program',
            },
        });
        for (const key of ['out:src:out', 'in:s2:in', 'in:s3:in']) {
            expect(d.refs[key]).toMatchObject({
                group: 'x4',
                n: 4,
                label: '#4 Program',
                unlinked: false,
            });
        }
    });

    it('a tag the manager has not yet given one shows … and is in none', () => {
        const d = derive(fanOut, fanConns, layout(['s2', 's3']));
        expect(d.groups).toEqual({});
        expect(d.refs['out:src:out']).toMatchObject({ label: '…', readOnly: false });
        expect(d.refs['out:src:out'].group).toBeUndefined();
    });

    it('a tag whose wires are gone stays, unlinked, until removed or linked again', () => {
        const d = derive(fanOut, [fanConns[1]], program());
        expect(d.refs['in:s3:in']).toMatchObject({
            group: 'x4',
            label: '#4 Program',
            unlinked: true,
            hint: 'unlinked',
            links: [],
            page: 'pg-b',
        });
        expect(d.groups.x4.keys).toEqual(['in:s2:in', 'in:s3:in', 'out:src:out']);
        expect(unlinkedByPage(d)).toEqual({ 'pg-b': 1 });
    });

    it('a wire folded back onto one page draws no unlinked tag while the manager takes it out', () => {
        // s3 moved back beside src: its wire is plain, its record still says x4 until the echo.
        const d = derive(fanOut, fanConns, program({ modulePages: { s2: 'pg-b' } }));
        expect(d.refs['in:s3:in']).toBeUndefined();
        expect(d.refs['out:src:out'].unlinked).toBe(false);
        expect(unlinkedByPage(d)).toEqual({});
    });

    it('an unlinked tag of a port that is gone, or of a cross-reference that is gone, is not drawn', () => {
        const { s3: _gone, ...noS3 } = fanOut as Record<string, (typeof fanOut)['src']>;
        expect(derive(noS3, [], program()).refs['in:s3:in']).toBeUndefined();
        const stale = program({ xrefs: {} });
        expect(derive(fanOut, [], stale).refs).toEqual({});
    });

    it('a read-only (PipeWire) link joins nothing', () => {
        const modules = {
            p: mod('p', [port('out', 'output', 'audio/pcm')]),
            q: mod('q', [port('in', 'input', 'audio/pcm')]),
        };
        const editor = layout(['q'], { xrefs: { x1: {} }, refs: { 'out:p:out': { x: 'x1' } } });
        const d = derive(modules, [conn('p', 'q')], editor);
        expect(d.groups).toEqual({});
        expect(d.refs['out:p:out']).toMatchObject({
            readOnly: true,
            label: 'PCM',
            unlinked: false,
        });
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
