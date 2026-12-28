<script setup lang="ts">
import { computed, ref, watch, onBeforeUnmount } from 'vue';
import {
    INGEST_OFFSET_KEY,
    PCR_HOLD_RETRY_KEY,
    PCR_HOLD_WINDOW_KEY,
    SMOOTHING_COOLDOWN_KEY,
} from '@media-router/shared-types';
import MrInput from '@/components/common/MrInput.vue';
import MrSelect from '@/components/common/MrSelect.vue';
import MrMultiSelect from '@/components/common/MrMultiSelect.vue';
import MrSlider from '@/components/common/MrSlider.vue';
import MrToggle from '@/components/common/MrToggle.vue';
import MrArrayField from '@/components/common/MrArrayField.vue';
import MrHelpTip from '@/components/common/MrHelpTip.vue';
import GraphField from '@/components/routing/widgets/GraphField.vue';
import PidTrimField from '@/components/routing/widgets/PidTrimField.vue';
import { fieldRule, type FormField } from '@/composables/useModuleSettingsForm';
import { isNumberType } from '@/utils/entryRules';
import { useSocketStore } from '@/stores/socket';
import { useEngineStore } from '@/stores/engines';

const socket = useSocketStore();
const engineStore = useEngineStore();

interface DeviceOption {
    value: string;
    label: string;
    group?: string;
}

const props = defineProps<{
    fields: FormField[];
    settings: Record<string, unknown>;
    /** Visibility predicate from `useModuleSettingsForm`. */
    isVisible: (field: FormField) => boolean;
    /** `x-disabledWhen` predicate from `useModuleSettingsForm`. */
    isDisabled: (field: FormField) => boolean;
    /** Effective enum resolver (handles x-enumBy). */
    getEnum: (field: FormField) => unknown[] | undefined;
    /** Effective max resolver (handles x-maxBy). */
    getMax: (field: FormField) => number | undefined;
    /** Device-list resolver — closure captures the deviceStore + engineId. */
    deviceOptions: (fieldKey: string, deviceType: string) => DeviceOption[];
    /** Engine + module ids — needed by upload-style widgets that scope by plugin/module. */
    engineId: string;
    moduleId: string;
}>();

const emit = defineEmits<{ update: [key: string, value: unknown] }>();

function onUpdate(key: string, value: unknown): void {
    emit('update', key, value);
}

/** Why the field cannot be edited now, while its `x-disabledWhen` holds (WI-P5-12). */
function disabledReason(field: FormField): string | undefined {
    return props.isDisabled(field) ? (field.disabledReason ?? '') : undefined;
}

/** Every control greys for a read-only field and for one whose `x-disabledWhen` holds. */
function isLocked(field: FormField): boolean {
    return !!field.readOnly || props.isDisabled(field);
}

// Every typed box writes once, at Enter or on leaving it, after its field's rules (B-104): a live
// write of the Ingest Offset is a gap or a drop on the stream (§5.5). The ingest timing fields
// below show their unit beside the box; other number fields keep the bare box.
const UNIT_BESIDE_KEYS: readonly string[] = [
    INGEST_OFFSET_KEY,
    SMOOTHING_COOLDOWN_KEY,
    PCR_HOLD_WINDOW_KEY,
    PCR_HOLD_RETRY_KEY,
];

/**
 * Plugin id for the current module. Needed so the upload widget can scope
 * the generic `plugin:upload` RPC by plugin (each plugin gets its own
 * storage subdir on the manager host).
 */
function modulePluginId(): string {
    return engineStore.getEngine(props.engineId)?.modules[props.moduleId]?.pluginId ?? '';
}

/**
 * Options for an `x-optionsFrom` multi-select — read from the module's pushed
 * `fieldOptions` (e.g. audio / subtitle languages a plugin detected from a
 * stream). Empty until the engine has probed the source.
 */
function optionsFromState(key: string): Array<{ value: string; label: string }> {
    return (
        engineStore.getEngine(props.engineId)?.modules[props.moduleId]?.fieldOptions?.[key] ?? []
    );
}

/**
 * Cached preview URLs keyed by the stored file path. We use
 * `URL.createObjectURL(Blob)` rather than base64 `data:` URLs so the bytes
 * stay as a single Blob and we don't pay for a 1.33× base64 copy + a 10-MB
 * binary string built char-by-char on the main thread. The returned URL
 * is opaque (`blob:…`) and accepted directly by `<img src>`.
 *
 * Lifecycle: every URL we put in the cache is registered for revocation
 * on unmount (and individually revoked if a path's bytes change between
 * uploads). Without `URL.revokeObjectURL` the Blob stays pinned in memory
 * for the lifetime of the document.
 */
const uploadPreviewCache = ref<Record<string, string>>({});

