import { describe, it, expect } from 'vitest';
import { xrefRows } from './xrefPanelRows';
import { derive, fanConns, fanOut, layout, mod, port, conn } from '@/testing/crossRefsFixture';

const names = {
    pageNames: { 'pg-a': 'Intake', 'pg-b': 'Output' },
    moduleNames: { src: 'Source', s2: 'Sink 2', s3: 'Sink 3' },
};

/** s2 and s3 on page B, the fan-out in cross-reference x4. */
const program = layout(['s2', 's3'], {
    xrefs: { x4: {} },
    refs: { 'out:src:out': { x: 'x4' }, 'in:s2:in': { x: 'x4' }, 'in:s3:in': { x: 'x4' } },
    nextRef: 5,
});

describe('xrefRows', () => {
    it("lists the cross-reference's outputs, inputs and wires, each once", () => {
        const d = derive(fanOut, fanConns, program);
        const tag = d.refs['in:s3:in'];
        const rows = xrefRows(tag, d.groups[tag.group!], d.refs, names);
        expect(rows.outputs).toEqual([
            { key: 'out:src:out', label: 'Source/out', pageName: 'Intake', unlinked: false },
        ]);
        expect(rows.inputs.map((e) => [e.key, e.label, e.pageName])).toEqual([
            ['in:s2:in', 'Sink 2/in', 'Output'],
            ['in:s3:in', 'Sink 3/in', 'Output'],
        ]);
        expect(rows.wires).toEqual([
            expect.objectContaining({
                connectionId: 'src-s2',
                from: 'Source/out',
                to: 'Sink 2/in',
            }),
            expect.objectContaining({ connectionId: 'src-s3', to: 'Sink 3/in' }),
        ]);
    });

    it('lists an unlinked tag after the linked ones, marked', () => {
        const d = derive(fanOut, [fanConns[1]], program);
        const tag = d.refs['in:s2:in'];
        const rows = xrefRows(tag, d.groups[tag.group!], d.refs, names);
        expect(rows.inputs.map((e) => [e.key, e.unlinked])).toEqual([
            ['in:s2:in', false],
            ['in:s3:in', true],
        ]);
        expect(rows.wires.map((w) => w.connectionId)).toEqual(['src-s2']);
    });

    it('a tag in a cross-reference lists its own read-only wires too', () => {
        const modules = { ...fanOut, s3: mod('s3', []) };
        const d = derive(modules, fanConns, program);
        const tag = d.refs['out:src:out'];
        const rows = xrefRows(tag, d.groups[tag.group!], d.refs, names);
        expect(rows.wires.map((w) => w.connectionId)).toEqual(['src-s2', 'src-s3']);
    });

    it('a read-only tag lists its own wires', () => {
        const modules = {
            mic: mod('mic', [port('out', 'output', 'audio/pcm')]),
            spk: mod('spk', [port('in', 'input', 'audio/pcm')]),
        };
        const d = derive(modules, [conn('mic', 'spk')], layout(['spk']));
        const rows = xrefRows(d.refs['in:spk:in'], undefined, d.refs, names);
        expect(rows.inputs.map((e) => e.label)).toEqual(['spk/in']);
        expect(rows.wires).toEqual([expect.objectContaining({ connectionId: 'mic-spk' })]);
    });
});
