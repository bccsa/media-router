import * as shared from '@media-router/shared-types';
import type { EditorLayout, RefKind } from '@media-router/shared-types';
import type { ConnectionState, ModuleState, PortInfo } from '@/stores/engines';
import {
    STUB_EDGE_PREFIX,
    type DerivedRefs,
    type RefGroup,
    type RefLink,
    type RefNode,
    type StubEdge,
} from './crossRefTypes';
import { edgeColor, IDLE_EDGE_COLOR } from './edgeStyle';
import { xrefGroups } from './xrefGroups';

// shared-types is CJS: named imports break under Vite's interop (see stores/engines.ts).
const { DEFAULT_PAGE_NAME, classifyConnections, foldedBack, pageResolver, parseRefKey, PCM } =
    shared;

// Pages and cross-reference tags of the routing editor (ADR-0030). Which
// connections are tags is shared with the manager (editorTags.ts); the
// manager keeps their cross-references (xrefReconcile.ts), read here from
// `editor.refs` and `editor.xrefs`. Ports to link to: crossRefCandidates.ts;
// moves: crossRefMoves.ts; ops: pageOps.ts.

export const IMPLICIT_PAGE_ID = shared.IMPLICIT_PAGE_ID;
export { PCM };
export type { PageEntry } from '@media-router/shared-types';
export const sortedPages = shared.sortedPages;
export const pageNamesOf = shared.pageNamesOf;
export { pageResolver };
export const pageOf = shared.pageOf;

/** A cross-reference's face: '#n name', '#n', else its name or '…' while the manager numbers it. */
export function refLabel(name: string | undefined, n: number | undefined): string {
    if (n === undefined) return name || '…';
    return name ? `#${n} ${name}` : `#${n}`;
}

function portOf(mod: ModuleState | undefined, portId: string): PortInfo | undefined {
    return mod?.ports?.find((p) => p.id === portId);
}

/** A tag being built: its links first, the rest once every connection is seen. */
export interface Draft {
    kind: RefKind;
    moduleId: string;
    portId: string;
    page: string;
    port?: PortInfo;
    links: RefLink[];
}

/**
 * Every tag of an engine. Tag links are grouped per port key, so a port has
 * at most one output (or input) tag however many links run through it; a
 * tag of a cross-reference with no link left is drawn too, unlinked, until
 * it is removed or linked again. Dangling connections are skipped, as the
 * canvas always has.
 */
export function deriveRefs(
    modules: Record<string, ModuleState>,
    connections: readonly ConnectionState[],
    editor: EditorLayout | undefined,
    pageNames: Record<string, string>,
): DerivedRefs {
    const { direct, links } = classifyConnections(
        connections,
        editor,
        (id) => !!modules[id],
        (moduleId, portId) => portOf(modules[moduleId], portId)?.streamType,
    );
    const derived: DerivedRefs = {
        directConnectionIds: direct.map((c) => c.id),
        links: [],
        refs: {},
        groups: {},
    };
    const drafts = new Map<string, Draft>();
    const draft = (key: string, d: Omit<Draft, 'links'>, link?: RefLink) => {
        const entry = drafts.get(key) ?? { ...d, links: [] };
        if (link) entry.links.push(link);
        drafts.set(key, entry);
    };

    for (const t of links) {
        const c = t.connection;
        const link: RefLink = {
            connectionId: c.id,
            outKey: t.outKey,
            inKey: t.inKey,
            sourceModuleId: c.sourceModuleId,
            sourcePortId: c.sourcePortId,
            sinkModuleId: c.sinkModuleId,
            sinkPortId: c.sinkPortId,
            sourcePage: t.sourcePage,
            sinkPage: t.sinkPage,
            tagged: t.tagged,
            readOnly: t.readOnly,
            label: c.label || undefined,
        };
        derived.links.push(link);
        const src = { moduleId: c.sourceModuleId, portId: c.sourcePortId, page: t.sourcePage };
        draft(
            t.outKey,
            { kind: 'out', ...src, port: portOf(modules[src.moduleId], src.portId) },
            link,
        );
        const sink = { moduleId: c.sinkModuleId, portId: c.sinkPortId, page: t.sinkPage };
        draft(
            t.inKey,
            { kind: 'in', ...sink, port: portOf(modules[sink.moduleId], sink.portId) },
            link,
        );
    }
    // Unlinked tags: in a cross-reference, on a port that is still there, and
    // not of a wire folded back onto one page (the manager takes those out).
    const pageFor = pageResolver(editor);
    const stored = editor?.refs ?? {};
    const xOf = (key: string) => (Object.hasOwn(stored, key) ? stored[key].x : undefined);
    const linked = new Set(drafts.keys());
    const folded = foldedBack(direct, linked, (a, b) => !!xOf(a) && xOf(a) === xOf(b));
    for (const [key, record] of Object.entries(stored)) {
        const at = parseRefKey(key);
        const port = at ? portOf(modules[at.moduleId], at.portId) : undefined;
        if (drafts.has(key) || folded.has(key) || !at || !port || record.x === undefined) continue;
        if (!Object.hasOwn(editor?.xrefs ?? {}, record.x)) continue;
        draft(key, { ...at, page: pageFor(at.moduleId), port });
    }

    const { groups, groupOf } = xrefGroups(drafts, derived.links, editor);
    derived.groups = groups;
    for (const [key, d] of drafts) {
        const pos = Object.hasOwn(stored, key) ? stored[key].pos : undefined;
        derived.refs[key] = finish(key, d, modules, groups[groupOf[key]], pageNames, pos);
    }
    return derived;
}