function setPreviewUrl(absolutePath: string, url: string): void {
    const prior = uploadPreviewCache.value[absolutePath];
    if (prior && prior !== url) URL.revokeObjectURL(prior);
    uploadPreviewCache.value = { ...uploadPreviewCache.value, [absolutePath]: url };
}

function uploadPreviewUrl(absolutePath: unknown): string {
    if (typeof absolutePath !== 'string' || !absolutePath) return '';
    return uploadPreviewCache.value[absolutePath] ?? '';
}

/**
 * `accept=` value for the file picker, derived from the plugin's manifest
 * policy. The HTML spec calls for case-insensitive extension matching, but
 * Safari (and some Chromium builds) don't honour that for casing variants
 * like `.JPG` / `.HEIC` — so we also emit the `image/*` MIME wildcard. The
 * server still enforces the strict lowercased-extension allowlist before
 * accepting the bytes.
 */
/**
 * Extensions that warrant adding the `image/*` MIME wildcard to `accept=`.
 * Kept tight to what plugin manifests actually declare today — Safari and
 * a few Chromium builds don't case-insensitive-match `.PNG` against
 * `.png`, and the MIME wildcard sidesteps that. The server still enforces
 * the strict lowercased-extension allowlist before accepting the bytes.
 */
const IMAGE_FILE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif', '.bmp']);

/**
 * `accept=` value for the file picker. Reactive on the module/plugin so
 * it recomputes only when the upload policy actually changes, not on
 * every unrelated render.
 */
const uploadAccept = computed(() => {
    const policy = engineStore.getEngine(props.engineId)?.modules[props.moduleId]?.uploads;
    if (!policy?.extensions?.length) return '';
    const lower = policy.extensions.map((e) => e.toLowerCase());
    const tokens = new Set<string>(lower);
    if (lower.some((e) => IMAGE_FILE_EXTS.has(e))) tokens.add('image/*');
    return [...tokens].join(',');
});

onBeforeUnmount(() => {
    for (const url of Object.values(uploadPreviewCache.value)) URL.revokeObjectURL(url);
});

async function loadPreview(absolutePath: string): Promise<void> {
    if (!absolutePath || uploadPreviewCache.value[absolutePath]) return;
    const idx = absolutePath.lastIndexOf('/');
    if (idx < 0) return;
    const filename = absolutePath.slice(idx + 1);
    const pluginId = modulePluginId();
    if (!pluginId) return;
    try {
        const res = await socket.call<{ bytes: ArrayBuffer | Uint8Array; contentType: string }>(
            `/plugins/${pluginId}`,
            'readUpload',
            { filename },
        );
        if (!res?.bytes) return;
        // Server returns Node Buffer; in the browser socket.io delivers it
        // as ArrayBuffer. Both wrap into a Blob without copying the bytes.
        // (Cast through `unknown` because the TS lib's `BlobPart` excludes
        // `Uint8Array<SharedArrayBufferLike>` even though both fit at runtime.)
        const blob = new Blob([res.bytes as unknown as BlobPart], { type: res.contentType });
        setPreviewUrl(absolutePath, URL.createObjectURL(blob));
    } catch (err) {
        // eslint-disable-next-line no-console
        console.warn('[plugin upload-get] failed', err);
    }
}

/**
 * Watcher source. Collapsing the relevant settings into a single string
 * key (rather than returning a fresh array every tick) means Vue's
 * `Object.is` compare actually short-circuits on no-op changes — the
 * previous version re-fired on every reactive ripple even though
 * `loadPreview` deduped via the cache.
 */
watch(
    () =>
        props.fields
            .filter((f) => f.widget === 'imageUpload')
            .map((f) => String(props.settings[f.key] ?? ''))
            .join('\0'),
    () => {
        for (const f of props.fields) {
            if (f.widget !== 'imageUpload') continue;
            const v = props.settings[f.key];
            if (typeof v === 'string' && v) loadPreview(v);
        }
    },
    { immediate: true },
);

