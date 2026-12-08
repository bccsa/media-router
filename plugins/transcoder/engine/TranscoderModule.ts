import {
    GstPluginBase,
    ENCODER_ELEMENTS,
    H264_PROFILES,
    ProbedEncoders,
    SPEED_PRESETS,
    RATE_CONTROLS,
    QUALITY_AUTO,
    readQualitySetting,
    ThroughputPoller,
    bitrateBadge,
    busSrcTapName,
    type AlignerInputRef,
    type AlignerWatchRef,
    type CodecId,
    type H264Profile,
    type ImplId,
    type PipelineDescription,
    type RateControl,
    type SpeedPreset,
    type ThroughputSample,
    type VaIcqAvailability,
    type VaQvbrAvailability,
} from '@media-router/engine';
import {
    SUBTITLE_INPUT_PORT_ID,
    SUBTITLE_OVERLAY_LIVE_KEYS,
    SUBTITLE_OVERLAY_NAME,
    applySubtitleLiveUpdates,
    renderDemuxInput,
} from '@media-router/plugin-subtitle-core';
import { buildPipeline, deinterlaceMethodForArch, DEMUX_NAME } from './transcoderPipeline.js';
import { rcFallbackWarning, renditionSummary, throughputSection } from './transcoderStatus.js';
import { BURNIN_ALIGNER } from './transcoderSubtitles.js';
import {
    buildDynamicPorts,
    outputPortId,
    readRenditions,
    renditionLabel,
    renditionQuality,
    type DynamicPort,
    type ImplChoice,
    type Rendition,
    type ResolvedEncode,
    type TranscoderOutput,
} from './transcoderPorts.js';

/** The input each burn-in watch serves, by its `input` label (WI-P3-13). */
const BURNIN_INPUT_PORTS: Record<string, string> = {
    video: 'mpegts-in',
    cues: SUBTITLE_INPUT_PORT_ID,
};

/**
 * Video Transcoder plugin (ABR ladder).
 *
 * Receives one muxed/mpegts video stream, decodes it ONCE, and re-encodes it
 * into several quality renditions — each with its own width, height and bitrate
 * — sending every rendition to its own UDP multicast group as MPEG-TS. One
 * output port is generated per configured rendition (`getDynamicPorts`), so the
 * Vue Flow node grows an output handle for each quality the operator adds.
 *
 * Decode-once / encode-many is what makes this cheaper than wiring N separate
 * decoders: the shared `tee` fans the single decoded frame out to every
 * encoder. Encoder selection (codec + impl) reuses the same shared CBR-tuned
 * branch builder as the Video Encoder plugin.
 *
 * Only the subtitle look is live-tweakable — renditions / codec / framerate all change the
 * pipeline shape (or the port set), so every edit rebuilds. The base class's
 * empty `liveUpdatableParams` default is exactly right, so it isn't overridden.
 */
export class TranscoderModule extends GstPluginBase {
    /** The input demux serves the TS input, the cue demux Subtitles In (WI-P3-6). */
    protected demuxInputOf(element: string): { port: string } | undefined {
        return renderDemuxInput(element, { demux: DEMUX_NAME, port: 'mpegts-in' });
    }

    /** The burn-in's watches join their inputs' rows (`busSrcTapName`, an edge's bus source's
     *  tap), or name nothing while that edge is gone; other labels: the engine's rule. */
    protected alignerInputOf(watch: AlignerWatchRef): AlignerInputRef | undefined {
        const port = BURNIN_INPUT_PORTS[watch.input];
        if (watch.aligner !== BURNIN_ALIGNER || !port) return undefined;
        const s = this.services?.mediaRouter?.getModuleBusSource(this.services.instanceId, port);
        return s ? { tap: busSrcTapName({ port: s.port, socketPath: s.socketPath }) } : null;
    }

