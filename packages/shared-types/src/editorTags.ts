import { DEFAULT_PAGE_NAME, isRefKey, refKey, type EditorLayout } from './editorLayout.js';

// Which connections the routing editor (ADR-0030) draws as tag pairs, and the
// pages they sit on. Pure, shared by the UI (that draws them) and the manager
// (that keeps their cross-references, xrefReconcile.ts), so both agree.

/**
 * Id of the one implicit "Page 1" of a layout with no pages. Materialising
 * writes the page under this id (the UI's pageOps.ts), so a viewer's `?page=` survives.
 */
export const IMPLICIT_PAGE_ID = 'pg-1';
/** PipeWire audio: its wires are drawn, never part of a cross-reference. */
export const PCM = 'audio/pcm';

export interface PageEntry {
    id: string;
    name: string;
    order: number;
}

/** Pages in tab order (order, then name, then id); the implicit "Page 1" when there are none. */
export function sortedPages(editor: EditorLayout | undefined): PageEntry[] {
    const pages = Object.entries(editor?.pages ?? {}).map(([id, p]) => ({ id, ...p }));
    if (pages.length === 0) return [{ id: IMPLICIT_PAGE_ID, name: DEFAULT_PAGE_NAME, order: 0 }];
    return pages.sort(
        (a, b) => a.order - b.order || a.name.localeCompare(b.name) || (a.id < b.id ? -1 : 1),
    );
}

/** pageId → name, the implicit page included. */
export function pageNamesOf(editor: EditorLayout | undefined): Record<string, string> {
    return Object.fromEntries(sortedPages(editor).map((p) => [p.id, p.name]));
}

/** `pageOf` for many modules: the lowest-order page is found once. */
export function pageResolver(editor: EditorLayout | undefined): (moduleId: string) => string {
    const pages = editor?.pages ?? {};
    const lowest = sortedPages(editor)[0].id;
    return (moduleId) => {
        const stored = editor?.modulePages[moduleId];
        return typeof stored === 'string' && Object.hasOwn(pages, stored) ? stored : lowest;
    };
}

/** A module's page: its stored page if that page exists, else the lowest-order page. */
export function pageOf(editor: EditorLayout | undefined, moduleId: string): string {
    return pageResolver(editor)(moduleId);
}

/** The fields of a connection the classification reads. */
export interface ConnectionEnds {
    id: string;
    sourceModuleId: string;
    sourcePortId: string;
    sinkModuleId: string;
    sinkPortId: string;
}

/** A connection drawn as a tag pair: an output tag at its source, an input tag at its sink. */
export interface TagLink<C extends ConnectionEnds = ConnectionEnds> {
    connection: C;
    outKey: string;
    inKey: string;
    sourcePage: string;
    sinkPage: string;
    /** Both ends share a page; drawn as tags by choice ("Show as cross-reference"). */
    tagged: boolean;
    /** A PipeWire or unknown port type, or a tag key no patch path can carry: a grey tag in no cross-reference. */
    readOnly: boolean;
}

/**
 * Classify every connection whose two modules exist (dangling ones are
 * skipped, as the canvas always has): a direct wire when both ends share a
 * page and it is not tagged, else a tag link. `tagged` is ignored for PipeWire
 * and unknown port types and for a tag key that fails `isRefKey` (a port id
 * with '/' or '~'); such a link across pages is read-only.
 * `portType(moduleId, portId)` is a port's stream type, undefined when unknown.
 */
export function classifyConnections<C extends ConnectionEnds>(
    connections: readonly C[],
    editor: EditorLayout | undefined,
    hasModule: (moduleId: string) => boolean,
    portType: (moduleId: string, portId: string) => string | undefined,
): { direct: C[]; links: Array<TagLink<C>> } {
    const pageFor = pageResolver(editor);
    const direct: C[] = [];
    const links: Array<TagLink<C>> = [];
    for (const c of connections) {
        if (!hasModule(c.sourceModuleId) || !hasModule(c.sinkModuleId)) continue;
        const types = [
            portType(c.sourceModuleId, c.sourcePortId),
            portType(c.sinkModuleId, c.sinkPortId),
        ];
        const outKey = refKey('out', c.sourceModuleId, c.sourcePortId);
        const inKey = refKey('in', c.sinkModuleId, c.sinkPortId);
        // A key no patch path can carry never settles in a cross-reference: read-only, as PCM.
        const plain = types.every((t) => !!t && t !== PCM) && isRefKey(outKey) && isRefKey(inKey);
        const sourcePage = pageFor(c.sourceModuleId);
        const sinkPage = pageFor(c.sinkModuleId);
        const cross = sourcePage !== sinkPage;
        const tagged = plain && editor?.tagged[c.id] === true;
        if (!cross && !tagged) {
            direct.push(c);
            continue;
        }
        links.push({
            connection: c,
            outKey,
            inKey,
            sourcePage,
            sinkPage,
            tagged: tagged && !cross,
            readOnly: !plain,
        });
    }
    return { direct, links };
}

/**
 * Tags whose wire folded back into a plain one (ADR-0030): both ends of a
 * direct wire share a cross-reference (`sameXref`), and the end has no live
 * tag link left (`linked`). Such a tag leaves its cross-reference instead of
 * staying unlinked. The manager acts on it (xrefReconcile.ts); the UI draws
 * no unlinked tag for it while the manager's echo is on its way.
 */
export function foldedBack(
    direct: readonly ConnectionEnds[],
    linked: ReadonlySet<string>,
    sameXref: (outKey: string, inKey: string) => boolean,
): Set<string> {
    const keys = new Set<string>();
    for (const c of direct) {
        const outKey = refKey('out', c.sourceModuleId, c.sourcePortId);
        const inKey = refKey('in', c.sinkModuleId, c.sinkPortId);
        if (!sameXref(outKey, inKey)) continue;
        for (const key of [outKey, inKey]) if (!linked.has(key)) keys.add(key);
    }
    return keys;
}
