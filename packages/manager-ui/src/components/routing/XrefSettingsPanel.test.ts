// @vitest-environment jsdom
import { describe, it, expect } from 'vitest';
import {
    commitName,
    far,
    link,
    mixed,
    mixedGroup,
    mountPanel,
    tag,
} from '@/testing/xrefPanelFixture';

describe('XrefSettingsPanel', () => {
    it('shows the number, the tag opened (port, page), the stream type, ends and wires', () => {
        const w = mountPanel();
        const text = w.text();
        expect(w.get('[data-test="subtitle"]').text()).toBe('Cross-reference');
        expect(w.get('[data-test="number"]').text()).toBe('#7');
        expect(text).toContain('Output at');
        expect(w.get('[data-test="module"]').text()).toBe('Encoder/TS Out');
        expect(text).toContain('Ingest');
        expect(text).toContain('muxed/mpegts');
        expect(w.get('[data-test="outputs"]').text()).toContain('Encoder/TS Out');
        expect(w.get('[data-test="inputs"] [data-test="goto"]').text()).toBe('SRT out/ts');
        expect(w.get('[data-test="inputs"]').text()).toContain('Studio');
        expect(w.get('[data-test="wire"]').text()).toContain('Encoder/TS Out → SRT out/ts');
        w.unmount();
    });

    it('lists every output and input of the cross-reference once, the opened tag marked, and every wire', () => {
        const w = mountPanel(tag({ links: mixed.slice(0, 2) }), mixedGroup);
        const labels = (list: string) =>
            w.findAll(`[data-test="${list}"] [data-test="goto"]`).map((b) => b.text());
        expect(labels('outputs')).toEqual(['Encoder/TS Out', 'Monitor/ts']);
        expect(labels('inputs')).toEqual(['SRT out/ts', 'Recorder/ts']);
        const marked = w.findAll('[aria-current="true"]').map((b) => b.text());
        expect(marked).toEqual(['Encoder/TS Out']);
        const wires = w.findAll('[data-test="wire"]');
        expect(wires.map((r) => r.get('div').text())).toEqual([
            'Encoder/TS Out → SRT out/ts',
            'Encoder/TS Out → Recorder/ts',
            'Monitor/ts → SRT out/ts',
        ]);
        expect(wires[1].get('[data-test="wire-label"]').text()).toBe('Backup');
        w.unmount();
    });

    it("lists its wires to read: no channel map, label or delete (they are the wires' own)", () => {
        const w = mountPanel(tag({ streamType: 'audio/302m' }));
        expect(w.findAll('[data-test="wire"]')).toHaveLength(1);
        for (const action of ['chmap', 'label', 'unlink'])
            expect(w.find(`[data-test="${action}"]`).exists()).toBe(false);
        w.unmount();
    });

    it('renames on commit, trimmed', async () => {
        const w = mountPanel();
        await commitName(w, '  To studio ');
        expect(w.emitted('rename')).toEqual([['out:enc:ts', 'To studio']]);
        w.unmount();
    });

    it('clears the name with null so the number shows again', async () => {
        const w = mountPanel(tag({ name: 'To studio', label: 'To studio' }));
        await commitName(w, '   ');
        expect(w.emitted('rename')).toEqual([['out:enc:ts', null]]);
        w.unmount();
    });

    it('writes nothing for an unchanged name', async () => {
        const w = mountPanel(tag({ name: 'To studio', label: 'To studio' }));
        await commitName(w, 'To studio ');
        expect(w.emitted('rename')).toBeUndefined();
        w.unmount();
    });

    it('edits the name in the header, the number as placeholder, typed up to 40 characters', async () => {
        const w = mountPanel();
        const box = w.get('[data-test="name"]');
        expect(box.attributes('placeholder')).toBe('#7');
        expect(box.attributes('maxlength')).toBe('40');
        expect(w.text()).not.toContain('Shown on the tag');
        w.unmount();
    });

    it('picks a tag in its lists, selects the module and closes', async () => {
        const w = mountPanel();
        await w.get('[data-test="inputs"] [data-test="goto"]').trigger('click');
        await w.get('[data-test="module"]').trigger('click');
        await w.get('[data-test="close"]').trigger('click');
        expect(w.emitted('goto')).toEqual([['in:srt:ts']]);
        expect(w.emitted('selectModule')).toEqual([['enc']]);
        expect(w.emitted('close')).toHaveLength(1);
        w.unmount();
    });

    it('closes on Escape', () => {
        const w = mountPanel();
        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
        expect(w.emitted('close')).toHaveLength(1);
        w.unmount();
    });

    it('shows a pending number while the manager assigns it', () => {
        const w = mountPanel(tag({ n: undefined, label: '…' }));
        expect(w.get('[data-test="number"]').text()).toBe('Assigning…');
        w.unmount();
    });

    it('locks the name of a read-only PCM tag', () => {
        const w = mountPanel(
            tag({
                readOnly: true,
                n: undefined,
                label: 'PCM',
                streamType: 'audio/pcm',
                links: [link({ readOnly: true })],
            }),
        );
        expect(w.get('[data-test="name"]').attributes('disabled')).toBeDefined();
        expect(w.get('[data-test="read-only"]').text()).toContain('move these modules together');
        expect(w.find('[data-test="delete-xref"]').exists()).toBe(false);
        expect(w.find('[data-test="goto"]').exists()).toBe(true);
        expect(w.get('[data-test="number"]').text()).toBe('None');
        w.unmount();
    });

    it('opened from an input tag: marks it among the inputs', () => {
        const input = tag({ key: 'in:srt:ts', kind: 'in', moduleId: 'srt', page: 'pg-b' });
        const w = mountPanel(input);
        expect(w.text()).toContain('Input at');
        expect(w.get('[aria-current="true"]').text()).toBe('SRT out/ts');
        expect(w.get('[data-test="outputs"] [data-test="goto"]').text()).toBe('Encoder/TS Out');
        w.unmount();
    });
});
