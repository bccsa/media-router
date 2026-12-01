import { describe, it, expect } from 'vitest';
import { xrefRows } from './xrefPanelRows';
import { derive, fanConns, fanOut, layout, mod, port, conn } from '@/testing/crossRefsFixture';

const names = {
    pageNames: { 'pg-a': 'Intake', 'pg-b': 'Output' },
    moduleNames: { src: 'Source', s2: 'Sink 2', s3: 'Sink 3' },
};

describe('xrefRows', () => {
    it("lists the cross-reference's outputs, inputs and wires, each once", () => {
        const d = derive(fanOut, fanConns, layout(['s2', 's3']));
        const tag = d.refs['in:s3:in'];
        const rows = xrefRows(tag, d.groups[tag.group!], d.refs, names);
        expect(rows.outputs).toEqual([
            { key: 'out:src:out', label: 'Source/out', pageName: 'Intake' },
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
                audio: true,
                canDelete: true,
            }),
            expect.objectContaining({ connectionId: 'src-s3', to: 'Sink 3/in' }),
        ]);
    });

    it('a read-only tag lists its own wires, which cannot be deleted', () => {
        const modules = {
            mic: mod('mic', [port('out', 'output', 'audio/pcm')]),
            spk: mod('spk', [port('in', 'input', 'audio/pcm')]),
        };
        const d = derive(modules, [conn('mic', 'spk')], layout(['spk']));
        const rows = xrefRows(d.refs['in:spk:in'], undefined, d.refs, names);
        expect(rows.inputs.map((e) => e.label)).toEqual(['spk/in']);
        expect(rows.wires).toEqual([expect.objectContaining({ audio: true, canDelete: false })]);
    });
});
