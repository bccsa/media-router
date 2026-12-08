<script setup lang="ts">
import { computed, ref } from 'vue';
import * as wire from '@media-router/shared-types/browser';
import MrButton from './MrButton.vue';
import MrArrayItemField, { type ItemField } from './MrArrayItemField.vue';
import MrHelpTip from './MrHelpTip.vue';
import { matchShowWhen, withAutoBy } from '@/utils/showWhen';
import { fieldLabel } from '@/utils/fieldLabel';
import { fillAutoAssigned, nextFreeValue, type AutoAssign } from '@/utils/uniqueItemValues';
import { useUniqueItemDrafts } from '@/composables/useUniqueItemDrafts';

// shared-types is CJS: named imports break under Vite's interop (see stores/engines.ts).
const { settingMaximum } = wire;

interface ItemSchema {
    type?: string;
    properties?: Record<string, unknown>;
}

const props = defineProps<{
    modelValue: unknown[];
    schema: ItemSchema;
    label?: string;
    description?: string;
    disabled?: boolean;
    /** Top-level schema keys of the module — an x-advanced item field only gets
     *  inherit semantics when a SAME-NAMED module-global exists (video-transcoder
     *  overrides). Without one (e.g. audio-transcoder opus knobs) the field is
     *  just visually tucked into Advanced and carries its own default. */
    globalKeys?: string[];
    /** The module's full config, used to resolve item-relative `x-showWhen` when
     *  the controlling field is inherited (item value absent → fall back here). */
    globalConfig?: Record<string, unknown>;
}>();

const emit = defineEmits<{
    'update:modelValue': [value: unknown[]];
}>();

// Fill missing fields with defaults from schema for existing items. Advanced
// (override) fields are deliberately NOT filled — an absent key means "inherit
// the module-global setting", which is the whole point of a per-item override.
// Unassigned `x-autoAssign` fields show the value the engine would seed.
const items = computed<Record<string, unknown>[]>(() => {
    const raw = (props.modelValue ?? []) as Record<string, unknown>[];
    if (!props.schema?.properties) return raw;
    const patchedItems = raw.map((item) => {
        const patched = { ...(item as Record<string, unknown>) };
        for (const [key, rawProp] of Object.entries(props.schema.properties!)) {
            const prop = rawProp as Record<string, unknown>;
            // Inheritable overrides stay absent (= inherit the global); advanced
            // fields WITHOUT a global are ordinary fields and get their default.
            if (isInheritable(key, !!prop['x-advanced'])) continue;
            if (patched[key] === undefined && prop.default !== undefined) {
                patched[key] = prop.default;
            }
        }
        return patched;
    });
    const auto = fields.value.flatMap((f) => (f.autoAssign ? [{ ...f, autoAssign: f.autoAssign }] : []));
    return fillAutoAssigned(patchedItems, auto);
});

interface Field extends ItemField {
    default: unknown;
    showWhen?: string;
    /** `x-requires`, in `x-showWhen`'s form: must match too (new UIs only). */
    requires?: string;
    maxFrom?: string;
    maxBy?: { field: string; map: Record<string, number> };
    /** `x-unique`: no two items may hold the same value. */
    unique?: boolean;
    /** `x-reserved`: values no item may take. */
    reserved?: number[];
    /** `x-autoAssign`: "+ Add" seeds the next free `start + k·step`. */
    autoAssign?: AutoAssign;
}

/** Inherit semantics only exist when the module declares a same-named global. */
function isInheritable(key: string, advanced: boolean): boolean {
    return advanced && (props.globalKeys ?? []).includes(key);
}

