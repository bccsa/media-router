// @vitest-environment jsdom
import { describe, it, expect, afterEach, vi } from 'vitest';
import { mount, type VueWrapper } from '@vue/test-utils';
import { nextTick, reactive } from 'vue';
import XrefOverlays from './XrefOverlays.vue';

function setup(busy = false) {
    // Only what the overlay reads; the real object is reactive(useXrefUi(…)).
    const xref = reactive({
        tagMenu: null as { x: number; y: number; key: string } | null,
        tagMenuItems: [{ label: 'Settings…', action: 'settings' }],
        xrefPanel: null as string | null,
        panelRef: undefined as unknown,
        panelGroup: undefined as unknown,
        refs: {},
        pageNames: { 'pg-1': 'Page 1' },
        moduleNames: { enc: 'Encoder' },
        portLabels: {},
        linkPicker: null as unknown,
        pendingUnlink: null as unknown,
        pendingDelete: null as {
            id: string;
            label: string;
            wires: Array<{ id: string; text: string }>;
        } | null,
        onTagAction: vi.fn(),
        renameRef: vi.fn(),
        showTag: vi.fn(),
        selectModule: vi.fn(),
        pickLink: vi.fn(),
        confirmUnlink: vi.fn(),
        removeTag: vi.fn(),
        deleteXref: vi.fn(),
        confirmDelete: vi.fn(),
    });
    const wrapper = mount(XrefOverlays, {
        props: { xref: xref as never, busy },
        global: {
            stubs: { MrContextMenu: true, XrefSettingsPanel: true, XrefLinkPicker: true },
        },
    });
    return { wrapper, xref };
}

let wrapper: VueWrapper | undefined;
afterEach(() => {
    wrapper?.unmount();
    wrapper = undefined;
});

describe('XrefOverlays', () => {
    it('shows nothing while closed', () => {
        const s = setup();
        wrapper = s.wrapper;
        expect(s.wrapper.html()).not.toContain('stub');
    });

    it('the tag dropdown routes its actions and closes', async () => {
        const s = setup();
        wrapper = s.wrapper;
        s.xref.tagMenu = { x: 1, y: 2, key: 'out:enc:out' };
        await nextTick();
        const menu = s.wrapper.findComponent({ name: 'MrContextMenu' });
        expect(menu.props()).toMatchObject({ x: 1, y: 2, items: s.xref.tagMenuItems });
        menu.vm.$emit('action', 'settings');
        expect(s.xref.onTagAction).toHaveBeenCalledWith('settings');
        menu.vm.$emit('close');
        expect(s.xref.tagMenu).toBeNull();
    });

    it("the cross-reference's side panel: its group, and every action routed", async () => {
        const s = setup();
        wrapper = s.wrapper;
        s.xref.xrefPanel = 'out:enc:out';
        s.xref.panelRef = { key: 'out:enc:out' };
        s.xref.panelGroup = { id: 'x1' };
        await nextTick();
        const panel = s.wrapper.findComponent({ name: 'XrefSettingsPanel' });
        expect(panel.props()).toMatchObject({
            refNode: { key: 'out:enc:out' },
            group: { id: 'x1' },
            moduleNames: { enc: 'Encoder' },
            busy: false,
        });
        panel.vm.$emit('rename', 'out:enc:out', 'Main');
        panel.vm.$emit('goto', 'in:dec:in');
        panel.vm.$emit('selectModule', 'enc');
        panel.vm.$emit('removeTag', 'out:enc:out');
        panel.vm.$emit('deleteXref', 'x1');
        expect(s.xref.renameRef).toHaveBeenCalledWith('out:enc:out', 'Main');
        // A tag picked in the panel's lists: the panel follows it.
        expect(s.xref.showTag).toHaveBeenCalledWith('in:dec:in');
        expect(s.xref.selectModule).toHaveBeenCalledWith('enc');
        expect(s.xref.removeTag).toHaveBeenCalledWith('out:enc:out');
        expect(s.xref.deleteXref).toHaveBeenCalledWith('x1');
        panel.vm.$emit('close');
        expect(s.xref.xrefPanel).toBeNull();
    });

    it('the panel is busy (Escape is not its own) under an editor, the dropdown or the picker', async () => {
        const s = setup(true);
        wrapper = s.wrapper;
        s.xref.xrefPanel = 'out:enc:out';
        s.xref.panelRef = { key: 'out:enc:out' };
        await nextTick();
        const panel = () => s.wrapper.findComponent({ name: 'XrefSettingsPanel' });
        expect(panel().props('busy')).toBe(true);
        await s.wrapper.setProps({ busy: false });
        expect(panel().props('busy')).toBe(false);
        s.xref.tagMenu = { x: 1, y: 2, key: 'in:dec:in' };
        await nextTick();
        expect(panel().props('busy')).toBe(true);
        s.xref.tagMenu = null;
        s.xref.linkPicker = { x: 1, y: 2, candidates: [] };
        await nextTick();
        expect(panel().props('busy')).toBe(true);
    });

    it('the link picker picks and closes', async () => {
        const s = setup();
        wrapper = s.wrapper;
        const candidate = { moduleId: 'mix', portId: 'in' };
        s.xref.linkPicker = { x: 5, y: 6, candidates: [candidate] };
        await nextTick();
        const picker = s.wrapper.findComponent({ name: 'XrefLinkPicker' });
        expect(picker.props()).toMatchObject({ x: 5, y: 6, candidates: [candidate] });
        picker.vm.$emit('pick', candidate);
        expect(s.xref.pickLink).toHaveBeenCalledWith(candidate);
        picker.vm.$emit('close');
        expect(s.xref.linkPicker).toBeNull();
    });

    it('the delete confirm names both ends; Delete confirms, Cancel drops it', async () => {
        const s = setup();
        wrapper = s.wrapper;
        s.xref.pendingUnlink = {
            connectionId: 'c1',
            from: 'ENC/Out (Page 1)',
            to: 'DEC/In (Outputs)',
        };
        await nextTick();
        expect(document.body.textContent).toContain('ENC/Out (Page 1) → DEC/In (Outputs)');
        const button = (text: string) =>
            Array.from(document.body.querySelectorAll('button')).find(
                (b) => b.textContent?.trim() === text,
            )!;
        expect(document.body.textContent).toContain('Delete connection?');
        button('Delete').click();
        expect(s.xref.confirmUnlink).toHaveBeenCalledTimes(1);
        button('Cancel').click();
        expect(s.xref.pendingUnlink).toBeNull();
    });

    it('deleting a cross-reference warns that its wires go and lists them; Delete confirms', async () => {
        const s = setup();
        wrapper = s.wrapper;
        s.xref.pendingDelete = {
            id: 'x4',
            label: '#4 Program',
            wires: [{ id: 'c1', text: 'ENC/Out (Page 1) → DEC/In (Outputs)' }],
        };
        await nextTick();
        const text = document.body.textContent ?? '';
        expect(text).toContain('Delete cross-reference #4 Program?');
        expect(text).toContain('All its wires will be deleted');
        expect(document.querySelector('[data-test="delete-wires"]')?.textContent).toContain(
            'ENC/Out (Page 1) → DEC/In (Outputs)',
        );
        const del = Array.from(document.body.querySelectorAll('button')).find(
            (b) => b.textContent?.trim() === 'Delete',
        )!;
        del.click();
        expect(s.xref.confirmDelete).toHaveBeenCalledTimes(1);
    });
});
