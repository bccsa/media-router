<script setup lang="ts">
/**
 * The cross-reference tags' overlays (ADR-0030): the tag dropdown, the
 * cross-reference's side panel, the link picker, and the confirms to delete
 * a connection or a whole cross-reference. Mounted by RoutingOverlays, which
 * counts them in `isBlocked` (`xref.isOpen`).
 */
import type { UnwrapNestedRefs } from 'vue';
import MrContextMenu from '@/components/common/MrContextMenu.vue';
import MrButton from '@/components/common/MrButton.vue';
import MrModal from '@/components/common/MrModal.vue';
import XrefSettingsPanel from './XrefSettingsPanel.vue';
import XrefLinkPicker from './XrefLinkPicker.vue';
import type { XrefUi } from '@/composables/useXrefUi';

defineProps<{
    /** `reactive(useXrefUi(…))`. */
    xref: UnwrapNestedRefs<XrefUi>;
    /** A wire's channel map or label editor is open (over the side panel). */
    busy?: boolean;
}>();
</script>

<template>
    <MrContextMenu
        v-if="xref.tagMenu"
        :items="xref.tagMenuItems"
        :x="xref.tagMenu.x"
        :y="xref.tagMenu.y"
        @action="xref.onTagAction"
        @close="xref.tagMenu = null"
    />

    <XrefSettingsPanel
        v-if="xref.panelRef"
        :ref-node="xref.panelRef"
        :group="xref.panelGroup"
        :page-names="xref.pageNames"
        :module-names="xref.moduleNames"
        :port-labels="xref.portLabels"
        :refs="xref.refs"
        :busy="busy || !!xref.tagMenu || !!xref.linkPicker"
        @close="xref.xrefPanel = null"
        @rename="xref.renameRef"
        @goto="xref.showTag"
        @select-module="xref.selectModule"
        @remove-tag="xref.removeTag"
        @delete-xref="xref.deleteXref"
    />

    <XrefLinkPicker
        v-if="xref.linkPicker"
        :x="xref.linkPicker.x"
        :y="xref.linkPicker.y"
        :candidates="xref.linkPicker.candidates"
        @pick="xref.pickLink"
        @close="xref.linkPicker = null"
    />

    <MrModal
        v-if="xref.pendingUnlink"
        title="Delete connection?"
        @close="xref.pendingUnlink = null"
    >
        <p class="text-sm text-subtle">
            {{ xref.pendingUnlink.from }} → {{ xref.pendingUnlink.to }}
        </p>
        <p class="text-sm text-subtle mt-2">The connection between them will be removed.</p>
        <template #footer>
            <MrButton size="sm" variant="secondary" @click="xref.pendingUnlink = null"
                >Cancel</MrButton
            >
            <MrButton size="sm" variant="danger" @click="xref.confirmUnlink">Delete</MrButton>
        </template>
    </MrModal>

    <MrModal
        v-if="xref.pendingDelete"
        :title="`Delete cross-reference ${xref.pendingDelete.label}?`"
        @close="xref.pendingDelete = null"
    >
        <template v-if="xref.pendingDelete.wires.length > 0">
            <p class="text-sm text-subtle">All its wires will be deleted, and these feeds stop:</p>
            <ul data-test="delete-wires" class="mt-2 space-y-1 text-sm text-foreground">
                <li v-for="wire in xref.pendingDelete.wires" :key="wire.id">{{ wire.text }}</li>
            </ul>
        </template>
        <p v-else class="text-sm text-subtle">It has no wires left; its tags go.</p>
        <template #footer>
            <MrButton size="sm" variant="secondary" @click="xref.pendingDelete = null"
                >Cancel</MrButton
            >
            <MrButton size="sm" variant="danger" @click="xref.confirmDelete">Delete</MrButton>
        </template>
    </MrModal>
</template>
