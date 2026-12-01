<script setup lang="ts">
/**
 * Side panel of a cross-reference (ADR-0030), opened from any of its tags:
 * its name, edited in the header as a module's is (empty shows the number
 * again); the tag it was opened from; its outputs and inputs, each a jump to
 * its tag; and its wires, each with its channel map, label and delete. Same
 * shell as ModuleSettingsPanel; props in, emits out. A read-only tag is in no
 * cross-reference: the panel says why and lists its own wires.
 */
import { computed, onMounted, onUnmounted, ref, watch } from 'vue';
// shared-types is CJS: a namespace import is the safe interop (see stores/engines.ts).
import * as shared from '@media-router/shared-types';
import MrButton from '@/components/common/MrButton.vue';
import XrefEndList from './XrefEndList.vue';
import { portLabelKey } from '@/utils/xrefMenuItems';
import { xrefRows } from '@/utils/xrefPanelRows';
import type {
    RefNode,
    XrefSettingsPanelEmits,
    XrefSettingsPanelProps,
} from '../../utils/crossRefTypes';

const { REF_NAME_MAX } = shared;

const props = defineProps<
    XrefSettingsPanelProps & {
        /** `portLabelKey(moduleId, portId)` → port label; the port id when missing. */
        portLabels?: Record<string, string>;
        /** Every tag, so a wire knows its feed's type. */
        refs?: Record<string, RefNode>;
    }
>();
const emit = defineEmits<XrefSettingsPanelEmits>();

function onKeydown(e: KeyboardEvent) {
    if (e.key === 'Escape') emit('close');
}
onMounted(() => document.addEventListener('keydown', onKeydown));
onUnmounted(() => document.removeEventListener('keydown', onKeydown));

const tag = computed(() => props.refNode);
const number = computed(() => {
    if (tag.value.n !== undefined) return `#${tag.value.n}`;
    return tag.value.readOnly ? 'None' : 'Assigning…';
});
const subtitle = computed(() => (tag.value.readOnly ? 'Read-only reference' : 'Cross-reference'));
const boundPort = computed(() => {
    const { moduleId, portId } = tag.value;
    const port = props.portLabels?.[portLabelKey(moduleId, portId)] ?? portId;
    return `${props.moduleNames[moduleId] ?? moduleId}/${port}`;
});
const rows = computed(() => xrefRows(tag.value, props.group, props.refs ?? {}, props));

// Committed on Enter or leaving the box, as a module's name is.
const editName = ref('');
watch(
    () => [tag.value.key, tag.value.name],
    () => (editName.value = tag.value.name ?? ''),
    { immediate: true },
);
function saveName() {
    const name = editName.value.trim();
    editName.value = name;
    if (name === (tag.value.name ?? '')) return;
    emit('rename', tag.value.key, name || null);
}
</script>

<template>
    <div
        class="fixed right-0 top-12 h-[calc(100vh-3rem)] w-80 z-30 flex flex-col shadow-xl bg-card border-l border-border"
    >
        <div class="flex items-start justify-between px-4 py-3 border-b border-border">
            <div class="flex-1 min-w-0 mr-2">
                <input
                    v-model="editName"
                    data-test="name"
                    aria-label="Name"
                    :maxlength="REF_NAME_MAX"
                    :placeholder="tag.n !== undefined ? `#${tag.n}` : tag.label"
                    :disabled="tag.readOnly"
                    class="text-sm font-semibold bg-transparent border-b outline-none w-full text-foreground border-border placeholder:text-muted disabled:border-transparent"
                    @keydown.enter="($event.target as HTMLInputElement).blur()"
                    @blur="saveName"
                />
                <div data-test="subtitle" class="text-[11px] mt-0.5 truncate text-muted">
                    {{ subtitle }}
                </div>
            </div>
            <button
                data-test="close"
                aria-label="Close"
                class="p-1 rounded-md text-muted"
                @click="emit('close')"
            >
                <svg class="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                    <path
                        stroke-linecap="round"
                        stroke-linejoin="round"
                        stroke-width="2"
                        d="M6 18L18 6M6 6l12 12"
                    />
                </svg>
            </button>
        </div>

        <div class="flex-1 overflow-y-auto px-4 py-3 space-y-4">
            <p v-if="tag.readOnly" data-test="read-only" class="text-xs text-muted">
                A PipeWire wire across pages has no name or number: move these modules together.
            </p>

            <dl class="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1.5 text-xs">
                <dt class="text-muted">Number</dt>
                <dd data-test="number" class="text-foreground">{{ number }}</dd>
                <dt class="text-muted">{{ tag.kind === 'out' ? 'Output at' : 'Input at' }}</dt>
                <dd>
                    <button
                        data-test="module"
                        class="text-left text-accent hover:underline break-words"
                        @click="emit('selectModule', tag.moduleId)"
                    >
                        {{ boundPort }}
                    </button>
                    <span class="text-muted"> · {{ pageNames[tag.page] ?? '' }}</span>
                </dd>
                <dt class="text-muted">Stream</dt>
                <dd class="text-foreground">{{ tag.streamType ?? 'Unknown' }}</dd>
            </dl>

            <XrefEndList
                data-test="outputs"
                title="Outputs"
                :ends="rows.outputs"
                :current-key="tag.key"
                @goto="(key) => emit('goto', key)"
            />
            <XrefEndList
                data-test="inputs"
                title="Inputs"
                :ends="rows.inputs"
                :current-key="tag.key"
                @goto="(key) => emit('goto', key)"
            />

            <section>
                <h4 class="mb-1.5 text-[10px] font-semibold uppercase tracking-wider text-muted">
                    Wires ({{ rows.wires.length }})
                </h4>
                <ul class="space-y-2">
                    <li
                        v-for="wire in rows.wires"
                        :key="wire.connectionId"
                        data-test="wire"
                        class="text-xs"
                    >
                        <div class="text-foreground break-words">
                            {{ wire.from }} → {{ wire.to }}
                        </div>
                        <div
                            v-if="wire.label"
                            data-test="wire-label"
                            class="text-muted break-words"
                        >
                            {{ wire.label }}
                        </div>
                        <div class="mt-1 flex flex-wrap gap-1">
                            <MrButton
                                v-if="wire.audio"
                                data-test="chmap"
                                size="sm"
                                variant="secondary"
                                @click="emit('channelMap', wire.connectionId)"
                                >Channel Map</MrButton
                            >
                            <MrButton
                                data-test="label"
                                size="sm"
                                variant="secondary"
                                @click="emit('editLabel', wire.connectionId)"
                                >Edit Label</MrButton
                            >
                            <MrButton
                                v-if="wire.canDelete"
                                data-test="unlink"
                                size="sm"
                                variant="danger"
                                :aria-label="`Delete connection ${wire.from} to ${wire.to}`"
                                @click="emit('unlink', wire.connectionId)"
                                >Delete…</MrButton
                            >
                        </div>
                    </li>
                </ul>
            </section>
        </div>
    </div>
</template>