const fields = computed<Field[]>(() => {
    if (!props.schema?.properties) return [];
    return Object.entries(props.schema.properties).map(([key, rawProp]) => {
        const prop = rawProp as Record<string, unknown>;
        return {
            key,
            type: (prop.type as string) ?? 'string',
            default: prop.default,
            label: fieldLabel(key, prop),
            description: (prop.description as string) ?? '',
            enumValues: prop.enum as unknown[] | undefined,
            enumLabels: prop['x-enumLabels'] as Record<string, string> | undefined,
            minimum: prop.minimum as number | undefined,
            maximum: prop.maximum as number | undefined,
            maxFrom: prop['x-maxFrom'] as string | undefined,
            maxBy: prop['x-maxBy'] as Field['maxBy'],
            advanced: !!prop['x-advanced'],
            inheritable: isInheritable(key, !!prop['x-advanced']),
            showWhen: prop['x-showWhen'] as string | undefined,
            requires: prop['x-requires'] as string | undefined,
            unique: !!prop['x-unique'],
            reserved: prop['x-reserved'] as number[] | undefined,
            autoAssign: prop['x-autoAssign'] as AutoAssign | undefined,
        };
    });
});

const primaryFields = computed(() => fields.value.filter((f) => !f.advanced));
const advancedFields = computed(() => fields.value.filter((f) => f.advanced));
const hasAdvanced = computed(() => advancedFields.value.length > 0);

/** Which item indices have their Advanced section expanded. */
const expanded = ref<Record<number, boolean>>({});
function toggleAdvanced(idx: number) {
    expanded.value = { ...expanded.value, [idx]: !expanded.value[idx] };
}

/**
 * `x-showWhen` and `x-requires` evaluated against the ITEM's own value, falling
 * back to the module-global config when the controlling field is inherited on
 * this item (e.g. show `h264Profile` only when this rendition's codec — its own
 * override or the inherited global — is h264). An `auto` value reads as what
 * `x-autoBy` resolves it to for the item's effective controlling value.
 */
function isVisible(field: Field, item: Record<string, unknown>): boolean {
    const resolve = withAutoBy((key) => itemValue(item, key), props.schema.properties);
    return matchShowWhen(field.showWhen, resolve) && matchShowWhen(field.requires, resolve);
}

/** An item's value for `key`, falling back to the module-global when inherited. */
function itemValue(item: Record<string, unknown>, key: string): unknown {
    const own = item[key];
    return own !== undefined && own !== '' ? own : props.globalConfig?.[key];
}

/** An item's own values over the module-global ones it inherits, as `itemValue` reads them. */
function itemSettings(item: Record<string, unknown>): Record<string, unknown> {
    const own = Object.entries(item).filter(([, v]) => v !== undefined && v !== '');
    return { ...props.globalConfig, ...Object.fromEntries(own) };
}

/** Effective `maximum` for this item: the manager's rule (`settingMaximum`) on its settings. */
function itemMax(field: Field, item: Record<string, unknown>): number | undefined {
    const prop = (props.schema.properties?.[field.key] ?? {}) as Record<string, unknown>;
    return settingMaximum(prop, itemSettings(item));
}

function fieldForItem(field: Field, item: Record<string, unknown>): Field {
    const maximum = itemMax(field, item);
    return maximum === field.maximum ? field : { ...field, maximum };
}

function addItem() {
    const newItem: Record<string, unknown> = {};
    // Seed primary + non-inheritable advanced fields; inheritable overrides stay
    // absent so a new item inherits every global by default.
    for (const f of fields.value) {
        if (f.inheritable) continue;
        if (f.advanced && f.default === undefined) continue;
        if (f.autoAssign) {
            const taken = items.value.map((it) => it[f.key]);
            const v = nextFreeValue(taken, f.autoAssign, f.reserved, f.maximum);
            if (v !== undefined) newItem[f.key] = v;
            continue;
        }
        newItem[f.key] = f.default ?? (f.type === 'number' ? 0 : '');
    }
    emit('update:modelValue', [...items.value, newItem]);
}

const drafts = useUniqueItemDrafts(items, () => props.modelValue, updateField);

