// The outline of a cross-reference tag (XrefNode): a rectangle with a point on
// the right, its corners slightly rounded.

/** Corner radii, px: the body's left corners, and the shoulders and tip of the point. */
const BODY_RADIUS = 3;
const POINT_RADIUS = 1.5;

type Corner = [x: number, y: number, radius: number];

/** The point `r` px from corner `c` towards `to`. */
function toward(c: Corner, to: Corner, r: number): [number, number] {
    const d = Math.hypot(to[0] - c[0], to[1] - c[1]);
    return [c[0] + ((to[0] - c[0]) * r) / d, c[1] + ((to[1] - c[1]) * r) / d];
}

const fmt = (n: number) => String(Math.round(n * 100) / 100);

/**
 * SVG path of a `w`×`h` px tag whose point is `point` px long, inset by half
 * of `stroke` so the stroke stays inside the box. Each corner is a quadratic
 * curve starting and ending its radius along the two edges.
 */
export function tagOutline(w: number, h: number, point: number, stroke: number): string {
    const s = stroke / 2;
    const [left, top, right, bottom] = [s, s, w - s, h - s];
    const shoulder = right - point;
    const corners: Corner[] = [
        [left, top, BODY_RADIUS],
        [shoulder, top, POINT_RADIUS],
        [right, h / 2, POINT_RADIUS],
        [shoulder, bottom, POINT_RADIUS],
        [left, bottom, BODY_RADIUS],
    ];
    const parts = corners.map((c, i) => {
        const prev = corners[(i + corners.length - 1) % corners.length];
        const next = corners[(i + 1) % corners.length];
        const [ax, ay] = toward(c, prev, c[2]);
        const [bx, by] = toward(c, next, c[2]);
        const move = i === 0 ? 'M' : 'L';
        return `${move}${fmt(ax)},${fmt(ay)}Q${fmt(c[0])},${fmt(c[1])} ${fmt(bx)},${fmt(by)}`;
    });
    return `${parts.join('')}Z`;
}
