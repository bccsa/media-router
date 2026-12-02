import { ref, computed, type ComputedRef } from 'vue';
import type { PatchOp } from '@media-router/shared-types';
import { patch } from '@/composables/usePatch';
import { refLabel, unlinkedByPage } from '@/utils/crossRefs';
import type { DerivedRefs } from '@/utils/crossRefTypes';

/** A cross-reference awaiting the delete confirm, with the wires that go with it now. */
export interface PendingXrefDelete {
    id: string;
    /** Its face: '#4 Program'. */
    label: string;
    /** Each of its wires: its connection id and 'from → to'. */
    wires: Array<{ id: string; text: string }>;
}

/**
 * Edits to the routing editor's cross-references (ADR-0030): rename, delete
 * (confirmed: its wires and tags go with it) and removing unlinked tags. The
 * manager creates them and keeps their tags (xrefReconcile.ts); a
 * cross-reference left with no tags goes there too. `endLabel` names a
 * port: '<module>/<port> (<page>)'.
 */
export function useXrefEdits(
    engineId: () => string,
    derived: ComputedRef<DerivedRefs>,
    endLabel: (moduleId: string, portId: string) => string,
) {
    /** Name the cross-reference of tag `key`; null clears it. Read-only tags have none. */
    function renameRef(key: string, name: string | null) {
        const id = derived.value.refs[key]?.group;
        if (!id) return;
        const path = `/editor/xrefs/${id}/name`;
        if (name) patch.editor(engineId(), [{ op: 'add', path, value: name }]);
        else if (derived.value.groups[id]?.name) patch.editor(engineId(), [{ op: 'remove', path }]);
    }

    const deleting = ref<string | null>(null);
    /** Read live: a wire added meanwhile is listed before it is deleted; gone meanwhile, it closes. */
    const pendingDelete = computed<PendingXrefDelete | null>({
        get: () => {
            const group = deleting.value ? derived.value.groups[deleting.value] : undefined;
            if (!group) return null;
            return {
                id: group.id,
                label: refLabel(group.name, group.n),
                wires: group.links.map((l) => ({
                    id: l.connectionId,
                    text: `${endLabel(l.sourceModuleId, l.sourcePortId)} → ${endLabel(l.sinkModuleId, l.sinkPortId)}`,
                })),
            };
        },
        set: (value) => (deleting.value = value?.id ?? null),
    });

    function deleteXref(id: string) {
        if (derived.value.groups[id]) deleting.value = id;
    }

    /** One write: its wires, its tags, then the cross-reference. */
    function confirmDelete() {
        const group = deleting.value ? derived.value.groups[deleting.value] : undefined;
        deleting.value = null;
        if (!group) return;
        const ops: PatchOp[] = [
            ...group.links.map((l) => ({
                op: 'remove' as const,
                path: `/connections/${l.connectionId}`,
            })),
            ...group.keys.map((key) => ({ op: 'remove' as const, path: `/editor/refs/${key}` })),
            { op: 'remove', path: `/editor/xrefs/${group.id}` },
        ];
        patch.editor(engineId(), ops);
    }

    /** Remove unlinked tags (a linked one would come straight back). */
    function removeTags(keys: string[]) {
        const ops: PatchOp[] = keys
            .filter((key) => derived.value.refs[key]?.unlinked)
            .map((key) => ({ op: 'remove', path: `/editor/refs/${key}` }));
        if (ops.length > 0) patch.editor(engineId(), ops);
    }

    const removeTag = (key: string) => removeTags([key]);

    /** Remove every unlinked tag on page `page`. */
    function removeUnlinked(page: string) {
        removeTags(
            Object.values(derived.value.refs)
                .filter((r) => r.page === page && r.unlinked)
                .map((r) => r.key),
        );
    }

    /** pageId → its unlinked tags: page tabs show the count. */
    const unlinkedCounts = computed(() => unlinkedByPage(derived.value));

    return {
        renameRef,
        pendingDelete,
        deleteXref,
        confirmDelete,
        removeTag,
        removeUnlinked,
        unlinkedCounts,
    };
}
