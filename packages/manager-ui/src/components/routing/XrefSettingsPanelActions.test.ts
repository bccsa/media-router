// @vitest-environment jsdom
import { describe, it, expect } from 'vitest';
import { mount } from '@vue/test-utils';
import MrModal from '@/components/common/MrModal.vue';
import { far, mixed, mixedGroup, mountPanel, tag } from '@/testing/xrefPanelFixture';

const escape = () => document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));

describe('XrefSettingsPanel: its actions', () => {
    it('Delete cross-reference… in one; Remove tag only on an unlinked tag', async () => {
        const w = mountPanel(tag({ group: 'x7', links: mixed.slice(0, 2) }), mixedGroup);
        expect(w.find('[data-test="remove-tag"]').exists()).toBe(false);
        await w.get('[data-test="delete-xref"]').trigger('click');
        expect(w.emitted('deleteXref')).toEqual([['x7']]);
        w.unmount();

        const unlinked = tag({ group: 'x7', unlinked: true, links: [], hint: 'unlinked' });
        const u = mountPanel(unlinked, mixedGroup);
        expect(u.get('[data-test="subtitle"]').text()).toBe(
            'Cross-reference · this tag is unlinked',
        );
        await u.get('[data-test="remove-tag"]').trigger('click');
        expect(u.emitted('removeTag')).toEqual([['out:enc:ts']]);
        u.unmount();
    });

    it('marks an unlinked tag in its lists', () => {
        const unlinkedFar = { ...far, unlinked: true, links: [] };
        const group = { ...mixedGroup, keys: [...mixedGroup.keys], links: mixed.slice(1) };
        const w = mountPanel(tag({ group: 'x7' }), group, { refs: { [far.key]: unlinkedFar } });
        const srt = w
            .findAll('[data-test="inputs"] [data-test="end"]')
            .find((e) => e.text().includes('SRT out'))!;
        expect(srt.find('[data-test="unlinked"]').exists()).toBe(true);
        w.unmount();
    });

    it('a read-only tag offers neither', () => {
        const w = mountPanel(tag({ readOnly: true, n: undefined, label: 'PCM' }));
        expect(w.find('[data-test="delete-xref"]').exists()).toBe(false);
        expect(w.find('[data-test="remove-tag"]').exists()).toBe(false);
        w.unmount();
    });

    it('Escape is left to an editor or confirm on top of it', async () => {
        const w = mountPanel(tag(), undefined, { busy: true });
        escape();
        expect(w.emitted('close')).toBeUndefined();
        await w.setProps({ busy: false });
        escape();
        expect(w.emitted('close')).toHaveLength(1);
        w.unmount();
    });

    it('Escape is left to a modal open over it (a page delete, a confirm)', async () => {
        const w = mountPanel(tag());
        const modal = mount(MrModal, { props: { title: 'Delete page?' }, attachTo: document.body });
        escape();
        expect(w.emitted('close')).toBeUndefined();
        expect(modal.emitted('close')).toHaveLength(1);
        modal.unmount();
        escape();
        expect(w.emitted('close')).toHaveLength(1);
        w.unmount();
    });

    it("a tag the manager hasn't put in a cross-reference yet can't be named", () => {
        const w = mountPanel(tag({ group: undefined, n: undefined, label: '…' }));
        expect(w.get('[data-test="name"]').attributes('disabled')).toBeDefined();
        w.unmount();
    });

    it('a name being typed survives the tag being re-derived (another browser, an echo)', async () => {
        const w = mountPanel(tag({ name: 'Old' }));
        const input = w.get('[data-test="name"]');
        await input.setValue('Prog');
        // A new tag object, same key and name: a fader moved elsewhere on the engine.
        await w.setProps({ refNode: tag({ name: 'Old' }) });
        expect((input.element as HTMLInputElement).value).toBe('Prog');
        // Its name changed elsewhere: that one shows.
        await w.setProps({ refNode: tag({ name: 'Program' }) });
        expect((input.element as HTMLInputElement).value).toBe('Program');
        w.unmount();
    });
});
