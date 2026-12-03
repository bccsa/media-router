/**
 * Editor-only layout of one engine's routing graph — pages and cross-references
 * — stored in the profile under `editor` (ADR-0030). Engines store it and
 * ignore it. The manager validates it, keeps its cross-references in step
 * with the connections (xrefReconcile.ts) and cleans up after module,
 * connection and port removals. A cross-reference is an object: it keeps its
 * number and name while wires come and go, until it is deleted.
 */
import { z } from 'zod';

/** Top-level profile key of the editor namespace. */
export const EDITOR_KEY = 'editor';
/** Engine-relative patch path of the editor namespace. */
export const EDITOR_PATH = `/${EDITOR_KEY}`;

/** True for an engine-relative patch path in the editor namespace: `/editor` or below it. */
export function isEditorPath(path: string): boolean {
    return path === EDITOR_PATH || path.startsWith(`${EDITOR_PATH}/`);
}

/** A page of the routing editor. The id (record key) is internal; only `name` is shown. */
export interface EditorPage {
    name: string;
    /** Tab position, ascending. */
    order: number;
}

/** A cross-reference. Key: `xrefId(n)`, its manager-assigned number, never reused within the profile. */
export interface EditorXref {
    name?: string;
}

/** Stored part of a cross-reference tag. Key: `refKey(kind, moduleId, portId)`. */
export interface EditorRef {
    /** The cross-reference the tag belongs to; the manager's own. Absent on a read-only tag's record. */
    x?: string;
    /** Dragged position; absent = placed beside its port. */
    pos?: { x: number; y: number };
}

export interface EditorLayout {
    /** pageId (`pg-…`) → page. Empty = one implicit "Page 1". */
    pages: Record<string, EditorPage>;
    /** moduleId → pageId. Missing or unknown = the lowest-order page. */
    modulePages: Record<string, string>;
    /** xrefId → cross-reference; the manager creates and merges them. */
    xrefs: Record<string, EditorXref>;
    /** refKey → stored tag fields. */
    refs: Record<string, EditorRef>;
    /** Connection ids drawn as tags although both ends share a page. */
    tagged: Record<string, true>;
    /** Next cross-reference number the manager hands out. */
    nextRef: number;
}

/** `out` = tag beside a module output (handle left); `in` = beside a module input (handle right). */
export type RefKind = 'out' | 'in';

export const PAGE_ID_PATTERN = /^pg-[a-z0-9]+$/;
/** `x<n>`: never a bare number, which applyJsonPatch would read as an array index. */
export const XREF_ID_PATTERN = /^x[1-9][0-9]*$/;
export const PAGE_NAME_MAX = 40;
export const REF_NAME_MAX = 40;
/** Name shown for the implicit page of a layout with no pages. */
export const DEFAULT_PAGE_NAME = 'Page 1';

/** The records of a layout, as stored; a stored value missing one is incomplete. */
export const EDITOR_LAYOUT_KEYS = [
    'pages',
    'modulePages',
    'xrefs',
    'refs',
    'tagged',
    'nextRef',
] as const;

export function emptyEditorLayout(): EditorLayout {
    return { pages: {}, modulePages: {}, xrefs: {}, refs: {}, tagged: {}, nextRef: 1 };
}

/** A cross-reference's id from its number. */
export function xrefId(n: number): string {
    return `x${n}`;
}

/** A cross-reference's number from its id. */
export function xrefNumber(id: string): number {
    return Number(id.slice(1));
}

export function refKey(kind: RefKind, moduleId: string, portId: string): string {
    return `${kind}:${moduleId}:${portId}`;
}

/** Inverse of `refKey`; module ids hold no ':', a port id may. */
export function parseRefKey(
    key: string,
): { kind: RefKind; moduleId: string; portId: string } | null {
    const m = /^(out|in):([^:]+):(.+)$/.exec(key);
    return m ? { kind: m[1] as RefKind, moduleId: m[2], portId: m[3] } : null;
}

