import { describe, it, expect } from 'vitest';
import { editorRefusalText } from './editorPatch';

describe('editorRefusalText', () => {
    it('rewords the reasons a person can act on, without ids', () => {
        const page = '/engines/e1/editor/pages/pg-a/name';
        expect(editorRefusalText(page, 'Another page already has this name')).toBe(
            'Page name already in use',
        );
        expect(editorRefusalText(page, 'At most 40 characters')).toBe(
            'Page name too long (at most 40 characters)',
        );
        expect(editorRefusalText('/engines/e1/editor/xrefs/x4/name', 'At most 40 characters')).toBe(
            'Cross-reference name too long (at most 40 characters)',
        );
        expect(editorRefusalText(page, 'That page no longer exists')).toBe(
            'That page no longer exists',
        );
    });

    it('internal reasons become a plain "not saved"', () => {
        for (const reason of [
            'not writable',
            'invalid ref key',
            'no such cross-reference',
            'unknown engine',
        ])
            expect(editorRefusalText('/engines/e1/editor/refs/x', reason)).toBe(
                'Layout change not saved',
            );
    });
});
