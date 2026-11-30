import { describe, it, expect } from 'vitest';
import { tagOutline } from './tagOutline';

/** Every x,y pair in a path. */
const points = (d: string) =>
    [...d.matchAll(/(-?[\d.]+),(-?[\d.]+)/g)].map((m) => [Number(m[1]), Number(m[2])]);

describe('tagOutline', () => {
    it('stays inside the box by half the stroke, with the tip at mid-height on the right', () => {
        const d = tagOutline(80, 18, 10, 1.5);
        const pts = points(d);
        expect(Math.min(...pts.map(([x]) => x))).toBeCloseTo(0.75);
        expect(Math.max(...pts.map(([x]) => x))).toBeCloseTo(79.25);
        expect(Math.min(...pts.map(([, y]) => y))).toBeCloseTo(0.75);
        expect(Math.max(...pts.map(([, y]) => y))).toBeCloseTo(17.25);
        // The tip's control point.
        expect(pts).toContainEqual([79.25, 9]);
    });

    it('rounds each of its five corners and closes', () => {
        const d = tagOutline(120, 18, 10, 1.5);
        expect(d.startsWith('M')).toBe(true);
        expect(d.endsWith('Z')).toBe(true);
        expect(d.match(/Q/g)).toHaveLength(5);
        // The top-left corner: from 3 px down the left edge, round to 3 px along the top.
        expect(points(d).slice(0, 3)).toEqual([
            [0.75, 3.75],
            [0.75, 0.75],
            [3.75, 0.75],
        ]);
        // The shoulders sit `point` px left of the right edge.
        expect(points(d).filter(([x]) => x === 109.25)).toHaveLength(2);
    });
});