function removeItem(index: number) {
    const updated = [...items.value];
    updated.splice(index, 1);
    emit('update:modelValue', updated);
}

function updateField(index: number, key: string, value: unknown) {
    const updated = items.value.map((item, i) => {
        if (i !== index) return item;
        const next = { ...(item as Record<string, unknown>), [key]: value };
        // A controller change (codec) can lower another field's x-maxFrom or x-maxBy
        // cap; pull that field down so the saved item never exceeds what it shows.
        for (const f of fields.value) {
            const controlled = f.maxFrom === key || f.maxBy?.field === key;
            if (!controlled || typeof next[f.key] !== 'number') continue;
            const max = itemMax(f, next);
            if (max !== undefined && (next[f.key] as number) > max) next[f.key] = max;
        }
        return next;
    });
    emit('update:modelValue', updated);
}

/** Reset an override to inherit by dropping the key from the item. */
function clearField(index: number, key: string) {
    const updated = items.value.map((item, i) => {
        if (i !== index) return item;
        const copy = { ...(item as Record<string, unknown>) };
        delete copy[key];
        return copy;
    });
    emit('update:modelValue', updated);
}
</script>

<template>
    <div class="space-y-2">
        <div class="flex items-center justify-between">
            <div class="flex items-center gap-1.5">
                <span v-if="label" class="text-xs font-medium text-foreground">{{ label }}</span>
                <MrHelpTip v-if="description" :text="description" />
            </div>
            <MrButton size="sm" variant="secondary" :disabled="disabled" @click="addItem"
                >+ Add</MrButton
            >
        </div>

        <div
            v-for="(item, idx) in items"
            :key="idx"
            class="rounded-md p-2 space-y-1.5 bg-surface-alt border border-border-alt"
        >
            <div class="flex items-center justify-between mb-1">
                <span class="text-[10px] font-medium text-muted"> Item {{ idx + 1 }} </span>
                <button
                    @click="removeItem(idx)"
                    :disabled="disabled"
                    class="text-[10px] px-1 rounded hover:bg-red-500/20 transition-colors text-red-400"
                >
                    Remove
                </button>
            </div>

            <template v-for="field in primaryFields" :key="field.key">
                <MrArrayItemField
                    v-if="isVisible(field, item as Record<string, unknown>)"
                    :field="fieldForItem(field, item as Record<string, unknown>)"
                    :value="drafts.fieldValue(idx, field.key)"
                    :error="drafts.fieldError(idx, field.key)"
                    :disabled="disabled"
                    @update="drafts.update(idx, field, $event)"
                    @clear="clearField(idx, field.key)"
                />
            </template>

            <template v-if="hasAdvanced">
                <button
                    type="button"
                    class="flex items-center gap-1 text-[10px] text-muted hover:text-foreground transition-colors pt-0.5"
                    @click="toggleAdvanced(idx)"
                >
                    <span>{{ expanded[idx] ? '▾' : '▸' }}</span>
                    <span>Advanced (per-encode overrides)</span>
                </button>
                <div
                    v-if="expanded[idx]"
                    class="space-y-1.5 pl-2 border-l border-border-alt"
                >
                    <template v-for="field in advancedFields" :key="field.key">
                        <MrArrayItemField
                            v-if="isVisible(field, item as Record<string, unknown>)"
                            :field="fieldForItem(field, item as Record<string, unknown>)"
                            :value="drafts.fieldValue(idx, field.key)"
                            :error="drafts.fieldError(idx, field.key)"
                            :disabled="disabled"
                            @update="drafts.update(idx, field, $event)"
                            @clear="clearField(idx, field.key)"
                        />
                    </template>
                </div>
            </template>
        </div>

        <div
            v-if="items.length === 0"
            class="text-center py-3 text-[11px] rounded-md text-muted border border-dashed border-border-alt"
        >
            No items. Click "+ Add" to create one.
        </div>
    </div>
</template>
