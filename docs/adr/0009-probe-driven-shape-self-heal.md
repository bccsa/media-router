# ADR-0009: Probe-driven pipeline shape re-probes on a timer and self-restarts ONLY from the fallback

A module whose pipeline shape is chosen from a probe of an upstream property
(codec, channel count, resolution) must not depend on that probe succeeding at
start time. Two rules:

1. **Re-probe on a low-rate timer** (10 s) whenever the start-time probe failed
   to identify the property, re-asserting the degraded health warning on every
   tick, until the source identifies itself.
2. **Self-restart ONLY from the degraded/fallback state.** A restart out of a
   healthy, correctly-shaped pipeline stays forbidden.

## Why

The start-time probe races the engine's own startup. `audio-transcoder` probes
its input codec once in `onStart`; on a cold boot the upstream `ts-splitter` is
usually not producing yet, so the probe returned `unknown` and the module built
the generic `decodebin` fallback. Field failure (Pi, 2026-08): that fallback
never produced the module's output socket, so the entire downstream chain stayed
wedged until a human restarted the transcoder. "Restart the module to re-probe"
is not a recovery strategy for an unattended broadcast box — the module has
everything it needs to recover itself.

Rule 2 is the constraint that makes rule 1 safe. A transcoder restart drops its
output socket and rebuilds its encoders, interrupting **every** downstream
consumer; [[0005]] rejects `preserveSourceTimeline`'s error-out-and-re-latch for
exactly that cost ("rebuilds a transcoder's encoders over an event the contract
absorbs for free"). Restarting out of the fallback trades one interruption for a
chain that works; restarting a healthy pipeline is pure interruption. So the
guard is a precondition on the restart itself, re-checked on entry to every
cycle — not merely a property of the caller.

## Consequences

- The degraded health warning names the cadence, not a manual action
  (`… re-probing every 10s until the source identifies`), because
  `GstPluginBase` sets health to `ok` on every PLAYING transition — the tick's
  re-assertion is what keeps the warning visible, and it must stay truthful.
- Restart cycles are coalesced (in-progress latch + ONE queued follow-up — the
  `VideoPlayerModule.restartPipeline` pattern, extracted here as
  `coalescedRestart.ts`), and the queued cycle re-checks the fallback
  precondition — so a trigger arriving just as the codec lands cannot bounce the
  pipeline that trigger just fixed.
- **A stopped module is never started by the self-heal**, across the whole cycle
  and not merely the probe: ticks never overlap, a stop landing mid-probe
  abandons that tick's answer, and an EXTERNAL stop — any `onStop` the cycle did
  not make itself — latches. The latch is re-checked immediately before the
  cycle's `onStart`, which aborts instead of reviving a module the engine just
  stopped (the window between the fallback guard and the start is real: the
  cycle's own teardown is `await`ed). It clears on the next external start, so an
  ordinary stop→start behaves exactly like a first start.
- The wait is unbounded by design, **including across failures**: a cycle that
  throws re-arms the loop whenever the module is still degraded and still
  running, so the next tick retries. Otherwise one failed teardown ends the
  self-heal and leaves the module permanently degraded — the original field
  failure with extra steps. A source that never appears costs one short
  `gst-launch` probe every 10 s and keeps a `warning`, which is the honest state.

## References

- `plugins/audio-transcoder/engine/reprobeLoop.ts` — the loop;
  `AudioTranscoderModule.restartCycle` holds the rule-2 guard and the
  external-stop latch, and `coalescedRestart.ts` holds the reusable
  latch-and-follow-up machinery.
- [[0005]] — the restart cost this trades against.
- [[0010]] — the sibling decision from the same change-set: the bus gate defers
  work instead of dropping it, and its warning names the module.

## Amendment 2026-11-02 — one line per change, and the wait named (B-201)

Rule 1's ticks no longer log: the probe writes nothing per run, and the
transcoder logs its first result, then only a change (audio found, lost
again, another producer), naming the modules by display name. The degraded
warning names the wait: with no audio at all, "No source — waiting for audio
from <producer> (checked every 10 s)"; audio of a codec no classifier knows
keeps the text above. Field: on ZA-SCC-FRA-Master01 (2026-10-30) every
warning of 10:19-10:20Z in the engine's 1000-line log was the probe's
"No audio caps detected". (`plugins/audio-transcoder/engine/probeReport.ts`;
`AudioTranscoderModule.probeLog.test.ts`.)

## Amendment 2026-12-10 — the video Transcoder: the error is the re-probe trigger (#858)

The video Transcoder now probes its input's video codec at start
(`plugins/transcoder/engine/videoCodecProbe.ts`) and builds the H.264 or H.265
decode chain from it. Its fallback, when nothing is identified, is the H.264
chain. Rule 1's timer does not apply to it: that timer exists because the audio
fallback (`decodebin`) can wedge **silently**, while a video chain for the wrong
codec fails **loudly**. The demux's video pad does not link, and the stream
stops with "reason not-linked" on the first PMT and again on every
`restartOnError` replay. So the error is the trigger: a not-linked error
re-probes, at most one probe at a time and one per 10 s (rule 1's cadence), and
the start probe does not count against that limit. An idle source raises no
error and costs no probe.

Rule 2 is **broadened** for this module: a self-restart is allowed from the
fallback, or from an erroring pipeline that the probe proves mis-shaped (an
H.264/H.265 answer different from the built chain). A pipeline that is not
erroring is never restarted. A same-codec answer, or none, leaves the error to
the runner's replay. An undecodable codec (MPEG-2, AV1…) gets a health error
naming it and no restart. The restart reuses its probe's answer for the new
build. The external-stop latch is the audio transcoder's.
(`plugins/transcoder/engine/inputCodec.ts`; `inputCodec.test.ts`.)

The in-pipeline `tsProbe` was rejected as the trigger. Its tee ahead of the
demux masks the demux's not-linked, so a wrong-codec pipeline would sit
silently at health ok, which is the failure this ADR exists to prevent.
