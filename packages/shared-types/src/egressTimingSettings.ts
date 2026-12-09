// Egress timing settings (B-265): the engine's PluginLoader and the manager's PluginRegistry
// inject them into every manifest declaring `"timing": { "role": "egress" }` (srt-output,
// rist-output, mpegts-ip-output), as the ingest ones are injected beside them.
import {
    withIngestTimingSettings,
    type EgressManifestTiming,
    type ManifestTiming,
} from './ingestTimingSettings.js';

/** How long the egress lateness must stay well below D_e before D_e drops in one step, in s. */
export const EGRESS_DELAY_RECOVER_KEY = 'egressDelayRecoverS';
/** Any value above 0 is at least this: a shorter window would pump with every stall. */
export const EGRESS_DELAY_RECOVER_MIN_S = 10;
export const EGRESS_DELAY_RECOVER_MAX_S = 600;

/** A copy of `schema` with Egress Delay Recovery: 0 (off) by default, applied at start. */
export function withEgressTimingSettings(schema: Record<string, unknown>): Record<string, unknown> {
    const properties: Record<string, unknown> = {
        ...(schema.properties as Record<string, unknown> | undefined),
    };
    properties[EGRESS_DELAY_RECOVER_KEY] = {
        type: 'integer',
        default: 0,
        // 0 is off, so the floor of 10 s is stated in the help; buildEgressWriter lifts 1-9 to it.
        minimum: 0,
        maximum: EGRESS_DELAY_RECOVER_MAX_S,
        'x-unit': 's',
        title: 'Egress Delay Recovery',
        // Runs past the popover's 120 characters (manifestHelpText.test.ts's rule), as Smoothing
        // Cooldown does: it must say plainly that receivers lose content and when to use it.
        description:
            "Lowers this output's egress delay in one step once its lateness has stayed well below it this long (10–600 s; 60 suggested). Receivers skip the amount it drops by, once. Meant for talkback and return feeds; 0 = off (the delay comes down only at a gap).",
    };
    return { ...schema, properties };
}

/** `schema` with the timing settings its manifest's `"timing"` declares: an ingest's, an egress's,
 *  or none. The one rule the loader, the registry and the tests that mirror them share. */
export function withTimingSettings(
    schema: Record<string, unknown>,
    timing: ManifestTiming | EgressManifestTiming | null,
): Record<string, unknown> {
    if (timing?.role === 'ingest') return withIngestTimingSettings(schema, timing);
    if (timing?.role === 'egress') return withEgressTimingSettings(schema);
    return schema;
}
