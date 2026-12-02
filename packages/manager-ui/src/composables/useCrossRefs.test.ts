import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { computed, ref } from 'vue';
import type { EngineState } from '@/stores/engines';

const m = vi.hoisted(() => ({
    engine: null as unknown as { value: EngineState },
    setCenter: vi.fn(),
    editor: vi.fn(),
    addConnection: vi.fn(),
    removeConnection: vi.fn(),
    toast: vi.fn(),
}));
vi.mock('@vue-flow/core', () => ({
    useVueFlow: () => ({
        setCenter: m.setCenter,
        findNode: () => undefined,
        onNodesInitialized: () => {},
        addSelectedNodes: () => {},
        removeSelectedElements: () => {},
    }),
}));
vi.mock('@/composables/usePatch', () => ({
    patch: {
        editor: (...a: unknown[]) => m.editor(...a),
        addConnection: (...a: unknown[]) => m.addConnection(...a),
        removeConnection: (...a: unknown[]) => m.removeConnection(...a),
    },
}));
vi.mock('@/composables/useToast', () => ({ useToast: () => ({ show: m.toast }) }));
vi.mock('@/stores/engines', () => ({
    useEngineStore: () => ({ getEngine: () => m.engine.value }),
}));

import { useCrossRefs } from './useCrossRefs';
import { TAG_SIZE } from '@/utils/xrefCanvas';
import { makeEngine } from '@/testing/xrefEngineFixture';

function setup() {
    m.engine = ref(makeEngine()) as unknown as { value: EngineState };
    const current = ref('pg-1');
    const pages = {
        currentPage: computed(() => current.value),
        selectPage: vi.fn((id: string) => (current.value = id)),
    };
    const keepView = vi.fn();
    const x = useCrossRefs(
        () => 'eng-1',
        computed(() => m.engine.value),
        pages,
        keepView,
    );
    return { x, pages, keepView, current };
}