/**
 * Why `name` can't be a page name, or null when it can. `others` are the other
 * pages' names; the comparison is trimmed and case-insensitive.
 */
export function pageNameError(name: string, others: string[]): string | null {
    const trimmed = name.trim();
    if (trimmed.length === 0) return 'A page needs a name';
    if (trimmed.length > PAGE_NAME_MAX) return `At most ${PAGE_NAME_MAX} characters`;
    const lower = trimmed.toLowerCase();
    if (others.some((o) => o.trim().toLowerCase() === lower))
        return 'Another page already has this name';
    return null;
}

// --- Validation (manager writes) and the stored-value parse ------------------

/** Cap on a layout's JSON size; a large profile's layout is about 8 KB. */
export const EDITOR_MAX_BYTES = 256 * 1024;

/** A record key usable unescaped in a patch path (applyJsonPatch splits on '/' and never unescapes). */
export const RECORD_KEY_PATTERN = /^[^/~]+$/;
/** Module ids hold no ':' (refKey relies on it). */
export const MODULE_KEY_PATTERN = /^[^/~:]+$/;

/** A well-formed `refKey` that is also usable in a patch path. */
export function isRefKey(key: string): boolean {
    return RECORD_KEY_PATTERN.test(key) && parseRefKey(key) !== null;
}

const PageId = z.string().regex(PAGE_ID_PATTERN);

export const EditorPageSchema = z.object({
    name: z
        .string()
        .refine((s) => s === s.trim(), 'Page names have no leading or trailing spaces')
        .refine((s) => s.length > 0, 'A page needs a name')
        .refine((s) => s.length <= PAGE_NAME_MAX, `At most ${PAGE_NAME_MAX} characters`),
    order: z.number(),
});

/** A dragged tag's place. */
export const EditorPosSchema = z.object({ x: z.number(), y: z.number() });

export const EditorXrefSchema = z.object({
    name: z.string().max(REF_NAME_MAX, `At most ${REF_NAME_MAX} characters`).optional(),
});

export const EditorRefSchema = z.object({
    x: z.string().regex(XREF_ID_PATTERN).optional(),
    pos: EditorPosSchema.optional(),
});

/** The whole layout, as the manager checks it after every batch of editor writes. */
export const EditorLayoutSchema = z
    .object({
        pages: z.record(PageId, EditorPageSchema),
        modulePages: z.record(z.string().regex(MODULE_KEY_PATTERN), PageId),
        xrefs: z.record(z.string().regex(XREF_ID_PATTERN), EditorXrefSchema),
        refs: z.record(z.string().refine(isRefKey, 'invalid ref key'), EditorRefSchema),
        tagged: z.record(z.string().regex(RECORD_KEY_PATTERN), z.literal(true)),
        nextRef: z.number().int().positive(),
    })
    .superRefine((layout, ctx) => {
        const names = new Set<string>();
        for (const [id, page] of Object.entries(layout.pages)) {
            const lower = page.name.toLowerCase();
            if (names.has(lower)) {
                ctx.addIssue({
                    code: 'custom',
                    path: ['pages', id, 'name'],
                    message: 'Another page already has this name',
                });
            }
            names.add(lower);
        }
        for (const id of Object.keys(layout.xrefs)) {
            if (xrefNumber(id) >= layout.nextRef)
                ctx.addIssue({
                    code: 'custom',
                    path: ['nextRef'],
                    message: 'nextRef must exceed every cross-reference number',
                });
        }
        for (const [key, ref] of Object.entries(layout.refs)) {
            if (ref.x !== undefined && !Object.hasOwn(layout.xrefs, ref.x))
                ctx.addIssue({
                    code: 'custom',
                    path: ['refs', key, 'x'],
                    message: 'no such cross-reference',
                });
        }
        if (JSON.stringify(layout).length > EDITOR_MAX_BYTES) {
            ctx.addIssue({ code: 'custom', path: [], message: 'The page layout is too large' });
        }
    });
