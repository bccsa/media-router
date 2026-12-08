/**
 * Evaluate an `x-showWhen` or `x-requires` condition. Format: `"key=value"`, or
 * `"key=v1,v2"` to match any of several values; clauses joined by `&` must all match
 * (`"encoderImpl=va,software&codec=h264,h265"`); alternatives joined by `|` match when
 * any does (`x-requires` only: older UIs read `x-showWhen` as one clause). The caller supplies `resolve` to source the
 * controlling field's current value — global config, item-with-global-fallback,
 * a module's live settings, etc. — so the same matching lives in one place.
 */
export function matchShowWhen(
    condition: string | undefined,
    resolve: (key: string) => unknown,
): boolean {
    if (!condition) return true;
    return condition.split('|').some((alternative) =>
        alternative.split('&').every((clause) => {
            const [key, value] = clause.split('=');
            const allowed = (value ?? '').split(',');
            return allowed.includes(String(resolve(key) ?? ''));
        }),
    );
}

/** `x-autoBy`: what a field's `auto` value resolves to, by another field's value. */
export interface AutoBy {
    field: string;
    map: Record<string, string>;
}

interface AutoByProp {
    'x-autoBy'?: AutoBy;
    'x-enumBy'?: { field: string; map: Record<string, unknown[]> };
}

/**
 * Wrap `resolve` so a key whose schema carries `x-autoBy` reads as the value
 * that runs on this host: `auto` → what it resolves to (`encoderImpl` `auto` →
 * `va` when `codec` is h265), and so does a value the property's `x-enumBy`
 * doesn't offer for the controlling value (the engine replaces an impl the host
 * lacks). `auto` is kept when unmapped. `schema` is the properties object
 * holding the keys (an array item's, or the module's).
 */
export function withAutoBy(
    resolve: (key: string) => unknown,
    schema?: Record<string, unknown>,
): (key: string) => unknown {
    return (key) => {
        const value = resolve(key);
        const prop = schema?.[key] as AutoByProp | undefined;
        const autoBy = prop?.['x-autoBy'];
        if (!autoBy) return value;
        const controller = String(resolve(autoBy.field) ?? '');
        const offered = prop?.['x-enumBy']?.map[controller];
        if (value !== 'auto' && (!offered || offered.includes(value))) return value;
        return autoBy.map[controller] ?? 'auto';
    };
}
