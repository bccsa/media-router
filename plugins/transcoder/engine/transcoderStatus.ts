import {
    effectiveRateControl,
    encoderAsRun,
    isQualityMode,
    tuningTags,
    type ThroughputSample,
} from '@media-router/engine';
import { renditionLabel, type Rendition, type TranscoderOutput } from './transcoderPorts.js';

/**
 * Operator-facing status text for the transcoder's rendition ladder. Pure
 * formatting, split from `TranscoderModule` to keep the module one screen
 * of lifecycle.
 */

/** e.g. `1920x1080@4841k [va, qvbr, q26, b2, ref4, trellis], 854x480@1200k` —
 *  flags only the knobs a rendition actually overrides, using the resolved value
 *  so 'auto'/inherited entries don't show noise. The quality (Auto resolved) shows
 *  on every rendition that runs QVBR or CQ, and the VBR tuning as the encoder applies it. */
export function renditionSummary(outputs: TranscoderOutput[]): string {
    return outputs
        .map((o) => {
            const r = o.rendition;
            const tags: string[] = [];
            if (r.codec) tags.push(o.encode.codec);
            if (r.encoderImpl) tags.push(o.encode.impl);
            // What the encoder runs, not what was asked: QVBR on V4L2 is VBR,
            // on VA without it capped VBR (no quality tag then).
            const { rc, tuning, quality } = encoderAsRun(o.encode);
            if (r.rateControl) tags.push(rc);
            if (isQualityMode(rc)) tags.push(`q${quality}`);
            if (r.speedPreset) tags.push(o.encode.speedPreset);
            if (r.h264Profile && r.h264Profile !== 'auto') tags.push(o.encode.h264Profile);
            if (r.sceneCut !== undefined) tags.push(`sc${o.encode.sceneCut}`);
            tags.push(...tuningTags(tuning));
            const suffix = tags.length ? ` [${tags.join(', ')}]` : '';
            return `${r.width}x${r.height}@${r.bitrate}k${suffix}`;
        })
        .join(', ');
}

/**
 * The standing warning when a quality rendition runs a fallback: on VA-API,
 * QVBR as capped VBR (the driver lacks QVBR, or it is vaav1enc); and any CQ
 * rendition held to the bitrate after all (a VA driver without ICQ, AV1, or
 * V4L2's VBR). Null when none does.
 */
export function rcFallbackWarning(outputs: TranscoderOutput[]): string | null {
    const label = (list: TranscoderOutput[]) =>
        list.map((o) => renditionLabel(o.rendition)).join(', ');
    const asRun = (o: TranscoderOutput) => effectiveRateControl(o.encode);
    const noQvbr = outputs.filter(
        (o) =>
            o.encode.impl === 'va' &&
            isQualityMode(o.encode.rateControl) &&
            asRun(o) === 'capped-vbr',
    );
    const capped = outputs.filter(
        (o) => o.encode.rateControl === 'cq' && asRun(o) !== 'cq' && !noQvbr.includes(o),
    );
    const parts: string[] = [];
    if (noQvbr.length)
        parts.push(
            `No VA-API QVBR for ${label(noQvbr)}: VBR capped at the bitrate, quality ignored`,
        );
    if (capped.length) parts.push(`No uncapped quality for ${label(capped)}: held to the bitrate`);
    return parts.length ? parts.join('; ') : null;
}

/**
 * Label for a per-rendition throughput row, e.g. `1280x720 @ 2500k`. Named
 * distinctly from `transcoderPorts.renditionLabel` (which returns the
 * operator-facing output name) — same family, different output.
 */
export function renditionStatLabel(r: Rendition | undefined, i: number): string {
    return r ? `${r.width}x${r.height} @ ${r.bitrate}k` : `Rendition ${i + 1}`;
}

/**
 * The PER-RENDITION live-throughput section — one row per quality plus a
 * Total (the face badge stays the aggregate so the node shows one headline
 * number). `fields` describes the dynamic section, `data` its values.
 */
export function throughputSection(
    sinkNames: string[],
    renditions: Array<Rendition | undefined>,
    total: ThroughputSample,
    perSink: Record<string, ThroughputSample>,
): {
    fields: Array<{ key: string; label: string; unit?: string }>;
    data: Record<string, number | string>;
} {
    const fields: Array<{ key: string; label: string; unit?: string }> = [];
    const data: Record<string, number | string> = {};
    for (let i = 0; i < sinkNames.length; i++) {
        const sample = perSink[sinkNames[i]];
        if (!sample) continue;
        fields.push({ key: `r${i}`, label: renditionStatLabel(renditions[i], i), unit: 'Mbps' });
        data[`r${i}`] = Math.round(sample.bitrateKbps / 10) / 100;
    }
    fields.push({ key: 'total', label: 'Total', unit: 'Mbps' });
    data.total = Math.round(total.bitrateKbps / 10) / 100;
    fields.push({ key: 'totalBytes', label: 'Total Bytes' });
    data.totalBytes = `${(total.totalBytes / 1024 / 1024).toFixed(1)} MB`;
    return { fields, data };
}
