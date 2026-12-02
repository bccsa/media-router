<script lang="ts">
/**
 * A click waits this long before it opens the dropdown, so the two clicks of a
 * double-click open only the side panel. A slower double-click can still open
 * the dropdown first: the parent should close it when `settings` arrives.
 */
export const XREF_DBLCLICK_MS = 250;
</script>

<script setup lang="ts">
/**
 * A cross-reference tag on the routing canvas (ADR-0030): a rectangle with a
 * point on the right and softly rounded corners, outlined in the feed's stream
 * colour (grey when read-only) and filled like the canvas, so it marks the
 * line without shouting. It shows its cross-reference's number and name, as
 * every tag linked with it does, and glows in its colour while that
 * cross-reference is open. An unlinked tag (its wires deleted) is dashed and
 * dimmed until it is removed or linked again. A click lists the other places
 * of its cross-reference, a long press (or right-click) its settings and
 * delete, a double-click its panel. Its links' labels are drawn on its stub
 * edge, whose click is the wires' menu. Its handle is not connectable, so
 * wires never start from or snap onto it.
 */
import { computed, onMounted, onUnmounted, ref } from 'vue';
import { Handle, Position } from '@vue-flow/core';
import { XREF_HANDLE_ID, type XrefNodeData, type XrefNodeEmits } from '@/utils/crossRefTypes';
import { TAG_SIZE } from '@/utils/xrefCanvas';
import { tagOutline } from '@/utils/tagOutline';
import { useLongPress } from '@/composables/useLongPress';

const props = defineProps<{ id: string; data: XrefNodeData }>();
const emit = defineEmits<XrefNodeEmits>();

/** Width of the point and of the outline, px. */
const POINT = 10;
const STROKE = 1.5;
const HIGHLIGHT = 'drop-shadow(0 0 2px #fff) drop-shadow(0 0 6px var(--accent))';
/** An unlinked tag's opacity (a dimmed one, of another module, goes lower). */
const UNLINKED_OPACITY = 0.55;

const tag = computed(() => props.data.ref);
/** The jump glow wins over the open cross-reference's. */
const glow = computed(() => {
    if (props.data.highlighted) return HIGHLIGHT;
    return props.data.grouped ? `drop-shadow(0 0 4px ${tag.value.color})` : undefined;
});
const kindLabel = computed(() => (tag.value.kind === 'out' ? 'Output' : 'Input'));

// The outline follows the tag's width, which its text sets.
const root = ref<HTMLElement | null>(null);
const width = ref(TAG_SIZE.width);
const outline = computed(() => tagOutline(width.value, TAG_SIZE.height, POINT, STROKE));
let resize: ResizeObserver | undefined;
onMounted(() => {
    const el = root.value;
    if (!el) return;
    width.value = el.offsetWidth || width.value;
    if (typeof ResizeObserver === 'undefined') return;
    resize = new ResizeObserver(() => (width.value = el.offsetWidth || width.value));
    resize.observe(el);
});
onUnmounted(() => resize?.disconnect());

let pending: ReturnType<typeof setTimeout> | null = null;
function cancelPending() {
    if (pending) clearTimeout(pending);
    pending = null;
}
onUnmounted(cancelPending);

// A long press is touch's right-click (a mouse's reaches the canvas's node
// context menu); the click its release may fire opens nothing.
let pressed = false;
const longPress = useLongPress((e) => {
    const t = e.touches[0] ?? e.changedTouches[0];
    pressed = true;
    emit('menu', tag.value.key, t?.clientX ?? 0, t?.clientY ?? 0);
});

function onTouchStart(e: TouchEvent) {
    pressed = false;
    longPress.onTouchStart(e);
}

function onClick(e: MouseEvent) {
    cancelPending();
    if (pressed) {
        pressed = false;
        return;
    }
    // The second click of a double-click: dblclick follows and opens settings.
    if (e.detail > 1) return;
    const { clientX, clientY } = e;
    pending = setTimeout(() => {
        pending = null;
        emit('open', tag.value.key, clientX, clientY);
    }, XREF_DBLCLICK_MS);
}

function onDblClick() {
    cancelPending();
    emit('settings', tag.value.key);
}
</script>

<template>
    <div
        ref="root"
        class="relative cursor-pointer select-none transition-[opacity,filter] duration-200 ease-in-out"
        :class="{ 'animate-pulse': data.highlighted }"
        :style="{
            opacity: data.dimmed ? 0.15 : tag.unlinked ? UNLINKED_OPACITY : 1,
            filter: glow,
        }"
        role="button"
        :aria-label="`${kindLabel} reference ${tag.label} ${tag.hint}`"
        :data-kind="tag.kind"
        :data-grouped="data.grouped || undefined"
        :data-unlinked="tag.unlinked || undefined"
        @click="onClick"
        @dblclick="onDblClick"
        @touchstart.passive="onTouchStart"
        @touchend.passive="longPress.onTouchEnd"
        @touchmove.passive="longPress.onTouchMove"
    >
        <svg
            class="absolute inset-0 overflow-visible"
            :width="width"
            :height="TAG_SIZE.height"
            aria-hidden="true"
        >
            <path
                data-test="outline"
                :d="outline"
                stroke-linejoin="round"
                :stroke-dasharray="tag.unlinked ? '4 3' : undefined"
                :style="{ fill: 'var(--bg-secondary)', stroke: tag.color, strokeWidth: STROKE }"
            />
        </svg>

        <!-- One row, TAG_SIZE.height tall: tags beside neighbouring ports don't overlap. -->
        <div
            data-test="face"
            class="relative flex items-center gap-1 pl-2 leading-none whitespace-nowrap text-foreground"
            :style="{ height: `${TAG_SIZE.height}px`, paddingRight: `${POINT + 6}px` }"
        >
            <span data-test="label" class="text-[11px] font-semibold">{{ tag.label }}</span>
            <span v-if="tag.capacity === -1" data-test="unlimited" class="text-[9px] opacity-60"
                >&#8734;</span
            >
            <span data-test="hint" class="ml-0.5 text-[9px] text-subtle">{{ tag.hint }}</span>
        </div>

        <!-- Output tag: the wire arrives from the module output on the left.
             Input tag: it leaves from the point towards the module input. -->
        <Handle
            :id="XREF_HANDLE_ID"
            :type="tag.kind === 'out' ? 'target' : 'source'"
            :position="tag.kind === 'out' ? Position.Left : Position.Right"
            :connectable="false"
            class="!w-1.5 !h-1.5 !min-w-0 !min-h-0 !border-0 !bg-transparent"
        />
    </div>
</template>
