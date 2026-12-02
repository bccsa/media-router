<script setup lang="ts">
/**
 * Side panel of a cross-reference (ADR-0030), opened from any of its tags:
 * its name, edited in the header as a module's is (empty shows the number
 * again); the tag shown; its outputs and inputs, each a pick (the panel jumps
 * to that tag and shows it), unlinked ones marked; its wires, to read (their
 * actions are the wires' own); "Remove tag" on an unlinked tag and "Delete
 * cross-reference…". Same shell as ModuleSettingsPanel; props in, emits out.
 * A read-only tag is in no cross-reference: the panel says why and lists its
 * own wires.
 */
import { computed, onMounted, onUnmounted, ref, watch } from 'vue';
// shared-types is CJS: a namespace import is the safe interop (see stores/engines.ts).
import * as shared from '@media-router/shared-types';
import MrButton from '@/components/common/MrButton.vue';
import { isModalOpen } from '@/components/common/MrModal.vue';
import XrefEndList from './XrefEndList.vue';
import XrefWireList from './XrefWireList.vue';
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
        /** A dropdown, picker or editor is on top: Escape is theirs (a modal's too). */
        busy?: boolean;
    }
>();
const emit = defineEmits<XrefSettingsPanelEmits>();

function onKeydown(e: KeyboardEvent) {
    if (e.key === 'Escape' && !props.busy && !isModalOpen()) emit('close');
}
onMounted(() => document.addEventListener('keydown', onKeydown));
onUnmounted(() => document.removeEventListener('keydown', onKeydown));

const tag = computed(() => props.refNode);
const number = computed(() => {
    if (tag.value.n !== undefined) return `#${tag.value.n}`;
    return tag.value.readOnly ? 'None' : 'Assigning…';
});
const subtitle = computed(() => {
    if (tag.value.readOnly) return 'Read-only reference';
    return tag.value.unlinked ? 'Cross-reference · this tag is unlinked' : 'Cross-reference';
});
const boundPort = computed(() => {
    const { moduleId, portId } = tag.value;
    const port = props.portLabels?.[portLabelKey(moduleId, portId)] ?? portId;
    return `${props.moduleNames[moduleId] ?? moduleId}/${port}`;
});
const rows = computed(() => xrefRows(tag.value, props.group, props.refs ?? {}, props));

// Committed on Enter or leaving the box, as a module's name is. Only a new
// tag or name resets it: other changes re-derive the tag while one types.
const editName = ref('');
watch([() => tag.value.key, () => tag.value.name], () => (editName.value = tag.value.name ?? ''), {
    immediate: true,
});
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
                    :disabled="tag.readOnly || !tag.group"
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

            <XrefWireList :wires="rows.wires" />
        </div>

        <div
            v-if="tag.unlinked || group"
            class="flex flex-wrap justify-end gap-2 px-4 py-3 border-t border-border"
        >
            <MrButton
                v-if="tag.unlinked"
                data-test="remove-tag"
                size="sm"
                variant="secondary"
                @click="emit('removeTag', tag.key)"
                >Remove tag</MrButton
            >
            <MrButton
                v-if="group"
                data-test="delete-xref"
                size="sm"
                variant="danger"
                @click="emit('deleteXref', group.id)"
                >Delete cross-reference…</MrButton
            >
        </div>
    </div>
</template>
