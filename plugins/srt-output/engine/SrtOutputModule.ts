import {
    GstPluginBase,
    buildBackpressureQueue,
    withLatenessTap,
    buildBusSrc,
    buildTsRechunk,
    buildEgressWriter,
    EGRESS_DELAY_RAMP_KEY,
    EGRESS_DELAY_RECOVER_KEY,
    egressBusReports,
    EGRESS_ELEMENT,
    tsQueueByteCap,
    SrtStatPoller,
    type PipelineDescription,
    type SrtStatPollerHost,
} from '@media-router/engine';

/**
 * SRT Output plugin.
 *
 * Receives local MPEG-TS off the bus and sends it over the network via SRT.
 * MPEG-TS over SRT; PTS translated to TAI and a new PCR written (ADR-0029).
 *
 * Supports listener (accept pullers) and caller (push to remote) modes.
 * Optional AES encryption via passphrase.
 */
export class SrtOutputModule extends GstPluginBase {
    private statsTimer: ReturnType<typeof setInterval> | null = null;
    private statPoller: SrtStatPoller;

    constructor() {
        super();
        const host: SrtStatPollerHost = {
            isRunning: () => this.running,
            getElementStats: () => this.getElementStats('sink'),
            setStatusData: (section, data) => this.setStatusData(section, data),
            setBadge: (id, badge) => this.setBadge(id, badge),
            clearBadge: (id) => this.clearBadge(id),
            setSections: (sections) => this.setDynamicSections(sections),
        };
        this.statPoller = new SrtStatPoller(host, 'send');
    }

    async onStart(): Promise<void> {
        await super.onStart();
        this.bindHouseClock([EGRESS_ELEMENT]);

        // Reflect pipeline outages immediately. pollStats only runs while the
        // pipeline is playing, so without this hook a "Connected" badge from
        // the last good poll lingers across the 5s–10s restart-backoff window
        // (and srtsink bus-errors briefly flip health=error to health=stopped,
        // which made the UI flash red while still showing "Connected").
        this.childProcess?.on('stateChange', (data: { state: string }) => {
            if (data.state === 'stopped' || data.state === 'error') {
                this.setBadge('status', {
                    icon: 'radio',
                    text: 'Connecting',
                    color: '#f59e0b',
                });
                this.clearBadge('callers');
                this.setDynamicSections([]);
                this.statPoller.reset();
            }
        });

        this.statsTimer = setInterval(() => this.statPoller.poll(), 2000);
        this.updateStatusData();
    }

    /** The engine's sender timeline id (p5-20), every 2 s: a change goes to the writer live. */
    applyTimelineId(id: string): Promise<void> {
        return this.pushTimelineId(EGRESS_ELEMENT, id);
    }

    async onStop(): Promise<void> {
        if (this.statsTimer) {
            clearInterval(this.statsTimer);
            this.statsTimer = null;
        }
        this.statPoller.reset();
        await super.onStop();
    }

