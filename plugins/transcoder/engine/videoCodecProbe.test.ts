import { EventEmitter } from 'node:events';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// Capture gst-launch invocations instead of spawning anything.
const spawnMock = vi.hoisted(() => vi.fn());
vi.mock('node:child_process', async (importOriginal) => ({
    ...(await importOriginal<typeof import('node:child_process')>()),
    spawn: spawnMock,
}));

import { probeVideoCodec, videoCodecFromLine } from './videoCodecProbe.js';

interface FakeChild extends EventEmitter {
    stdout: EventEmitter;
    stderr: EventEmitter;
    kill: ReturnType<typeof vi.fn>;
}

/** A child whose output the test writes; `kill` records the signal. */
function fakeChild(): FakeChild {
    const child = new EventEmitter() as FakeChild;
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.kill = vi.fn();
    spawnMock.mockReturnValue(child);
    return child;
}

/** What `gst-launch -v … ! parsebin ! fakesink` prints on a bus edge: the container first. */
const PREAMBLE = [
    '/GstPipeline:pipeline0/GstUnixFdSrc:unixfdsrc0.GstPad:src: caps = video/mpegts, systemstream=(boolean)true, packetsize=(int)188',
    '/GstPipeline:pipeline0/GstParseBin:parsebin0/GstTSDemux:tsdemux0.GstPad:sink: caps = video/mpegts, systemstream=(boolean)true, packetsize=(int)188',
].join('\n');
const H265 =
    '/GstPipeline:pipeline0/GstParseBin:parsebin0/GstH265Parse:h265parse0.GstPad:sink: caps = video/x-h265, stream-format=(string)byte-stream';
const H264 =
    '/GstPipeline:pipeline0/GstParseBin:parsebin0/GstH264Parse:h264parse0.GstPad:sink: caps = video/x-h264, stream-format=(string)byte-stream';
const MPEG2 =
    '/GstPipeline:pipeline0/GstParseBin:parsebin0/GstMpegvideoParse:mpegvideoparse0.GstPad:sink: caps = video/mpeg, mpegversion=(int)2, systemstream=(boolean)false';
const AAC =
    '/GstPipeline:pipeline0/GstParseBin:parsebin0/GstAacParse:aacparse0.GstPad:sink: caps = audio/mpeg, mpegversion=(int)4, stream-format=(string)adts';

describe('videoCodecFromLine', () => {
    it('skips the container and non-video lines', () => {
        for (const line of PREAMBLE.split('\n')) expect(videoCodecFromLine(line)).toBeNull();
        expect(videoCodecFromLine(AAC)).toBeNull();
        expect(videoCodecFromLine('Setting pipeline to PLAYING ...')).toBeNull();
    });

    it('names H.264, H.265, MPEG-2 and other video caps', () => {
        expect(videoCodecFromLine(H264)?.codec).toBe('h264');
        expect(videoCodecFromLine(H265)?.codec).toBe('h265');
        expect(videoCodecFromLine(MPEG2)?.codec).toBe('mpeg2');
        expect(
            videoCodecFromLine('x: caps = video/x-av1, stream-format=(string)obu-stream')?.codec,
        ).toBe('av1');
        expect(videoCodecFromLine('x: caps = video/x-vp9')?.codec).toBe('vp9');
        expect(videoCodecFromLine(H265)?.rawCaps).toBe(
            'video/x-h265, stream-format=(string)byte-stream',
        );
    });
});

describe('probeVideoCodec', () => {
    beforeEach(() => {
        spawnMock.mockReset();
        vi.useFakeTimers();
    });
    afterEach(() => vi.useRealTimers());

    it('runs parsebin straight on the edge socket, with no buffer count', async () => {
        const child = fakeChild();
        const p = probeVideoCodec('/tmp/mr-bus-41000-abc.sock');
        child.stdout.emit('data', `${PREAMBLE}\n${H265}\n`);
        await p;
        const [cmd, args] = spawnMock.mock.calls[0];
        expect(cmd).toBe('gst-launch-1.0');
        expect(args.join(' ')).toBe(
            '-v unixfdsrc socket-path=/tmp/mr-bus-41000-abc.sock ! parsebin ! fakesink',
        );
    });

    it.each([
        ['h265', H265],
        ['h264', H264],
        ['mpeg2', MPEG2],
    ])('reads %s past the container lines and kills the child at once', async (codec, line) => {
        const child = fakeChild();
        const p = probeVideoCodec('/s.sock');
        child.stdout.emit('data', `${PREAMBLE}\n`);
        expect(child.kill).not.toHaveBeenCalled();
        child.stdout.emit('data', `${line}\n`);
        expect((await p).codec).toBe(codec);
        expect(child.kill).toHaveBeenCalledWith('SIGKILL');
    });

    it('finds the video when the audio stream is printed first', async () => {
        const child = fakeChild();
        const p = probeVideoCodec('/s.sock');
        child.stdout.emit('data', `${PREAMBLE}\n${AAC}\n`);
        child.stdout.emit('data', `${H265}\n`);
        expect((await p).codec).toBe('h265');
    });

    it('joins a line split across chunks', async () => {
        const child = fakeChild();
        const p = probeVideoCodec('/s.sock');
        child.stdout.emit('data', H265.slice(0, 40));
        child.stdout.emit('data', `${H265.slice(40)}\n`);
        expect((await p).codec).toBe('h265');
    });

    it('is unknown with only audio, at the default 1.5 s timeout, and kills the child', async () => {
        const child = fakeChild();
        const p = probeVideoCodec('/s.sock');
        child.stdout.emit('data', `${PREAMBLE}\n${AAC}\n`);
        await vi.advanceTimersByTimeAsync(1499);
        expect(child.kill).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(1);
        expect(await p).toEqual({ codec: 'unknown', rawCaps: '' });
        expect(child.kill).toHaveBeenCalled();
    });

    it('is unknown when gst-launch exits or cannot start', async () => {
        const exits = fakeChild();
        const p1 = probeVideoCodec('/s.sock');
        exits.emit('close', 1);
        expect((await p1).codec).toBe('unknown');

        const missing = fakeChild();
        const p2 = probeVideoCodec('/s.sock');
        missing.emit('error', new Error('spawn gst-launch-1.0 ENOENT'));
        expect((await p2).codec).toBe('unknown');
    });

    it('resolves unknown, never rejects, when spawn itself throws', async () => {
        spawnMock.mockImplementationOnce(() => {
            throw new Error('spawn EAGAIN');
        });
        await expect(probeVideoCodec('/s.sock')).resolves.toEqual({
            codec: 'unknown',
            rawCaps: '',
        });
    });
});
