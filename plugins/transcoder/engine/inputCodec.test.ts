import { EventEmitter } from 'node:events';
import { describe, it, expect, vi, afterEach } from 'vitest';
import type { ProbeResult } from '@media-router/engine';
import { busInputSource, InputCodecWatch, REPROBE_MIN_INTERVAL_MS } from './inputCodec.js';

const NOT_LINKED = {
    message: 'Internal data stream error.',
    debug: '../libs/gst/base/gstbasesrc.c(3187): gst_base_src_loop (): /GstPipeline:pipeline0/GstUnixFdSrc:unixfdsrc0:\nstreaming stopped, reason not-linked (-1)',
};
const answer = (codec: string): ProbeResult => ({
    codec,
    rawCaps: codec === 'unknown' ? '' : `video/x-${codec}`,
});

const flush = async (): Promise<void> => {
    for (let i = 0; i < 20; i++) await Promise.resolve();
};

/** A watch wired the way TranscoderModule wires it: stop/start call back into the watch. */
function rig(answers: string[]) {
    let clock = 0;
    const queue = [...answers];
    const probe = vi.fn(async (_socketPath: string) => answer(queue.shift() ?? 'unknown'));
    const log = { info: vi.fn(), warn: vi.fn() };
    let child: EventEmitter | null = null;
    const hooks = {
        probe,
        source: vi.fn(() => ({ socketPath: '/tmp/mr-bus-41000-e1.sock', producer: 'TS Splitter' })),
        stop: vi.fn(async () => watch.noteStop()),
        start: vi.fn(async () => {
            await watch.beforeStart();
            child = new EventEmitter();
            watch.attach(child);
        }),
        setDiagnosis: vi.fn(),
        log: () => log,
        now: () => clock,
    };
    const watch = new InputCodecWatch(hooks);
    return {
        watch,
        hooks,
        probe,
        log,
        /** The module's first start. */
        start: () => hooks.start(),
        error: (data: unknown = NOT_LINKED) => child?.emit('error', data),
        advance: (ms: number) => {
            clock += ms;
        },
    };
}

afterEach(() => vi.useRealTimers());

describe('InputCodecWatch at start', () => {
    it('probes its own edge socket and builds the probed codec', async () => {
        const r = rig(['h265']);
        await r.start();
        expect(r.probe).toHaveBeenCalledWith('/tmp/mr-bus-41000-e1.sock');
        expect(r.watch.codec()).toBe('h265');
        expect(r.watch.statusCodec()).toBe('h265');
        expect(r.log.info).toHaveBeenCalledWith(
            expect.anything(),
            'Input video from TS Splitter is H.265',
        );
    });

    it('falls back to H.264 when nothing is identified', async () => {
        const r = rig(['unknown']);
        await r.start();
        expect(r.watch.codec()).toBe('h264');
        expect(r.watch.statusCodec()).toBe('h264 (assumed)');
    });

    it('falls back to H.264 for an undecodable codec and names it', async () => {
        const r = rig(['mpeg2', 'mpeg2']);
        await r.start();
        expect(r.watch.codec()).toBe('h264');
        expect(r.watch.statusCodec()).toBe('mpeg2 (not decodable)');
        r.error();
        // Set again synchronously on the error, ahead of the re-probe.
        expect(r.hooks.setDiagnosis).toHaveBeenCalledWith(
            'Input video is MPEG-2 — the Transcoder decodes H.264 and H.265',
        );
    });

    it('builds H.264 without probing when nothing is wired', async () => {
        const r = rig([]);
        r.hooks.source.mockReturnValue(undefined as never);
        await r.start();
        expect(r.probe).not.toHaveBeenCalled();
        expect(r.watch.codec()).toBe('h264');
    });
});

