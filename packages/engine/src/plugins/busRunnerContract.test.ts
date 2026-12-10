import { describe, it, expect } from 'vitest';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
    BUS_TS_CAPS,
    BUS_WATCHDOG_PREFIX,
    buildBusSink,
    buildBusSrc,
    busTeeName,
    latInName,
    latOutName,
} from './busHelpers.js';
import { INGEST_QUEUE_NAME, buildIngestQueue } from './tsHelpers.js';
import { PROBE_QUEUE_NAMES, QUEUE_OVERRUN_EVENT, WATCHED_QUEUE_NAMES } from './queueOverrun.js';
import { OUTPUT_QUEUE_NAME } from './outputSink.js';
import { EGRESS_ELEMENT, buildEgressWriter, egressBusReports } from './egressTiming.js';

/**
 * Cross-language contract pins between the TS bus helpers and the python
 * gst runner. These literals live on both sides of a process boundary — a
 * rename on one side silently breaks stall tagging / fan-out addressing on
 * the other, so pin them here.
 */
const runnerSource = readFileSync(
    join(__dirname, '..', 'child-process', 'gst-pipeline-runner.py'),
    'utf8',
);
/**
 * The egress-stamper subsystem the runner imports (`gst_bus_stamper.py` and the
 * two modules it is split across — lazy arm and lifecycle, the native splice,
 * what the element's messages become). Same process, same contracts; they are
 * separate files only because the runner has no business being 3600 lines.
 *
 * Read as one string: every claim below is about the SUBSYSTEM, so which of its
 * files satisfies a given one is an internal detail that may move. What must
 * not move is the module the runner imports — `gst_bus_stamper`.
 */
const STAMPER_FILES = ['gst_bus_stamper.py', 'gst_stamp_native.py', 'gst_stamp_events.py'];
/** The element both runners splice (plugins/mpegts-core/native/mrtsstamp). */
const elementSource = readFileSync(
    join(__dirname, '../../../../plugins/mpegts-core/native/mrtsstamp/gstmrtsstamp.cpp'),
    'utf8',
);
const stamperSource = STAMPER_FILES.map((f) =>
    readFileSync(join(__dirname, '..', 'child-process', f), 'utf8'),
).join('\n');
/** Claims that may be satisfied by either half of the runner process. */
const runnerProcess = runnerSource + stamperSource;

