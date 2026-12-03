import { describe, it, expect } from 'vitest';
import { emptyEditorLayout } from '@media-router/shared-types';
import { engineSenderId } from './PatchRouter.js';
import { harness, profile } from './testing/editorHarness.js';

// Cross-references through a whole batch (ADR-0030): the rules themselves are in xrefReconcile.test.ts.

const layout = (over: Record<string, unknown> = {}) => ({ ...emptyEditorLayout(), ...over });
const page = (name: string, order = 0) => ({ name, order });

/** m2 on page B: c1 (m1 out-0 → m2 in-0) is a link across pages. */
const across = (over: Record<string, unknown> = {}) =>
    layout({
        pages: { 'pg-a': page('A'), 'pg-b': page('B', 1) },
        modulePages: { m2: 'pg-b' },
        ...over,
    });
/** `across()` with c1's cross-reference x4 in place. */
const linked = () =>
    across({
        xrefs: { x4: {} },
        refs: { 'out:m1:out-0': { x: 'x4' }, 'in:m2:in-0': { x: 'x4' } },
        nextRef: 5,
    });

describe('EditorBatch: cross-references', () => {
    it('a link across pages gets its cross-reference in the same batch, as cascades', () => {
        const h = harness(profile(layout({ pages: { 'pg-a': page('A'), 'pg-b': page('B', 1) } })));
        h.write([{ op: 'add', path: '/editor/modulePages/m2', value: 'pg-b' }]);
        expect(h.cascades()).toEqual([
            { op: 'add', path: '/editor/xrefs/x1', value: {} },
            { op: 'replace', path: '/editor/nextRef', value: 2 },
            { op: 'add', path: '/editor/refs/out:m1:out-0', value: { x: 'x1' } },
            { op: 'add', path: '/editor/refs/in:m2:in-0', value: { x: 'x1' } },
        ]);
        expect(h.sent[0]).toEqual([
            { op: 'add', path: '/editor/modulePages/m2', value: 'pg-b' },
            ...h.cascades(),
        ]);
    });

    it("a sender's tag record holds its place only; the manager adds its cross-reference", () => {
        const h = harness(profile(across()));
        h.write([
            {
                op: 'add',
                path: '/editor/refs/in:m2:in-0',
                value: { x: 'x9', pos: { x: 4, y: 5 }, n: 3 },
            },
        ]);
        expect(h.published[0].op).toEqual({
            op: 'add',
            path: '/editor/refs/in:m2:in-0',
            value: { pos: { x: 4, y: 5 } },
        });
        expect(h.editor().refs['in:m2:in-0']).toEqual({ pos: { x: 4, y: 5 }, x: 'x1' });
    });

    it('a place written for a tag with no record becomes a record add', () => {
        const h = harness(profile(linked()));
        h.write([{ op: 'replace', path: '/editor/refs/in:m2:in-0/pos', value: { x: 4, y: 5 } }]);
        expect(h.published[0].op).toEqual({
            op: 'replace',
            path: '/editor/refs/in:m2:in-0/pos',
            value: { x: 4, y: 5 },
        });
        const fresh = harness(profile(across()));
        fresh.write([
            { op: 'replace', path: '/editor/refs/in:m2:in-0/pos', value: { x: 4, y: 5 } },
        ]);
        expect(fresh.published[0].op).toEqual({
            op: 'add',
            path: '/editor/refs/in:m2:in-0',
            value: { pos: { x: 4, y: 5 } },
        });
    });

    it('a rename names the cross-reference; a name too long is refused', () => {
        const h = harness(profile(linked()));
        h.write([{ op: 'add', path: '/editor/xrefs/x4/name', value: 'Program' }]);
        expect(h.editor().xrefs).toEqual({ x4: { name: 'Program' } });
        const out = h.write([{ op: 'add', path: '/editor/xrefs/x4/name', value: 'x'.repeat(41) }]);
        expect(out.reasons).toEqual({ 0: 'At most 40 characters' });
    });

    it('deleting a cross-reference with its wires deletes its tags, in one batch', () => {
        const h = harness(profile(linked()));
        const out = h.write([
            { op: 'remove', path: '/connections/c1' },
            { op: 'remove', path: '/editor/xrefs/x4' },
        ]);
        expect(out.dropped).toEqual([]);
        expect(h.cascades()).toEqual([
            { op: 'remove', path: '/editor/refs/out:m1:out-0' },
            { op: 'remove', path: '/editor/refs/in:m2:in-0' },
        ]);
        expect(h.editor()).toMatchObject({ xrefs: {}, refs: {}, nextRef: 5 });
    });

    it('a refused batch keeps the cross-reference it would delete, and its tags', () => {
        const h = harness(
            profile({ ...linked(), pages: { ...linked().pages, 'pg-c': page('C', 2) } }),
        );
        const out = h.write([
            { op: 'remove', path: '/editor/xrefs/x4' },
            { op: 'replace', path: '/editor/pages/pg-c/name', value: 'a' },
        ]);
        expect(out.dropped).toEqual([0, 1]);
        expect(h.published).toEqual([]);
        expect(h.editor()).toMatchObject({ xrefs: { x4: {} }, refs: linked().refs, nextRef: 5 });
    });

    it('an engine that linked across pages itself is sent the cross-reference it did not make', () => {
        const h = harness(profile(layout({ pages: { 'pg-a': page('A'), 'pg-b': page('B', 1) } })));
        h.write(
            [{ op: 'add', path: '/editor/modulePages/m2', value: 'pg-b' }],
            engineSenderId('e1'),
        );
        expect(h.sent[0].map((op) => op.path)).toEqual([
            '/editor/xrefs/x1',
            '/editor/nextRef',
            '/editor/refs/out:m1:out-0',
            '/editor/refs/in:m2:in-0',
        ]);
    });

    it('runs only for writes that can change tags: a fader or a position does not, ports do', () => {
        const h = harness(profile(across()));
        h.write([{ op: 'replace', path: '/modules/m1/settings/volume', value: 3 }]);
        h.write([{ op: 'replace', path: '/modules/m1/position', value: { x: 1, y: 2 } }]);
        expect(h.editor().xrefs).toEqual({});
        h.write([{ op: 'replace', path: '/modules/m1/ports', value: h.config.modules.m1.ports }]);
        expect(h.editor().xrefs).toEqual({ x1: {} });
    });
});