describe('InputCodecWatch self-heal', () => {
    it('restarts once onto the probed codec, reusing the probe for the new build', async () => {
        const r = rig(['unknown', 'h265']); // boot race, then the source shows H.265
        await r.start();
        r.error();
        await flush();
        expect(r.hooks.stop).toHaveBeenCalledTimes(1);
        expect(r.hooks.start).toHaveBeenCalledTimes(2);
        expect(r.probe).toHaveBeenCalledTimes(2); // the restart's start did not probe again
        expect(r.watch.codec()).toBe('h265');
    });

    it('heals a codec change mid-life in either direction', async () => {
        const r = rig(['h265', 'h264']);
        await r.start();
        r.error();
        await flush();
        expect(r.watch.codec()).toBe('h264');
        expect(r.hooks.stop).toHaveBeenCalledTimes(1);
    });

    it('leaves a same-codec error and an unidentified answer to the runner', async () => {
        const r = rig(['h264', 'h264', 'unknown']);
        await r.start();
        r.error();
        await flush();
        r.advance(REPROBE_MIN_INTERVAL_MS);
        r.error();
        await flush();
        expect(r.probe).toHaveBeenCalledTimes(3);
        expect(r.hooks.stop).not.toHaveBeenCalled();
    });

    it('ignores errors that are not not-linked, or carry no debug', async () => {
        const r = rig(['h264']);
        await r.start();
        r.error({ message: 'Internal data stream error.', debug: 'reason not-negotiated (-4)' });
        r.error({ message: 'Runner exited', kind: 'runner_exit' });
        r.error(null);
        await flush();
        expect(r.probe).toHaveBeenCalledTimes(1);
    });

    it('re-probes at most once per interval and never two at a time', async () => {
        const r = rig(['h264']);
        await r.start();
        let release: (v: ProbeResult) => void = () => {};
        r.probe.mockImplementationOnce(() => new Promise((res) => (release = res)));
        r.error();
        r.advance(REPROBE_MIN_INTERVAL_MS);
        r.error(); // the first is still running
        expect(r.probe).toHaveBeenCalledTimes(2);
        release(answer('h264'));
        await flush();
        r.error(); // the interval since the last probe's start is up
        expect(r.probe).toHaveBeenCalledTimes(3);
        await flush();
        r.error(); // within the interval of that probe
        expect(r.probe).toHaveBeenCalledTimes(3);
        r.advance(REPROBE_MIN_INTERVAL_MS);
        r.error();
        expect(r.probe).toHaveBeenCalledTimes(4);
    });

    it('names an undecodable codec seen mid-life without restarting, and heals a later switch', async () => {
        const r = rig(['h264', 'mpeg2', 'h265']);
        await r.start();
        r.error();
        await flush();
        expect(r.hooks.setDiagnosis).toHaveBeenCalledTimes(1);
        expect(r.hooks.stop).not.toHaveBeenCalled();
        r.error(); // every replay's error sets it again
        expect(r.hooks.setDiagnosis).toHaveBeenCalledTimes(2);
        r.advance(REPROBE_MIN_INTERVAL_MS);
        r.error();
        await flush();
        expect(r.watch.codec()).toBe('h265');
    });

    it('never starts a module stopped from outside during its restart', async () => {
        const r = rig(['h264', 'h265']);
        await r.start();
        r.hooks.stop.mockImplementationOnce(async () => {
            r.watch.noteStop(); // our own stop
            r.watch.noteStop(); // the engine's, landing meanwhile
        });
        r.error();
        await flush();
        expect(r.hooks.start).toHaveBeenCalledTimes(1);
        expect(r.log.info).toHaveBeenCalledWith(
            'Module stopped mid-restart — abandoning the input-codec restart',
        );
    });

    it('ignores errors from the pipeline of an earlier start', async () => {
        const r = rig(['h264']);
        await r.start();
        const old = new EventEmitter();
        r.watch.attach(old); // a later pipeline replaces it
        r.watch.attach(new EventEmitter());
        old.emit('error', NOT_LINKED);
        await flush();
        expect(r.probe).toHaveBeenCalledTimes(1);
    });

    it('is safe with no pipeline', () => {
        const r = rig([]);
        expect(() => r.watch.attach(null)).not.toThrow();
    });

    it('retries a failed restart after the interval, unless stopped from outside', async () => {
        vi.useFakeTimers();
        const r = rig(['h264', 'h265']);
        await r.start();
        r.hooks.stop.mockImplementationOnce(async () => {
            r.watch.noteStop();
            throw new Error('teardown failed');
        });
        r.error();
        await flush();
        expect(r.hooks.start).toHaveBeenCalledTimes(1);
        await vi.advanceTimersByTimeAsync(REPROBE_MIN_INTERVAL_MS);
        expect(r.hooks.start).toHaveBeenCalledTimes(2);
        expect(r.watch.codec()).toBe('h265');

        const s = rig(['h264', 'h265', 'h264']);
        await s.start();
        s.hooks.stop.mockImplementationOnce(async () => {
            s.watch.noteStop();
            throw new Error('teardown failed');
        });
        s.error();
        await flush();
        s.watch.noteStop(); // disabled by the operator
        expect(s.watch.stopped).toBe(true);
        await vi.advanceTimersByTimeAsync(REPROBE_MIN_INTERVAL_MS);
        expect(s.hooks.start).toHaveBeenCalledTimes(1);
        // Enabled again later, on an H.264 source: a fresh probe, not the abandoned H.265 answer.
        await s.start();
        expect(s.probe).toHaveBeenCalledTimes(3);
        expect(s.watch.codec()).toBe('h264');
        expect(s.watch.stopped).toBe(false);
    });

    it('logs a failing probe instead of leaving an unhandled rejection', async () => {
        const r = rig(['h264']);
        await r.start();
        r.probe.mockRejectedValueOnce(new Error('probe hook threw'));
        r.error();
        await flush();
        expect(r.log.warn).toHaveBeenCalledWith(
            { err: expect.any(Error) },
            'Input-codec watch failed',
        );
        expect(r.hooks.stop).not.toHaveBeenCalled();
    });

    it('logs each answer once per change', async () => {
        const r = rig(['h264', 'h264', 'h264']);
        await r.start();
        r.error();
        await flush();
        r.advance(REPROBE_MIN_INTERVAL_MS);
        r.error();
        await flush();
        expect(r.log.info).toHaveBeenCalledTimes(1);
    });
});

describe('busInputSource', () => {
    it('is the module edge socket and the producer name, or undefined', () => {
        const router = {
            getModuleBusSource: vi.fn((_id: string, port: string) =>
                port === 'mpegts-in'
                    ? { port: 41000, socketPath: '/tmp/e.sock', sourceModuleId: 'split-1' }
                    : undefined,
            ),
            moduleName: (id: string) => (id === 'split-1' ? 'TS Splitter' : id),
        };
        const services = { instanceId: 'tc-1', mediaRouter: router } as never;
        expect(busInputSource(services, 'mpegts-in')).toEqual({
            socketPath: '/tmp/e.sock',
            producer: 'TS Splitter',
        });
        expect(busInputSource(services, 'subtitles-in')).toBeUndefined();
        expect(busInputSource(null, 'mpegts-in')).toBeUndefined();
    });
});
