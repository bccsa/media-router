/**
 * Start-time probe of the transcoder input's VIDEO codec (#858): which decode chain to
 * build (`transcoderDecode.ts`). The video sibling of the engine's audio-only
 * `probeMpegTsStream`; plugin-local while the transcoder is its only user.
 *
 * `gst-launch-1.0 -v unixfdsrc socket-path=<edge> ! parsebin ! fakesink`, read line by line:
 * - `parsebin` straight on the TS (no `tsdemux !` ahead of it) plugs a parser for EVERY
 *   stream, and `-v` prints each parser's sink caps — the codec from the PMT, before any SPS.
 *   `tsdemux ! fakesink` prints only the pad fakesink took, so an A/V feed with the audio PID
 *   first never showed its video.
 * - The first `video/` caps line printed is the CONTAINER (the bus pins
 *   `video/mpegts, systemstream=true`): container lines are skipped.
 * - No `num-buffers`: relay producers (srt-input) send 1316 B buffers, so a buffer count can
 *   end before a PMT. The child is killed on the first video codec line or at the timeout.
 *   A splitter port repeats its PSI every 40 packets: the answer comes in ~0.2-0.3 s.
 * - The module's start waits for the answer, so the timeout is short: an idle source holds
 *   a start (and the engine's lifecycle queue) at most 1.5 s. A miss builds the H.264
 *   fallback, and an H.265 source then heals on its first not-linked error (`inputCodec.ts`).
 *
 * Never rejects; `codec: 'unknown'` = no video seen (an idle or absent source). A video codec
 * the transcoder cannot decode (MPEG-2, AV1…) is returned as itself — a diagnosis, not unknown.
 * Logs nothing: the module reports the result once per change (B-201).
 */

import { spawn } from 'node:child_process';
import { capsStreamInfo } from '@media-router/engine';
import type { ProbeResult } from '@media-router/engine';

export const VIDEO_PROBE_TIMEOUT_MS = 1500;

const UNKNOWN: ProbeResult = { codec: 'unknown', rawCaps: '' };

/** The video codec on one line of `gst-launch -v` output, or null (no caps, not video, the
 *  container). Codec ids follow `capsStreamInfo` (h264/h265/av1); `video/mpeg` → mpeg1/mpeg2. */
export function videoCodecFromLine(line: string): ProbeResult | null {
    const m = line.match(/caps\s*=\s*(video\/[^\n]+)/);
    if (!m) return null;
    const caps = m[1].trim();
    const name = caps.split(/[,;]/, 1)[0].trim();
    if (name === 'video/mpegts' || caps.includes('systemstream=(boolean)true')) return null;
    const known = capsStreamInfo(caps).codec;
    if (known) return { codec: known, rawCaps: caps };
    if (name === 'video/mpeg') {
        const version = caps.match(/mpegversion=\(int\)(\d+)/)?.[1];
        return { codec: version ? `mpeg${version}` : 'mpeg', rawCaps: caps };
    }
    return { codec: name.replace(/^video\/(x-)?/, '') || 'unknown', rawCaps: caps };
}

export function probeVideoCodec(
    socketPath: string,
    timeoutMs = VIDEO_PROBE_TIMEOUT_MS,
): Promise<ProbeResult> {
    return new Promise((resolve) => {
        let done = false;
        let child: ReturnType<typeof spawn>;
        try {
            child = spawn(
                'gst-launch-1.0',
                ['-v', 'unixfdsrc', `socket-path=${socketPath}`, '!', 'parsebin', '!', 'fakesink'],
                { stdio: ['ignore', 'pipe', 'pipe'] },
            );
        } catch {
            // A synchronous spawn failure (EAGAIN, ENOMEM…): no answer, as an absent binary.
            resolve(UNKNOWN);
            return;
        }
        const timer = setTimeout(() => finish(UNKNOWN), timeoutMs);
        const finish = (result: ProbeResult): void => {
            if (done) return;
            done = true;
            clearTimeout(timer);
            try {
                child.kill('SIGKILL');
            } catch {
                /* already gone */
            }
            resolve(result);
        };
        // One line buffer per stream: -v output is on stdout, but never splice a stderr
        // fragment into a stdout line.
        const lines = (): ((chunk: Buffer | string) => void) => {
            let partial = '';
            return (chunk) => {
                const parts = (partial + chunk.toString()).split('\n');
                partial = parts.pop() ?? '';
                for (const line of parts) {
                    const hit = videoCodecFromLine(line);
                    if (hit) return finish(hit);
                }
                if (partial.length > 65536) partial = '';
            };
        };
        child.stdout?.on('data', lines());
        child.stderr?.on('data', lines());
        child.on('error', () => finish(UNKNOWN));
        child.on('close', () => finish(UNKNOWN));
    });
}
