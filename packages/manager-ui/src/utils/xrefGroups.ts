import type { EditorLayout, PatchOp } from '@media-router/shared-types';
import type { DerivedRefs, RefGroup, RefLink } from './crossRefTypes';

/**
 * The cross-references of an engine (ADR-0030): tags joined by links, however
 * many outputs and inputs, transitively, are one cross-reference, and every
 * one of its tags shows its number and name. Read-only links join nothing.
 *
 * Nothing is stored per cross-reference: each tag keeps its own record, and
 * the cross-reference shows the lowest number among them (the oldest, as
 * numbers only grow). A merge so keeps the older number, and a split gives
 * the other part its own back. The name is the one stored with that number,
 * else the next-oldest stored name, so a merge keeps the name either side had.
 */
export function groupRefs(
    links: readonly RefLink[],
    editor: EditorLayout | undefined,
): { groups: Record<string, RefGroup>; groupOf: Record<string, string> } {
    const up = new Map<string, string>();
    const root = (key: string): string => {
        let k = key;
        for (let p = up.get(k); p !== undefined; p = up.get(k)) k = p;
        return k;
    };
    const live = links.filter((l) => !l.readOnly);
    for (const l of live) {
        const a = root(l.outKey);
        const b = root(l.inKey);
        if (a !== b) up.set(a, b);
    }
    const parts = new Map<string, { keys: Set<string>; links: RefLink[] }>();
    for (const l of live) {
        const r = root(l.outKey);
        const part = parts.get(r) ?? { keys: new Set<string>(), links: [] };
        part.keys.add(l.outKey).add(l.inKey);
        part.links.push(l);
        parts.set(r, part);
    }

    const groups: Record<string, RefGroup> = {};
    const groupOf: Record<string, string> = {};
    for (const part of parts.values()) {
        const keys = [...part.keys].sort();
        const records = keys
            .flatMap((key) =>
                editor && Object.hasOwn(editor.refs, key) ? [{ key, ...editor.refs[key] }] : [],
            )
            .sort((a, b) => a.n - b.n);
        const named = records.filter((r) => r.name);
        const group: RefGroup = {
            id: keys[0],
            keys,
            links: part.links,
            n: records[0]?.n,
            name: named[0]?.name,
            anchor: records[0]?.key,
            named: named.map((r) => r.key),
        };
        groups[group.id] = group;
        for (const key of keys) groupOf[key] = group.id;
    }
    return { groups, groupOf };
}

/**
 * Ops that name a cross-reference `name` (null clears it): the name goes on
 * the record holding its number (`at`, the tag renamed from, while it has
 * none: the manager numbers that record) and comes off every other record, so
 * the name shown is the one just set.
 */
export function renameGroupOps(group: RefGroup, at: string, name: string | null): PatchOp[] {
    const path = (key: string) => `/editor/refs/${key}/name`;
    const holder = group.anchor ?? at;
    const ops: PatchOp[] = group.named
        .filter((key) => !name || key !== holder)
        .map((key) => ({ op: 'remove', path: path(key) }));
    if (name) ops.push({ op: 'add', path: path(holder), value: name });
    return ops;
}

/**
 * Cross-references, engine-wide, still waiting for a number: the key of the
 * tag to number for each, its smallest, so every open editor asks for the same one.
 */
export function missingRefKeys(derived: DerivedRefs): string[] {
    return Object.values(derived.groups)
        .filter((g) => g.n === undefined)
        .map((g) => g.id);
}
