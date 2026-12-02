// The side panel's tags and mount, for the XrefSettingsPanel tests (not shipped: excluded from the build).
import { mount } from '@vue/test-utils';
import XrefSettingsPanel from '@/components/routing/XrefSettingsPanel.vue';
import type { RefGroup, RefLink, RefNode } from '@/utils/crossRefTypes';

export function link(over: Partial<RefLink> = {}): RefLink {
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

export function tag(over: Partial<RefNode> = {}): RefNode {
    return {
        key: 'out:enc:ts',
        kind: 'out',
        moduleId: 'enc',
        portId: 'ts',
        page: 'pg-a',
        streamType: 'muxed/mpegts',
        color: '#f59e0b',
        readOnly: false,
        unlinked: false,
        group: 'x7',
        n: 7,
        label: '#7',
        hint: '→ Studio',
        capacity: -1,
        links: [link()],
        ...over,
    };
}

export const far = tag({
    key: 'in:srt:ts',
    kind: 'in',
    moduleId: 'srt',
    page: 'pg-b',
    n: 8,
    label: '#8',
});

/** enc and mon feed srt; enc also feeds rec: four tags, three wires. */
export const mixed = [
    link(),
    link({ connectionId: 'c2', inKey: 'in:rec:ts', sinkModuleId: 'rec', label: 'Backup' }),
    link({ connectionId: 'c3', outKey: 'out:mon:ts', sourceModuleId: 'mon' }),
];
export const mixedGroup: RefGroup = {
    id: 'x7',
    keys: ['in:rec:ts', 'in:srt:ts', 'out:enc:ts', 'out:mon:ts'],
    links: mixed,
    n: 7,
};

export function mountPanel(
    refNode: RefNode = tag(),
    group?: RefGroup,
    extra: Record<string, unknown> = {},
) {
    return mount(XrefSettingsPanel, {
        props: {
            refNode,
            group,
            pageNames: { 'pg-a': 'Ingest', 'pg-b': 'Studio' },
            moduleNames: { enc: 'Encoder', srt: 'SRT out', rec: 'Recorder', mon: 'Monitor' },
            portLabels: { 'enc:ts': 'TS Out' },
            refs: { [far.key]: far },
            ...extra,
        },
        attachTo: document.body,
    });
}

// The header's name box commits when left (Enter blurs it), as a module's name does.
export async function commitName(w: ReturnType<typeof mountPanel>, text: string) {
    const input = w.get('[data-test="name"]');
    await input.setValue(text);
    await input.trigger('blur');
}
