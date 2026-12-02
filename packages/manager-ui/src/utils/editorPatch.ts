// How the browser's routing editor layout writes (ADR-0030) are refused.
// Paths are engine-relative (`/editor/...`), like every op `usePatch` sends.

/** Manager reasons a person can act on, reworded; anything else is a plain "not saved". */
const READABLE: Record<string, string> = {
    'Another page already has this name': 'Page name already in use',
    'A page needs a name': 'A page needs a name',
    'Page names have no leading or trailing spaces':
        'Page names have no leading or trailing spaces',
    'That page no longer exists': 'That page no longer exists',
    'The page layout is too large': 'Layout change not saved: the page layout is too large',
};

/** Toast text for a refused editor op: no ids, no internal reasons. */
export function editorRefusalText(path: string, reason: string): string {
    if (reason.startsWith('At most ')) {
        const what = path.includes('/xrefs/') ? 'Cross-reference name' : 'Page name';
        return `${what} too long (${reason.toLowerCase()})`;
    }
    return READABLE[reason] ?? 'Layout change not saved';
}
