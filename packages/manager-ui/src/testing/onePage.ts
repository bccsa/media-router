// Stubs for canvas and menu tests: one implicit page, no tags (not shipped: only tests import it).
import { computed } from 'vue';
import { vi } from 'vitest';
import type { GraphPages } from '@/composables/useGraphSync';
import type { MenuPages, MenuSelection } from '@/composables/useContextMenu';
import type { EdgeMenuRefs } from '@/composables/useEdgeMenu';
import { IMPLICIT_PAGE_ID, sortedPages } from '@/utils/crossRefs';

export const onePageGraph = (): GraphPages => ({
    currentPage: computed(() => IMPLICIT_PAGE_ID),
    pageOf: () => IMPLICIT_PAGE_ID,
    selectPage: vi.fn(),
    newModuleOps: () => [],
});

export const onePageMenu = (): MenuPages => ({
    pages: computed(() => sortedPages(undefined)),
    pageOf: () => IMPLICIT_PAGE_ID,
    moveRefusal: () => null,
    moveModules: vi.fn(),
    newModuleOps: () => [],
});

export const noSelection = (): MenuSelection => ({
    selectedIds: () => [],
    requestDelete: vi.fn(),
});

export const noTagHooks = (): EdgeMenuRefs => ({ openTagMenu: vi.fn(), setTagged: vi.fn() });