async function onUploadImage(field: FormField, event: Event): Promise<void> {
    const input = event.target as HTMLInputElement;
    const file = input.files?.[0];
    if (!file) return;
    const pluginId = modulePluginId();
    if (!pluginId) {
        // eslint-disable-next-line no-console
        console.error('[plugin upload] no pluginId for module', props.moduleId);
        input.value = '';
        return;
    }
    const shown = () => `${props.engineId}/${props.moduleId}`;
    const madeOn = shown();
    try {
        // Socket.IO encodes Uint8Array as a binary frame on the wire — no
        // base64 round-trip, same channel as every other tree call.
        const bytes = new Uint8Array(await file.arrayBuffer());
        // Generous timeout for uploads — even a multi-megabyte image over
        // a slow link can push past the default 10 s RPC cap, and a
        // timeout here would leave the UI showing "disconnected" while
        // the server is still happily receiving bytes.
        const result = await socket.call<{ path: string; filename: string }>(
            `/plugins/${pluginId}`,
            'upload',
            { moduleId: props.moduleId, filename: file.name, bytes },
            { timeoutMs: 5 * 60 * 1000 },
        );
        if (result?.path) {
            // Prime the preview from the bytes already in memory — same
            // Blob trick as `loadPreview`, no second call and no base64 copy.
            const blob = new Blob([bytes as unknown as BlobPart], {
                type: file.type || 'application/octet-stream',
            });
            setPreviewUrl(result.path, URL.createObjectURL(blob));
            // The panel moved on meanwhile: this was the old module's unsaved change, dropped with
            // its others (B-105), and never the new one's (B-106).
            if (shown() === madeOn) emit('update', field.key, result.path);
        }
    } catch (err) {
        // eslint-disable-next-line no-console
        console.error('[plugin upload] failed', err);
    } finally {
        // Reset so the same file can be re-selected if needed.
        input.value = '';
    }
}

function clearUpload(field: FormField): void {
    emit('update', field.key, '');
}
</script>

