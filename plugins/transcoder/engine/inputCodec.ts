/**
 * The transcoder's input video codec (#858): probed at start, re-probed when the pipeline
 * fails with the wrong-codec signature, and a self-restart onto the right decode chain. The
 * rules are ADR-0009's amendment of 2026-12-10, in short:
 *
 * - START: the probe's H.264/H.265 picks the chain (`transcoderDecode.ts`). Nothing identified
 *   (upstream not producing yet) or an undecodable codec builds the H.264 fallback.
 * - TRIGGER: a chain for the wrong codec cannot wedge silently. The demux's video pad does not
 *   link, on the first PMT and on every replay of the runner's `restartOnError`; that error
 *   (`debug` carries "not-linked", `message` is generic) re-probes, one probe at a time and one
 *   per 10 s. The start probe does not count, so the boot race heals on the first error.
 * - RESTART only on proof: a probed H.264/H.265 other than the built chain. A same-codec or no
 *   answer leaves it to the runner's replay. An undecodable codec gets a health error naming
 *   it, set again on every replay's error (the base class sets the generic text first).
 * - STOP latch (as the audio transcoder's `restartCycle`): a module stopped from outside is
 *   never started again by the restart or its retry.
 *
 * The self-restart builds from the module's current `config`, so a pending non-live settings
 * edit takes effect with it (as with the audio transcoder's restart).
 */

import type { ModuleServices, ProbeResult } from '@media-router/engine';
import { isInputCodec } from './transcoderDecode.js';
import type { InputCodec } from './transcoderPipelineTypes.js';

/** At most one error-triggered probe per this interval (ADR-0009 rule 1's cadence). */
export const REPROBE_MIN_INTERVAL_MS = 10_000;

export interface InputCodecSource {
    /** The module's own per-consumer edge socket on the producer. */
    socketPath: string;
    /** The producer's display name, for the log. */
    producer: string;
}

/** The bus source wired to `portId`: the module's own edge socket and the producer's name. */
export function busInputSource(
    services: ModuleServices | null | undefined,
    portId: string,
): InputCodecSource | undefined {
    const router = services?.mediaRouter;
    if (!router) return undefined;
    const s = router.getModuleBusSource(services.instanceId, portId);
    return s && { socketPath: s.socketPath, producer: router.moduleName(s.sourceModuleId) };
}

interface Log {
    info(obj: unknown, msg?: string): void;
    warn(obj: unknown, msg?: string): void;
}

export interface InputCodecWatchHooks {
    probe(socketPath: string): Promise<ProbeResult>;
    source(): InputCodecSource | undefined;
    /** The module's own stop / start (`onStop` / `onStart`). */
    stop(): Promise<void>;
    start(): Promise<void>;
    /** Health error naming an undecodable input codec. */
    setDiagnosis(text: string): void;
    log(): Log;
    now?(): number;
}

/** What the runner's `error` event carries (both runners put GStreamer's debug text in `debug`). */
interface RunnerError {
    debug?: unknown;
}

interface ErrorSource {
    on(event: 'error', listener: (data: RunnerError) => void): unknown;
}

const CODEC_NAMES: Record<string, string> = {
    h264: 'H.264',
    h265: 'H.265',
    mpeg1: 'MPEG-1',
    mpeg2: 'MPEG-2',
    av1: 'AV1',
};

const codecName = (codec: string): string => CODEC_NAMES[codec] ?? codec;

export class InputCodecWatch {
    /** The answer the running build was made from (null: not probed). */
    private probed: ProbeResult | null = null;
    /** An error-triggered probe's answer, handed to the restart's own start. */
    private pending: ProbeResult | null = null;
    private diagnosis: string | null = null;
    private lastReport = '';
    private probing = false;
    private restarting = false;
    private lastProbeAt = Number.NEGATIVE_INFINITY;
    /** Bumped per attach: an error or probe answer from an earlier pipeline is ignored. */
    private generation = 0;
    private selfStopping = false;
    private externalStop = false;
    /** A failed restart's retry (it may have left the module down: no pipeline, no errors). */
    private retryTimer: ReturnType<typeof setTimeout> | null = null;

    constructor(private readonly hooks: InputCodecWatchHooks) {}

    /** First in the module's `onStart`: the codec the build decodes. */
    async beforeStart(): Promise<void> {
        this.externalStop = false;
        const src = this.hooks.source();
        const result = this.pending ?? (src ? await this.hooks.probe(src.socketPath) : null);
        this.pending = null;
        this.probed = result;
        this.diagnosis =
            result && this.undecodable(result.codec) ? this.diagnosisFor(result.codec) : null;
        if (src && result) this.report(result, src);
    }

    /** First in the module's `onStop`: our own stop consumes the token, any other is external. */
    noteStop(): void {
        if (!this.selfStopping) {
            this.externalStop = true;
            this.pending = null;
            this.cancelRetry();
        }
        this.selfStopping = false;
        this.generation++;
    }