function finish(
    key: string,
    d: Draft,
    modules: Record<string, ModuleState>,
    group: RefGroup | undefined,
    pageNames: Record<string, string>,
    pos: { x: number; y: number } | undefined,
): RefNode {
    const out = d.kind === 'out';
    const unlinked = d.links.length === 0;
    // Only read-only links: a grey tag in no cross-reference.
    const readOnly = !unlinked && d.links.every((l) => l.readOnly);
    // Colour follows the feed: an output's own type, an input's first known source type.
    const feed = out
        ? d.port?.streamType
        : d.links
              .map((l) => portOf(modules[l.sourceModuleId], l.sourcePortId)?.streamType)
              .find((t) => !!t);
    const streamType = feed || (unlinked ? d.port?.streamType : undefined) || null;
    const pcm = streamType === PCM || d.port?.streamType === PCM;
    // The pages its own links go to.
    const far = [...new Set(d.links.map((l) => (out ? l.sinkPage : l.sourcePage)))];
    const arrow = out ? '→' : '←';
    const hint = unlinked
        ? 'unlinked'
        : far.length === 1
          ? `${arrow} ${pageNames[far[0]] ?? DEFAULT_PAGE_NAME}`
          : `${arrow} ${far.length} pages`;
    return {
        key,
        kind: d.kind,
        moduleId: d.moduleId,
        portId: d.portId,
        page: d.page,
        streamType,
        color: readOnly ? IDLE_EDGE_COLOR : edgeColor(streamType),
        readOnly,
        unlinked,
        group: group?.id,
        n: group?.n,
        name: group?.name,
        label: group ? refLabel(group.name, group.n) : readOnly ? (pcm ? 'PCM' : '?') : '…',
        hint,
        pos: readOnly ? undefined : pos,
        capacity: d.port?.maxConnections ?? -1,
        links: d.links,
        wireLabel: wireLabelOf(d.links),
    };
}

/** The links' labels, each once, joined; a fan-out's can add up, so 40 characters at most. */
function wireLabelOf(links: readonly RefLink[]): string | undefined {
    const text = [...new Set(links.map((l) => l.label).filter(Boolean))].join(' · ');
    return text.length > 40 ? `${text.slice(0, 39)}…` : text || undefined;
}

/** The tags drawn on one page. */
export function refsOnPage(derived: DerivedRefs, page: string): RefNode[] {
    return Object.values(derived.refs).filter((r) => r.page === page);
}

/** Unlinked tags per page: a page tab counts them. */
export function unlinkedByPage(derived: DerivedRefs): Record<string, number> {
    const counts: Record<string, number> = {};
    for (const r of Object.values(derived.refs)) {
        if (r.unlinked) counts[r.page] = (counts[r.page] ?? 0) + 1;
    }
    return counts;
}

/** One stub edge per tag on the page, between the module port and its tag. */
export function stubsOnPage(derived: DerivedRefs, page: string): StubEdge[] {
    return refsOnPage(derived, page).map((r) => ({
        id: STUB_EDGE_PREFIX + r.key,
        refKey: r.key,
        kind: r.kind,
        moduleId: r.moduleId,
        portId: r.portId,
        connectionIds: r.links.map((l) => l.connectionId),
        label: r.wireLabel,
    }));
}

/** The connections drawn as ordinary wires on one page. */
export function directOnPage(
    derived: DerivedRefs,
    connections: readonly ConnectionState[],
    editor: EditorLayout | undefined,
    page: string,
): ConnectionState[] {
    const direct = new Set(derived.directConnectionIds);
    const pageFor = pageResolver(editor);
    return connections.filter((c) => direct.has(c.id) && pageFor(c.sourceModuleId) === page);
}
