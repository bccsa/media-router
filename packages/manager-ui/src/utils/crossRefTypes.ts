/**
 * Shared shapes of the routing editor's pages and cross-reference tags
 * (ADR-0030). `deriveRefs` (utils/crossRefs.ts) produces them; the canvas,
 * XrefNode, XrefLinkPicker, XrefSettingsPanel and PageTabs consume them.
 */
import type { RefKind } from '@media-router/shared-types';

/** One connection drawn through tags: an output tag at its source port, an input tag at its sink port. */
export interface RefLink {
    connectionId: string;
    /** refKey('out', sourceModuleId, sourcePortId) */
    outKey: string;
    /** refKey('in', sinkModuleId, sinkPortId) */
    inKey: string;
    sourceModuleId: string;
    sourcePortId: string;
    sinkModuleId: string;
    sinkPortId: string;
    sourcePage: string;
    sinkPage: string;
    /** In `editor.tagged` and both ends on one page ("Show as cross-reference"). */
    tagged: boolean;
    /** A PipeWire (audio/pcm) wire across pages, or one with an unknown port type: grey, read-only. */
    readOnly: boolean;
    /** The connection's label ("Edit Label"); its tags' stubs show it, as a wire does. */
    label?: string;
}

/**
 * A tag on a page. One per (kind, module, port) that has at least one tag link.
 * Tags joined by links, however many, are one cross-reference (RefGroup): each
 * shows its number and name.
 */
export interface RefNode {
    key: string;
    kind: RefKind;
    moduleId: string;
    portId: string;
    /** The module's page. */
    page: string;
    /** The feed's stream type: an output tag's own port type, an input tag's feed type. Null = unknown. */
    streamType: string | null;
    /** Resolved fill colour (STREAM_TYPE_COLORS; grey when read-only). */
    color: string;
    readOnly: boolean;
    /** Its cross-reference (RefGroup id); absent for a read-only tag, which joins none. */
    group?: string;
    /** The cross-reference's number; absent until the manager assigns one (always for read-only tags). */
    n?: number;
    /** The cross-reference's name. */
    name?: string;
    /** '#n name', '#n', '…' while the number is pending, 'PCM' / '?' for a read-only tag. */
    label: string;
    /** Where its own links go: '→ <page name>' / '→ 2 pages' (output), '← …' (input). */
    hint: string;
    /** Stored dragged position; absent = placed beside its port. */
    pos?: { x: number; y: number };
    /** The port's maxConnections (-1 unlimited, N limit). */
    capacity: number;
    /** Every tag link through this tag. */
    links: RefLink[];
    /** Its links' labels, each once (capped): drawn on its stub, which grows to fit. */
    wireLabel?: string;
}

/**
 * One cross-reference: the tags joined by links, transitively (xrefGroups.ts).
 * Its number is the lowest stored among them, so the oldest; its name is the
 * one stored with that number, else the next-oldest stored name.
 */
export interface RefGroup {
    /** Its smallest tag key: the one numbered when none is yet. */
    id: string;
    /** Its tags' keys, sorted. */
    keys: string[];
    /** Its links, each once. */
    links: RefLink[];
    n?: number;
    name?: string;
    /** The tag whose record holds `n`: a rename writes there. */
    anchor?: string;
    /** Tags whose records hold a name. */
    named: string[];
}

/** Everything drawn for one engine, all pages. Filter per page with the helpers in crossRefs.ts. */
export interface DerivedRefs {
    /** Connections drawn as ordinary wires (both ends on one page, not tagged). */
    directConnectionIds: string[];
    /** Connections drawn through tags. */
    links: RefLink[];
    /** Every tag, keyed by ref key. */
    refs: Record<string, RefNode>;
    /** Every cross-reference, keyed by RefGroup id. */
    groups: Record<string, RefGroup>;
}

/** The short edge between a module port and its tag (one per tag), id `ref:<key>`. */
export interface StubEdge {
    id: string;
    refKey: string;
    kind: RefKind;
    moduleId: string;
    portId: string;
    /** The connections behind the tag; the stub flows when any of them flows. */
    connectionIds: string[];
    /** The tag's `wireLabel`, drawn on the stub like a wire's label. */
    label?: string;
}

export const STUB_EDGE_PREFIX = 'ref:';
export const XREF_NODE_TYPE = 'xref';
/**
 * Id of a tag's only handle (XrefNode). Stub edges name it: `targetHandle` on
 * an output tag's stub (module output → tag), `sourceHandle` on an input tag's
 * stub (tag → module input). Fixed rather than the port id, which may hold ':'.
 */
export const XREF_HANDLE_ID = 'tag';

/** Vue Flow `data` of an xref node. */
export interface XrefNodeData {
    ref: RefNode;
    dimmed?: boolean;
    /** Reached through a jump: glows briefly. */
    highlighted?: boolean;
    /** Of the cross-reference whose dropdown or panel is open. */
    grouped?: boolean;
}

/** XrefNode emits: `open` (tap/click → dropdown at the pointer), `settings` (double-click → side panel). */
export interface XrefNodeEmits {
    open: [key: string, clientX: number, clientY: number];
    settings: [key: string];
}

/**
 * Tag dropdown actions (utils/xrefMenuItems.ts builds the MrContextMenu items):
 * `goto:<refKey>`, `chmap:<connectionId>`, `label:<connectionId>`, `wire:<connectionId>`,
 * `unlink:<connectionId>`, `link`, `settings`.
 */
export type XrefMenuAction = string;

/** A port on another page that a dropped wire can be linked to. */
export interface LinkCandidate {
    pageId: string;
    pageName: string;
    moduleId: string;
    moduleName: string;
    portId: string;
    portLabel: string;
    streamType: string;
    /** Label of the tag this port already has, if any. */
    existingRefLabel?: string;
}

export interface XrefLinkPickerProps {
    /** Screen position of the drop. */
    x: number;
    y: number;
    candidates: LinkCandidate[];
}
export interface XrefLinkPickerEmits {
    pick: [candidate: LinkCandidate];
    close: [];
}

export interface PageTab {
    id: string;
    name: string;
    moduleCount: number;
}
export interface PageTabsProps {
    /** Sorted by order. */
    pages: PageTab[];
    currentId: string;
    /** Pages holding other tags of the open cross-reference: their tabs are marked. */
    marked?: string[];
}
export interface PageTabsEmits {
    select: [id: string];
    add: [];
    rename: [id: string, name: string];
    /** Tab `id` to place `to` (0 = first): Move left/right, or a drag. */
    move: [id: string, to: number];
    /** Delete `id`, moving its modules to `targetId`. */
    delete: [id: string, targetId: string];
}

export interface XrefSettingsPanelProps {
    /** The tag opened. Not `ref`: that name is reserved in Vue templates. */
    refNode: RefNode;
    /** Its cross-reference; absent for a read-only tag. */
    group?: RefGroup;
    pageNames: Record<string, string>;
    moduleNames: Record<string, string>;
}
export interface XrefSettingsPanelEmits {
    close: [];
    /** null = clear the name (the number shows again). */
    rename: [key: string, name: string | null];
    goto: [key: string];
    unlink: [connectionId: string];
    channelMap: [connectionId: string];
    editLabel: [connectionId: string];
    selectModule: [moduleId: string];
}
