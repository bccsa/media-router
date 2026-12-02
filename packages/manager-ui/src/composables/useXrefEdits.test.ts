import { describe, it, expect, beforeEach, vi } from 'vitest';
import { computed, ref } from 'vue';
import type { EngineState } from '@/stores/engines';

const m = vi.hoisted(() => ({
    engine: null as unknown as { value: EngineState },
    editor: vi.fn(),
}));
vi.mock('@vue-flow/core', () => ({
    useVueFlow: () => ({
        setCenter: vi.fn(),
        findNode: () => undefined,
        onNodesInitialized: () => {},
        addSelectedNodes: () => {},
        removeSelectedElements: () => {},
    }),
}));
vi.mock('@/composables/usePatch', () => ({
    patch: { editor: (...a: unknown[]) => m.editor(...a) },
}));
vi.mock('@/composables/useToast', () => ({ useToast: () => ({ show: vi.fn() }) }));
vi.mock('@/stores/engines', () => ({
    useEngineStore: () => ({ getEngine: () => m.engine.value }),
}));

import { useCrossRefs } from './useCrossRefs';
import { makeEngine } from '@/testing/xrefEngineFixture';

function setup(edit: (e: EngineState) => void = () => {}) {
    const engine = makeEngine();
    edit(engine);
    m.engine = ref(engine) as unknown as { value: EngineState };
    const current = ref('pg-1');
    const pages = { currentPage: computed(() => current.value), selectPage: vi.fn() };
    return useCrossRefs(
        () => 'eng-1',
        computed(() => m.engine.value),
        pages,
    );
}
const sent = () => m.editor.mock.calls.map((c) => c[1]);

describe('useXrefEdits (through useCrossRefs)', () => {
    beforeEach(() => m.editor.mockReset());

    it('a rename from any tag names the cross-reference; clearing removes the name', () => {
        const x = setup((e) => (e.editor!.xrefs.x1 = { name: 'Old' }));
        x.renameRef('in:dec:in', 'Main');
        x.renameRef('out:enc:out', null);
        x.renameRef('in:spk:in', 'a grey tag is in none');
        expect(sent()).toEqual([
            [{ op: 'add', path: '/editor/xrefs/x1/name', value: 'Main' }],
            [{ op: 'remove', path: '/editor/xrefs/x1/name' }],
        ]);
        // Clearing a name it never had writes nothing.
        const bare = setup();
        m.editor.mockReset();
        bare.renameRef('in:dec:in', null);
        expect(m.editor).not.toHaveBeenCalled();
    });

    it('delete asks first, listing the wires that go; then one write: wires, tags, the cross-reference', () => {
        const x = setup();
        x.deleteXref('x1');
        expect(x.pendingDelete.value).toEqual({
            id: 'x1',
            label: '#1',
            wires: [{ id: 'enc:out-dec:in', text: 'ENC/Out (Page 1) → DEC/In (Outputs)' }],
        });
        expect(m.editor).not.toHaveBeenCalled();
        x.confirmDelete();
        expect(x.pendingDelete.value).toBeNull();
        expect(sent()).toEqual([
            [
                { op: 'remove', path: '/connections/enc:out-dec:in' },
                { op: 'remove', path: '/editor/refs/in:dec:in' },
                { op: 'remove', path: '/editor/refs/out:enc:out' },
                { op: 'remove', path: '/editor/xrefs/x1' },
            ],
        ]);
    });

    it('an unlinked tag can be removed, one or all on a page; a linked one cannot', () => {
        // Its wire deleted: both tags stay, unlinked.
        const x = setup(
            (e) => (e.connections = e.connections.filter((c) => c.id !== 'enc:out-dec:in')),
        );
        expect(x.derived.value.refs['in:dec:in']).toMatchObject({ unlinked: true, label: '#1' });
        expect(x.unlinkedCounts.value).toEqual({ 'pg-1': 1, 'pg-2': 1 });
        x.removeTag('in:dec:in');
        x.removeUnlinked('pg-1');
        expect(sent()).toEqual([
            [{ op: 'remove', path: '/editor/refs/in:dec:in' }],
            [{ op: 'remove', path: '/editor/refs/out:enc:out' }],
        ]);
        m.editor.mockReset();
        setup().removeTag('in:dec:in');
        expect(m.editor).not.toHaveBeenCalled();
    });
});
