// The engine of the useCrossRefs and useXrefEdits tests (not shipped: excluded from the build).
import type { EngineState } from '@/stores/engines';

const port = (id: string, direction: string, streamType: string, maxConnections = -1) => ({
    id,
    label: id === 'in' ? 'In' : 'Out',
    direction,
    streamType,
    maxConnections,
});
const mod = (id: string, ports: unknown[]) => ({
    instanceId: id,
    displayName: id.toUpperCase(),
    position: { x: 0, y: 0 },
    ports,
});
const conn = (src: string, sink: string) => ({
    id: `${src}:out-${sink}:in`,
    sourceModuleId: src,
    sourcePortId: 'out',
    sinkModuleId: sink,
    sinkPortId: 'in',
});

/** enc → dec across pages (cross-reference x1), enc → loc on Page 1, a PipeWire wire mic → spk across pages. */
export function makeEngine(): EngineState {
    return {
        engineId: 'eng-1',
        modules: {
            enc: mod('enc', [port('out', 'output', 'audio/302m')]),
            loc: mod('loc', [port('in', 'input', 'audio/302m')]),
            dec: mod('dec', [port('in', 'input', 'audio/302m', 1)]),
            mix: mod('mix', [port('in', 'input', 'audio/302m')]),
            mic: mod('mic', [port('out', 'output', 'audio/pcm')]),
            spk: mod('spk', [port('in', 'input', 'audio/pcm')]),
        },
        connections: [conn('enc', 'dec'), conn('enc', 'loc'), conn('mic', 'spk')],
        editor: {
            pages: { 'pg-1': { name: 'Page 1', order: 0 }, 'pg-2': { name: 'Outputs', order: 1 } },
            modulePages: {
                enc: 'pg-1',
                loc: 'pg-1',
                mic: 'pg-1',
                dec: 'pg-2',
                mix: 'pg-2',
                spk: 'pg-2',
            },
            xrefs: { x1: {} },
            refs: { 'out:enc:out': { x: 'x1' }, 'in:dec:in': { x: 'x1', pos: { x: 500, y: 60 } } },
            tagged: {},
            nextRef: 2,
        },
    } as unknown as EngineState;
}