    /** Bus-egress tee names captured at build time (`busout_<port>`), one per rendition. */
    private sinkNames: string[] = [];
    /** Renditions captured at build time, index-aligned with `sinkNames`. */
    private renditions: Rendition[] = [];
    /**
     * Per-rendition throughput: one counter per udpsink. All-or-nothing read —
     * a partial read (idle / not yet playing) would misreport rates, so any
     * unavailable counter skips the whole tick.
     */
    private readonly throughput = new ThroughputPoller({
        getBytes: async () => {
            if (!this.running || this.sinkNames.length === 0) return undefined;
            const served = await Promise.all(
                this.sinkNames.map((name) => this.readBusSinkBytes(name)),
            );
            if (served.some((v) => typeof v !== 'number')) return undefined;
            return Object.fromEntries(this.sinkNames.map((name, i) => [name, served[i] as number]));
        },
        publish: (total, perSink) => this.publishThroughput(total, perSink),
    });

    /**
     * What this host can encode with — impls per codec plus hardware-scaler
     * availability, filled in by `initManifest`. Hardware scalers are probed
     * because a rendition on a hardware encoder impl gets its scale stage
     * offloaded to the matching scaler when it's installed. Starts as the
     * all-empty host so a build before/without probing fails cleanly rather
     * than naming an encoder that isn't there.
     */
    static probed: ProbedEncoders = ProbedEncoders.unprobed();

    /** Only the subtitle look is live; every encode knob rebuilds (see above). */
    protected liveUpdatableParams = [...SUBTITLE_OVERLAY_LIVE_KEYS];

    async onLiveConfigUpdate(changes: Record<string, unknown>): Promise<void> {
        await super.onLiveConfigUpdate(changes);
        await applySubtitleLiveUpdates(
            changes,
            this.config,
            (property, value) => this.setElementProperty(SUBTITLE_OVERLAY_NAME, property, value),
            (err, property) =>
                this.log.debug({ err, property }, 'Failed to update subtitle overlay'),
        );
    }

    static async initManifest(manifest: Record<string, any>): Promise<void> {
        TranscoderModule.probed = await ProbedEncoders.probe(ENCODER_ELEMENTS, {
            probeHwScalers: true,
        });
        TranscoderModule.probed.applyToManifest(manifest);
    }

    /** Exposed for tests. */
    static getAvailableImpls(): Record<CodecId, ImplId[]> {
        return TranscoderModule.probed.availability;
    }

    /** Exposed for tests — replaces the availability (and VA QVBR / ICQ
     *  support, default none), keeping the probed scalers. */
    static setAvailableImpls(
        availability: Record<CodecId, ImplId[]>,
        vaQvbr: Partial<VaQvbrAvailability> = {},
        vaIcq: Partial<VaIcqAvailability> = {},
    ): void {
        TranscoderModule.probed = ProbedEncoders.forTest(
            availability,
            TranscoderModule.probed.hwScalers,
            vaQvbr,
            vaIcq,
        );
    }

    /** Exposed for tests — replaces the scalers, keeping the availability. */
    static setHwScalers(hwScalers: { va: boolean; v4l2: boolean }): void {
        TranscoderModule.probed = ProbedEncoders.forTest(
            TranscoderModule.probed.availability,
            hwScalers,
            TranscoderModule.probed.vaQvbr,
            TranscoderModule.probed.vaIcq,
        );
    }

    /** One MPEG-TS input + one MPEG-TS output per configured rendition. */
    getDynamicPorts(config: Record<string, unknown> = this.config): DynamicPort[] {
        return buildDynamicPorts(readRenditions(config));
    }

    async onStart(): Promise<void> {
        // super.onStart() invokes buildPipeline, which populates the input /
        // encoder status sections and captures sinkNames/renditions.
        await super.onStart();
        this.throughput.start();
    }

    async onStop(): Promise<void> {
        this.throughput.stop();
        await super.onStop();
    }