describe('bus helpers ↔ gst-pipeline-runner contracts', () => {
    it('the runner tags watchdog errors by the exact BUS_WATCHDOG_PREFIX', () => {
        // on_bus_message: element.startswith("buswd") → kind: 'bus_stall'.
        expect(runnerSource).toContain(`element.startswith("${BUS_WATCHDOG_PREFIX}")`);
        expect(runnerSource).toContain('"kind": "bus_stall"');
    });

    it('buildBusSrc watchdog names match what the runner tags', () => {
        const fragment = buildBusSrc({ port: 41000, name: 'busin_x', stallTimeoutMs: 5000 });
        const name = /watchdog name=(\S+)/.exec(fragment)?.[1] ?? '';
        expect(name.startsWith(BUS_WATCHDOG_PREFIX)).toBe(true);
    });

    it('the input stall watch is gone from both runners (a dark mux input is gapped and rejoins)', () => {
        // House-clock part 4.6: the muxer's aligners replace the restart on a dark input.
        const childProcess = readFileSync(
            join(__dirname, '..', 'child-process', 'GstChildProcess.ts'),
            'utf8',
        );
        const native = readFileSync(
            join(__dirname, '..', '..', 'native', 'mr-gst-runner', 'runner.cpp'),
            'utf8',
        );
        for (const source of [childProcess, runnerSource, native]) {
            expect(source).not.toContain('inputStallWatch');
        }
        expect(existsSync(join(__dirname, '..', 'child-process', 'gst_input_stall_watch.py'))).toBe(
            false,
        );
    });

    it('the runner group-bind workaround for the removed UDP bus is gone', () => {
        expect(runnerSource).not.toContain('_isolate_loopback_bus_udpsrc');
    });

    it('fan-out tee names are addressable from the port alone (bus_attach contract)', () => {
        // BusFanoutCoordinator sends busTeeName(port); the runner resolves the
        // tee by that name. The tee must appear verbatim in the producer
        // fragment so gst names it identically.
        expect(busTeeName(41000)).toBe('busout_41000');
    });

    it('the gst runner handles the bus_attach/bus_detach wire commands', () => {
        // UnixFdFanoutController and BusFanoutCoordinator address producers
        // with these exact command names over stdio.
        expect(runnerSource).toContain('"bus_attach"');
        expect(runnerSource).toContain('"bus_detach"');
    });

    it('the gst runner handles the bus_reinput wire command (live input swap)', () => {
        expect(runnerSource).toContain('"bus_reinput"');
        expect(runnerSource).toContain('def handle_bus_reinput');
        // The tracked-RPC response event GstRunner resolves on.
        expect(runnerSource).toContain('"event": "bus_reinput_done"');
    });

    it('the runner names the source element on every bus error', () => {
        // `element` is the gst bus message's own src name. The video-player's
        // decoder ladder demotes ONLY on errors attributable to the active
        // decoder element, so dropping this field would make every real decoder
        // failure look unattributable and the whole demotion ladder would go
        // dark (see helpers/decoderRuntime.ts → classifyDecoderFailure).
        expect(runnerSource).toContain(
            'element = (src.get_name() or "") if src is not None else ""',
        );
        expect(runnerSource).toContain('"element": element');
    });

    it('the PLAYING watchdog keeps tagging its error `playing_timeout`', () => {
        // Synthesised, not posted by the bus — it names no element. The
        // video-player lists this exact string in SYNTHESISED_ERROR_KINDS so a
        // wedged compositor (never reaches PLAYING → watchdog every 10 s) can't
        // demote a healthy hardware decoder even if the runner ever started
        // forwarding a last-seen element name on it.
        expect(runnerSource).toContain('"kind": "playing_timeout"');
    });

    it('the runner implements the keyframeGate start option', () => {
        // video-player sends `keyframeGate: { decoder }` on every EXPLICIT
        // decoder rung (PipelineDescription contract → GstChildProcess
        // startPayload → runner). The runner must read that exact key and
        // define the installer: silently losing it (the decoderThreadType
        // trap) puts the stateless V4L2 decoders straight back on mid-GOP
        // stream entry, whose failure mode is a kernel D-state hang that
        // takes V4L2 down box-wide until reboot.
        expect(runnerSource).toContain('data.get("keyframeGate")');
        expect(runnerSource).toContain('def _start_keyframe_gate');
        // The gate IS the DELTA_UNIT test — it drops until the first buffer
        // without the flag, then removes itself.
        expect(runnerSource).toContain('Gst.BufferFlags.DELTA_UNIT');
        expect(runnerSource).toContain('Gst.PadProbeReturn.DROP');
    });

    it('the runner puts every pipeline on the house clock', () => {
        // §4.1: `base_time = 0` on a monotonic clock in every process, with no
        // flag to read and no other arm, so `now − PTS` is house lateness.
        expect(runnerSource).toContain('def _apply_contract_clock');
        expect(runnerSource).toContain(
            '    _apply_contract_clock(pipeline, data.get("liveCaptureClock"))\n',
        );
        // The three moves that make running-time ≡ house-clock time (ADR-0005):
        // a fixed monotonic system clock and a pinned timeline.
        expect(runnerSource).toContain('Gst.ClockType.MONOTONIC');
        expect(runnerSource).toContain('pipe.set_start_time(Gst.CLOCK_TIME_NONE)');
        expect(runnerSource).toContain('pipe.set_base_time(0)');
        // …and the live-capture variant that keeps the clock but skips the
        // pinning. The skip must sit BEFORE both pin calls — placed after
        // either one the flag reads as implemented and changes nothing, which
        // is exactly the mis-schedule it exists to fix (video-encoder's
        // `v4l2src ! … ! mpegtsmux` bursting on a Pi4 + ATEM).
        const skipIdx = runnerSource.indexOf('    if live_capture_clock:\n');
        expect(skipIdx).toBeGreaterThan(0);
        expect(skipIdx).toBeLessThan(
            runnerSource.indexOf('pipe.set_start_time(Gst.CLOCK_TIME_NONE)'),
        );
        expect(skipIdx).toBeLessThan(runnerSource.indexOf('pipe.set_base_time(0)'));
    });

    it('there is no net clock arm left in the runner', () => {
        expect(runnerSource).not.toContain('_apply_net_clock');
        expect(runnerSource).not.toContain('GstNet');
    });

    it('the egress stamper arms the tee that bus_attach names (busTeeName contract)', () => {
        // The stamper used to walk the element tree for a `busout_` prefix it
        // held privately, so a rename on the TS side would have left every
        // producer unstamped with nothing to notice it — the pipeline still
        // runs, the wire still flows, and every consumer quietly falls back to
        // arrival timing (ADR-0005's whole failure mode). It now arms the tee
        // `bus_attach` names, which is the same string BusFanoutCoordinator
        // addresses the fan-out branch with: one name, one failure mode.
        expect(busTeeName(41000)).toBe('busout_41000');
        expect(runnerSource).toContain('tee_name = data.get("tee", "")');
        expect(runnerSource).toContain('tee = pipeline.get_by_name(tee_name)');
        expect(runnerSource).toContain('gst_bus_stamper.arm(tee, tee_name)');
        expect(runnerProcess).not.toContain('_BUS_TEE_PREFIX');
    });

    it('the stamper is enabled on every pipeline, before PLAYING, with no policy to read', () => {
        // Enabled before the first buffer moves, because an attach can land
        // the moment the pipeline starts. Identity is the only stamp (WI-P2-3).
        expect(runnerSource).toContain('    gst_bus_stamper.enable(pipeline)\n');
        const armIdx = runnerSource.indexOf('gst_bus_stamper.enable(pipeline)');
        const playIdx = runnerSource.indexOf('ret = pipeline.set_state(Gst.State.PLAYING)');
        expect(armIdx).toBeGreaterThan(0);
        expect(armIdx).toBeLessThan(playIdx);
    });

    it('the stamper is armed lazily — per tee, from the bus_attach path', () => {
        // Arming every busout_* tee at start made a producer pay a per-buffer
        // TS scan for consumers it might not have: measured on .42 (2026-08-12)
        // an idle-but-flowing rist-input with NO edges attached burned 2492
        // ticks/min, 83% of the contract's whole CPU cost. `bus_attach` (this
        // side: BusFanoutCoordinator) is therefore what arms a tee, and the
        // last `bus_detach` is what disarms it — so `enable` on its own must
        // install nothing. The eager tree-walk must not come back.
        expect(runnerProcess).not.toContain('def _install_bus_stampers');
        expect(stamperSource).toContain('def arm(tee, name)');
        expect(stamperSource).toContain('def release(tee_name)');
        expect(runnerSource).toContain('def _release_bus_stamper');
        // Armed from the attach path, before the branch is linked...
        const attachIdx = runnerSource.indexOf('def _try_bus_attach');
        const armIdx = runnerSource.indexOf('gst_bus_stamper.arm(tee, tee_name)', attachIdx);
        const linkIdx = runnerSource.indexOf('tee_src = tee.request_pad_simple', attachIdx);
        expect(armIdx).toBeGreaterThan(attachIdx);
        expect(armIdx).toBeLessThan(linkIdx);
        // ...and released from the teardown path, which is what `bus_detach`
        // (and the stall watchdog's edge reset) funnels through.
        const teardownIdx = runnerSource.indexOf('def _teardown_bus_branch');
        expect(
            runnerSource.indexOf('_release_bus_stamper(entry.get("tee_name"))', teardownIdx),
        ).toBeGreaterThan(teardownIdx);
    });

    it('the element rewrites DTS as well as PTS', () => {
        // tsdemux reads GST_BUFFER_DTS_OR_PTS — DTS first. Stamping PTS alone
        // is silently a no-op end to end (mutation-checked in
        // gst_mrtsstamp_element_test.py's R1: the consumer leaves the stamp).
        expect(elementSource).toContain('GST_BUFFER_PTS(buf) = pos;');
        expect(elementSource).toContain('GST_BUFFER_DTS(buf) = pos;');
    });

    it('the stamper has one backend, resolved scoped, and no python fallback', () => {
        // 1. The plugin is loaded from a SCOPED path — the same two roots
        //    `resolveNativeBinary` uses for the owning plugin — and never via
        //    GST_PLUGIN_PATH, which would scan it into every GStreamer process
        //    on the box.
        expect(stamperSource).toContain('Gst.Plugin.load_file(path)');
        expect(stamperSource).toContain('"mpegts-core", "native", "mrtsstamp", so');
        expect(stamperSource).toContain(
            'os.environ.get("MR_LIBEXEC_DIR") or "/usr/libexec/media-router"',
        );
        expect(runnerProcess).not.toMatch(/environ\[["']GST_PLUGIN_PATH/);
        // 2. A miss is rule 6's alarm (plan ch. 3 part 4.5) and the egress runs
        //    unstamped: no python stamper is left to fall back to, and none of
        //    the stamp's arithmetic is restated in the runner process.
        expect(stamperSource).toContain('emit(gst_native_plugins.alarm("warning", detail))');
        expect(existsSync(join(__dirname, '..', 'child-process', 'gst_stamp_probe.py'))).toBe(
            false,
        );
        expect(runnerProcess).not.toMatch(/Timeline(Stamper|Latch)/);
        expect(stamperSource).not.toContain('import ts_timeline');
        expect(stamperSource).not.toContain('unwrap_near');
        // 3. The started event cannot clear the alarm while the stamper is missing.
        expect(runnerSource).toContain(
            '"timingPlugin": None if gst_bus_stamper.missing() else gst_native_plugins.timing_plugin()',
        );
    });

    it('the native stamper is spliced by element API, leaving the pipeline strings alone', () => {
        // `buildBusSink` is untouched. The element is added between the
        // capsfilter and the tee — BEFORE the fan-out, so one stamp serves
        // every consumer edge and no branch pays a copy for a shared buffer.
        expect(buildBusSink(41000)).toBe(
            'capssetter caps="video/mpegts, systemstream=(boolean)true, packetsize=(int)188" replace=true ! ' +
                'capsfilter caps="video/mpegts, systemstream=(boolean)true, packetsize=(int)188" ! ' +
                'mrlateness name=lat_busout_41000 reference=running-time ! ' +
                'tee name=busout_41000 allow-not-linked=true',
        );
        expect(runnerProcess).not.toContain('mrtsstamp !');
        expect(stamperSource).toContain('def insert_elements(pipe, tees)');
        expect(stamperSource).toContain('Gst.ElementFactory.make("mrtsstamp"');
        // Spliced onto the tee's SINK peer (the capsfilter), not a src branch.
        expect(stamperSource).toContain('sink = tee.get_static_pad("sink")');
        expect(stamperSource).toContain('peer.link(stamp.get_static_pad("sink"))');
        expect(stamperSource).toContain('stamp.get_static_pad("src").link(sink)');
    });

    it('a keyframeGate naming an element the pipeline lacks is a HARD error', () => {
        // Same rule as tsProbe/renderWatch: a module that explicitly asked for
        // the gate must not silently run ungated because the element name
        // drifted. The runner tears the pipeline down instead.
        expect(runnerSource).toContain('"keyframeGate: decoder not found:');
    });

    it('the non-gst fan-out sidecar speaks the same wire commands', () => {
        const sidecarSource = readFileSync(
            join(__dirname, '../../../../plugins/unixfdbus-core/native/mr-bus-fanout/main.cpp'),
            'utf8',
        );
        expect(sidecarSource).toContain('"bus_attach"');
        expect(sidecarSource).toContain('"bus_detach"');
    });

    describe('lateness taps (house-clock WI-P0-8)', () => {
        const nativeDir = join(__dirname, '..', '..', 'native', 'mr-gst-runner');
        const native = ['runner.cpp', 'main.cpp', 'lateness_tap.cpp', 'stamper.cpp']
            .map((f) => readFileSync(join(nativeDir, f), 'utf8'))
            .join('\n');
        const pyLoader = readFileSync(
            join(__dirname, '..', 'child-process', 'gst_lateness_native.py'),
            'utf8',
        );

        it('tap names: ingress lat_busin…, egress after the tee the runners address', () => {
            expect(latInName('busin')).toBe('lat_busin');
            expect(latOutName(41000)).toBe(`lat_${busTeeName(41000)}`);
            expect(buildBusSrc({ port: 41000, name: 'busin_3' })).toContain(
                'mrlateness name=lat_busin_3 reference=house',
            );
            expect(buildBusSink(41000)).toContain(`mrlateness name=${latOutName(41000)}`);
        });

        it('both runners forward mrlateness unsubscribed, as mrlateness:<tap>', () => {
            // One list per runner since WI-P2-6 (the aligner's, the demux's and, since WI-P3-6,
            // the ASRC's messages too, and since B-169 the video pace's); the twin test below and
            // gst_native_plugins_test.py pin the two lists equal.
            expect(runnerSource).toMatch(
                /FORWARDED_ELEMENT_MESSAGES = \("mrlateness", "mralignwatch", "mrtsdemux", "mrasrc-stats", "mrasrc-event",\s+"mrvideopace"\)/,
            );
            expect(runnerSource).toContain('elif name in FORWARDED_ELEMENT_MESSAGES and src_name:');
            expect(runnerSource).toContain(
                'emit_plugin_event(f"{name}:{src_name}", gst_structure_to_dict(structure))',
            );
            expect(native).toMatch(
                /kForwardedMessages\[\] = \{lateness::MESSAGE, "mralignwatch", "mrtsdemux",\s+"mrasrc-stats", "mrasrc-event", "mrvideopace"\}/,
            );
            expect(native).toContain('} else if (src_name && forwarded_message(name)) {');
            expect(native).toContain('emit_plugin_event(std::string(name) + ":" + src_name');
            // Ahead of the busReports branch: no subscription is consulted.
            expect(runnerSource.indexOf('elif name in FORWARDED_ELEMENT_MESSAGES')).toBeLessThan(
                runnerSource.indexOf('(src_name, name) in bus_reports'),
            );
            expect(native.indexOf('forwarded_message(name)) {')).toBeLessThan(
                native.indexOf('bus_reports.count({src_name, name})'),
            );
        });

        it('the two lists are twins: every message the engine reads unsubscribed, in both (S19)', () => {
            const py = /FORWARDED_ELEMENT_MESSAGES = \(([^)]*)\)/.exec(runnerSource)![1];
            const cpp = /kForwardedMessages\[\] = \{([^}]*)\}/.exec(native)![1];
            const names = (list: string, lateness: string) =>
                list
                    .split(',')
                    .map((x) => x.trim())
                    .map((x) => (x === lateness ? 'mrlateness' : x.replace(/^"|"$/g, '')));
            const both = names(cpp, 'lateness::MESSAGE');
            expect(names(py, '')).toEqual(both);
            // A live-added branch has no busReports: its demux and its ASRC must reach the engine,
            // and the video player's pace (B-169).
            expect(both).toEqual([
                'mrlateness',
                'mralignwatch',
                'mrtsdemux',
                'mrasrc-stats',
                'mrasrc-event',
                'mrvideopace',
            ]);
        });

        it('both runners load libgstmrlateness.so by path at start, never GST_PLUGIN_PATH', () => {
            expect(runnerSource).toContain('    gst_lateness_native.load_plugin()\n');
            expect(pyLoader).toContain('Gst.Plugin.load_file(path)');
            expect(pyLoader).toContain('"mpegts-core", "native", "mrlateness", SO_NAME');
            expect(native).toContain('mr::lateness::load_plugin();');
            expect(native).toContain('paths::asset_candidates("mpegts-core", "mrlateness", so)');
            expect(native).toContain('gst_plugin_load_file(path.c_str(), &err)');
            expect(pyLoader).not.toMatch(/GST_PLUGIN_PATH["']\]/);
        });

        it('the loader ships with the runner in the engine build', () => {
            // dist/child-process is what runs on a box; a module the runner
            // imports but the build does not copy kills every python runner.
            const pkg = readFileSync(join(__dirname, '..', '..', 'package.json'), 'utf8');
            for (const m of runnerSource.matchAll(/^import (gst_\w+)/gm)) {
                expect(pkg).toContain(`src/child-process/${m[1]}.py`);
            }
            expect(pkg).toContain('src/child-process/gst_lateness_native.py');
        });

        it('the stamp splices in front of the egress tap, so the tap reads stamped PTS', () => {
            expect(stamperSource).toContain('("capssetter", "capsfilter", "mrlateness")');
            expect(native).toContain('fname != "mrlateness"');
        });

        it('the protocol test drives the exact buildBusSrc and buildBusSink fragments', () => {
            const py = readFileSync(
                join(__dirname, '..', 'child-process', 'gst_lateness_protocol_test.py'),
                'utf8',
            );
            const template = /BUS_SRC = \(((?:"[^"]*"\s*)+)\)/.exec(py)?.[1] ?? '';
            const literal = [...template.matchAll(/"([^"]*)"/g)].map((m) => m[1]).join('');
            const socket = '/tmp/mrlat/a.sock';
            expect(literal.replace(/\{name\}/g, 'busin').replace('{socket}', socket)).toBe(
                buildBusSrc({ name: 'busin', port: 41000, socketPath: socket }),
            );
            // BUS_SINK: an f-string over TS_CAPS with escaped quotes, one literal per line.
            const sinkBlock = /BUS_SINK = \(([\s\S]*?)\)\n/.exec(py)?.[1] ?? '';
            const sinkLiteral = sinkBlock
                .split('\n')
                .map((l) => /f?"(.*)"\s*$/.exec(l.trim())?.[1] ?? '')
                .join('')
                .replace(/\\"/g, '"')
                .replace(/\{TS_CAPS\}/g, BUS_TS_CAPS);
            expect(sinkLiteral).toBe(buildBusSink(41000));
        });
    });
});

describe('the no-late-drop hook and the queue watch, in both runners (B-170)', () => {
    const nativeDir = join(__dirname, '..', '..', 'native', 'mr-gst-runner');
    const native = (f: string) => readFileSync(join(nativeDir, f), 'utf8');
    const runnerCpp = native('runner.cpp');
    const hookCpp = native('no_late_drop.cpp');
    const watchH = native('queue_watch.h');
    const watchCpp = native('queue_watch.cpp');
    const repo = join(__dirname, '..', '..', '..', '..');

    it('both install the hook and the watch before PLAYING, beside the decoder-thread hook', () => {
        const cppHook = runnerCpp.indexOf('install_decoder_thread_hook(pipeline);');
        expect(cppHook).toBeGreaterThan(0);
        expect(runnerCpp.indexOf('no_late_drop::install(pipeline);')).toBeGreaterThan(cppHook);
        expect(runnerCpp.indexOf('queue_watch::install(pipeline);')).toBeGreaterThan(cppHook);
        expect(runnerCpp.indexOf('queue_watch::install(pipeline);')).toBeLessThan(
            runnerCpp.indexOf('gst_element_set_state(pipeline, GST_STATE_PLAYING)'),
        );
        const pyHook = runnerSource.indexOf(
            '    _install_decoder_thread_hook(pipeline, decoder_thread_type)',
        );
        expect(pyHook).toBeGreaterThan(0);
        expect(runnerSource.indexOf('    _install_no_late_drop(pipeline)\n')).toBeGreaterThan(
            pyHook,
        );
        expect(runnerSource.indexOf('    _start_queue_watch(pipeline)\n')).toBeGreaterThan(pyHook);
        expect(runnerSource.indexOf('    _start_queue_watch(pipeline)\n')).toBeLessThan(
            runnerSource.indexOf('ret = pipeline.set_state(Gst.State.PLAYING)'),
        );
        // An episode open at a stop is counted to its end: the watch clears once in NULL.
        expect(runnerCpp).toMatch(/GST_STATE_NULL\);\n.*\n\s+queue_watch::clear\(\);/);
        expect(runnerSource).toMatch(
            /set_state\(Gst\.State\.NULL\)\n.*\n\s+_clear_queue_watch\(\)/,
        );
    });

    it('the hook: the same elements, properties and log line in both, at start and on deep-element-added', () => {
        for (const source of [hookCpp, runnerSource]) {
            for (const type of ['GstVideoDecoder', 'GstAudioDecoder']) {
                expect(source).toContain(`"${type}"`);
            }
            expect(source).toContain('no-late-drop: ');
            expect(source).toContain('nothing to change');
            expect(source).toContain('qos→false');
            expect(source).toContain('max-lateness→-1');
            expect(source).toContain('"deep-element-added"');
        }
        expect(hookCpp).toContain('GST_IS_BASE_SINK(el)');
        expect(hookCpp).toContain('GST_IS_BASE_TRANSFORM(el)');
        expect(runnerSource).toContain('_is_a(element, "GstBaseSink")');
        expect(runnerSource).toContain(
            '("GstBaseTransform", "GstVideoDecoder", "GstAudioDecoder")',
        );
    });

    it('the watch: one event, one list of names and one episode rule in both', () => {
        expect(watchH).toContain(`EVENT = "${QUEUE_OVERRUN_EVENT}";`);
        expect(runnerSource).toContain(`QUEUE_OVERRUN_EVENT = "${QUEUE_OVERRUN_EVENT}"`);
        const quoted = WATCHED_QUEUE_NAMES.map((n) => `"${n}"`).join(', ');
        expect(watchH).toContain(`NAMES[] = {${quoted}};`);
        expect(runnerSource).toContain(`WATCHED_QUEUE_NAMES = (${quoted})`);
        const probes = PROBE_QUEUE_NAMES.map((n) => `"${n}"`).join(', ');
        expect(watchH).toContain(`PROBE_NAMES[] = {${probes}};`);
        expect(runnerSource).toContain(`PROBE_QUEUE_NAMES = (${probes},)`);
        expect(watchCpp).toContain('for (const char* n : PROBE_NAMES)');
        expect(runnerSource).toContain('element.get_name() in PROBE_QUEUE_NAMES');
        for (const [cpp, py] of [
            ['QUIET_MS = 1000;', '_QUEUE_QUIET_MS = 1000'],
            ['LONG_MS = 10000;', '_QUEUE_LONG_MS = 10000'],
            ['TICK_MS = 250;', '_QUEUE_TICK_MS = 250'],
        ]) {
            expect(watchH).toContain(cpp);
            expect(runnerSource).toContain(py);
        }
        for (const source of [watchCpp, runnerSource]) {
            expect(source).toContain('"overrun"');
            expect(source).toContain('"deep-element-removed"');
            expect(source).toContain('"unixfdsrc"');
        }
    });

    it('both report the same payload fields', () => {
        const cpp = [...watchCpp.matchAll(/json_object_set_\w+_member\(o, "(\w+)"/g)].map(
            (m) => m[1],
        );
        const block = /emit_plugin_event\(QUEUE_OVERRUN_EVENT, \{([\s\S]*?)\}\)/.exec(
            runnerSource,
        )![1];
        const py = [...block.matchAll(/"(\w+)":/g)].map((m) => m[1]);
        const fields = [
            'element',
            'input',
            'leaky',
            'levelTimeMs',
            'levelBytes',
            'overruns',
            'ms',
            'totalOverruns',
            'ongoing',
        ];
        expect(new Set(cpp)).toEqual(new Set(fields));
        expect(py).toEqual(fields);
    });

    it('the named queues are the ones the modules build, and the ingest queue is leaky', () => {
        expect(WATCHED_QUEUE_NAMES).toContain(OUTPUT_QUEUE_NAME);
        const player = readFileSync(
            join(repo, 'plugins', 'video-player', 'engine', 'helpers', 'pipelines.ts'),
            'utf8',
        );
        expect(player).toContain("const VP_ES_QUEUE_NAME = 'vp_esq';");
        expect(player).toContain("const VP_PROBE_QUEUE_NAME = 'vp_probeq';");
        expect(player).toContain('queue name=${VP_PROBE_QUEUE_NAME} leaky=downstream');
        expect(PROBE_QUEUE_NAMES).toEqual(['vp_probeq']);
        const decoder = readFileSync(
            join(repo, 'plugins', 'audio-decoder', 'engine', 'AudioDecoderModule.ts'),
            'utf8',
        );
        expect(decoder).toContain("const ES_QUEUE_NAME = 'ad_esq';");
        expect(decoder).toContain(' ! queue name=${ES_QUEUE_NAME} leaky=0 ');
        expect(WATCHED_QUEUE_NAMES).toEqual(['vp_esq', 'ad_esq', 'outq']);
        expect(buildIngestQueue()).toMatch(new RegExp(`^queue name=${INGEST_QUEUE_NAME} leaky=2 `));
    });

    it('B-182 shed watch is gone: one watch, one event', () => {
        expect(existsSync(join(nativeDir, 'shed_watch.h'))).toBe(false);
        expect(existsSync(join(nativeDir, 'shed_watch.cpp'))).toBe(false);
        for (const source of [runnerCpp, runnerSource, native('Makefile')]) {
            expect(source).not.toContain('shed_watch');
            expect(source).not.toContain('queue_shed');
        }
    });
});

describe('the egress writer (WI-P5-10)', () => {
    const native = join(__dirname, '../../../../plugins/mpegts-core/native');
    const element = readFileSync(join(native, 'mrtshouse/gstmrtsegress.cpp'), 'utf8');
    const core = readFileSync(join(native, 'mrts/ts_egress.cpp'), 'utf8');

    it('every egress module addresses one element, `egress`, by name', () => {
        expect(EGRESS_ELEMENT).toBe('egress');
        expect(
            buildEgressWriter({ houseClock: 'house-clock=""', timelineId: '0000000000000000' }),
        ).toBe('mrtsegress name=egress house-clock="" timeline-id=0000000000000000');
        expect(egressBusReports().map((r) => r.element)).toEqual(['egress', 'egress']);
    });

    it('its two messages are subscribed (busReports), with the fields and kinds the engine reads', () => {
        for (const { structure } of egressBusReports()) {
            expect(element).toContain(`"${structure}"`);
            expect(runnerSource).not.toMatch(
                new RegExp(`FORWARDED_ELEMENT_MESSAGES = \\([^)]*${structure}`),
            );
        }
        const fields = [
            'program',
            'pid',
            'd-e-ns',
            'pcr-inserted',
            'pcr-interval-max-ns',
            'packets',
            'epoch-seq',
            'traceable',
            'merged-buffers',
            'kind',
            'from-ns',
            'to-ns',
            'lateness-ns',
            'gap-ns',
            'seq',
            'from-seq',
            'delta-ns',
        ];
        for (const f of fields) expect(element).toContain(`"${f}"`);
        for (const k of [
            'd-e-start',
            'd-e-raise',
            'd-e-lower',
            'd-e-max',
            'd-e-recover',
            'd-e-ramp',
            're-epoch',
            'pcr-pid-assigned',
            'pmt-grew',
            'descriptor-dropped',
            'cc-lost-in',
        ]) {
            expect(core).toContain(`return "${k}";`);
        }
    });

    it('both runners stand identity in for it without the plugin (rule 6)', () => {
        const table = readFileSync(
            join(__dirname, '..', '..', 'native', 'mr-gst-runner', 'native_plugins.cpp'),
            'utf8',
        );
        const py = readFileSync(
            join(__dirname, '..', 'child-process', 'gst_native_plugins.py'),
            'utf8',
        );
        expect(table).toContain('{"mrtsegress", "identity"}');
        expect(py).toContain('"mrtsegress": "identity"');
    });
});
