/**
 * @vitest-environment jsdom
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { defineComponent, h, nextTick, ref } from 'vue';
import { mount } from '@vue/test-utils';

const m = vi.hoisted(() => ({ updateNodeInternals: vi.fn(), nodeId: 'mod-1' }));
vi.mock('@vue-flow/core', () => ({
    useNodeId: () => m.nodeId,
    useVueFlow: () => ({ updateNodeInternals: m.updateNodeInternals }),
}));

import { ROW_STEP, useHandleRows } from './useHandleRows';

/** Every queued render, watcher and nextTick has run. */
const settle = () => new Promise((r) => setTimeout(r, 0));

/** A card whose port rows start `offset` px down (jsdom has no layout: offsetTop is faked). */
function card(offset: { value: number }, badges = ref(0), handles = ref('out')) {
    let rows: ReturnType<typeof useHandleRows>;
    const Card = defineComponent({
        setup() {
            rows = useHandleRows([badges], () => handles.value);
            return () =>
                h('div', [
                    h('div', {
                        ref: (el) => {
                            if (!el) return;
                            Object.defineProperty(el, 'offsetTop', { get: () => offset.value });
                            rows.portsEl.value = el as HTMLElement;
                        },
                    }),
                ]);
        },
    });
    const w = mount(Card);
    return { w, rows: () => rows, badges, handles };
}

describe('useHandleRows', () => {
    beforeEach(() => m.updateNodeInternals.mockReset());

    it('puts each dot at its row centre below the measured port rows', async () => {
        const c = card({ value: 50 });
        await nextTick();
        expect(c.rows().handleTop(0)).toBe(`${50 + 14}px`);
        expect(c.rows().handleTop(2)).toBe(`${50 + 14 + 2 * ROW_STEP}px`);
    });

    it('has Vue Flow measure the node again once its dots have moved (a badge row appeared)', async () => {
        const offset = { value: 30 };
        const c = card(offset);
        await nextTick();
        m.updateNodeInternals.mockReset();
        // A stats row shows above the ports: they start 40 px lower.
        offset.value = 70;
        c.badges.value = 1;
        await settle();
        expect(c.rows().handleTop(0)).toBe('84px');
        expect(m.updateNodeInternals).toHaveBeenCalledWith(['mod-1']);
    });

    it('also when the dots drawn change, and not when nothing moved', async () => {
        const c = card({ value: 30 });
        await nextTick();
        m.updateNodeInternals.mockReset();
        c.badges.value = 1;
        await settle();
        expect(m.updateNodeInternals).not.toHaveBeenCalled();
        c.handles.value = 'out,out-2';
        await settle();
        expect(m.updateNodeInternals).toHaveBeenCalledWith(['mod-1']);
    });
});