    /** Stopped from outside since the last start: re-checked after the module's start awaits. */
    get stopped(): boolean {
        return this.externalStop;
    }

    /** The chain to build: the probed H.264/H.265, else H.264 (the fallback). */
    codec(): InputCodec {
        const c = this.probed?.codec;
        return isInputCodec(c) ? c : 'h264';
    }

    /** For the module's input status: the answer the running chain was built from. */
    statusCodec(): string {
        const c = this.probed?.codec;
        if (isInputCodec(c)) return c;
        if (!c || c === 'unknown') return 'h264 (assumed)';
        return `${c} (not decodable)`;
    }

    /** After `super.onStart()`: watch this start's pipeline (none when nothing was built). */
    attach(child: ErrorSource | null | undefined): void {
        if (!child) return;
        const generation = ++this.generation;
        child.on('error', (data) => this.onPipelineError(data, generation));
    }

    private onPipelineError(data: RunnerError | null | undefined, generation: number): void {
        if (generation !== this.generation || this.externalStop || this.restarting) return;
        const debug = data?.debug;
        if (typeof debug !== 'string' || !debug.includes('not-linked')) return;
        if (this.diagnosis) this.hooks.setDiagnosis(this.diagnosis);
        this.background(this.reprobe(generation));
    }

    /** A self-started task's failure is logged, never left as an unhandled rejection. */
    private background(task: Promise<void>): void {
        task.catch((err: unknown) => this.hooks.log().warn({ err }, 'Input-codec watch failed'));
    }

    private async reprobe(generation: number): Promise<void> {
        const now = this.hooks.now?.() ?? Date.now();
        if (this.probing || now - this.lastProbeAt < REPROBE_MIN_INTERVAL_MS) return;
        const src = this.hooks.source();
        if (!src) return;
        this.probing = true;
        this.lastProbeAt = now;
        let result: ProbeResult;
        try {
            result = await this.hooks.probe(src.socketPath);
        } finally {
            this.probing = false;
        }
        if (generation !== this.generation || this.externalStop || this.restarting) return;
        this.report(result, src);
        if (isInputCodec(result.codec)) {
            this.diagnosis = null;
            if (result.codec === this.codec()) return;
            this.pending = result;
            await this.restart();
        } else if (result.codec !== 'unknown') {
            this.diagnosis = this.diagnosisFor(result.codec);
            this.hooks.setDiagnosis(this.diagnosis);
        }
    }

    /** Stop and start the module; the start builds from `pending`. */
    private async restart(): Promise<void> {
        const log = this.hooks.log();
        this.cancelRetry();
        this.restarting = true;
        try {
            this.selfStopping = true;
            try {
                await this.hooks.stop();
            } finally {
                // `noteStop` consumes the token; clear it here too, so a throw on the way in
                // can never leave a later external stop looking like our own.
                this.selfStopping = false;
            }
            if (this.externalStop) {
                this.pending = null;
                log.info('Module stopped mid-restart — abandoning the input-codec restart');
                return;
            }
            await this.hooks.start();
        } catch (err) {
            // A throw can leave the module down (a failing stop skips the start), and a module
            // with no pipeline raises no error to retry on: retry once the interval is up.
            log.warn({ err }, 'Input-codec restart failed — retrying in 10 s');
            if (!this.externalStop) {
                this.retryTimer = setTimeout(() => {
                    this.retryTimer = null;
                    if (!this.externalStop) this.background(this.restart());
                }, REPROBE_MIN_INTERVAL_MS);
            }
        } finally {
            this.restarting = false;
        }
    }

    private cancelRetry(): void {
        if (this.retryTimer) clearTimeout(this.retryTimer);
        this.retryTimer = null;
    }

    private undecodable(codec: string): boolean {
        return codec !== 'unknown' && !isInputCodec(codec);
    }

    private diagnosisFor(codec: string): string {
        return `Input video is ${codecName(codec)} — the Transcoder decodes H.264 and H.265`;
    }

    /** One log line per change of producer or answer (B-201). */
    private report({ codec, rawCaps }: ProbeResult, { producer }: InputCodecSource): void {
        const key = `${producer}|${codec}`;
        if (key === this.lastReport) return;
        this.lastReport = key;
        const log = this.hooks.log();
        const is = `Input video from ${producer} is ${codecName(codec)}`;
        if (codec === 'unknown') {
            log.info(
                { producer },
                `No video from ${producer} yet — decoding as H.264 until it identifies`,
            );
        } else if (isInputCodec(codec)) {
            log.info({ producer, codec }, is);
        } else {
            log.warn(
                { producer, codec, caps: rawCaps },
                `${is} — not decodable (H.264 and H.265 only)`,
            );
        }
    }
}
