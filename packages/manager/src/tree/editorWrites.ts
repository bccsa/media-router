import {
    PAGE_ID_PATTERN,
    XREF_ID_PATTERN,
    isRefKey,
    type PatchOp,
} from '@media-router/shared-types';

const writable = (ok: boolean) => (ok ? null : 'not writable');

/**
 * Op shapes any sender may write under `/engines/<id>/editor` (ADR-0030): a
 * browser, or an engine relaying its local panel. `rel` is the path below
 * `editor`. `EditorBatch` (editorRules.ts) refuses the rest and checks the
 * values once the batch has run. Creating cross-references, their membership
 * (`refs/<key>/x`) and `nextRef` are the manager's own (xrefReconcile.ts): a
 * sender renames or deletes a cross-reference, places or removes a tag.
 * A whole layout is the manager's own too: only a rollback replaces it (`wholeLayout`).
 */
export function editorOpError(
    op: PatchOp,
    rel: readonly string[],
    wholeLayout = false,
): string | null {
    const [record, key, field, ...deeper] = rel;
    if (record === undefined) return writable(wholeLayout && op.op === 'replace');
    if (key === undefined || deeper.length > 0) return 'not writable';
    const leaf = field === undefined;
    switch (record) {
        case 'pages':
            if (!PAGE_ID_PATTERN.test(key)) return 'invalid page id';
            return writable(
                leaf
                    ? op.op !== 'replace'
                    : (field === 'name' || field === 'order') && op.op === 'replace',
            );
        case 'modulePages':
            return writable(leaf);
        case 'xrefs':
            if (!XREF_ID_PATTERN.test(key)) return 'invalid cross-reference id';
            return writable(leaf ? op.op === 'remove' : field === 'name');
        case 'refs':
            if (!isRefKey(key)) return 'invalid ref key';
            return writable(leaf ? op.op !== 'replace' : field === 'pos');
        case 'tagged':
            return writable(leaf && op.op !== 'replace');
        default:
            return 'not writable';
    }
}
