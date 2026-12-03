import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { EDITOR_MAX_BYTES, emptyEditorLayout } from '@media-router/shared-types';
import { setup } from './testing/managerTreeFixture.js';
import { IMPORT_LAYOUT_TOO_LARGE } from './AdminWrites.js';

const page = (name: string, order = 0) => ({ name, order });
const PATH = '/engines/e1/profiles/imported';
const graph = {
    modules: { m1: { pluginId: 'audio-output' }, m2: { pluginId: 'audio-output' } },
    connections: [
        { id: 'c1', sourceModuleId: 'm1', sourcePortId: 'o', sinkModuleId: 'm2', sinkPortId: 'i' },
    ],
    interlocks: [],
};

describe('manager tree: an imported page layout (ADR-0030)', () => {
    beforeEach(() => vi.useFakeTimers());
    afterEach(() => vi.useRealTimers());

    const importProfile = async (config: Record<string, unknown>) => {
        const t = setup();
        const res = await t.writes.handle(
            { socketId: 'x' },
            [{ op: 'add', path: PATH, value: { config } }],
            1,
        );
        return { res, stored: t.configStore.getProfile('e1', 'imported') as any };
    };

    it('keeps no entries for modules or connections the imported graph lacks', async () => {
        const editor = {
            pages: { 'pg-a': page('A'), 'pg-b': page('B', 1) },
            modulePages: { m1: 'pg-b', gone: 'pg-b' },
            xrefs: { x1: {} },
            refs: { 'out:m1:o': { x: 'x1' }, 'in:gone:i': { x: 'x1' } },
            tagged: { c1: true, 'c-gone': true },
            nextRef: 2,
        };
        const { res, stored } = await importProfile({ ...graph, editor });
        expect(res).toEqual({ rejected: [] });
        expect(stored.modules).toEqual(graph.modules);
        expect(stored.editor).toEqual({
            ...emptyEditorLayout(),
            pages: { 'pg-a': page('A'), 'pg-b': page('B', 1) },
            modulePages: { m1: 'pg-b' },
            xrefs: { x1: {} },
            refs: { 'out:m1:o': { x: 'x1' } },
            tagged: { c1: true },
            nextRef: 2,
        });
    });

    it('a layout over the cap only for missing modules is stored without them', async () => {
        const modulePages: Record<string, string> = { m1: 'pg-a' };
        for (let i = 0; i < 12_000; i++) modulePages[`missing-module-${i}`] = 'pg-a';
        const editor = { ...emptyEditorLayout(), pages: { 'pg-a': page('A') }, modulePages };
        expect(JSON.stringify(editor).length).toBeGreaterThan(EDITOR_MAX_BYTES);
        const { res, stored } = await importProfile({ ...graph, editor });
        expect(res).toEqual({ rejected: [] });
        expect(stored.editor.modulePages).toEqual({ m1: 'pg-a' });
    });

    it('a layout still over the cap: the graph is imported with the default layout, and the result says so', async () => {
        const refs: Record<string, unknown> = {};
        for (let i = 0; i < 6_000; i++) refs[`out:m1:port-${i}`] = { pos: { x: i, y: i } };
        const editor = { ...emptyEditorLayout(), pages: { 'pg-a': page('A') }, refs };
        const { res, stored } = await importProfile({ ...graph, editor });
        expect(res).toEqual({
            rejected: [],
            notes: [{ index: 0, path: PATH, note: IMPORT_LAYOUT_TOO_LARGE }],
        });
        expect(stored.modules).toEqual(graph.modules);
        expect(stored.connections).toEqual(graph.connections);
        expect(stored.editor).toEqual(emptyEditorLayout());
    });

    it('a profile with no layout is imported without one', async () => {
        const { res, stored } = await importProfile(graph);
        expect(res).toEqual({ rejected: [] });
        expect(stored).not.toHaveProperty('editor');
    });
});
