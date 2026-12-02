<script setup lang="ts">
/**
 * The wires of a cross-reference's panel (XrefSettingsPanel), for reading:
 * which output feeds which input, and each wire's label. Their channel maps,
 * labels and deletes are the wires' own (a click on a tag's stub).
 */
import type { XrefWire } from '@/utils/xrefPanelRows';

defineProps<{ wires: XrefWire[] }>();
</script>

<template>
    <section>
        <h4 class="mb-1.5 text-[10px] font-semibold uppercase tracking-wider text-muted">
            Wires ({{ wires.length }})
        </h4>
        <ul class="space-y-1.5">
            <li v-for="wire in wires" :key="wire.connectionId" data-test="wire" class="text-xs">
                <div class="text-foreground break-words">{{ wire.from }} → {{ wire.to }}</div>
                <div v-if="wire.label" data-test="wire-label" class="text-muted break-words">
                    {{ wire.label }}
                </div>
            </li>
        </ul>
    </section>
</template>
