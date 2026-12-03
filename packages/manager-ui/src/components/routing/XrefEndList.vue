<script setup lang="ts">
/**
 * One list of a cross-reference's panel (XrefSettingsPanel): its outputs or
 * its inputs, each a jump to its tag; the tag the panel was opened from is
 * marked, and so is an unlinked one.
 */
import type { XrefEnd } from '@/utils/xrefPanelRows';

defineProps<{ title: string; ends: XrefEnd[]; currentKey: string }>();
const emit = defineEmits<{ goto: [key: string] }>();
</script>

<template>
    <section>
        <h4 class="mb-1.5 text-[10px] font-semibold uppercase tracking-wider text-muted">
            {{ title }} ({{ ends.length }})
        </h4>
        <ul class="space-y-1">
            <li
                v-for="end in ends"
                :key="end.key"
                data-test="end"
                class="flex items-center gap-1.5"
            >
                <span
                    class="w-1.5 h-1.5 shrink-0 rounded-full"
                    :class="end.key === currentKey ? 'bg-accent' : 'bg-transparent'"
                    aria-hidden="true"
                />
                <button
                    data-test="goto"
                    class="min-w-0 text-left text-xs text-accent hover:underline break-words"
                    :aria-current="end.key === currentKey || undefined"
                    @click="emit('goto', end.key)"
                >
                    {{ end.label }}
                </button>
                <span
                    v-if="end.unlinked"
                    data-test="unlinked"
                    class="shrink-0 text-[10px] italic text-muted"
                    >unlinked</span
                >
                <span class="ml-auto shrink-0 text-[11px] text-muted">{{ end.pageName }}</span>
            </li>
        </ul>
    </section>
</template>
