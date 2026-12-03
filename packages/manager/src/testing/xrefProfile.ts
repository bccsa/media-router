// Profiles for the cross-reference reconcile tests (not shipped: excluded from the build).
import { expect } from 'vitest';
import {
    EditorLayoutSchema,
    applyJsonPatch,
    emptyEditorLayout,
    type EditorLayout,
} from '@media-router/shared-types';
import { portTypeResolver, reconcileEditor } from '../xrefReconcile.js';

export const TS = 'audio/302m';
export const ports = (type = TS) => [
    { id: 'out', direction: 'output', streamType: type },
    { id: 'in', direction: 'input', streamType: type },
];
export const conn = (src: string, sink: string) => ({
    id: `${src}-${sink}`,
    sourceModuleId: src,
    sourcePortId: 'out',
    sinkModuleId: sink,
    sinkPortId: 'in',
});

/** Modules on page A unless listed for B; every module has a 302M `out` and `in`. */
export function profile(
    names: string[],
    onB: string[],
    connections: Array<[string, string]>,
    editor: Partial<EditorLayout> = {},
) {
    return {
        modules: Object.fromEntries(names.map((n) => [n, { pluginId: 'p', ports: ports() }])),
        connections: connections.map(([s, t]) => conn(s, t)),
        editor: {
            ...emptyEditorLayout(),
            pages: { 'pg-a': { name: 'A', order: 0 }, 'pg-b': { name: 'B', order: 1 } },
            modulePages: Object.fromEntries(onB.map((n) => [n, 'pg-b'])),
            ...editor,
        } as EditorLayout,
    } as Record<string, unknown> & { editor: EditorLayout; connections: unknown[] };
}

export type Profile = ReturnType<typeof profile>;
export const types = (p: Profile) =>
    portTypeResolver(p.modules as Record<string, unknown>, () => undefined);

/** Reconcile and apply, as the manager does; checks it settles and stays valid. */
export function settle(p: Profile) {
    const ops = reconcileEditor(p, types(p));
    applyJsonPatch(p, structuredClone(ops));
    expect(reconcileEditor(p, types(p))).toEqual([]);
    expect(EditorLayoutSchema.safeParse(p.editor).success).toBe(true);
    return ops;
}
export const xOf = (p: Profile, key: string) => p.editor.refs[key]?.x;
export const unlink = (p: Profile, id: string) => {
    p.connections = p.connections.filter((c) => (c as { id: string }).id !== id);
};