<template>
    <div v-if="fields.length === 0" class="text-sm py-4 text-center text-muted">
        No configurable settings.
    </div>
    <!-- Keyed by module too: the panel reuses this form for the next module, and a draft belongs to one. -->
    <div
        v-for="field in fields"
        :key="`${engineId}/${moduleId}/${field.key}`"
        v-show="isVisible(field)"
        class="space-y-1.5"
    >
        <label class="flex items-center gap-1.5 text-xs font-medium text-subtle">
            {{ field.label }}
            <MrHelpTip
                v-if="field.liveUpdatable"
                text="Live update — changes apply instantly without restarting the module"
                width="w-40"
            >
                <span class="text-amber-500 text-[10px]">&#9889;</span>
            </MrHelpTip>
            <MrHelpTip v-if="field.description" :text="field.description" />
        </label>
        <!-- The trim widget shows its reason inside its own box. -->
        <p
            v-if="disabledReason(field) && field.widget !== 'pidTrim'"
            class="text-[10px] text-subtle"
            data-test="disabled-reason"
        >
            {{ disabledReason(field) }}
        </p>
        <!-- Display-only widget: holds no value, renders data the plugin
             publishes. `useModuleSettingsForm` keeps it out of saved settings. -->
        <GraphField
            v-if="field.widget === 'graph'"
            :field="field"
            :engine-id="engineId"
            :module-id="moduleId"
        />
        <!-- Per-PID trims: an object value, so ahead of the array-valued x-optionsFrom
             multi-select that would otherwise claim it. -->
        <PidTrimField
            v-else-if="field.widget === 'pidTrim'"
            :field="field"
            :model-value="settings[field.key]"
            :options="field.optionsFrom ? optionsFromState(field.optionsFrom) : []"
            :offset-ms="settings[INGEST_OFFSET_KEY] as number | undefined"
            :disabled-reason="disabledReason(field)"
            @update:model-value="onUpdate(field.key, $event)"
        />
        <!-- Read-only field (auto-detected values) -->
        <div
            v-else-if="field.readOnly"
            class="w-full px-2 py-1.5 text-sm rounded-md opacity-60 bg-surface-alt border border-border-alt text-muted"
        >
            {{ settings[field.key] ?? '—' }}
        </div>
        <template v-else>
            <!-- Device picker (for x-deviceType fields) -->
            <MrSelect
                v-if="field.deviceType"
                :model-value="(settings[field.key] as string) ?? ''"
                :options="deviceOptions(field.key, field.deviceType)"
                :disabled="isLocked(field)"
                @update:model-value="onUpdate(field.key, $event)"
            />
            <!-- Enum select (supports field-dependent options via x-enumBy) -->
            <MrSelect
                v-else-if="getEnum(field)"
                :model-value="settings[field.key] as string | number"
                :options="
                    getEnum(field)!.map((opt) => ({
                        value: (field.type === 'number' ? Number(opt) : String(opt)) as
                            | string
                            | number,
                        label: field.enumLabels?.[String(opt)] ?? String(opt),
                    }))
                "
                :disabled="isLocked(field)"
                @update:model-value="onUpdate(field.key, $event)"
            />
            <!-- Discovery-driven multi-select (for x-optionsFrom fields, e.g. detected languages) -->
            <!-- `.filter(...)` is self-healing: a stored array from an older
                 schema rev can hold objects (e.g. `[{}, {}]` left over when
                 this field rendered as a generic MrArrayField). Stripping them
                 here means the next toggle persists a clean primitive-only
                 array, so the "[object Object]" placeholder never sticks. -->
            <MrMultiSelect
                v-else-if="field.optionsFrom"
                :model-value="
                    ((settings[field.key] as unknown[]) ?? []).filter(
                        (v): v is string | number => typeof v === 'string' || typeof v === 'number',
                    )
                "
                :options="optionsFromState(field.optionsFrom)"
                :disabled="isLocked(field)"
                @update:model-value="onUpdate(field.key, $event)"
            />
            <!-- Array field -->
            <MrArrayField
                v-else-if="field.type === 'array' && field.items"
                :model-value="(settings[field.key] as unknown[]) ?? field.defaultValue ?? []"
                :schema="field.items"
                :global-config="settings"
                :global-keys="fields.map((f) => f.key)"
                :disabled="isLocked(field)"
                @update:model-value="onUpdate(field.key, $event)"
            />
            <!-- Boolean toggle -->
            <MrToggle
                v-else-if="field.type === 'boolean'"
                :model-value="!!settings[field.key]"
                :disabled="isLocked(field)"
                @update:model-value="onUpdate(field.key, $event)"
            />
            <!-- Slider for volume/gain controls -->
            <MrSlider
                v-else-if="field.widget === 'slider'"
                :model-value="Number(settings[field.key] ?? field.defaultValue ?? 0)"
                :min="field.minimum"
                :max="getMax(field)"
                :step="field.step"
                :editable="true"
                :unit="field.unit ?? '%'"
                :disabled="isLocked(field)"
                @update:model-value="onUpdate(field.key, $event)"
            />
            <!-- Image upload widget (file picker + preview + clear) -->
            <div v-else-if="field.widget === 'imageUpload'" class="space-y-2">
                <div
                    v-if="settings[field.key]"
                    class="relative rounded-md border border-border-alt bg-surface-alt overflow-hidden"
                >
                    <!-- Render the img only after `loadPreview()` populates
                         the cache. Earlier we rendered with an empty src
                         and a hide-on-error handler — the empty src fired
                         the error before the async fetch resolved, leaving
                         the img permanently invisible. -->
                    <img
                        v-if="uploadPreviewUrl(settings[field.key])"
                        :src="uploadPreviewUrl(settings[field.key])"
                        :alt="String(settings[field.key])"
                        class="block w-full max-h-40 object-contain"
                    />
                    <div
                        v-else
                        class="flex items-center justify-center h-20 text-[10px] text-muted"
                    >
                        Loading preview…
                    </div>
                    <div
                        class="px-2 py-1 flex items-center justify-between border-t border-border-alt"
                    >
                        <span
                            class="text-[10px] truncate text-muted"
                            :title="String(settings[field.key])"
                        >
                            {{ String(settings[field.key]).split('/').pop() }}
                        </span>
                        <button
                            type="button"
                            class="text-[10px] text-error hover:underline disabled:opacity-50 disabled:cursor-not-allowed"
                            :disabled="isLocked(field)"
                            @click="clearUpload(field)"
                        >
                            Remove
                        </button>
                    </div>
                </div>
                <label
                    class="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs rounded-md border border-border bg-surface-alt text-foreground"
                    :class="
                        isLocked(field)
                            ? 'opacity-50 cursor-not-allowed'
                            : 'cursor-pointer hover:opacity-80'
                    "
                >
                    <svg
                        width="14"
                        height="14"
                        viewBox="0 0 24 24"
                        fill="none"
                        stroke="currentColor"
                        stroke-width="2"
                        stroke-linecap="round"
                        stroke-linejoin="round"
                    >
                        <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
                        <polyline points="17 8 12 3 7 8" />
                        <line x1="12" y1="3" x2="12" y2="15" />
                    </svg>
                    {{ settings[field.key] ? 'Replace image' : 'Upload image' }}
                    <input
                        type="file"
                        :accept="uploadAccept"
                        class="hidden"
                        :disabled="isLocked(field)"
                        @change="onUploadImage(field, $event)"
                    />
                </label>
            </div>
            <!-- Number box (number or integer) -->
            <MrInput
                v-else-if="isNumberType(field.type)"
                type="number"
                :model-value="settings[field.key] as number"
                :rule="fieldRule(field, getMax(field))"
                :unit="UNIT_BESIDE_KEYS.includes(field.key) ? field.unit : undefined"
                :disabled="isLocked(field)"
                @update:model-value="onUpdate(field.key, $event)"
            />
            <!-- Text input (default) -->
            <MrInput
                v-else
                type="text"
                :model-value="settings[field.key] as string"
                :rule="fieldRule(field, getMax(field))"
                :disabled="isLocked(field)"
                @update:model-value="onUpdate(field.key, $event)"
            />
        </template>
    </div>
</template>
