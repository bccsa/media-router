// @vitest-environment jsdom
import { describe, it, expect } from 'vitest';
import { mount } from '@vue/test-utils';
import XrefSettingsPanel from './XrefSettingsPanel.vue';
import type { RefGroup, RefLink, RefNode } from '@/utils/crossRefTypes';

function link(over: Partial<RefLink> = {}): RefLink {
    return {
        connectionId: 'c1',
        outKey: 'out:enc:ts',
        inKey: 'in:srt:ts',
        sourceModuleId: 'enc',
        sourcePortId: 'ts',
        sinkModuleId: 'srt',
        sinkPortId: 'ts',
        sourcePage: 'pg-a',
        sinkPage: 'pg-b',
        tagged: false,
        readOnly: false,
        ...over,
    };
}

function tag(over: Partial<RefNode> = {}): RefNode {
    return {
        key: 'out:enc:ts',
        kind: 'out',
        moduleId: 'enc',
        portId: 'ts',
        page: 'pg-a',
        streamType: 'muxed/mpegts',
        color: '#f59e0b',
        readOnly: false,
        n: 7,
        label: '#7',
        hint: '→ Studio',
        capacity: -1,
        links: [link()],
        ...over,
    };
}

const far = tag({ key: 'in:srt:ts', kind: 'in', moduleId: 'srt', page: 'pg-b', n: 8, label: '#8' });

/** enc and mon feed srt; enc also feeds rec: four tags, three wires. */
const mixed = [
    link(),
    link({ connectionId: 'c2', inKey: 'in:rec:ts', sinkModuleId: 'rec', label: 'Backup' }),
    link({ connectionId: 'c3', outKey: 'out:mon:ts', sourceModuleId: 'mon' }),
];
const mixedGroup: RefGroup = {
    id: 'in:rec:ts',
    keys: ['in:rec:ts', 'in:srt:ts', 'out:enc:ts', 'out:mon:ts'],
    links: mixed,
    n: 7,
    anchor: 'out:enc:ts',
    named: [],
};

function mountPanel(refNode: RefNode = tag(), group?: RefGroup) {
    return mount(XrefSettingsPanel, {
        props: {
            refNode,
            group,
            pageNames: { 'pg-a': 'Ingest', 'pg-b': 'Studio' },
            moduleNames: { enc: 'Encoder', srt: 'SRT out', rec: 'Recorder', mon: 'Monitor' },
            portLabels: { 'enc:ts': 'TS Out' },
            refs: { [far.key]: far },
        },
        attachTo: document.body,
    });
}

// The header's name box commits when left (Enter blurs it), as a module's name does.
async function commitName(w: ReturnType<typeof mountPanel>, text: string) {
    const input = w.get('[data-test="name"]');
    await input.setValue(text);
    await input.trigger('blur');
}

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

    it("a wire's channel map (audio feeds only), label and delete", async () => {
        const audio = tag({ streamType: 'audio/302m' });
        const w = mountPanel(audio);
        await w.get('[data-test="chmap"]').trigger('click');
        await w.get('[data-test="label"]').trigger('click');
        await w.get('[data-test="unlink"]').trigger('click');
        expect(w.emitted('channelMap')).toEqual([['c1']]);
        expect(w.emitted('editLabel')).toEqual([['c1']]);
        expect(w.emitted('unlink')).toEqual([['c1']]);
        w.unmount();
        const ts = mountPanel();
        expect(ts.find('[data-test="chmap"]').exists()).toBe(false);
        ts.unmount();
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
        expect(w.get('[data-test="unlink"]').text()).toBe('Delete…');
        w.unmount();
    });

    it('jumps, deletes a connection, selects the module and closes', async () => {
        const w = mountPanel();
        await w.get('[data-test="inputs"] [data-test="goto"]').trigger('click');
        await w.get('[data-test="unlink"]').trigger('click');
        await w.get('[data-test="module"]').trigger('click');
        await w.get('[data-test="close"]').trigger('click');
        expect(w.emitted('goto')).toEqual([['in:srt:ts']]);
        expect(w.emitted('unlink')).toEqual([['c1']]);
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

    it('locks the name and delete of a read-only PCM tag', () => {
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
        expect(w.find('[data-test="unlink"]').exists()).toBe(false);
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