describe('useCrossRefs', () => {
    beforeEach(() => {
        vi.useFakeTimers();
        for (const f of [m.setCenter, m.editor, m.addConnection, m.removeConnection, m.toast])
            f.mockReset();
    });
    afterEach(() => vi.useRealTimers());

    it("draws the page's tags, stubs and direct wires; a PipeWire wire across pages is a grey tag", () => {
        const { x, current } = setup();
        expect(x.pageRefs.value.map((r) => r.key).sort()).toEqual(['out:enc:out', 'out:mic:out']);
        expect(x.pageStubs.value.map((s) => s.id).sort()).toEqual([
            'ref:out:enc:out',
            'ref:out:mic:out',
        ]);
        expect(x.pageDirect.value.map((c) => c.id)).toEqual(['enc:out-loc:in']);
        expect(x.derived.value.refs['out:mic:out'].readOnly).toBe(true);
        current.value = 'pg-2';
        expect(x.pageRefs.value.map((r) => r.key).sort()).toEqual(['in:dec:in', 'in:spk:in']);
    });

    it('the open cross-reference: its tags, and the other pages holding them', () => {
        const { x } = setup();
        expect(x.groupPages.value).toEqual([]);
        x.activeTag.value = 'out:enc:out';
        expect(x.inActiveGroup('in:dec:in')).toBe(true);
        expect(x.inActiveGroup('out:mic:out')).toBe(false);
        expect(x.groupPages.value).toEqual(['pg-2']);
        x.activeTag.value = 'out:mic:out';
        expect(x.activeGroup.value).toBeUndefined();
    });

    it('goToRef jumps to a tag of the derived set, on its page', () => {
        const { x, pages, keepView } = setup();
        x.goToRef('in:dec:in');
        expect(keepView).toHaveBeenCalledTimes(1);
        expect(pages.selectPage).toHaveBeenCalledWith('pg-2');
        expect(x.highlighted.value).toBe('in:dec:in');
    });

    it("linkPorts connects and puts a port's first tag where the wire was dropped", () => {
        const { x } = setup();
        const from = { moduleId: 'loc', portId: 'in', direction: 'input' as const };
        expect(x.linkPorts(from, { moduleId: 'enc', portId: 'out' }, { x: 300, y: 100 })).toBe(
            true,
        );
        expect(m.addConnection).toHaveBeenCalledWith('eng-1', {
            id: 'enc:out-loc:in',
            sourceModuleId: 'enc',
            sourcePortId: 'out',
            sinkModuleId: 'loc',
            sinkPortId: 'in',
        });
        expect(m.editor).toHaveBeenCalledWith('eng-1', [
            {
                op: 'add',
                path: '/editor/refs/in:loc:in/pos',
                value: { x: 300 - TAG_SIZE.width, y: 100 - TAG_SIZE.height / 2 },
            },
        ]);
    });

    it('linkPorts leaves an existing tag where it is; a refused pair toasts and writes nothing', () => {
        const { x } = setup();
        const enc = { moduleId: 'enc', portId: 'out', direction: 'output' as const };
        expect(x.linkPorts(enc, { moduleId: 'mix', portId: 'in' }, { x: 9, y: 9 })).toBe(true);
        expect(m.addConnection).toHaveBeenCalledTimes(1);
        expect(m.editor).not.toHaveBeenCalled();

        const dec = { moduleId: 'dec', portId: 'in', direction: 'input' as const };
        expect(x.linkPorts(dec, { moduleId: 'enc', portId: 'out' })).toBe(false);
        expect(m.toast).toHaveBeenCalledTimes(1);
        expect(m.addConnection).toHaveBeenCalledTimes(1);
    });

    it('opens the link picker with candidates from other pages, and picking links at the drop point', () => {
        const { x } = setup();
        const enc = { moduleId: 'enc', portId: 'out', direction: 'output' as const };
        x.openLinkPicker(enc, 40, 50, { x: 300, y: 100 });
        expect(x.linkPicker.value).toMatchObject({ x: 40, y: 50, dropAt: { x: 300, y: 100 } });
        // dec is full; mix takes another feed.
        expect(x.linkPicker.value!.candidates.map((c) => c.moduleId)).toEqual(['mix']);
        x.pickLink(x.linkPicker.value!.candidates[0]);
        expect(x.linkPicker.value).toBeNull();
        expect(m.addConnection).toHaveBeenCalledWith(
            'eng-1',
            expect.objectContaining({ id: 'enc:out-mix:in' }),
        );
    });

    it('opens no picker on a layout with one page', () => {
        const { x } = setup();
        m.engine.value.editor!.pages = { 'pg-1': { name: 'Page 1', order: 0 } };
        x.openLinkPicker({ moduleId: 'enc', portId: 'out', direction: 'output' }, 1, 1);
        expect(x.linkPicker.value).toBeNull();
    });

    it('unlink asks first, naming both ends and their pages, then removes the connection', () => {
        const { x } = setup();
        x.unlink('enc:out-dec:in');
        expect(x.pendingUnlink.value).toEqual({
            connectionId: 'enc:out-dec:in',
            from: 'ENC/Out (Page 1)',
            to: 'DEC/In (Outputs)',
        });
        expect(m.removeConnection).not.toHaveBeenCalled();
        x.confirmUnlink();
        expect(m.removeConnection).toHaveBeenCalledWith('eng-1', 'enc:out-dec:in');
        expect(x.pendingUnlink.value).toBeNull();
    });

    it('writes tagging, dragged places and their clearing', () => {
        const { x, current } = setup();
        x.setTagged('enc:out-loc:in', true);
        x.setTagged('enc:out-loc:in', false);
        x.saveRefPositions([
            { key: 'out:enc:out', x: 10.4, y: 20.6 },
            { key: 'out:mic:out', x: 1, y: 1 },
        ]);
        expect(m.editor.mock.calls.map((c) => c[1])).toEqual([
            [{ op: 'add', path: '/editor/tagged/enc:out-loc:in', value: true }],
            [{ op: 'remove', path: '/editor/tagged/enc:out-loc:in' }],
            [{ op: 'add', path: '/editor/refs/out:enc:out/pos', value: { x: 10, y: 21 } }],
        ]);
        expect(x.clearPositionOps()).toEqual([]);
        current.value = 'pg-2';
        expect(x.clearPositionOps()).toEqual([
            { op: 'remove', path: '/editor/refs/in:dec:in/pos' },
        ]);
    });
});
