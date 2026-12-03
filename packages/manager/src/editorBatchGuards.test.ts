import { describe, it, expect } from 'vitest';
import { EDITOR_MAX_BYTES, emptyEditorLayout } from '@media-router/shared-types';
import { engineSenderId } from './PatchRouter.js';
import { harness, profile } from './testing/editorHarness.js';

const layout = (over: Record<string, unknown> = {}) => ({ ...emptyEditorLayout(), ...over });
const page = (name: string, order = 0) => ({ name, order });
const ok = { dropped: [], swallowed: [], reasons: {} };

describe('EditorBatch: what is stored is what was checked', () => {
    it('drops unknown keys from page adds, ref adds and tag positions, for the engine too', () => {
        // m2 on page B: c1's two ends are drawn as tags.
        const pages = { 'pg-a': page('A'), 'pg-b': page('B', 1) };
        const h = harness(profile(layout({ pages, modulePages: { m2: 'pg-b' } })));
        const junk = 'x'.repeat(1000);
        expect(
            h.write([
                { op: 'add', path: '/editor/pages/pg-c', value: { ...page('C', 2), junk } },
                {
                    op: 'add',
                    path: '/editor/refs/out:m1:out-0',
                    value: { pos: { x: 1, y: 2, junk }, junk },
                },
                { op: 'add', path: '/editor/refs/in:m2:in-0/pos', value: { x: 3, y: 4, junk } },
            ]),
        ).toEqual(ok);
        expect(JSON.stringify(h.sent)).not.toContain(junk);
        h.write([
            { op: 'replace', path: '/editor/refs/out:m1:out-0/pos', value: { x: 5, y: 6, junk } },
        ]);
        expect(JSON.stringify(h.sent)).not.toContain(junk);
        expect(h.editor()).toEqual(
            layout({
                pages: { ...pages, 'pg-c': page('C', 2) },
                modulePages: { m2: 'pg-b' },
                xrefs: { x1: {} },
                refs: {
                    'out:m1:out-0': { x: 'x1', pos: { x: 5, y: 6 } },
                    'in:m2:in-0': { x: 'x1', pos: { x: 3, y: 4 } },
                },
                nextRef: 2,
            }),
        );
    });

    // The schema's cap: values are stored as it keeps them (above), so it measures what is stored.
    it('refuses a write that would make the layout too large', () => {
        const h = harness(profile(layout({ pages: { 'pg-a': page('A') } })));
        const huge = `pg-${'a'.repeat(EDITOR_MAX_BYTES)}`;
        expect(h.write([{ op: 'add', path: '/editor/modulePages/m1', value: huge }])).toEqual({
            dropped: [0],
            swallowed: [],
            reasons: { 0: 'The page layout is too large' },
        });
        expect(h.editor().modulePages).toEqual({});
    });
});

describe('EditorBatch: an engine relaying a local panel gets the same write rules', () => {
    it('refuses shapes outside the whitelist: numbers are never handed out twice', () => {
        const stored = layout({
            xrefs: { x8: {} },
            refs: { 'out:m1:out-0': { x: 'x8' } },
            nextRef: 9,
        });
        const h = harness(profile(stored));
        const out = h.write(
            [{ op: 'replace', path: '/editor/nextRef', value: 2 }],
            engineSenderId('e1'),
        );
        expect(out).toEqual({ dropped: [0], swallowed: [], reasons: { 0: 'not writable' } });
        expect(h.editor().nextRef).toBe(9);
    });

    it('refuses a whole layout from an engine or a browser: only a rollback replaces it', () => {
        const stored = layout({ pages: { 'pg-a': page('A') }, nextRef: 3 });
        const h = harness(profile(stored));
        const forged = layout({
            xrefs: { x1: {} },
            refs: { 'out:m1:out-0': { x: 'x1' } },
            nextRef: 8,
        });
        for (const sender of [engineSenderId('e1'), 'browser-1']) {
            for (const op of ['add', 'replace'] as const) {
                expect(h.write([{ op, path: '/editor', value: forged }], sender)).toEqual({
                    dropped: [0],
                    swallowed: [],
                    reasons: { 0: 'not writable' },
                });
            }
            expect(h.write([{ op: 'remove', path: '/editor' }], sender).dropped).toEqual([0]);
        }
        expect(h.sent).toEqual([]);
        expect(h.editor()).toEqual(stored);
        expect(h.restore([{ op: 'replace', path: '/editor', value: forged }])).toEqual([]);
        expect(h.editor()).toEqual(forged);
    });
});

