import { describe, it, expect } from 'vitest';
import type { RefGroup, RefLink, RefNode } from '@/utils/crossRefTypes';
import {
    buildXrefJumpItems,
    buildXrefTagItems,
    buildXrefWireItems,
    counterpartLabel,
    counterpartOf,
    portLabelKey,
    type XrefMenuContext,
} from './xrefMenuItems';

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
        unlinked: false,
        group: 'x1',
        n: 1,
        label: '#1',
        hint: '→ Studio',
        capacity: -1,
        links: [link()],
        ...over,
    };
}

function ctx(refs: RefNode[], over: Partial<XrefMenuContext> = {}): XrefMenuContext {
    return {
        refs: Object.fromEntries(refs.map((r) => [r.key, r])),
        pageNames: { 'pg-a': 'Ingest', 'pg-b': 'Studio', 'pg-c': 'Return' },
        moduleNames: { enc: 'Encoder', srt: 'SRT out', mix: 'Mixer', rec: 'Recorder' },
        hasCapacity: true,
        ...over,
    };
}

const actions = (items: { action: string; divider?: boolean }[]) =>
    items.map((i) => (i.divider ? '---' : i.action));

const far = tag({ key: 'in:srt:ts', kind: 'in', moduleId: 'srt', page: 'pg-b' });
const group = (keys: string[]): RefGroup => ({ id: 'x1', keys, links: [], n: 1 });

describe('buildXrefJumpItems (a click on the tag)', () => {
    it('lists every other place of its cross-reference, outputs first, then by page', () => {
        const rec = tag({ key: 'in:rec:ts', kind: 'in', moduleId: 'rec', page: 'pg-c' });
        const mon = tag({ key: 'out:mix:ts', moduleId: 'mix', page: 'pg-b', unlinked: true });
        const g = group(['in:rec:ts', 'in:srt:ts', 'out:enc:ts', 'out:mix:ts']);
        const items = buildXrefJumpItems(far, ctx([tag(), far, rec, mon], { group: g }));
        // The sources, a line, the destinations.
        expect(items.map((i) => (i.divider ? '---' : [i.action, i.label]))).toEqual([
            ['goto:out:enc:ts', 'Ingest · Encoder/ts'],
            ['goto:out:mix:ts', 'Studio · Mixer/ts · unlinked'],
            '---',
            ['goto:in:rec:ts', 'Return · Recorder/ts'],
        ]);
        // The arrow points back to a source, on to a destination.
        const back = /points="12 8 8 12 12 16"/;
        const rows = items.filter((i) => !i.divider);
        expect(rows.map((i) => back.test(i.icon ?? ''))).toEqual([true, true, false]);
        // Only destinations (from an output tag): no line.
        const g2 = group(['in:rec:ts', 'in:srt:ts', 'out:enc:ts']);
        expect(actions(buildXrefJumpItems(tag(), ctx([tag(), far, rec], { group: g2 })))).toEqual([
            'goto:in:srt:ts',
            'goto:in:rec:ts',
        ]);
    });

    it("names a port by its label; a tag with no cross-reference yet lists its links' far ends", () => {
        const out = tag({ group: undefined });
        const names = { portLabels: { [portLabelKey('srt', 'ts')]: 'TS In' } };
        expect(buildXrefJumpItems(out, ctx([out, far], names))[0].label).toBe(
            'Studio · SRT out/TS In',
        );
    });

    it('says when there is no other place; a read-only tag says why first', () => {
        const alone = tag({ unlinked: true, links: [] });
        expect(buildXrefJumpItems(alone, ctx([alone], { group: group(['out:enc:ts']) }))).toEqual([
            { label: 'No other place', action: 'none', disabled: true },
        ]);
        const pcm = tag({ readOnly: true, group: undefined, streamType: 'audio/pcm' });
        const items = buildXrefJumpItems(pcm, ctx([pcm, far]));
        expect(items[0]).toMatchObject({
            label: expect.stringContaining('PipeWire'),
            disabled: true,
        });
        expect(actions(items)).toEqual(['readonly', '---', 'goto:in:srt:ts']);
    });
});

