import {
    EDITOR_LAYOUT_KEYS,
    EditorPageSchema,
    EditorRefSchema,
    EditorXrefSchema,
    MODULE_KEY_PATTERN,
    PAGE_ID_PATTERN,
    RECORD_KEY_PATTERN,
    XREF_ID_PATTERN,
    emptyEditorLayout,
    isRefKey,
    xrefNumber,
    type EditorLayout,
} from './editorLayout.js';

/** The entries of one stored record; anything but an object is dropped whole (named in `dropped`). */
function storedEntries(value: unknown, name: string, dropped: string[]): Array<[string, unknown]> {
    if (value === undefined) return [];
    if (value !== null && typeof value === 'object' && !Array.isArray(value))
        return Object.entries(value);
    dropped.push(name);
    return [];
}

/**
 * Read a stored `editor` value (profile, import, rollback, the UI's mirror).
 * Never throws and never resets the whole layout, so version skew can't wipe
 * it: unknown keys are stripped and each invalid entry is dropped on its own
 * and named in `dropped` (`pages/<id>`, `refs/<key>`, …) for the caller to log.
 * A later page with a name already taken is the one dropped; a tag naming a
 * cross-reference that does not exist loses that membership. `nextRef` is
 * raised above every kept number. Records of an older layout lose the fields
 * this one no longer has (a tag's own number and name) without a drop.
 */
export function parseStoredEditorLayout(raw: unknown): { layout: EditorLayout; dropped: string[] } {
    const layout = emptyEditorLayout();
    const dropped: string[] = [];
    if (raw === undefined || raw === null) return { layout, dropped };
    if (typeof raw !== 'object' || Array.isArray(raw)) return { layout, dropped: ['editor'] };
    const stored = raw as Record<string, unknown>;

    const names = new Set<string>();
    for (const [id, value] of storedEntries(stored.pages, 'pages', dropped)) {
        const page = EditorPageSchema.safeParse(value);
        if (!PAGE_ID_PATTERN.test(id) || !page.success || names.has(page.data.name.toLowerCase())) {
            dropped.push(`pages/${id}`);
            continue;
        }
        names.add(page.data.name.toLowerCase());
        layout.pages[id] = page.data;
    }
    for (const [moduleId, pageId] of storedEntries(stored.modulePages, 'modulePages', dropped)) {
        if (
            MODULE_KEY_PATTERN.test(moduleId) &&
            typeof pageId === 'string' &&
            PAGE_ID_PATTERN.test(pageId)
        ) {
            layout.modulePages[moduleId] = pageId;
        } else dropped.push(`modulePages/${moduleId}`);
    }
    let maxN = 0;
    for (const [id, value] of storedEntries(stored.xrefs, 'xrefs', dropped)) {
        const xref = EditorXrefSchema.safeParse(value);
        if (!XREF_ID_PATTERN.test(id) || !xref.success) {
            dropped.push(`xrefs/${id}`);
            continue;
        }
        maxN = Math.max(maxN, xrefNumber(id));
        layout.xrefs[id] = xref.data;
    }
    for (const [key, value] of storedEntries(stored.refs, 'refs', dropped)) {
        const ref = EditorRefSchema.safeParse(value);
        if (!isRefKey(key) || !ref.success) {
            dropped.push(`refs/${key}`);
            continue;
        }
        if (ref.data.x !== undefined && !Object.hasOwn(layout.xrefs, ref.data.x)) {
            delete ref.data.x;
            dropped.push(`refs/${key}/x`);
        }
        layout.refs[key] = ref.data;
    }
    for (const [connectionId, value] of storedEntries(stored.tagged, 'tagged', dropped)) {
        if (RECORD_KEY_PATTERN.test(connectionId) && value === true)
            layout.tagged[connectionId] = true;
        else dropped.push(`tagged/${connectionId}`);
    }
    const next = stored.nextRef;
    if (typeof next === 'number' && Number.isInteger(next) && next > maxN) layout.nextRef = next;
    else {
        layout.nextRef = maxN + 1;
        if (next !== undefined) dropped.push('nextRef');
    }
    return { layout, dropped };
}

/**
 * True when a stored value is a whole, valid layout as it is: no entry
 * dropped and no record missing. Anything else is rewritten before a leaf op
 * lands on it.
 */
export function isWholeLayout(raw: unknown, dropped: readonly string[]): boolean {
    return (
        raw !== null &&
        typeof raw === 'object' &&
        !Array.isArray(raw) &&
        dropped.length === 0 &&
        EDITOR_LAYOUT_KEYS.every((k) => k in raw)
    );
}
