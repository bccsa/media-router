import { nextTick, onMounted, onUnmounted, ref, watch, type WatchSource } from 'vue';
import { useNodeId, useVueFlow } from '@vue-flow/core';

/** ModuleNode's port rows: h-5 row (20px) + space-y-1 gap (4px). */
export const ROW_STEP = 24;
/** Port-row container py-1 (4px) + half a row (10px). */
const ROW_CENTER = 14;

/**
 * Where a module card's connection dots sit (ModuleNode). The dots are
 * absolutely positioned, so their vertical offset must track the port-label
 * rows, which shift down when a stats badge or a face widget is shown above
 * them. The port-row container's layout offset is measured (offsetTop ignores
 * the canvas zoom) whenever the card body reflows or `changes` fire; the
 * fallback (30) keeps the first paint on the old 44 px baseline.
 *
 * Vue Flow measures the dots when the card resizes, which can come before the
 * card moves them to their rows (they move a render later), and moving a dot
 * resizes nothing: so once the dots have moved, or `handles` (the dots drawn)
 * change, the node is measured again. Otherwise wires and tags keep pointing
 * at the old spot.
 */
export function useHandleRows(changes: WatchSource[], handles: () => string) {
    const portsEl = ref<HTMLElement | null>(null);
    const portsOffsetTop = ref(30);
    const handleTop = (i: number): string =>
        `${portsOffsetTop.value + ROW_CENTER + i * ROW_STEP}px`;

    function measure(): void {
        if (portsEl.value) portsOffsetTop.value = portsEl.value.offsetTop;
    }

    let resizeObs: ResizeObserver | null = null;
    onMounted(() => {
        measure();
        const parent = portsEl.value?.offsetParent;
        if (parent && typeof ResizeObserver !== 'undefined') {
            resizeObs = new ResizeObserver(() => measure());
            resizeObs.observe(parent);
        }
    });
    onUnmounted(() => resizeObs?.disconnect());
    // Badges and face widgets arrive with runtime state pushes.
    watch(changes, () => nextTick(measure), { deep: true });

    const nodeId = useNodeId();
    const { updateNodeInternals } = useVueFlow();
    watch(
        [portsOffsetTop, handles],
        () => {
            if (nodeId) updateNodeInternals([nodeId]);
        },
        { flush: 'post' },
    );

    return { portsEl, handleTop };
}
