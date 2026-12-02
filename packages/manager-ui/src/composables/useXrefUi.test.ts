import { describe, it, expect, vi } from 'vitest';
import { computed, nextTick, ref } from 'vue';
import type { EngineState } from '@/stores/engines';
import type { RefLink, RefNode } from '@/utils/crossRefTypes';
import type { CrossRefs } from './useCrossRefs';
import { useXrefUi, type XrefUiHooks } from './useXrefUi';

const link: RefLink = {
    connectionId: 'enc:out-dec:in',
    outKey: 'out:enc:out',
    inKey: 'in:dec:in',
    sourceModuleId: 'enc',
    sourcePortId: 'out',
    sinkModuleId: 'dec',
    sinkPortId: 'in',
    sourcePage: 'pg-1',
    sinkPage: 'pg-2',
    tagged: false,
    readOnly: false,
};
const tag = (key: string, kind: 'out' | 'in', moduleId: string, page: string): RefNode => ({
    key,
    kind,
    moduleId,
    portId: kind,
    page,
    streamType: 'audio/302m',
    color: '#06b6d4',
    readOnly: false,
    unlinked: false,
    group: 'x1',
    n: 1,
    label: '#1',
    hint: '→ Outputs',
    capacity: -1,
    links: [link],
});

const group = {
    id: 'x1',
    keys: ['in:dec:in', 'out:enc:out'],
    links: [link],
    n: 1,
};

function setup(candidates = 1) {
    const refs = ref<Record<string, RefNode>>({
        'out:enc:out': tag('out:enc:out', 'out', 'enc', 'pg-1'),
        'in:dec:in': tag('in:dec:in', 'in', 'dec', 'pg-2'),
    });
    const crossRefs = {
        derived: computed(() => ({
            directConnectionIds: [],
            links: [link],
            refs: refs.value,
            groups: { x1: group },
        })),
        activeTag: ref<string | null>(null),
        groupPages: computed(() => ['pg-2']),
        pageNames: computed(() => ({ 'pg-1': 'Page 1', 'pg-2': 'Outputs' })),
        candidatesFor: vi.fn(() => Array.from({ length: candidates })),
        linkPicker: ref(null),
        pendingUnlink: ref(null),
        pendingDelete: ref(null),
        unlinkedCounts: computed(() => ({})),
        deleteXref: vi.fn(),
        confirmDelete: vi.fn(),
        removeTag: vi.fn(),
        removeUnlinked: vi.fn(),
        goToRef: vi.fn(),
        setTagged: vi.fn(),
        unlink: vi.fn(),
        openLinkPicker: vi.fn(),
        renameRef: vi.fn(),
        pickLink: vi.fn(),
        confirmUnlink: vi.fn(),
    };
    const engine = computed(
        () =>
            ({
                modules: {
                    enc: {
                        instanceId: 'enc',
                        displayName: 'Encoder',
                        ports: [{ id: 'out', label: 'Main' }],
                    },
                    dec: {
                        instanceId: 'dec',
                        displayName: 'Decoder',
                        ports: [{ id: 'in', label: 'In' }],
                    },
                },
            }) as unknown as EngineState,
    );
    const hooks: XrefUiHooks = {
        channelMap: vi.fn(),
        editLabel: vi.fn(),
        openModule: vi.fn(),
        closeModulePanel: vi.fn(),
    };
    const ui = useXrefUi(engine, crossRefs as unknown as CrossRefs, hooks);
    return { ui, crossRefs, hooks, refs };
}