    buildPipeline(config: Record<string, unknown>): PipelineDescription | null {
        const host = (config.host as string) ?? '0.0.0.0';
        const port = (config.port as number) ?? 9000;
        const mode = (config.mode as string) ?? 'caller';
        const latency = (config.latency as number) ?? 125;
        const streamId = (config.streamId as string) ?? '';
        const passphrase = (config.passphrase as string) ?? '';
        const pbKeyLen = (config.pbKeyLen as number) ?? 0;
        const packetsPerDatagram = (config.packetsPerDatagram as number) ?? 0;

        // Get the UDP source from the connected encoder/srt-input
        const instanceId = this.services?.instanceId ?? '';
        const udpSource = this.services?.mediaRouter?.getModuleBusSource(instanceId);
        if (!udpSource) {
            this.log.info('No MPEG-TS source connected — idle');
            return null;
        }

        // Build the SRT URI. Free text is percent-encoded (B-112): srtsink decodes each value,
        // which a `#`, `&`, `"`, `\` or `%` typed into it would otherwise cut, change or break.
        let uri = `srt://${host}:${port}`;
        const params: string[] = [`mode=${mode}`, `latency=${latency}`];
        if (streamId) params.push(`streamid=${encodeURIComponent(streamId)}`);
        if (passphrase) params.push(`passphrase=${encodeURIComponent(passphrase)}`);
        if (pbKeyLen > 0) params.push(`pbkeylen=${pbKeyLen}`);
        // maxbw=0 lifts libsrt's sender pacing. By default (maxbw=-1) libsrt
        // throttles sending to its running input-rate estimate plus 25 %, so a
        // 47 KB video frame handed over in one push leaves the box spread over
        // ~30 ms instead of ~1 ms — the receiver can only complete the frame
        // when its last byte lands, so that spread is pure latency. Measured
        // 2026-09-04 on the .108→.103 LAN link. Unlimited means frames go out
        // as line-rate bursts; leave it off on links that cannot absorb bursts.
        if (config.unpaced === true) params.push('maxbw=0');
        uri += '?' + params.join('&');

        // auto-reconnect=false: libsrt's built-in retry loop spawns a new SRT
        // socket (+ SndQ/RcvQ worker threads) every ~1s while the remote is
        // unreachable, which pegs CPU. Letting srtsink emit the bus error
        // instead routes reconnects through restartBackoffMs. Cap is kept
        // tight (10s) — unlike a transient crash, an unreachable SRT peer
        // gains nothing from longer backoff: we don't know when it returns,
        // so retrying often is what feels snappy when it finally does.
        // No re-chunk by default. Bus buffers are one access unit each (ADR-0011,
        // tens of KB for a video keyframe) and srtsink slices every buffer to
        // its SRT payload size itself: measured 2026-09-02 (dev Pi 5, 9.7 Mbit/s
        // of 30-55 KB buffers straight into srtsink) the caller received 919
        // datagrams/s, none over 1316 B, at the full bitrate — and the short
        // tail of each buffer goes out at once instead of waiting for the next
        // buffer the way `tsparse alignment=7` would hold it. Whole-packet
        // buffers keep every slice 188-aligned. tsparse is only inserted when a
        // specific datagram size is forced (>= 1); the re-chunk is still a pure
        // re-slice, and the wire PCR is the writer's, before it.
        const repack = packetsPerDatagram >= 1 ? [buildTsRechunk(packetsPerDatagram)] : [];
        const pipeline = [
            buildBusSrc({
                port: udpSource.port,
                socketPath: udpSource.socketPath,
            }),
            // NON-leaky: a leaky shed on muxed TS is mid-stream corruption at the wire.
            // Byte-capped (ADR-0015): a time-only bound is blind to stalled stamps.
            buildBackpressureQueue(200, tsQueueByteCap(200)),
            // The house-time writer (ADR-0029): once, after the queue, before any re-chunk.
            buildEgressWriter({
                houseClock: this.houseClockProperty(),
                timelineId: this.egressTimelineId(),
                recoverAfterS: config[EGRESS_DELAY_RECOVER_KEY],
                rampDown: config[EGRESS_DELAY_RAMP_KEY],
            }),
            ...repack,
            withLatenessTap(
                'lat_egress',
                `srtsink name=sink uri="${uri}" sync=false wait-for-connection=false auto-reconnect=false`,
            ),
        ].join(' ! ');

        return {
            pipeline,
            restartOnError: true,
            restartBackoffMs: { baseMs: 5000, maxMs: 10000 },
            busReports: egressBusReports(),
        };
    }

    private updateStatusData(): void {
        this.setStatusData('connection', {
            mode: (this.config.mode as string) ?? 'caller',
            host: (this.config.host as string) ?? '0.0.0.0',
            port: (this.config.port as number) ?? 9000,
            encrypted: (this.config.passphrase as string) ? 'Yes' : 'No',
        });
        if (this.config.passphrase) {
            this.setBadge('encrypted', { icon: 'lock', text: 'AES', color: '#8b5cf6' });
        }
    }
}
