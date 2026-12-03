/**
 * @vitest-environment jsdom
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { computed, defineComponent, nextTick } from 'vue';
import { mount } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import type { EngineState } from '@/stores/engines';
import MrContextMenu from '@/components/common/MrContextMenu.vue';

const mockCloneModule = vi.fn();
const mockModulesField = vi.fn();
const mockRemoveModules = vi.fn();
const mockModuleSetting = vi.fn();
const mockCall = vi.fn(async (..._args: unknown[]) => ({}));

vi.mock('@/composables/usePatch', () => ({
    patch: {
        cloneModule: (...args: unknown[]) => mockCloneModule(...args),
        modulesField: (...args: unknown[]) => mockModulesField(...args),
        removeModules: (...args: unknown[]) => mockRemoveModules(...args),
        moduleSetting: (...args: unknown[]) => mockModuleSetting(...args),
    },
}));

vi.mock('@/stores/socket', () => ({
    useSocketStore: () => ({ call: (...args: unknown[]) => mockCall(...args) }),
}));

import { useContextMenu } from './useContextMenu';
import { noTagHooks, onePageMenu } from '@/testing/onePage';

function makeEngine(): EngineState {
    const mod = (id: string, enabled = true) => ({
        instanceId: id,
        pluginId: 'audio-input',
        displayName: id,
        running: false,
        enabled,
        settings: {},
        ports: [],
    });
    return {
        engineId: 'eng-1',
        modules: { a: mod('a'), b: mod('b', false), c: mod('c') },
        connections: [],
    } as unknown as EngineState;
}

function setup(selected: string[] = [], focusedIds: string[] = []) {
    const engine = computed(() => makeEngine());
    const focused = computed(() => new Set(focusedIds));
    const requestDelete = vi.fn();
    const menu = useContextMenu(
        () => 'eng-1',
        engine,
        focused,
        { selectedIds: () => selected, requestDelete },
        onePageMenu(),
        noTagHooks(),
    );
    return { menu, requestDelete };
}

const rightClick = (id: string) => ({
    event: { preventDefault() {}, clientX: 5, clientY: 6 } as unknown as MouseEvent,
    node: { id } as never,
});

beforeEach(() => {
    setActivePinia(createPinia());
    for (const m of [
        mockCloneModule,
        mockModulesField,
        mockRemoveModules,
        mockModuleSetting,
        mockCall,
    ])
        m.mockReset();
});

describe('useContextMenu clone action (#675)', () => {
    it('opens the settings panel on the cloned module', () => {
        mockCloneModule.mockReturnValue('audio-input-copy');
        const { menu } = setup();
        menu.onNodeContextMenu(rightClick('a'));

        menu.onContextAction('clone');

        expect(mockCloneModule).toHaveBeenCalledWith('eng-1', 'a');
        expect(menu.settingsPanel.value).toEqual({ moduleId: 'audio-input-copy' });
        expect(menu.contextMenu.value).toBeNull();
    });

    it('leaves the settings panel alone when the clone fails', () => {
        mockCloneModule.mockReturnValue(undefined);
        const { menu } = setup();
        menu.onNodeContextMenu(rightClick('a'));

        menu.onContextAction('clone');

        expect(menu.settingsPanel.value).toBeNull();
    });
});

describe('useContextMenu single module', () => {
    it('deletes a single module straight away (explicit menu pick)', () => {
        const { menu, requestDelete } = setup();
        menu.onNodeContextMenu(rightClick('c'));

        menu.onContextAction('delete');

        expect(mockRemoveModules).toHaveBeenCalledWith('eng-1', ['c']);
        expect(requestDelete).not.toHaveBeenCalled();
    });

    it('uses the single-module menu when the clicked node is outside the selection', () => {
        const { menu } = setup(['a', 'b']);
        menu.onNodeContextMenu(rightClick('c'));

        expect(menu.contextMenu.value?.targets).toEqual(['c']);
        expect(menu.contextMenuItems.value.some((i) => i.action === 'clone')).toBe(true);
    });
});

describe('useContextMenu group actions', () => {
    it('acts on the selection when the clicked node is part of it', () => {
        const { menu } = setup(['a', 'b']);
        menu.onNodeContextMenu(rightClick('a'));

        expect(menu.contextMenu.value?.targets).toEqual(['a', 'b']);
        expect(menu.contextMenuItems.value[0].label).toBe('2 modules selected');
    });

    it('opens the group menu from the selection rectangle', () => {
        const { menu } = setup();
        menu.onSelectionContextMenu({
            event: { preventDefault() {}, clientX: 1, clientY: 2 } as unknown as MouseEvent,
            nodes: [{ id: 'a' }, { id: 'c' }] as never,
        });

        expect(menu.contextMenu.value?.targets).toEqual(['a', 'c']);
    });

    it('opens the group menu at a point (touch long-press)', () => {
        const { menu } = setup();
        menu.openGroupMenuAt(3, 4, ['a', 'b']);

        expect(menu.contextMenu.value).toEqual({ x: 3, y: 4, targets: ['a', 'b'] });
    });

    it.each([
        ['enable', 'enabled', true],
        ['disable', 'enabled', false],
        ['focus', 'focused', true],
        ['unfocus', 'focused', false],
    ])('%s sets %s=%s on every selected module in one patch', (action, field, value) => {
        const { menu } = setup(['a', 'c']);
        menu.onNodeContextMenu(rightClick('a'));

        menu.onContextAction(action);

        expect(mockModulesField).toHaveBeenCalledTimes(1);
        expect(mockModulesField).toHaveBeenCalledWith('eng-1', ['a', 'c'], field, value);
    });

    it('greys out Enable all when every selected module is already enabled', () => {
        const { menu } = setup(['a', 'c']);
        menu.onNodeContextMenu(rightClick('a'));

        const item = (a: string) => menu.contextMenuItems.value.find((i) => i.action === a);
        expect(item('enable')?.disabled).toBe(true);
        expect(item('disable')?.disabled).toBe(false);
    });

    it('offers Default all only when every selected module is focused', () => {
        const { menu } = setup(['a', 'c'], ['a', 'c']);
        menu.onNodeContextMenu(rightClick('a'));

        const actions = menu.contextMenuItems.value.map((i) => i.action);
        expect(actions).toContain('unfocus');
        expect(actions).not.toContain('focus');
    });

    it('restarts every selected module', () => {
        const { menu } = setup(['a', 'b', 'c']);
        menu.onNodeContextMenu(rightClick('b'));

        menu.onContextAction('restart');

        expect(mockCall).toHaveBeenCalledTimes(3);
        expect(mockCall).toHaveBeenCalledWith('/engines/eng-1/modules/c', 'restart');
    });

    it('hands a group delete to the confirm instead of deleting', () => {
        const { menu, requestDelete } = setup(['a', 'b']);
        menu.onNodeContextMenu(rightClick('a'));

        menu.onContextAction('delete');

        expect(requestDelete).toHaveBeenCalledWith(['a', 'b']);
        expect(mockRemoveModules).not.toHaveBeenCalled();
    });
});

describe('useContextMenu inline controls: a held value goes to the module it was made on (B-106)', () => {
    beforeEach(() => vi.useFakeTimers());
    afterEach(() => vi.useRealTimers());

    it("A's value held when the menu reopens on another module goes to A; the other's first value is its own write", () => {
        const { menu } = setup();
        menu.onNodeContextMenu(rightClick('a'));
        menu.onContextSliderChange('setting:volume', 10);
        // Inside the 100 ms window: held for a.
        menu.onContextSliderChange('setting:volume', 20);
        menu.onNodeContextMenu(rightClick('c'));
        menu.onContextSliderChange('setting:volume', 30);
        expect(mockModuleSetting.mock.calls).toEqual([
            ['eng-1', 'a', 'volume', 10],
            ['eng-1', 'c', 'volume', 30],
        ]);

        vi.advanceTimersByTime(100);
        expect(mockModuleSetting.mock.calls).toEqual([
            ['eng-1', 'a', 'volume', 10],
            ['eng-1', 'c', 'volume', 30],
            ['eng-1', 'a', 'volume', 20],
        ]);
    });

    it('a value held when the editor goes away is written to its module at once', () => {
        let menu!: ReturnType<typeof setup>['menu'];
        const host = mount(
            defineComponent({
                setup() {
                    menu = setup().menu;
                    return () => null;
                },
            }),
        );
        menu.onNodeContextMenu(rightClick('a'));
        menu.onContextSliderChange('setting:volume', 10);
        menu.onContextSliderChange('setting:volume', 20);
        host.unmount();

        expect(mockModuleSetting.mock.calls).toEqual([
            ['eng-1', 'a', 'volume', 10],
            ['eng-1', 'a', 'volume', 20],
        ]);
        vi.advanceTimersByTime(1000);
        expect(mockModuleSetting).toHaveBeenCalledTimes(2);
    });

    it("a toggle writes at once to the open menu's module; nothing without a menu or for a non-setting action", () => {
        const { menu } = setup();
        menu.onContextSliderChange('setting:volume', 10);
        menu.onNodeContextMenu(rightClick('c'));
        menu.onContextToggleChange('setting:audioEnabled', false);
        menu.onContextSliderChange('restart', 1);

        expect(mockModuleSetting.mock.calls).toEqual([['eng-1', 'c', 'audioEnabled', false]]);
    });
});

describe('useContextMenu inline slider: a change is written once (B-108)', () => {
    beforeEach(() => vi.useFakeTimers());
    afterEach(() => vi.useRealTimers());

    const VOLUME = [
        {
            label: 'Input Volume',
            action: 'setting:volume',
            slider: { min: 0, max: 150, step: 1, value: 100, unit: '%' },
        },
    ];
    const volumes = (moduleId: string) =>
        mockModuleSetting.mock.calls.filter(([, id]) => id === moduleId).map(([, , , v]) => v);

    it('one commit is one op: 120 typed in the menu box, then a press outside the menu', async () => {
        const { menu } = setup();
        menu.onNodeContextMenu(rightClick('a'));
        // The real Teleport, as in the browser: the menu lands in <body>.
        const wrapper = mount(MrContextMenu, {
            props: {
                items: VOLUME,
                x: 5,
                y: 6,
                onSliderChange: menu.onContextSliderChange,
                onClose: () => (menu.contextMenu.value = null),
            },
            attachTo: document.body,
        });
        // The outside-press listener is installed a frame after mount.
        vi.advanceTimersToNextFrame();
        const el = document.querySelector('input[type="number"]') as HTMLInputElement;
        el.focus();
        for (const text of ['1', '12', '120']) {
            el.value = text;
            el.dispatchEvent(new Event('input'));
            await nextTick();
        }
        // As a browser does: a box left with changed text fires change.
        el.addEventListener('blur', () => el.dispatchEvent(new Event('change')));
        document.body.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true }));
        vi.advanceTimersByTime(1000);

        expect(menu.contextMenu.value).toBeNull();
        expect(mockModuleSetting.mock.calls).toEqual([['eng-1', 'a', 'volume', 120]]);
        wrapper.unmount();
    });

    it('a drag of n steps inside one window: the first and the last value, each once', () => {
        const { menu } = setup();
        menu.onNodeContextMenu(rightClick('a'));
        for (let v = 101; v <= 108; v++) menu.onContextSliderChange('setting:volume', v);
        expect(volumes('a')).toEqual([101]);
        vi.advanceTimersByTime(1000);
        expect(volumes('a')).toEqual([101, 108]);
    });

    it('a value moved and moved back inside the window: the one write it made already', () => {
        const { menu } = setup();
        menu.onNodeContextMenu(rightClick('a'));
        menu.onContextSliderChange('setting:volume', 101);
        menu.onContextSliderChange('setting:volume', 110);
        menu.onContextSliderChange('setting:volume', 101);
        vi.advanceTimersByTime(1000);
        expect(mockModuleSetting.mock.calls).toEqual([['eng-1', 'a', 'volume', 101]]);
    });

    it("a module switch inside the window: A's moved-back value writes nothing more, C's first is its own write", () => {
        const { menu } = setup();
        menu.onNodeContextMenu(rightClick('a'));
        menu.onContextSliderChange('setting:volume', 101);
        menu.onContextSliderChange('setting:volume', 110);
        menu.onContextSliderChange('setting:volume', 101);
        menu.onNodeContextMenu(rightClick('c'));
        menu.onContextSliderChange('setting:volume', 101);
        menu.onContextSliderChange('setting:volume', 90);
        vi.advanceTimersByTime(1000);
        expect(mockModuleSetting.mock.calls).toEqual([
            ['eng-1', 'a', 'volume', 101],
            ['eng-1', 'c', 'volume', 101],
            ['eng-1', 'c', 'volume', 90],
        ]);
    });
});