describe('useXrefUi', () => {
    it('a tap on a tag lists the other places of its cross-reference, and only those', () => {
        const { ui } = setup();
        ui.openTagMenu('out:enc:out', 50, 60);
        expect(ui.tagMenu.value).toEqual({ x: 50, y: 60, key: 'out:enc:out', kind: 'jump' });
        expect(ui.tagMenuItems.value).toEqual([
            expect.objectContaining({ label: 'Outputs · Decoder/In', action: 'goto:in:dec:in' }),
        ]);
    });

    it('a right-click: settings and delete; a stub: its wires, then link while a port can take it', () => {
        const { ui } = setup();
        const acts = () => ui.tagMenuItems.value.filter((i) => !i.divider).map((i) => i.action);
        ui.openTagMenu('out:enc:out', 0, 0, 'tag');
        expect(acts()).toEqual(['settings', 'delete']);
        ui.openTagMenu('out:enc:out', 0, 0, 'wires');
        expect(acts()).toEqual([
            'chmap:enc:out-dec:in',
            'label:enc:out-dec:in',
            'unlink:enc:out-dec:in',
            'link',
        ]);
        const full = setup(0).ui;
        full.openTagMenu('out:enc:out', 0, 0, 'wires');
        expect(full.tagMenuItems.value.map((i) => i.action)).not.toContain('link');
    });

    it('routes each dropdown action, closing the dropdown', () => {
        const { ui, crossRefs, hooks } = setup();
        const pick = (action: string) => {
            ui.openTagMenu('out:enc:out', 5, 6);
            ui.onTagAction(action);
            expect(ui.tagMenu.value).toBeNull();
        };
        pick('goto:in:dec:in');
        expect(crossRefs.goToRef).toHaveBeenCalledWith('in:dec:in');
        pick('chmap:enc:out-dec:in');
        expect(hooks.channelMap).toHaveBeenCalledWith('enc:out-dec:in');
        pick('label:enc:out-dec:in');
        expect(hooks.editLabel).toHaveBeenCalledWith('enc:out-dec:in');
        pick('wire:enc:out-dec:in');
        expect(crossRefs.setTagged).toHaveBeenCalledWith('enc:out-dec:in', false);
        pick('unlink:enc:out-dec:in');
        expect(crossRefs.unlink).toHaveBeenCalledWith('enc:out-dec:in');
        pick('link');
        expect(crossRefs.openLinkPicker).toHaveBeenCalledWith(
            { moduleId: 'enc', portId: 'out', direction: 'output' },
            5,
            6,
        );
        pick('delete');
        expect(crossRefs.deleteXref).toHaveBeenCalledWith('x1');
        pick('remove');
        expect(crossRefs.removeTag).toHaveBeenCalledWith('out:enc:out');
        pick('settings');
        expect(ui.xrefPanel.value).toBe('out:enc:out');
        expect(hooks.closeModulePanel).toHaveBeenCalled();
    });

    it('double-click opens the side panel and closes a dropdown a slow double-click opened', async () => {
        const { ui, refs } = setup();
        ui.openTagMenu('in:dec:in', 0, 0);
        ui.openPanel('in:dec:in');
        expect(ui.tagMenu.value).toBeNull();
        expect(ui.panelRef.value?.key).toBe('in:dec:in');

        // The tag goes away (unlinked elsewhere): its panel closes.
        const { 'in:dec:in': _gone, ...rest } = refs.value;
        refs.value = rest;
        await nextTick();
        expect(ui.xrefPanel.value).toBeNull();
    });

    it('the newest of the dropdown and panel makes its cross-reference the open one; the panel gets it', async () => {
        const { ui, crossRefs } = setup();
        ui.openTagMenu('out:enc:out', 0, 0);
        await nextTick();
        expect(crossRefs.activeTag.value).toBe('out:enc:out');
        ui.openPanel('in:dec:in');
        await nextTick();
        expect(crossRefs.activeTag.value).toBe('in:dec:in');
        expect(ui.panelGroup.value).toMatchObject({ id: 'x1', n: 1 });
        expect(ui.groupPages.value).toEqual(['pg-2']);
        // A dropdown opened over the panel is the newest: its cross-reference is the open one.
        ui.openTagMenu('out:enc:out', 0, 0);
        await nextTick();
        expect(crossRefs.activeTag.value).toBe('out:enc:out');
        ui.tagMenu.value = null;
        await nextTick();
        expect(crossRefs.activeTag.value).toBe('in:dec:in');
        ui.xrefPanel.value = null;
        await nextTick();
        expect(crossRefs.activeTag.value).toBeNull();
    });

    it('a tag picked in the panel: the view jumps there and the panel shows it', () => {
        const { ui, crossRefs } = setup();
        ui.openPanel('out:enc:out');
        ui.showTag('in:dec:in');
        expect(crossRefs.goToRef).toHaveBeenCalledWith('in:dec:in');
        expect(ui.xrefPanel.value).toBe('in:dec:in');
        expect(ui.panelRef.value?.key).toBe('in:dec:in');
    });

    it("the panel's module link closes the panel and shows the module", () => {
        const { ui, hooks } = setup();
        ui.openPanel('out:enc:out');
        ui.selectModule('enc');
        expect(ui.xrefPanel.value).toBeNull();
        expect(hooks.openModule).toHaveBeenCalledWith('enc');
    });

    it('is open while the dropdown, panel, picker or a confirm shows', () => {
        const { ui, crossRefs } = setup();
        expect(ui.isOpen.value).toBe(false);
        ui.openTagMenu('out:enc:out', 0, 0);
        expect(ui.isOpen.value).toBe(true);
        ui.tagMenu.value = null;
        ui.openPanel('out:enc:out');
        expect(ui.isOpen.value).toBe(true);
        ui.xrefPanel.value = null;
        crossRefs.linkPicker.value = { x: 0 } as never;
        expect(ui.isOpen.value).toBe(true);
        crossRefs.linkPicker.value = null;
        crossRefs.pendingUnlink.value = { connectionId: 'c' } as never;
        expect(ui.isOpen.value).toBe(true);
        crossRefs.pendingUnlink.value = null;
        crossRefs.pendingDelete.value = { id: 'x1' } as never;
        expect(ui.isOpen.value).toBe(true);
    });
});