describe('buildXrefTagItems (a right-click on the tag)', () => {
    it('settings, then delete of the cross-reference; an unlinked tag can also be removed', () => {
        expect(actions(buildXrefTagItems(tag()))).toEqual(['settings', '---', 'delete']);
        expect(buildXrefTagItems(tag()).at(-1)).toMatchObject({
            label: 'Delete cross-reference…',
            danger: true,
        });
        const unlinked = tag({ unlinked: true, links: [] });
        expect(actions(buildXrefTagItems(unlinked))).toEqual([
            'settings',
            'remove',
            '---',
            'delete',
        ]);
        expect(actions(buildXrefTagItems(tag({ readOnly: true, group: undefined })))).toEqual([
            'settings',
        ]);
    });
});

describe('buildXrefWireItems (a click on its stub)', () => {
    it("each link's wire actions, as a wire's menu words them, then link to another page", () => {
        const out = tag();
        const items = buildXrefWireItems(out, ctx([out, far]));
        expect(actions(items)).toEqual(['label:c1', 'unlink:c1', '---', 'link']);
        expect(items[0].label).toBe('Edit Label');
        expect(items[1]).toMatchObject({ label: 'Delete Connection…', danger: true });
    });

    it('a fan-out stub heads each link with its far end', () => {
        const fan = tag({
            links: [link(), link({ connectionId: 'c2', inKey: 'in:rec:ts', sinkModuleId: 'rec' })],
        });
        const items = buildXrefWireItems(fan, ctx([fan, far], { hasCapacity: false }));
        expect(actions(items)).toEqual([
            'far',
            'label:c1',
            'unlink:c1',
            '---',
            'far',
            'label:c2',
            'unlink:c2',
        ]);
        expect(items[0]).toMatchObject({ label: '→ Studio · SRT out/ts', disabled: true });
        // An input's stub: each link's far end is a source.
        const mix = tag({
            key: 'in:srt:ts',
            kind: 'in',
            links: [
                link(),
                link({ connectionId: 'c2', outKey: 'out:rec:ts', sourceModuleId: 'rec' }),
            ],
        });
        expect(buildXrefWireItems(mix, ctx([mix]))[0].label).toBe('← Ingest · Encoder/ts');
    });

    it('a channel map on audio feeds only, read from the feed for an input tag', () => {
        const audio = tag({ streamType: 'audio/302m' });
        expect(actions(buildXrefWireItems(audio, ctx([audio, far])))).toContain('chmap:c1');
        expect(actions(buildXrefWireItems(tag(), ctx([tag(), far])))).not.toContain('chmap:c1');
        const feed = tag({ streamType: 'audio/302m' });
        const input = tag({ key: 'in:srt:ts', kind: 'in', streamType: null });
        expect(actions(buildXrefWireItems(input, ctx([feed, input])))).toContain('chmap:c1');
    });

    it('"Show as wire" only on a tagged same-page link', () => {
        const same = tag({ links: [link({ tagged: true, sinkPage: 'pg-a' })] });
        expect(actions(buildXrefWireItems(same, ctx([same, far])))).toContain('wire:c1');
        const cross = tag({ links: [link({ tagged: true })] });
        expect(actions(buildXrefWireItems(cross, ctx([cross, far])))).not.toContain('wire:c1');
    });

    it('a read-only stub says why and offers no delete or link; an unlinked one only the link', () => {
        const pcm = tag({
            readOnly: true,
            group: undefined,
            streamType: 'audio/pcm',
            links: [link({ readOnly: true })],
        });
        expect(actions(buildXrefWireItems(pcm, ctx([pcm, far])))).toEqual([
            'readonly',
            '---',
            'chmap:c1',
            'label:c1',
        ]);
        const unlinked = tag({ unlinked: true, links: [] });
        expect(actions(buildXrefWireItems(unlinked, ctx([unlinked])))).toEqual(['link']);
        const full = ctx([unlinked], { hasCapacity: false });
        expect(actions(buildXrefWireItems(unlinked, full))).toEqual(['none']);
    });
});

describe('counterpartOf / counterpartLabel', () => {
    it('picks the far end by the tag kind', () => {
        const l = link();
        expect(counterpartOf({ kind: 'out' }, l)).toEqual({
            key: 'in:srt:ts',
            moduleId: 'srt',
            portId: 'ts',
            page: 'pg-b',
        });
        expect(counterpartOf({ kind: 'in' }, l).key).toBe('out:enc:ts');
    });

    it('falls back to ids for unknown names', () => {
        expect(counterpartLabel({ kind: 'out' }, link(), { pageNames: {}, moduleNames: {} })).toBe(
            'srt/ts',
        );
    });
});
