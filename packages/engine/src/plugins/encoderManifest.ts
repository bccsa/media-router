/**
 * Runtime encoder-availability probing shared by the codec plugins
 * (video-encoder, transcoder). Splits the GStreamer-dependent half of the
 * encoder helpers away from the pure `encoderElements.ts` builder so that file
 * stays import-free and unit-testable with plain inputs.
 */

import { probeGstElement } from './gstInspect.js';
import { resolveImpl, type CodecId, type ImplId } from './encoderElements.js';

/**
 * Probe every {codec × impl} element in `elements` with `gst-inspect` and return
 * the impls actually installed per codec. `initManifest` stores this so
 * `resolveImpl` picks an impl that exists rather than one that merely appears in
 * the static table.
 */
export async function probeEncoderAvailability(
    elements: Record<CodecId, Partial<Record<ImplId, string>>>,
): Promise<Record<CodecId, ImplId[]>> {
    const availability = Object.fromEntries(
        (Object.keys(elements) as CodecId[]).map((c) => [c, [] as ImplId[]]),
    ) as Record<CodecId, ImplId[]>;
    await Promise.all(
        (Object.keys(elements) as CodecId[]).flatMap((codec) =>
            (Object.entries(elements[codec]) as Array<[ImplId, string]>).map(
                async ([impl, element]) => {
                    if (await probeGstElement(element)) availability[codec].push(impl);
                },
            ),
        ),
    );
    return availability;
}

/**
 * Reflect a probed availability map into a plugin manifest in place: narrow the
 * `codec` enum to codecs with at least one installed encoder. On the top-level
 * `encoderImpl` and on `renditions.items.properties.encoderImpl`, write:
 * - `x-enumBy` — the impls this host offers per codec (`auto` + installed), so
 *   the module dropdown offers only those;
 * - `x-autoBy` (`{ field: 'codec', map: { <codec>: <impl> } }`) — what `auto`
 *   resolves to per codec on THIS box (codecs with no encoder left out).
 * The manager UI reads an `auto` value — or an impl not offered for the codec,
 * which the engine replaces too — as that impl before matching `x-showWhen` /
 * `x-requires`, so a field only its encoder honours hides per codec.
 * No-op when the schema has no `properties`.
 *
 * Older UIs read neither key, so the `auto` entry of each top-level
 * `encoderImpl=…` clause in `x-showWhen` is fixed here too: kept when
 * auto-resolution for H.264 (the representative codec) picks one of the
 * clause's impls and removed otherwise.
 */
export function applyEncoderAvailabilityToManifest(
    manifest: Record<string, any>,
    availability: Record<CodecId, ImplId[]>,
): void {
    const props = (manifest.configSchema as any)?.properties;
    if (!props) return;

    const availableCodecs = (Object.keys(availability) as CodecId[]).filter(
        (c) => availability[c].length > 0,
    );
    if (props.codec && availableCodecs.length > 0) {
        props.codec.enum = availableCodecs;
    }
    const implMap: Record<string, string[]> = {};
    for (const c of Object.keys(availability) as CodecId[]) {
        implMap[c] = ['auto', ...availability[c]];
    }
    const autoBy = { field: 'codec', map: autoImplByCodec(availability) };
    for (const impl of [props.encoderImpl, props.renditions?.items?.properties?.encoderImpl]) {
        if (!impl) continue;
        impl['x-enumBy'] = { field: 'codec', map: implMap };
        impl['x-autoBy'] = autoBy;
    }

    const autoImpl = resolveImpl('h264', 'auto', availability.h264 ?? []);
    for (const prop of Object.values(props) as Array<Record<string, unknown>>) {
        const rule = prop?.['x-showWhen'];
        if (typeof rule !== 'string' || !rule.includes('encoderImpl=')) continue;
        prop['x-showWhen'] = withAutoClause(rule, autoImpl);
    }
}

/** What `auto` resolves to per codec; codecs with no installed encoder are left out. */
function autoImplByCodec(availability: Record<CodecId, ImplId[]>): Record<string, ImplId> {
    const map: Record<string, ImplId> = {};
    for (const codec of Object.keys(availability) as CodecId[]) {
        const impl = resolveImpl(codec, 'auto', availability[codec]);
        if (impl) map[codec] = impl;
    }
    return map;
}

/** Per `&`-joined clause, only the encoderImpl one changes: `auto` listed iff `autoImpl` is. */
function withAutoClause(rule: string, autoImpl: ImplId | null): string {
    return rule
        .split('&')
        .map((clause) => {
            if (!clause.startsWith('encoderImpl=')) return clause;
            const impls = clause
                .slice('encoderImpl='.length)
                .split(',')
                .filter((v) => v !== 'auto');
            if (autoImpl && impls.includes(autoImpl)) impls.push('auto');
            return `encoderImpl=${impls.join(',')}`;
        })
        .join('&');
}
