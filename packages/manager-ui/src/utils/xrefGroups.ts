import * as shared from '@media-router/shared-types';
import type { EditorLayout } from '@media-router/shared-types';
import type { RefGroup, RefLink } from './crossRefTypes';

// shared-types is CJS: named imports break under Vite's interop (see stores/engines.ts).
const { xrefNumber } = shared;

/**
 * The cross-references of an engine (ADR-0030), as the manager keeps them
 * (`editor.xrefs`, each tag's `editor.refs[key].x`): every drawn tag in one,
 * with the live links between its tags. A tag with only read-only links
 * joins none. A tag whose link the manager has not yet given one is in none
 * until the echo brings it ('…').
 */
export function xrefGroups(
    tags: ReadonlyMap<string, { links: readonly RefLink[] }>,
    links: readonly RefLink[],
    editor: EditorLayout | undefined,
): { groups: Record<string, RefGroup>; groupOf: Record<string, string> } {
    const groups: Record<string, RefGroup> = {};
    const groupOf: Record<string, string> = {};
    const refs = editor?.refs ?? {};
    const xrefs = editor?.xrefs ?? {};
    for (const [key, tag] of tags) {
        const x = Object.hasOwn(refs, key) ? refs[key].x : undefined;
        if (x === undefined || !Object.hasOwn(xrefs, x)) continue;
        if (tag.links.length > 0 && tag.links.every((l) => l.readOnly)) continue;
        groups[x] ??= { id: x, keys: [], links: [], n: xrefNumber(x), name: xrefs[x].name };
        groups[x].keys.push(key);
        groupOf[key] = x;
    }
    for (const group of Object.values(groups)) group.keys.sort();
    // Each live link once, in connection order.
    for (const l of links) {
        const x = l.readOnly ? undefined : (groupOf[l.outKey] ?? groupOf[l.inKey]);
        if (x !== undefined) groups[x].links.push(l);
    }
    return { groups, groupOf };
}