    buildPipeline(config: Record<string, unknown>): PipelineDescription | null {
        this.rcWarning = null;
        const router = this.services?.mediaRouter;
        const instanceId = this.services?.instanceId ?? '';
        if (!router) return null;

        const upstream = router.getModuleBusSource(instanceId, 'mpegts-in');
        const subtitleSource = router.getModuleBusSource(instanceId, SUBTITLE_INPUT_PORT_ID);
        if (!upstream) {
            this.setHealth('warning', 'No upstream MPEG-TS source connected');
            return null;
        }

        const renditions = readRenditions(config);
        if (renditions.length === 0) {
            this.setHealth('warning', 'No renditions configured — add at least one output');
            return null;
        }

        // Module-global encoder defaults. Each is validated against its known set
        // so a malformed config can't splice an arbitrary token into the
        // gst-launch string; they also serve as the inherit-fallback for any
        // rendition that doesn't override the field.
        const globalCodec = (config.codec as CodecId) ?? 'h264';
        const globalImplChoice = (config.encoderImpl as ImplChoice) ?? 'auto';
        const globalRateControl = RATE_CONTROLS.includes(config.rateControl as RateControl)
            ? (config.rateControl as RateControl)
            : 'cbr';
        const globalQuality = readQualitySetting(config.quality) ?? QUALITY_AUTO;
        const globalSpeedPreset = SPEED_PRESETS.includes(config.speedPreset as SpeedPreset)
            ? (config.speedPreset as SpeedPreset)
            : 'ultrafast';
        const globalH264Profile = H264_PROFILES.includes(config.h264Profile as H264Profile)
            ? (config.h264Profile as H264Profile)
            : 'auto';
        // Clamp the scene-cut threshold to x264's valid 0–100 range (0 = off).
        const rawSceneCut = Math.round(Number(config.sceneCut));
        const globalSceneCut = Number.isFinite(rawSceneCut)
            ? Math.min(100, Math.max(0, rawSceneCut))
            : 40;
        // HRD/CPB depth (seconds of the rate cap). Bounds worst-case bursts —
        // above all scene-cut keyframes — so a fixed-rate link can deliver
        // every frame near its deadline. 1 s = classic vbv-bufsize default;
        // lower it when the delivery path has little headroom over the
        // stream rate (measured: 0.4 s keeps a 5 Mbps 1080p50 rendition's
        // IDRs deliverable over a ~2x-headroom RIST path).
        const rawCpb = Number(config.cpbSeconds);
        const globalCpbSeconds = Number.isFinite(rawCpb) ? Math.min(2, Math.max(0.1, rawCpb)) : 1;
        const framerate = (config.framerate as number) ?? 50;

        // Resolve each rendition's effective encoder settings (override ??
        // global) and its concrete impl. The impl is resolved PER rendition
        // against the rendition's (possibly overridden) codec — an inherited
        // encoderImpl choice like 'auto' must re-pick for that codec, not reuse
        // the global codec's resolved impl.
        const outputs: TranscoderOutput[] = [];
        for (let i = 0; i < renditions.length; i++) {
            const r = renditions[i];
            const codec = r.codec ?? globalCodec;
            const implChoice = r.encoderImpl ?? globalImplChoice;
            const impl = TranscoderModule.probed.resolve(codec, implChoice);
            if (!impl) {
                this.setHealth(
                    'error',
                    `No ${codec} encoder available for rendition "${renditionLabel(r)}" — install a compatible GStreamer plugin`,
                );
                return null;
            }
            const encode: ResolvedEncode = {
                codec,
                impl,
                rateControl: r.rateControl ?? globalRateControl,
                speedPreset: r.speedPreset ?? globalSpeedPreset,
                h264Profile: r.h264Profile ?? globalH264Profile,
                sceneCut: r.sceneCut ?? globalSceneCut,
                cpbSeconds: r.cpbSeconds ?? globalCpbSeconds,
                quality: renditionQuality(r, globalQuality, codec, framerate),
                vaQvbr: TranscoderModule.probed.vaQvbr[codec],
                vaIcq: TranscoderModule.probed.vaIcq[codec],
                tuning: r.tuning ?? {},
            };
            const portId = outputPortId(i);
            const ep = router.assignBusChannel(instanceId, portId);
            if (!ep) {
                this.setHealth('error', `UDP port pool exhausted while allocating ${portId}`);
                return null;
            }
            outputs.push({ portId, port: ep.port, rendition: r, encode });
        }

        const gopFrames = (config.gopFrames as number) ?? 50;
        const bufferMs = (config.bufferMs as number) ?? 200;
        const decodeThreads = config.cpuDecodeThreading === 'single' ? 'single' : 'multi';
        // Validated against the known set like the encoder enums above, so a
        // malformed config can't splice into the gst-launch string.
        const deinterlace =
            config.deinterlace === 'force' || config.deinterlace === 'off'
                ? config.deinterlace
                : 'auto';
        const result = buildPipeline({
            input: { port: upstream.port, socketPath: upstream.socketPath },
            outputs,
            framerate,
            gopFrames,
            bufferMs,
            decodeThreads,
            deinterlace,
            // Host CPU decides yadif vs greedyl, at build time (#817).
            deinterlaceMethod: deinterlaceMethodForArch(process.arch),
            hwScalers: TranscoderModule.probed.hwScalers,
            subtitles: subtitleSource
                ? { port: subtitleSource.port, socketPath: subtitleSource.socketPath, config }
                : undefined,
        });
        if (!result) return null;

        this.sinkNames = result.sinkNames;
        this.renditions = renditions;
        this.setStatusData('input', { channel: upstream.port });
        // Headline codec/impl reflect what actually runs: the shared value when
        // every rendition resolves to the same one, else 'mixed'. Per-rendition
        // overrides are flagged inline in the renditions summary. (Derived from
        // outputs so the headline never names a codec/impl no rendition uses —
        // e.g. when the global codec has no encoder but all renditions override.)
        const codecs = new Set(outputs.map((o) => o.encode.codec));
        const impls = new Set(outputs.map((o) => o.encode.impl));
        this.setStatusData('encoder', {
            codec: codecs.size === 1 ? [...codecs][0] : 'mixed',
            impl: impls.size === 1 ? [...impls][0] : 'mixed',
            framerate: `${framerate} fps`,
            renditions: renditionSummary(outputs),
        });
        this.rcWarning = rcFallbackWarning(outputs);
        this.setHealth('ok'); // shows rcWarning instead while one stands

        // Decode threading is set INLINE in the pipeline (explicit
        // `avdec_h264 thread-type=frame`, see buildPipeline) rather than left to
        // the engine runner's decoder auto-plug hook, which does not reliably
        // apply it.
        return {
            pipeline: result.pipeline,
            restartOnError: true,
            ...(result.runnerHooks ? { runnerHooks: result.runnerHooks } : {}),
            ...(result.runner ? { runner: result.runner } : {}),
        };
    }

    /** A quality rendition running a fallback (see `rcFallbackWarning`): it
     *  stands over every return to ok, PLAYING included, until a rebuild. */
    private rcWarning: string | null = null;

    setHealth(...args: Parameters<GstPluginBase['setHealth']>): void {
        super.setHealth(...args);
        if (args[0] === 'ok' && this.rcWarning) super.setHealth('warning', this.rcWarning);
    }

    protected onPipelinePlaying(): void {
        if (this.health === 'ok' && this.rcWarning) super.setHealth('warning', this.rcWarning);
    }

    // --- internals ---

    /**
     * Publish a PER-RENDITION live bitrate (not a single aggregate) as a
     * runtime status section — one row per quality plus a Total. The face
     * badge stays the aggregate so the node shows one headline number.
     */
    private publishThroughput(
        total: ThroughputSample,
        perSink: Record<string, ThroughputSample>,
    ): void {
        const { fields, data } = throughputSection(this.sinkNames, this.renditions, total, perSink);
        this.dynamicStatusSections = [{ id: 'throughput', label: 'Live Throughput', fields }];
        this.setStatusData('throughput', data);
        this.setBadge('bitrate', bitrateBadge(total.bitrateKbps));
    }
}
