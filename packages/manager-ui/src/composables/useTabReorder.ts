import { ref } from 'vue';

/** Where a dragged tab would land: before or after the tab under the pointer. */
export interface DropAt {
    id: string;
    side: 'before' | 'after';
}

/**
 * Drag-and-drop reordering of a row of tabs (HTML5 drag events; touch keeps
 * the tab menu's Move left/right). The half of the tab under the pointer picks
 * the side, the strip's empty end means last; a drop calls `move(id, to)` with
 * the dragged tab's new place.
 */
export function useTabReorder(
    ids: () => readonly string[],
    move: (id: string, to: number) => void,
) {
    const dragId = ref<string | null>(null);
    const dropAt = ref<DropAt | null>(null);

    function onDragStart(id: string, e: DragEvent) {
        dragId.value = id;
        if (!e.dataTransfer) return;
        e.dataTransfer.effectAllowed = 'move';
        // Firefox starts a drag only with data set.
        e.dataTransfer.setData('text/plain', id);
    }

    function onDragOver(id: string, e: DragEvent) {
        if (!dragId.value) return;
        e.preventDefault();
        if (e.dataTransfer) e.dataTransfer.dropEffect = 'move';
        const box = (e.currentTarget as HTMLElement).getBoundingClientRect();
        const side = e.clientX < box.left + box.width / 2 ? 'before' : 'after';
        dropAt.value = { id, side };
    }

    /** Over the strip's empty end, past the last tab: lands last. */
    function onDragOverEnd(e: DragEvent) {
        const last = ids().at(-1);
        if (!dragId.value || !last) return;
        e.preventDefault();
        if (e.dataTransfer) e.dataTransfer.dropEffect = 'move';
        dropAt.value = { id: last, side: 'after' };
    }

    function onDrop(e: DragEvent) {
        e.preventDefault();
        const from = ids().indexOf(dragId.value ?? '');
        const over = ids().indexOf(dropAt.value?.id ?? '');
        if (from >= 0 && over >= 0) {
            const slot = dropAt.value!.side === 'before' ? over : over + 1;
            const to = slot > from ? slot - 1 : slot;
            if (to !== from) move(dragId.value!, to);
        }
        onDragEnd();
    }

    function onDragEnd() {
        dragId.value = null;
        dropAt.value = null;
    }

    return { dragId, dropAt, onDragStart, onDragOver, onDragOverEnd, onDrop, onDragEnd };
}