describe('EditorBatch: writes about modules or connections that are gone', () => {
    it('swallows page, tag and tagged writes for a module or connection that does not exist', () => {
        const h = harness(profile(layout({ pages: { 'pg-a': page('A') } })));
        expect(
            h.write([
                { op: 'add', path: '/editor/modulePages/gone', value: 'pg-a' },
                { op: 'add', path: '/editor/refs/out:gone:out-0', value: {} },
                { op: 'add', path: '/editor/tagged/c-gone', value: true },
            ]),
        ).toEqual({ dropped: [], swallowed: [0, 1, 2], reasons: {} });
        // No number used up.
        expect(h.editor()).toEqual(layout({ pages: { 'pg-a': page('A') } }));
    });

    it('follows the batch: a module added earlier in it can be placed, one removed cannot', () => {
        const h = harness(profile(layout({ pages: { 'pg-a': page('A') } })));
        const out = h.write([
            { op: 'add', path: '/modules/m3', value: { pluginId: 'p', settings: {} } },
            { op: 'add', path: '/editor/modulePages/m3', value: 'pg-a' },
            { op: 'remove', path: '/modules/m2' },
            { op: 'add', path: '/editor/modulePages/m2', value: 'pg-a' },
        ]);
        expect(out.swallowed).toEqual([3]);
        expect(h.editor().modulePages).toEqual({ m3: 'pg-a' });
    });

    it('a rollback keeps no entries for modules or connections that are not there', () => {
        const h = harness(profile(layout()));
        const value = layout({
            pages: { 'pg-a': page('A') },
            modulePages: { m1: 'pg-a', gone: 'pg-a' },
            xrefs: { x1: {} },
            refs: {
                'out:m1:out-0': { x: 'x1' },
                'in:m2:in-0': { x: 'x1' },
                'out:gone:out-0': { x: 'x1' },
            },
            tagged: { c1: true, 'c-gone': true },
            nextRef: 3,
        });
        h.restore([{ op: 'replace', path: '/editor', value }]);
        expect(h.editor()).toEqual(
            layout({
                pages: { 'pg-a': page('A') },
                modulePages: { m1: 'pg-a' },
                xrefs: { x1: {} },
                refs: { 'out:m1:out-0': { x: 'x1' }, 'in:m2:in-0': { x: 'x1' } },
                tagged: { c1: true },
                nextRef: 3,
            }),
        );
    });
});

describe('EditorBatch: ids no layout key can carry', () => {
    it("a module id with ':' stays on the default page; the page and the other modules land", () => {
        const config = profile(layout());
        (config.modules as Record<string, unknown>)['a:b'] = { pluginId: 'p', settings: {} };
        const h = harness(config);
        const out = h.write([
            { op: 'add', path: '/editor/pages/pg-1', value: page('Page 1') },
            { op: 'add', path: '/editor/modulePages/m1', value: 'pg-1' },
            { op: 'add', path: '/editor/modulePages/a:b', value: 'pg-1' },
            { op: 'add', path: '/editor/modulePages/m2', value: 'pg-1' },
            { op: 'add', path: '/editor/pages/pg-2', value: page('Page 2', 1) },
        ]);
        expect(out).toEqual({ dropped: [], swallowed: [2], reasons: {} });
        expect(h.editor().pages).toEqual({ 'pg-1': page('Page 1'), 'pg-2': page('Page 2', 1) });
        expect(h.editor().modulePages).toEqual({ m1: 'pg-1', m2: 'pg-1' });
    });

    it("a link on a port id with '/' never sends a layout op or burns a number", () => {
        const config = profile(layout({ pages: { 'pg-a': page('A'), 'pg-b': page('B', 1) } }));
        const modules = config.modules as Record<string, { ports: unknown[] }>;
        modules.m1.ports.push({ id: 'a/b', direction: 'output', streamType: 'audio/302m' });
        const h = harness(config);
        h.write([{ op: 'add', path: '/editor/modulePages/m2', value: 'pg-b' }]);
        const nextRef = h.editor().nextRef;
        const link = (id: string) => ({
            id,
            sourceModuleId: 'm1',
            sourcePortId: 'a/b',
            sinkModuleId: 'm2',
            sinkPortId: 'in-0',
        });
        for (const id of ['c2', 'c3']) {
            h.write([{ op: 'add', path: '/connections/-', value: link(id) }]);
            expect(h.sent.flat().filter((op) => op.path.startsWith('/editor'))).toEqual([]);
        }
        expect(h.editor().nextRef).toBe(nextRef);
    });
});
