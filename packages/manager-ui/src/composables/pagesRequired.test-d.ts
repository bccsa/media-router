// Type test, checked by vue-tsc: the canvas and its menus always run with pages (ADR-0030).
import { computed, ref } from 'vue';
import type { EngineState } from '@/stores/engines';
import { noSelection, onePageMenu } from '@/testing/onePage';
import { useContextMenu } from './useContextMenu';
import { useEdgeMenu } from './useEdgeMenu';
import { useGraphConnect } from './useGraphConnect';
import { useGraphDrag } from './useGraphDrag';
import { useGraphEdges } from './useGraphEdges';
import { useGraphNodes } from './useGraphNodes';
import { useGraphSync } from './useGraphSync';

export function callsWithoutPages() {
    const engine = computed<EngineState | undefined>(() => undefined);
    const focused = computed(() => new Set<string>());
    // @ts-expect-error pages are required
    useGraphSync(
        () => 'e',
        engine,
        ref(false),
        focused,
        () => false,
    );
    // @ts-expect-error the current page is required
    useGraphNodes(engine);
    // @ts-expect-error the current page and the page's wires and tags are required
    useGraphEdges(engine, ref(false), focused, () => false);
    // @ts-expect-error the page's wires and tags are required
    useGraphEdges(
        engine,
        ref(false),
        focused,
        () => false,
        () => 'pg-1',
    );
    // @ts-expect-error pages and tag hooks are required
    useContextMenu(() => 'e', engine, focused, noSelection());
    // @ts-expect-error tag hooks are required
    useContextMenu(() => 'e', engine, focused, noSelection(), onePageMenu());
    // @ts-expect-error tag hooks are required
    useEdgeMenu(
        () => 'e',
        engine,
        () => {},
    );
    // @ts-expect-error the link picker hook is required
    useGraphConnect(() => 'e', engine);
    // @ts-expect-error the tag move hook is required
    useGraphDrag(() => 'e', new Set<string>());
}
