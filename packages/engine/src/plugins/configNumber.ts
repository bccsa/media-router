/**
 * Read an optional number from untrusted config: blank (`undefined`, `null`,
 * `''`) or non-numeric is `undefined`, so the caller can inherit or default;
 * anything else is clamped to [min, max], rounded first when `integer`.
 * Accepts numeric strings (hand-edited profiles).
 */
export function readClampedNumber(
    value: unknown,
    min: number,
    max: number,
    integer = false,
): number | undefined {
    if (value === undefined || value === null || value === '') return undefined;
    const n = integer ? Math.round(Number(value)) : Number(value);
    return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : undefined;
}

/** A string from untrusted config if it is one of `allowed`, else `undefined`. */
export function readEnum<T extends string>(value: unknown, allowed: readonly T[]): T | undefined {
    return typeof value === 'string' && (allowed as readonly string[]).includes(value)
        ? (value as T)
        : undefined;
}
