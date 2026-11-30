/**
 * @vitest-environment jsdom
 */
import { describe, it, expect, vi } from 'vitest';
import { useTabReorder } from './useTabReorder';

const IDS = ['a', 'b', 'c', 'd'];

/** A tab 100 px wide at x = 100·index; `x` is the pointer. */
function over(index: number, x: number) {
    const tab = document.createElement('div');
    tab.getBoundingClientRect = () => ({ left: index * 100, width: 100 }) as DOMRect;
    return { currentTarget: tab, clientX: x, preventDefault: vi.fn() } as unknown as DragEvent;
}
const drop = () => ({ preventDefault: vi.fn() }) as unknown as DragEvent;
const start = () => ({ dataTransfer: { setData: vi.fn() } }) as unknown as DragEvent;

function drag(from: string, index: number, x: number) {
    const move = vi.fn();
    const r = useTabReorder(() => IDS, move);
    r.onDragStart(from, start());
    r.onDragOver(IDS[index], over(index, x));
    const at = r.dropAt.value;
    r.onDrop(drop());
    return { move, at, r };
}

describe('useTabReorder', () => {
    it('drops before or after the tab under the pointer, by its half', () => {
        // a onto the right half of c: after c → place 2.
        const right = drag('a', 2, 260);
        expect(right.at).toEqual({ id: 'c', side: 'after' });
        expect(right.move).toHaveBeenCalledWith('a', 2);
        // d onto the left half of b: before b → place 1.
        const left = drag('d', 1, 120);
        expect(left.at).toEqual({ id: 'b', side: 'before' });
        expect(left.move).toHaveBeenCalledWith('d', 1);
    });

    it('moves nothing when dropped back where it was, and clears the drag', () => {
        // b onto the left half of c is b's own place.
        const same = drag('b', 2, 210);
        expect(same.move).not.toHaveBeenCalled();
        expect(same.r.dragId.value).toBeNull();
        expect(same.r.dropAt.value).toBeNull();
        expect(drag('b', 1, 160).move).not.toHaveBeenCalled();
    });

    it('lands last when dropped on the empty strip past the last tab', () => {
        const move = vi.fn();
        const r = useTabReorder(() => IDS, move);
        r.onDragStart('a', start());
        const e = { preventDefault: vi.fn() } as unknown as DragEvent;
        r.onDragOverEnd(e);
        expect(e.preventDefault).toHaveBeenCalled();
        expect(r.dropAt.value).toEqual({ id: 'd', side: 'after' });
        r.onDrop(drop());
        expect(move).toHaveBeenCalledWith('a', 3);
    });

    it('ignores drags that are not tabs (files, text)', () => {
        const move = vi.fn();
        const r = useTabReorder(() => IDS, move);
        const e = over(1, 120);
        r.onDragOver('b', e);
        expect(e.preventDefault).not.toHaveBeenCalled();
        expect(r.dropAt.value).toBeNull();
    });
});
