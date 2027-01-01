#!/usr/bin/env python3
"""mralignwatch (plan ch. 6 part 4.3, WI-P2-6), the input of a non-live aggregator, in front of
audiomixer and mpegtsmux. Live appsrc inputs are fed at real time on the house clock (monotonic,
base_time 0), as WI-P2-1's rig, each buffer k at content time k x 10 ms arriving `lag` late.

Cases: (1) a 1.5 s late but delivering input: nothing dropped, no absence; (2) a silent input,
and one that never delivers: absent within W + 2 ms, the aggregator goes on, gapped as its data
would come toward audiomixer (no fence, the mix no later) and to now - pace toward mpegtsmux;
(3) rejoin: absent at W with nothing queued, whatever the tick (B-79), stale buffers discarded
and counted, present again, the pace untouched by the backlog's drain,
(3b) a stale replay at real time counts as its lateness (B-81), (3c) back later than before:
gapped until the pace reaches it, the mixer never waits (B-80), (3d) also when it went absent
with data still queued; (4) an input whose lateness falls is still released at the pace;
(5) releasing a pad lowers the pace, by 1 s at once and the rest 2 s later (B-82);
(6) hold-on-eos; (7) a full queue blocks upstream, full-count 1, nothing dropped; (8) sparse: a
late cue is forwarded at its own PTS with a message and the pace's target raised. Plus the
defaults and the LATENCY answer, and
the caps a dark input's gaps go out under: (2c) a 302M-shaped branch, (2d) 8 channels, (2e) every
input dark, (2f) a branch dark at start that comes up, (2g) a hole the input reports, on in
block-long pieces (past a second whole, fenced), (2h) one longer than the time bound, the input
absent over it: no full queue (B-134, B-187), (2i) the same on a 302M fan-in branch from its demux
on, its link dark past the 5 s bound, (2j) content 6 s ahead after a forward jump with no GAP over
it, its queue counted from that content, (8b) a sparse stream whose caps come with its
first cue; (11)-(11e) an input added while playing (late, dark, on time, seeded, into gaps alone)
is gapped until it catches up, the pace slewing to a late one, so the mixer never stops on it,
(11f) the same into mpegtsmux, (11g) a rejoin's 2 s backlog moves no pace, (11h) a joiner within
50 ms of the pace is waited for; and (13) a backlog as an input's first data, waited for, the
pace from what follows it (an upstream aligner's start, WI-P2-8 B2), (14) inputs held by a paced
output still report each second; (15) at most one task pass per arrival while data flows,
whatever the tick, an input held behind the pace too, and (16) an absent input's gap pieces the
mixer's block at least (B-79); (17) the pace falls by itself once every input is steady under it
for fall-after, in one skip, content continuous (B-82), (17b) into mpegtsmux; (17c) with the
default fall-after an input on time again after 12 s late is waited for 60 s more, (17d) one gone
for good 60 s, both content continuous (B-272); (18) a fall wakes
an input held behind the pace at its next arrival, not at its old release (the armed check reads
the pace as of the arrival); (19) its own process frozen 2 s or 5 s (a test clock jumped), the chain or
the task first after it: no absence, nothing stale, the pace unchanged; 800 ms under a long W; a
300 ms stop a freeze, 200 ms not; (19b) a 500 ms common stall that holds an input of W 100 ms
while one of W 800 ms is still under its W: the held input's backlog moves no pace (B-243);
(19e) every input of a mixer silent: gapped on time from W; (19i) one that reported a hole from
40 ms before; (19f) their backlog moves no pace; (19g) the holes an input reports lengthen no W;
(19h) nor do an outage's end its absence; (19c) a backlog long due queued while the task posts:
no freeze, its own or another member's (B-243); (19d) a real 800 ms stop while the task posts: a
freeze, the pace unchanged; a gap push held downstream 400 ms, the input absent: none. And the
PCM edges toward audiomixer (B-83), to the sample: (F1) an absence fades out, (F2) a rejoin
fades in from the horizon, (F3) a forwarded GAP's two edges, (F4) a joiner's entry, (F5) the
fade before a forwarded EOS, (F7) a hole in the data, (F8) the formats and channel counts, (F9)
a fade-in over short buffers, (F10) a tail under 1 ms, (F11) no fade after a discard with sound
before; (F6) nothing fades toward mpegtsmux.
Skips (exit 0) without GStreamer, the elements or the built plugin.

Known load-sensitive checks (real-time feeds against wall-clock bounds; on the 4-core dev Pi each
passes alone at load under 2 and has failed only with other suites running; no bound changed):
  - (3) rejoin, "the second's backlog is stale" (80 <= stale <= 101): 102 buffers in 15 recorded
    runs, 105 and 117 once each, 101 in 287 (the dev Pi's logs, counted 2026-11-05);
  - (2g) "hole: the block after it out at the pace" 124.3 ms over its 5 ms, (2j) "forward jump ...
    re-anchored once" 0.0 ms, (11b) "dark joiner: the pace untouched" 6.0 ms against 5 ms: one run
    at c66bd957 whose load peaked at 4.6, 289/0 alone after;
  - (N3) "25 s back on time": the latest mix 458.7 ms against 180 ms (100 ms + SLACK) in Phase 3's
    m8 gate, its load 0.42 -> 3.35 over the suite's last 1.5 min; 20.8 ms alone."""
import array
import math
import os
import re
import sys
import tempfile
import threading
import time

try:
    import gi

    gi.require_version("Gst", "1.0")
    from gi.repository import Gst
except (ImportError, ValueError) as exc:  # pragma: no cover - environment gate
    print(f"SKIP gst_mralignwatch_element_test.py — GStreamer unavailable ({exc})")
    sys.exit(0)

Gst.init(sys.argv)
_HERE = os.path.dirname(os.path.abspath(__file__))
_PLUGINS = os.environ.get("MR_PLUGINS_DIR") or os.path.normpath(
    os.path.join(_HERE, "..", "..", "..", "..", "plugins"))
_SO = os.path.join(_PLUGINS, "mpegts-core", "native", "mrtshouse", "libgstmrtshouse.so")
if not os.path.exists(_SO):
    print(f"SKIP gst_mralignwatch_element_test.py — {_SO} not built (make native)")
    sys.exit(0)
Gst.Plugin.load_file(_SO)
for _f in ("mralignwatch", "audiomixer", "mpegtsmux", "appsrc", "fakesink"):
    if Gst.ElementFactory.find(_f) is None:
        print(f"SKIP gst_mralignwatch_element_test.py — {_f} unavailable")
        sys.exit(0)

MS, S = Gst.MSECOND, Gst.SECOND
NONE = Gst.CLOCK_TIME_NONE
RATE, BLOCK = 48000, 480          # 10 ms buffers
MUX_BASE_90K, WRAP = 90000 * 3600, 1 << 33
PID0 = 101
VAL = (1000, 100, 10)             # input i's sample value: a mixed frame names its inputs
AGG = {"audiomixer": "audiomixer force-live=false latency=0 start-time-selection=first",
       "mpegtsmux": "mpegtsmux latency=0"}
CAPS = {"audiomixer": "audio/x-raw,format=S16LE,rate=48000,channels=2,layout=interleaved",
        "mpegtsmux": "audio/x-smpte-302m"}
KLV = "meta/x-klv,parsed=(boolean)true"
KINDS = ("audiomixer", "mpegtsmux")
SAMPLE = {"S16LE": "h", "S32LE": "i", "F32LE": "f", "F64LE": "d"}   # array typecodes
MISORDER = "Sticky event misordering"   # GStreamer: a SEGMENT stored before the CAPS
# Scheduling slack on a loaded 4-core box, on top of what the element promises.
SLACK = 80 * MS
# The PCM edges' fades (B-83): 5 ms of frames at 48 kHz, a half-Hann window.
FADE, FADE_FRAMES = 5 * MS, 240


def win(k, n=FADE_FRAMES):
    return 0.5 * (1.0 + math.cos(math.pi * k / n))


def scaled(v, g, code="h"):
    """A sample times a gain as the element writes it: rounded to even for integers, else as a
    float of the sample's width."""
    if code in ("h", "i"):
        return round(v * g)
    return array.array(code, [v * g])[0]

_failures = []


def check(name, cond):
    print(("PASS " if cond else "FAIL ") + name)
    if not cond:
        _failures.append(name)


def mask_of(caps):
    """The caps' channel-mask, None when they have none."""
    m = re.search(r"channel-mask=\(bitmask\)0x([0-9a-f]+)", caps.to_string()) if caps else None
    return int(m.group(1), 16) if m else None


def caps_str(caps):
    return caps.to_string() if caps else None


class StderrTap:
    """What C code (GLib's warnings) writes to stderr inside the block; echoed after it, but for
    the lines naming `expected`."""

    def __init__(self, expected=None):
        self.expected = expected

    def __enter__(self):
        sys.stderr.flush()
        self.file = tempfile.TemporaryFile()
        self.saved = os.dup(2)
        os.dup2(self.file.fileno(), 2)
        return self

    def __exit__(self, *_exc):
        sys.stderr.flush()
        os.dup2(self.saved, 2)
        os.close(self.saved)
        self.file.seek(0)
        self.text = self.file.read().decode(errors="replace")
        self.file.close()
        if self.expected:
            sys.stderr.write("".join(ln for ln in self.text.splitlines(True)
                                     if ln.strip() and self.expected not in ln))
        else:
            sys.stderr.write(self.text)


def pts90(rt):
    return (rt * 90000 // S + MUX_BASE_90K) % WRAP


def payload(i, k):
    return (bytes([0x41 + i]) + k.to_bytes(2, "big")) * 32


def median(v):
    v = sorted(v)
    return v[len(v) // 2] if v else None


def in_ms(v):
    return None if v is None else round(v / MS, 1)


def out_lateness(r, a_ms, b_ms):
    """Median of when each mix output of content a..b ms left the mixer, after its start (ns)."""
    with r.lock:
        out = list(r.out)
    return median([t - pts for t, pts, nf, _d, _c in out if nf and r.at(a_ms) <= pts < r.at(b_ms)])


def out_gap(r, a_ms, b_ms):
    """The longest wait between two aggregator outputs (ns): of the mix's content a..b ms, or of
    the muxer's buffers arriving between content times a and b."""
    with r.lock:
        out = list(r.out)
    if r.mux:
        ts = [t for t, _p, _n, _d, _c in out if r.at(a_ms) <= t < r.at(b_ms)]
    else:
        ts = [t for t, pts, nf, _d, _c in out if nf and r.at(a_ms) <= pts < r.at(b_ms)]
    return max((b - a for a, b in zip(ts, ts[1:])), default=None)


class Poller:
    """Reads an element's pace every 50 ms on a thread of its own: (clock, ns)."""

    def __init__(self, r, i):
        self.r, self.i, self.reads, self.done = r, i, [], threading.Event()
        self.thread = threading.Thread(target=self._run)
        self.thread.start()

    def _run(self):
        while not self.done.is_set():
            self.reads.append((self.r.now(), self.r.prop(self.i, "pace")))
            time.sleep(0.05)

    def stop(self):
        self.done.set()
        self.thread.join()
        return self.reads


class Rig:
    """Live appsrc inputs, each through an mralignwatch of one pace group, into one
    aggregator on the house clock. `channels` and `fmt`: of the audio buffers pushed, input i's
    samples all `vals[i]`; `record`: keep what each mralignwatch pushes, samples too."""

    def __init__(self, kind, inputs, channels=2, tail="fakesink sync=false async=false",
                 fmt="S16LE", vals=VAL, record=False):
        self.kind, self.mux, self.channels = kind, kind == "mpegtsmux", channels
        self.code, self.vals, self.record = SAMPLE[fmt], vals, record
        self.srcs, self.aws, self.pads = [], [], []
        self.out, self.msgs, self.errors, self.eos_at = [], [], [], None
        self.rel = []                  # per input: what its mralignwatch pushed
        self.data = []                 # per input: (pts, duration, flags, samples) of its buffers
        self.lock = threading.Lock()
        self.pipe = Gst.parse_launch(f"{AGG[kind]} name=agg ! {tail}")
        self.agg = self.pipe.get_by_name("agg")
        self.clock = Gst.SystemClock.obtain()
        self.clock.set_property("clock-type", Gst.ClockType.MONOTONIC)
        self.pipe.use_clock(self.clock)
        self.pipe.set_start_time(NONE)
        self.pipe.set_base_time(0)
        self.pipe.get_bus().set_sync_handler(self._on_msg)
        self.agg.get_static_pad("src").add_probe(
            Gst.PadProbeType.BUFFER | Gst.PadProbeType.BUFFER_LIST, self._on_out)
        for spec in inputs:
            self.add(spec)
        # The elements start counting silence between these two (their PLAYING).
        self.starting_at = self.now()
        self.pipe.set_state(Gst.State.PLAYING)
        self.playing_at = self.now()
        self.t0 = self.now() // (10 * MS) * (10 * MS) + 200 * MS   # content time 0

    def now(self):
        return self.clock.get_time()

    def _on_msg(self, _bus, m):
        s = m.get_structure()
        with self.lock:
            if (m.type == Gst.MessageType.ELEMENT and s is not None
                    and s.get_name() == "mralignwatch"):
                self.msgs.append((self.now(), m.src.get_name(),
                                  {s.nth_field_name(j): s.get_value(s.nth_field_name(j))
                                   for j in range(s.n_fields())}))
            elif m.type == Gst.MessageType.ERROR:
                self.errors.append(m.parse_error()[0].message)
            elif m.type == Gst.MessageType.EOS and self.eos_at is None:
                self.eos_at = self.now()
        return Gst.BusSyncReply.DROP

    def _on_out(self, pad, info):
        if info.type & Gst.PadProbeType.BUFFER_LIST:   # mpegtsmux pushes lists
            lst = info.get_buffer_list()
            bufs = [lst.get(j) for j in range(lst.length())]
        else:
            bufs = [info.get_buffer()]
        caps, t = pad.get_current_caps(), self.now()
        bpf, code = 0, "h"
        if caps and not self.mux:
            st = caps.get_structure(0)
            code = SAMPLE.get(st.get_string("format"), "h")
            bpf = st.get_int("channels")[1] * array.array(code).itemsize
        with self.lock:
            for b in bufs:
                nf = b.get_size() // bpf if bpf else 0
                self.out.append((t, b.pts, nf, b.extract_dup(0, b.get_size()), code))
        return Gst.PadProbeReturn.OK

    def _on_release(self, i):
        def probe(_pad, info):
            t = self.now()
            if info.type & Gst.PadProbeType.BUFFER:
                b = info.get_buffer()
                rec = ("buf", t, b.pts, int(b.get_flags()))
                if self.record and not self.mux:
                    with self.lock:
                        self.data[i].append((b.pts, b.duration, int(b.get_flags()),
                                             array.array(self.code, b.extract_dup(0, b.get_size()))))
            elif info.type & Gst.PadProbeType.QUERY_DOWNSTREAM:
                rec = ("query", t, info.get_query().type)
            elif info.type & Gst.PadProbeType.EVENT_DOWNSTREAM:
                ev = info.get_event()
                if ev.type == Gst.EventType.GAP:
                    ts, dur = ev.parse_gap()
                    rec = ("gap", t, ts, dur)
                elif ev.type == Gst.EventType.EOS:
                    rec = ("eos", t)
                elif ev.type in (Gst.EventType.STREAM_START, Gst.EventType.CAPS,
                                 Gst.EventType.SEGMENT):
                    rec = ("sticky", t, ev.type)
                else:
                    return Gst.PadProbeReturn.OK
            else:
                return Gst.PadProbeReturn.OK
            with self.lock:
                self.rel[i].append(rec)
            return Gst.PadProbeReturn.OK
        return probe

    def add(self, spec, live=False):
        """One input; `chain`: elements between its appsrc and the element; `after`: between the
        element and the aggregator; `live`: added while PLAYING, as bus_input_add does (link
        first, then run)."""
        i = len(self.srcs)
        src = Gst.ElementFactory.make("appsrc", f"src{i}")
        for prop, v in (("is-live", True), ("format", Gst.Format.TIME), ("max-bytes", 0)):
            src.set_property(prop, v)
        caps = spec.get("caps", CAPS[self.kind])
        if caps:
            src.set_property("caps", Gst.Caps.from_string(caps))
        aw = Gst.ElementFactory.make("mralignwatch", f"aw{i}")
        aw.set_property("aligner", "agg")
        aw.set_property("input", f"in{i}")
        for prop, v in spec.get("props", {}).items():
            aw.set_property(prop, v)
        self.rel.append([])
        self.data.append([])
        aw.get_static_pad("src").add_probe(
            Gst.PadProbeType.BUFFER | Gst.PadProbeType.EVENT_DOWNSTREAM
            | Gst.PadProbeType.QUERY_DOWNSTREAM, self._on_release(i))
        self.pipe.add(src)
        self.pipe.add(aw)
        chain = Gst.parse_bin_from_description(spec["chain"], True) if "chain" in spec else None
        if chain is not None:
            self.pipe.add(chain)
            src.link(chain)
            chain.link(aw)
        else:
            src.link(aw)
        tmpl = self.agg.get_pad_template("sink_%d" if self.mux else "sink_%u")
        pad = self.agg.request_pad(tmpl, f"sink_{PID0 + i}" if self.mux else f"sink_{i}", None)
        after = Gst.parse_bin_from_description(spec["after"], True) if "after" in spec else None
        if after is not None:
            self.pipe.add(after)
            aw.link(after)
            after.get_static_pad("src").link(pad)
        else:
            aw.get_static_pad("src").link(pad)
        self.srcs.append(src)
        self.aws.append(aw)
        self.pads.append(pad)
        if live:
            for el in (after, aw, chain, src):
                if el is not None:
                    el.sync_state_with_parent()

    def remove(self, i):
        """As bus_input_remove: the branch to NULL, unlinked, the request pad released."""
        src, aw, pad = self.srcs[i], self.aws[i], self.pads[i]
        src.set_state(Gst.State.NULL)
        aw.set_state(Gst.State.NULL)
        aw.get_static_pad("src").unlink(pad)
        self.agg.release_request_pad(pad)
        self.pipe.remove(src)
        self.pipe.remove(aw)

    def at(self, ms):
        return self.t0 + int(ms * MS)

    def sleep_until(self, t):
        while True:
            d = t - self.now()
            if d <= 0:
                return
            time.sleep(min(d / S, 0.005))

    def push(self, i, k, data=None, pts=None, frames=BLOCK):
        """Input i's buffer k (content k x 10 ms), `frames` long."""
        if data is None:
            data = payload(i, k) if self.mux else array.array(
                self.code, [self.vals[i]] * self.channels * frames).tobytes()
        b = Gst.Buffer.new_wrapped(data)
        b.pts = self.at(k * 10) if pts is None else pts
        b.dts = NONE
        b.duration = frames * S // RATE
        self.srcs[i].emit("push-buffer", b)

    def run(self, plans):
        """{input: [step, ...]} on one thread per input. Steps: ("rt", k0, k1, lag_ms): buffer k
        at content k x 10 ms + lag; ("now", k0, k1): at once; ("at", ms): wait for content ms;
        ("eos",); ("call", fn)."""
        def go(i, steps):
            for st in steps:
                if st[0] == "rt":
                    for k in range(st[1], st[2]):
                        self.sleep_until(self.at(k * 10 + st[3]))
                        self.push(i, k)
                elif st[0] == "now":
                    for k in range(st[1], st[2]):
                        self.push(i, k)
                elif st[0] == "at":
                    self.sleep_until(self.at(st[1]))
                elif st[0] == "eos":
                    self.srcs[i].emit("end-of-stream")
                elif st[0] == "call":
                    st[1]()
        threads = [threading.Thread(target=go, args=(i, steps)) for i, steps in plans.items()]
        for t in threads:
            t.start()
        for t in threads:
            t.join()

    def wait(self, pred, cap_s=4.0):
        end = time.monotonic() + cap_s
        while not pred() and time.monotonic() < end:
            time.sleep(0.02)
        return pred()

    def reach(self):
        """Content ms the output covers: the audio end, or the last PES of input 0."""
        with self.lock:
            out = list(self.out)
        if self.mux:
            lst = self.pes(out).get(PID0, [])
            return (lst[-1][0] - pts90(self.t0)) % WRAP / 90 if lst else None
        return (out[-1][1] + out[-1][2] * S // RATE - self.t0) / MS if out else None

    def spans(self, upto_ms=None):
        """Run-length [(start ms, end ms, frame)] of the audio output from content 0."""
        with self.lock:
            out = list(self.out)
        res = []
        for _t, pts, nf, data, code in out:
            if not nf:
                continue
            v = array.array(code, data)
            ch = len(v) // nf
            off = round((pts - self.t0) * RATE / S)
            for j in range(nf):
                fr = tuple(v[ch * j:ch * j + ch])
                if res and res[-1][2] == fr and res[-1][1] == off + j:
                    res[-1][1] += 1
                else:
                    res.append([off + j, off + j + 1, fr])
        sp = [(a / 48, b / 48, fr[0]) for a, b, fr in res]
        if upto_ms is not None:
            sp = [(a, min(b, upto_ms), v) for a, b, v in sp if a < upto_ms]
        return sp

    def levels(self, upto_ms=None):
        """spans() to the ms with each fade (B-83) folded into the level after it: a ramp's runs,
        each under 1 ms, go, and the level after it starts where the ramp began. Trailing ramps go."""
        out, ramp = [], None
        for a, b, v in self.spans(upto_ms):
            if b - a < 1:
                ramp = a if ramp is None else ramp
                continue
            if ramp is not None:
                a, ramp = ramp, None
            if out and out[-1][2] == v:
                out[-1] = (out[-1][0], b, v)
            else:
                out.append((a, b, v))
        return [(round(a), round(b), v) for a, b, v in out]

    def frames_at(self, ms, n):
        """The mix's first-channel samples from content `ms`, `n` of them (None: not all out)."""
        want, got = round(ms * RATE / 1000), {}
        with self.lock:
            out = list(self.out)
        for _t, pts, nf, data, code in out:
            if not nf:
                continue
            off = round((pts - self.t0) * RATE / S)
            if off + nf <= want or off >= want + n:
                continue
            v = array.array(code, data)
            ch = len(v) // nf
            for j in range(max(want - off, 0), min(nf, want + n - off)):
                got[off + j] = v[ch * j]
        return [got.get(want + j) for j in range(n)] if len(got) == n else None

    def buf_at(self, i, ms):
        """(duration, flags, samples) of the first buffer input i's mralignwatch pushed at content
        `ms` (None: none)."""
        with self.lock:
            return next(((d, f, v) for p, d, f, v in self.data[i] if p == self.at(ms)), None)

    def pes(self, out=None):
        """{pid: [(pts90k, payload)]} of the mux output."""
        if out is None:
            with self.lock:
                out = list(self.out)
        data, cur, res = b"".join(o[3] for o in out), {}, {}
        for off in range(0, len(data) - 187, 188):
            p = data[off:off + 188]
            pid, afc = ((p[1] & 0x1F) << 8) | p[2], (p[3] >> 4) & 3
            if pid < PID0 or pid > PID0 + 8 or not afc & 1:
                continue
            body = p[5 + p[4]:] if afc == 3 else p[4:]
            if p[1] & 0x40:
                if pid in cur:
                    res.setdefault(pid, []).append(cur.pop(pid))
                h = body[9:14]
                pts = (((h[0] >> 1) & 7) << 30 | h[1] << 22 | (h[2] >> 1) << 15 | h[3] << 7
                       | h[4] >> 1 if body[7] & 0x80 else None)
                cur[pid] = (pts, bytearray(body[9 + body[8]:]))
            elif pid in cur:
                cur[pid][1].extend(body)
        for pid, v in cur.items():
            res.setdefault(pid, []).append(v)
        return {pid: [(t, bytes(d)) for t, d in v] for pid, v in res.items()}

    def pes_ok(self, i, ks):
        """Input i's PES are exactly its buffers ks: PTS = running time + 1 h, payload intact."""
        return self.pes().get(PID0 + i, []) == [(pts90(self.at(k * 10)), payload(i, k)) for k in ks]

    def prop(self, i, name):
        return self.aws[i].get_property(name)

    def states(self, i):
        """(clock, state) of every state message of input i."""
        with self.lock:
            return [(t, f["state"]) for t, src, f in self.msgs
                    if src == f"aw{i}" and f["reason"] == "state"]

    def released(self, i, kind="buf"):
        with self.lock:
            return [r for r in self.rel[i] if r[0] == kind]

    def sticky(self, i):
        """The stream-start, caps and segment events input i's mralignwatch pushed, in order."""
        return [Gst.EventType.get_name(r[2]) for r in self.released(i, "sticky")]

    def caps_then_segment(self, i):
        """Input i's src sent caps once, before its first segment (no misordering)."""
        st = self.sticky(i)
        return st.count("caps") == 1 and "segment" in st and st.index("caps") < st.index("segment")

    def agg_live(self):
        q = Gst.Query.new_latency()
        return bool(self.agg.get_static_pad("src").query(q) and q.parse_latency()[0])

    def stop(self):
        self.pipe.set_state(Gst.State.NULL)


def all_mixed(r, upto, both=VAL[0] + VAL[1]):
    return r.spans(upto) == [(0, upto, both)]


def kept_from(h, base_ms, stale):
    """A joiner mixed from content `h` ms (to the ms: its fade-in's first frames read as silence)
    lost the `stale` 10 ms buffers from `base_ms` before the one that straddles it."""
    return base_ms + 10 * stale - 1 <= h <= base_ms + 10 * stale + 11


print("\n--- defaults and the LATENCY answer ---")
aw = Gst.ElementFactory.make("mralignwatch")
for prop, want in (("silence-factor", 3.0), ("silence-floor", 100 * MS), ("silence-ceiling", 2 * S),
                   ("max-size-time", 5 * S), ("max-size-bytes", 0), ("tick", 20 * MS),
                   ("seed-lateness", -1), ("sparse", False), ("hold-on-eos", False),
                   ("fall-after", 180 * S), ("state", "waiting"), ("pace", 0), ("pace-target", 0),
                   ("full-count", 0), ("abi", 1)):
    check(f"mralignwatch {prop} defaults to {want}", aw.get_property(prop) == want)
q = Gst.Query.new_latency()
check("LATENCY on the src pad: live=false, min 0, max none, not forwarded (no peer needed)",
      aw.get_static_pad("src").query(q) and tuple(q.parse_latency()) == (False, 0, NONE))

for kind in KINDS:
    mux = kind == "mpegtsmux"
    print(f"\n--- {kind}: (1) a 1.5 s late but delivering input ---")
    r = Rig(kind, [{}, {}])
    r.run({0: [("rt", 0, 250, 0), ("eos",)], 1: [("rt", 0, 250, 1500), ("eos",)]})
    eos = r.wait(lambda: r.eos_at is not None)
    check(f"{kind}: the aggregator answers non-live", r.agg_live() is False)
    check(f"{kind}: no absence on either input, nothing stale",
          [r.prop(i, "absences") for i in (0, 1)] == [0, 0]
          and [r.prop(i, "stale-buffers") for i in (0, 1)] == [0, 0])
    pace = r.prop(0, "pace")
    check(f"{kind}: the pace is the late input's lateness (1.5 s, got {pace / MS:.1f} ms)",
          abs(pace - 1500 * MS) <= SLACK and abs(r.prop(1, "pace") - pace) <= 2 * MS)
    late0 = median([t - p for _k, t, p, _f in r.released(0)[50:]])
    check(f"{kind}: the on-time input is released at the pace (median {late0 / MS:.1f} ms)",
          abs(late0 - 1500 * MS) <= SLACK)
    if mux:
        check(f"{kind}: every buffer of both inputs is one PES at running time + 1 h, intact",
              r.pes_ok(0, range(250)) and r.pes_ok(1, range(250)))
    else:
        check(f"{kind}: all 2.5 s mixed from both inputs, nothing dropped, unfaded (got "
              f"{r.spans(2500)[:4]})", r.spans(2500) == [(0, 2500, VAL[0] + VAL[1])])
    check(f"{kind}: EOS, no error", eos and not r.errors)
    r.stop()

    if not mux:
        # The on-time input's first buffer arrives 100 ms before the late one's, whose content
        # starts 1.4 s earlier: a non-live mixer still starts at the earliest first buffer.
        print(f"\n--- {kind}: (1b) a late input's earlier content is kept at the start ---")
        r = Rig(kind, [{}, {}])
        r.run({0: [("rt", 140, 300, 0), ("eos",)], 1: [("rt", 0, 300, 1500), ("eos",)]})
        eos = r.wait(lambda: r.eos_at is not None)
        check(f"{kind}: the mix starts at the late input's first content, all of it kept "
              f"(got {r.spans(3000)})",
              r.spans(3000) == [(0, 1400, VAL[1]), (1400, 3000, VAL[0] + VAL[1])])
        check(f"{kind}: EOS, no error", eos and not r.errors)
        r.stop()

    print(f"\n--- {kind}: (2) a silent input ---")
    # Input 0 runs 300 ms late, so the pace the silent input's GAPs keep is not 0.
    r = Rig(kind, [{}, {}], record=True)
    r.run({0: [("rt", 0, 250, 300)], 1: [("rt", 0, 100, 0)]})
    r.wait(lambda: (r.reach() or 0) >= (2490 if mux else 2500))
    last = r.released(1)[-1][1] if r.released(1) else 0
    with r.lock:
        last_in = max((t for t, src, f in r.msgs if src == "aw1"), default=0)
    absent = [t for t, s in r.states(1) if s == "absent"]
    w = r.prop(1, "silence-limit")
    # The last arrival is the push of content 990 ms, at content 990 ms (lag 0).
    since = absent[0] - r.at(990) if absent else None
    check(f"{kind}: W is the 100 ms floor for a 10 ms rhythm (got {w / MS:.0f} ms)", w == 100 * MS)
    check(f"{kind}: absent within W + 2 ms of its last arrival (got "
          f"{since / MS if since is not None else None} ms)",
          since is not None and w <= since <= w + 2 * MS + SLACK)
    gaps = r.released(1, "gap")
    pace = r.prop(1, "pace")
    later = [g for g in gaps if absent and g[1] > absent[0] + 100 * MS]
    if mux:
        off = [(g[1] - pace) - (g[2] + g[3]) for g in later]
        check(f"{kind}: every tick a GAP reaching now - pace ({pace / MS:.0f} ms; worst "
              f"{max(off, default=-1) / MS:.1f} ms behind, {len(off)} gaps)",
              abs(pace - 300 * MS) <= SLACK and len(off) >= 30 and max(off) <= 20 * MS + SLACK
              and min(off) >= -2 * MS)
        fences = [g for g in gaps if g[3] == 0]
        check(f"{kind}: each GAP is followed by a zero-length one at its end (WI-P2-1 F2)",
              len(fences) >= len(gaps) // 2 and all(
                  gaps[j + 1][2] == gaps[j][2] + gaps[j][3] and gaps[j + 1][3] == 0
                  for j in range(len(gaps) - 1) if gaps[j][3]))
    else:
        # As the data would have come (WI-P2-14 F1): a buffer's length at its start + pace, the
        # first one's first 5 ms the fade-out (B-83), sent with the GAP of its other half.
        fade = r.buf_at(1, 1000)
        first = [g for g in gaps if g[2] == r.at(1005)]
        later = [g for g in later if g[2] >= r.at(1010)]
        off = [g[1] - pace - g[2] for g in later]
        check(f"{kind}: a GAP per 10 ms buffer, each sent at its start + pace ({pace / MS:.0f} ms; "
              f"{min(off, default=0) / MS:.1f} to {max(off, default=0) / MS:.1f} ms after it, "
              f"{len(off)} gaps)",
              abs(pace - 300 * MS) <= SLACK and len(off) >= 100 and min(off) >= -2 * MS
              and max(off) <= SLACK and all(g[3] == 10 * MS for g in later)
              and all(b[2] == a[2] + a[3] for a, b in zip(later, later[1:])))
        check(f"{kind}: the first 10 ms: the 5 ms fade-out, then a 5 ms GAP sent with it "
              f"(fade {fade and (fade[0], len(fade[2]))}, GAP {first[:1]})",
              fade is not None and fade[0] == FADE and len(fade[2]) == 2 * FADE_FRAMES
              and len(first) == 1 and first[0][3] == 5 * MS and abs(first[0][1] - r.at(1000) - pace)
              <= SLACK and r.prop(1, "fades") == 1)
        check(f"{kind}: no zero-length GAP: an audio aggregator takes each whole at its start, and "
              f"a fence would cost it a block", not [g for g in gaps if g[3] == 0])
        before, during = out_lateness(r, 400, 950), out_lateness(r, 1300, 2400)
        check(f"{kind}: the mix as late while input 1 is absent as before ({in_ms(before)} -> "
              f"{in_ms(during)} ms)",
              before is not None and during is not None and abs(during - before) <= 5 * MS)
    if mux:
        check(f"{kind}: the aggregator goes on: input 0's 250 buffers all written, input 1's 100, "
              f"nothing faded (B-83 F6)", r.pes_ok(0, range(250)) and r.pes_ok(1, range(100))
              and r.prop(1, "fades") == 0)
    else:
        check(f"{kind}: the aggregator goes on: input 1 silent from 1 s (got {r.levels(2500)})",
              r.levels(2500) == [(0, 1000, VAL[0] + VAL[1]), (1000, 2500, VAL[0])])
    check(f"{kind}: no error", not r.errors)
    r.stop()

    print(f"\n--- {kind}: (2b) an input that never delivers ---")
    r = Rig(kind, [{}, {}])
    r.run({0: [("rt", 0, 300, 0)]})
    r.wait(lambda: (r.reach() or 0) >= (2990 if mux else 3000))
    absent = [t for t, s in r.states(1) if s == "absent"]
    since = absent[0] - r.playing_at if absent else None
    check(f"{kind}: absent at the 2 s ceiling after PLAYING, never on a first buffer "
          f"(got {since / MS if since is not None else None} ms)",
          since is not None and absent[0] - r.starting_at >= 2000 * MS
          and since <= 2002 * MS + 2 * SLACK)
    if mux:
        check(f"{kind}: input 0's buffers all written, from its first",
              r.pes_ok(0, range(300)) and not r.pes().get(PID0 + 1))
    else:
        check(f"{kind}: input 0 mixed from its first buffer, nothing dropped (got {r.spans(3000)})",
              r.spans(3000) == [(0, 3000, VAL[0])])
    caps1 = r.aws[1].get_static_pad("src").get_current_caps()
    check(f"{kind}: the gaps went out under upstream's own fixed caps, sent before their segment "
          f"({caps_str(caps1)}, sticky {r.sticky(1)})",
          caps1 is not None and caps1.is_equal(Gst.Caps.from_string(CAPS[kind]))
          and r.caps_then_segment(1))
    check(f"{kind}: no error (the gaps came with a stream, caps and a segment)", not r.errors)
    r.stop()

    print(f"\n--- {kind}: (3) rejoin ---")
    # Both on time: input 1 has nothing queued when it stops. Toward audiomixer the tick shapes
    # nothing, so a 1 s one there shows absence comes at W, not at a tick (B-79).
    r = Rig(kind, [{}, {} if mux else {"props": {"tick": S}}])
    r.run({0: [("rt", 0, 300, 0), ("eos",)],
           1: [("rt", 0, 100, 0), ("at", 2000), ("now", 100, 200), ("rt", 200, 300, 0), ("eos",)]})
    eos = r.wait(lambda: r.eos_at is not None)
    stale, stale_t = r.prop(1, "stale-buffers"), r.prop(1, "stale-time")
    # Toward audiomixer the first fresh buffer can go too: it comes as the gap for it is due.
    check(f"{kind}: the second's backlog is stale: discarded and counted ({stale} buffers, "
          f"{stale_t / MS:.0f} ms)", 80 <= stale <= (100 if mux else 101)
          and stale_t == stale * 10 * MS)
    st = [s for _t, s in r.states(1)]
    check(f"{kind}: absent once, then present again (states {st})",
          st[-2:] == ["absent", "present"] and r.prop(1, "absences") == 1
          and r.prop(1, "state") == "present")
    if not mux:
        with r.lock:
            gone = next(((t, f["silence-limit"]) for t, src, f in r.msgs if src == "aw1"
                         and f["reason"] == "state" and f["state"] == "absent"), None)
        since = gone[0] - r.at(990) if gone else None
        check(f"{kind}: with nothing queued, absent at W after its last arrival, not at its 1 s "
              f"tick (got {in_ms(since)} ms, W {gone and in_ms(gone[1])} ms)",
              gone is not None and gone[1] <= since <= gone[1] + 2 * MS + SLACK)
    first = [b for b in r.released(1) if b[2] > r.at(1000)]
    check(f"{kind}: the first buffer out after the rejoin carries DISCONT (WI-P2-1 F3)",
          bool(first) and first[0][3] & int(Gst.BufferFlags.DISCONT))
    check(f"{kind}: the stale backlog says nothing of the input's lateness: the pace stays "
          f"(got {r.prop(1, 'pace') / MS:.1f} ms)", r.prop(1, "pace") <= SLACK)
    if mux:
        kept = [k for k in range(100, 300) if (r.at(k * 10) - r.t0) // (10 * MS) >= 100 + stale]
        check(f"{kind}: input 1's PES: its first second, then what was not stale, at their PTS",
              r.pes_ok(1, list(range(100)) + kept) and r.pes_ok(0, range(300)))
        check(f"{kind}: no fades toward mpegtsmux (B-83 F6: fades {r.prop(0, 'fades')}, "
              f"{r.prop(1, 'fades')})", r.prop(0, "fades") == 0 and r.prop(1, "fades") == 0)
    else:
        sp = r.levels(3000)
        h = sp[1][1] if len(sp) == 3 else None
        check(f"{kind}: input 1 rejoins at the horizon, placed by PTS (got {sp})",
              len(sp) == 3 and sp[0] == (0, 1000, VAL[0] + VAL[1]) and sp[1][2] == VAL[0]
              and sp[2] == (h, 3000, VAL[0] + VAL[1]) and abs(h - (1000 + 10 * stale)) <= 10)
    check(f"{kind}: EOS, no error", eos and not r.errors)
    r.stop()

    if not mux:
        print(f"\n--- {kind}: (3b) a rejoin that replays its stale backlog at real time ---")
        # Back after an absence with 0.7 s it missed, at real time and 0.8 s late, then live: all
        # of the replay ends behind the horizon, discarded, and says how late the input came: its
        # 0.8 s for 0.7 s counts (B-81), the target takes it and the pace slews to it.
        r = Rig(kind, [{}, {}])
        r.run({0: [("rt", 0, 400, 0), ("eos",)],
               1: [("rt", 0, 100, 0), ("at", 2000), ("rt", 120, 190, 800), ("rt", 270, 400, 0),
                   ("eos",)]})
        eos = r.wait(lambda: r.eos_at is not None)
        check(f"{kind}: the replay's 70 buffers are stale (got {r.prop(1, 'stale-buffers')})",
              r.prop(1, "stale-buffers") == 70)
        target, pace = r.prop(1, "pace-target"), r.prop(1, "pace")
        check(f"{kind}: its 0.8 s replay counted: the target {in_ms(target)} ms, the pace slewing "
              f"to it ({in_ms(pace)} ms)", abs(target - 800 * MS) <= SLACK and 0 < pace <= target)
        check(f"{kind}: EOS, no error", eos and not r.errors)
        r.stop()

        print(f"\n--- {kind}: (3c) back later than before: read from its own arrivals ---")
        # On time, silent, then back 300 ms late: no stretch reaches back across the absence. It
        # stays gapped while it catches up (B-80): its arrivals behind the gaps give its 300 ms,
        # the pace slews to it, and the mixer slows but never waits for it.
        reading = []
        r = Rig(kind, [{}, {}])
        r.run({0: [("rt", 0, 330, 0), ("call", lambda: reading.append(r.prop(1, "lateness"))),
                   ("rt", 330, 450, 0), ("eos",)],
               1: [("rt", 0, 100, 0), ("at", 2000), ("rt", 200, 450, 300), ("eos",)]})
        eos = r.wait(lambda: r.eos_at is not None)
        check(f"{kind}: 0.7 s after it is back it reads its 300 ms (got "
              f"{reading[0] / MS if reading else None} ms)",
              bool(reading) and abs(reading[0] - 300 * MS) <= SLACK)
        check(f"{kind}: absent once; EOS, no error",
              r.prop(1, "absences") == 1 and eos and not r.errors)
        gap = out_gap(r, 1900, 4300)
        check(f"{kind}: the mixer never waits for its return (largest gap between outputs "
              f"{in_ms(gap)} ms)", gap is not None and gap <= 20 * MS + SLACK)
        sp, stale = r.levels(4400), r.prop(1, "stale-buffers")
        h = sp[2][0] if len(sp) == 3 else None
        # 0.5 s to count, then 2 x 300 ms of slew: mixed again from about content 3.1 s.
        check(f"{kind}: mixed again once caught up, at about content 3.1 s, before that stale "
              f"({stale}; got {sp})",
              len(sp) == 3 and sp[1][2] == VAL[0] and sp[2] == (h, 4400, VAL[0] + VAL[1])
              and 3050 <= h <= 3150 + SLACK / MS and stale == int(h - 2000) // 10)
        check(f"{kind}: the pace is its 300 ms (got {in_ms(r.prop(0, 'pace'))} ms)",
              abs(r.prop(0, "pace") - 300 * MS) <= SLACK)
        r.stop()

        print(f"\n--- {kind}: (3d) absent with data still queued, back later than the pace ---")
        # Input 0 300 ms late holds input 1's queue 300 ms deep when it goes silent: what was still
        # queued leaves during its absence and is no catch-up. Back 500 ms late it is gapped until
        # the pace reaches it (B-80), so the mixer never waits for it.
        r = Rig(kind, [{}, {}])
        r.run({0: [("rt", 0, 500, 300), ("eos",)],
               1: [("rt", 0, 150, 0), ("at", 2500), ("rt", 250, 500, 500), ("eos",)]})
        eos = r.wait(lambda: r.eos_at is not None)
        gap = out_gap(r, 2400, 4800)
        check(f"{kind}: queued at its absence, the mixer never waits for its later return (longest "
              f"wait between outputs {in_ms(gap)} ms)", gap is not None and gap <= 20 * MS + SLACK)
        sp = r.levels(5000)
        h = sp[2][0] if len(sp) == 3 else None
        check(f"{kind}: mixed to 1.5 s, then from where it caught up, about content 3.4 s "
              f"(got {sp})",
              len(sp) == 3 and sp[0] == (0, 1500, VAL[0] + VAL[1]) and sp[1][2] == VAL[0]
              and sp[2] == (h, 5000, VAL[0] + VAL[1]) and 3330 <= h <= 3450 + SLACK / MS)
        check(f"{kind}: the pace its 500 ms, absent once, EOS, no error "
              f"(pace {in_ms(r.prop(0, 'pace'))})",
              abs(r.prop(0, "pace") - 500 * MS) <= SLACK and r.prop(1, "absences") == 1
              and eos and not r.errors)
        r.stop()

    print(f"\n--- {kind}: (4) an input whose lateness falls ---")
    r = Rig(kind, [{}, {}])
    # After the catch-up, more than a second at 200 ms, so its lateness leaves the burst behind.
    r.run({0: [("rt", 0, 400, 0), ("eos",)],
           1: [("rt", 0, 150, 1500), ("at", 2800), ("now", 150, 260), ("rt", 260, 400, 200),
               ("eos",)]})
    eos = r.wait(lambda: r.eos_at is not None, 5.0)
    pace = r.prop(1, "pace")
    lat1 = r.prop(1, "lateness")
    check(f"{kind}: input 1 now arrives 200 ms late (its lateness {lat1 / MS:.0f} ms), the pace "
          f"holds 1.5 s (got {pace / MS:.0f} ms)",
          abs(pace - 1500 * MS) <= SLACK and abs(lat1 - 200 * MS) <= SLACK)
    rel = [t - p for _k, t, p, _f in r.released(1) if p >= r.at(2700)]
    check(f"{kind}: ... and is still released at the pace (median {median(rel) / MS:.0f} ms)",
          len(rel) > 50 and abs(median(rel) - 1500 * MS) <= SLACK)
    with r.lock:
        held = max((f["level-time"] for _t, src, f in r.msgs if src == "aw1"), default=0)
    if mux:
        check(f"{kind}: nothing dropped", r.pes_ok(0, range(400)) and r.pes_ok(1, range(400)))
    else:
        check(f"{kind}: nothing dropped (got {r.spans(4000)[:3]})",
              r.spans(4000) == [(0, 4000, VAL[0] + VAL[1])])
    check(f"{kind}: input 1's queue held the difference (level-time up to {held / MS:.0f} ms)",
          held >= 1000 * MS)
    check(f"{kind}: EOS, no error", eos and not r.errors)
    r.stop()

    print(f"\n--- {kind}: (5) releasing a pad lowers the pace ---")
    # The fall is a skip of at most 1 s, the rest 2 s later (B-82): 1.5 s -> 0.5 s at the release,
    # then input 0's own need.
    r = Rig(kind, [{}, {}])
    r.run({0: [("rt", 0, 300, 0), ("call", lambda: r.remove(1)), ("rt", 300, 600, 0), ("eos",)],
           1: [("rt", 0, 141, 1500)]})
    eos = r.wait(lambda: r.eos_at is not None)
    pace = r.prop(0, "pace")
    mid = [t - p for _k, t, p, _f in r.released(0) if r.at(3200) <= p < r.at(4400)]
    rel = [t - p for _k, t, p, _f in r.released(0) if p >= r.at(5200)]
    check(f"{kind}: input 1 released: the pace falls to input 0's need (got {pace / MS:.1f} ms)",
          pace <= SLACK)
    check(f"{kind}: ... 1 s at once (input 0 then 0.5 s behind, median "
          f"{in_ms(median(mid))} ms), the rest 2 s later: it leaves on arrival (median "
          f"{in_ms(median(rel))} ms)", len(mid) > 50 and abs(median(mid) - 500 * MS) <= SLACK
          and len(rel) > 50 and median(rel) <= SLACK)
    if mux:
        check(f"{kind}: nothing dropped", r.pes_ok(0, range(600)) and r.pes_ok(1, range(141)))
    else:
        check(f"{kind}: both mixed to 1.41 s, then input 0 alone (got {r.levels(6000)})",
              r.levels(6000) == [(0, 1410, VAL[0] + VAL[1]), (1410, 6000, VAL[0])])
    check(f"{kind}: EOS, no error", eos and not r.errors)
    r.stop()

    print(f"\n--- {kind}: (6) hold-on-eos ---")
    for hold in (True, False):
        r = Rig(kind, [{}, {"props": {"hold-on-eos": hold}}])
        r.run({0: [("rt", 0, 200, 0), ("eos",)], 1: [("rt", 0, 100, 0), ("eos",)]})
        eos = r.wait(lambda: r.eos_at is not None, 1.0)
        if hold:
            at0 = r.reach() or 0
            time.sleep(0.4)
            st = [s for _t, s in r.states(1)]
            check(f"{kind}: hold-on-eos: input 1's EOS becomes absence (states {st})",
                  st[-1:] == ["absent"] and r.prop(1, "absences") == 1)
            check(f"{kind}: hold-on-eos: no EOS out after both inputs ended", not eos)
            check(f"{kind}: hold-on-eos: input 1's GAPs keep coming at the pace, its EOS "
                  f"not forwarded", len(r.released(1, "gap")) > 10 and not r.released(1, "eos"))
            if not mux:
                check(f"{kind}: hold-on-eos: the mix runs on past input 0's end on input 1's "
                      f"gaps ({at0} -> {r.reach()} ms)", (r.reach() or 0) > at0 >= 2000)
        else:
            check(f"{kind}: control: EOS forwarded, the stream ends once both inputs did",
                  eos and r.prop(1, "absences") == 0 and len(r.released(1, "eos")) == 1)
        check(f"{kind}: hold-on-eos={hold}: no error", not r.errors)
        r.stop()

    print(f"\n--- {kind}: (7) a full queue blocks upstream, never drops ---")
    # The seed holds input 0 from its first buffer: its upstream waits on a full queue while
    # its task only waits for the release time, so that wait must not count as silence.
    r = Rig(kind, [{"props": {"max-size-time": 200 * MS}},
                   {"props": {"seed-lateness": 1000 * MS}}])
    r.run({0: [("rt", 0, 250, 0), ("eos",)], 1: [("rt", 0, 250, 1000), ("eos",)]})
    eos = r.wait(lambda: r.eos_at is not None)
    check(f"{kind}: input 0 held at 200 ms against a 1 s pace: full-count 1 "
          f"(got {r.prop(0, 'full-count')})", r.prop(0, "full-count") == 1)
    check(f"{kind}: held upstream is not silence: no absence, nothing stale",
          r.prop(0, "absences") == 0 and r.prop(0, "stale-buffers") == 0)
    with r.lock:
        full = [f for _t, src, f in r.msgs if src == "aw0" and f["reason"] == "full"]
    check(f"{kind}: one `full` message", len(full) == 1)
    if mux:
        check(f"{kind}: nothing dropped", r.pes_ok(0, range(250)) and r.pes_ok(1, range(250)))
    else:
        check(f"{kind}: nothing dropped (got {r.spans(2500)[:3]})",
              r.spans(2500) == [(0, 2500, VAL[0] + VAL[1])])
    check(f"{kind}: EOS, no error", eos and not r.errors)
    r.stop()

print("\n--- audiomixer: (2c) a 302M-shaped branch that never delivers ---")
# The decode mrasrc ! audioconvert ! caps, as build302mMixBranch ends (WI-P3-15); no caps ever
# come from the silent one, so its gaps go out under fixated upstream caps.
DECODE = "mrasrc bypass-below-ppm=0.5 out-rate=48000 ! audioconvert"
BRANCH = f"{DECODE} ! capsfilter caps=audio/x-raw,rate=48000,channels=2"
r = Rig("audiomixer", [{"chain": BRANCH}, {"chain": BRANCH, "caps": None}])
r.run({0: [("rt", 0, 300, 0)]})
r.wait(lambda: (r.reach() or 0) >= 3000)
absent = [t for t, s in r.states(1) if s == "absent"]
check(f"302M-shaped: the silent branch is absent at the 2 s ceiling (got "
      f"{(absent[0] - r.playing_at) / MS if absent else None} ms)",
      bool(absent) and absent[0] - r.starting_at >= 2000 * MS
      and absent[0] - r.playing_at <= 2002 * MS + 2 * SLACK)
check(f"302M-shaped: the other mixed from its first buffer (got {r.spans(3000)})",
      r.spans(3000) == [(0, 3000, VAL[0])])
caps1 = r.aws[1].get_static_pad("src").get_current_caps()
check(f"302M-shaped: the silent branch's gaps went out under fixed raw caps ({caps_str(caps1)})",
      caps1 is not None and caps1.is_fixed()
      and caps1.get_structure(0).get_int("rate") == (True, 48000))
check("302M-shaped: no error", not r.errors)
r.stop()

print("\n--- audiomixer: (2d) 8 channels: a 302M-shaped branch that never delivers ---")
# n1-mixer-302m mixes up to 8 channels. Wide 302M decodes unpositioned (channel-mask 0); the
# mixer takes a pad with any mask beside it, but not one without a mask above 2 channels.
WIDE = ("audio/x-raw,format=S16LE,rate=48000,channels=8,layout=interleaved,"
        "channel-mask=(bitmask)0x0")
BRANCH8 = f"{DECODE} ! capsfilter caps=audio/x-raw,rate=48000,channels=8"
for label, dark, want in (("unpositioned", BRANCH8, 0),
                          ("the mask upstream fixes", BRANCH8 + ",channel-mask=(bitmask)0x63f",
                           0x63F)):
    r = Rig("audiomixer", [{"chain": BRANCH8, "caps": WIDE}, {"chain": dark, "caps": None}],
            channels=8)
    r.run({0: [("rt", 0, 300, 0)]})
    r.wait(lambda: (r.reach() or 0) >= 3000)
    absent = [t for t, s in r.states(1) if s == "absent"]
    check(f"8 channels, {label}: the silent branch is absent at the 2 s ceiling (got "
          f"{(absent[0] - r.playing_at) / MS if absent else None} ms)",
          bool(absent) and absent[0] - r.starting_at >= 2000 * MS
          and absent[0] - r.playing_at <= 2002 * MS + 2 * SLACK)
    caps1 = r.aws[1].get_static_pad("src").get_current_caps()
    check(f"8 channels, {label}: its gaps went out under fixed caps, channel-mask {want:#x} "
          f"({caps_str(caps1)})", caps1 is not None and caps1.is_fixed() and mask_of(caps1) == want
          and caps1.get_structure(0).get_int("channels") == (True, 8))
    check(f"8 channels, {label}: the other mixed from its first buffer, nothing dropped "
          f"(got {r.spans(3000)})", r.spans(3000) == [(0, 3000, VAL[0])])
    out = r.agg.get_static_pad("src").get_current_caps()
    check(f"8 channels, {label}: the mix keeps the delivering input's 8 unpositioned channels "
          f"({caps_str(out)})", out is not None and mask_of(out) == 0
          and out.get_structure(0).get_int("channels") == (True, 8))
    check(f"8 channels, {label}: no error (got {r.errors})", not r.errors)
    r.stop()

print("\n--- audiomixer: (2e) 8 channels, every input dark: their gaps alone set the mix ---")
r = Rig("audiomixer", [{"chain": BRANCH8, "caps": None}, {"chain": BRANCH8, "caps": None}],
        channels=8)
r.wait(lambda: (r.reach() or 0) >= 3000, 6.0)
sp = r.spans()
out = r.agg.get_static_pad("src").get_current_caps()
check(f"every input dark: both absent at the ceiling (states {r.states(0)}, {r.states(1)})",
      [s for _t, s in r.states(0)] == ["absent"] and [s for _t, s in r.states(1)] == ["absent"])
check(f"every input dark: the mixer runs on their gaps, silent, under 8 unpositioned channels "
      f"({caps_str(out)}; got {sp[:2]})",
      out is not None and mask_of(out) == 0
      and out.get_structure(0).get_int("channels") == (True, 8)
      and bool(sp) and all(v == 0 for _a, _b, v in sp) and sp[-1][1] - sp[0][0] >= 800)
check(f"every input dark: no error (got {r.errors})", not r.errors)
r.stop()

print("\n--- audiomixer: (2f) 8 channels: a branch dark at start comes up ---")
# A translator not up at module start: gaps under the primed caps, then its own caps (they
# differ) replace them and its content is mixed from where the gaps reached.
r = Rig("audiomixer", [{"chain": BRANCH8, "caps": WIDE}, {"chain": BRANCH8, "caps": None}],
        channels=8)


def _translator_up():
    r.srcs[1].set_property("caps", Gst.Caps.from_string(WIDE))


r.run({0: [("rt", 0, 350, 0)],
       1: [("at", 2490), ("call", _translator_up), ("rt", 250, 350, 0)]})
r.wait(lambda: (r.reach() or 0) >= 3500)
sp = r.levels(3500)
h = sp[1][0] if len(sp) == 2 else None
check(f"dark at start: mixed alone, then with the translator from about its first buffer "
      f"(got {sp})", len(sp) == 2 and sp[0] == (0, h, VAL[0])
      and sp[1] == (h, 3500, VAL[0] + VAL[1]) and abs(h - 2500) <= 30)
caps1 = r.aws[1].get_static_pad("src").get_current_caps()
check(f"dark at start: its own caps replaced the gaps' ({caps_str(caps1)}, sticky {r.sticky(1)})",
      caps1 is not None and caps1.is_equal(Gst.Caps.from_string(WIDE))
      and r.sticky(1).count("caps") == 2)
check(f"dark at start: absent at the ceiling, then present (states {[s for _t, s in r.states(1)]})",
      [s for _t, s in r.states(1)][:2] == ["absent", "present"])
check(f"dark at start: no error (got {r.errors})", not r.errors)
r.stop()

def out_at(r, ms):
    """When the mix output covering content `ms` left the mixer (None: it never did)."""
    t0 = r.at(ms)
    with r.lock:
        return next((t for t, pts, nf, _d, _c in r.out if pts <= t0 < pts + nf * S // RATE), None)


def out_late(r, a_ms, b_ms):
    """How long after its content's end the latest mix output of content a..b ms left (ns): a
    mixer that waited holds everything after the wait that much later."""
    with r.lock:
        return max((t - pts - nf * S // RATE for t, pts, nf, _d, _c in r.out
                    if nf and r.at(a_ms) <= pts < r.at(b_ms)), default=None)


print("\n--- audiomixer: (2g) a hole the input reports goes on in pieces, no fence ---")
# An ingest's gap marker through mrtsdemux: GAP [1, 1.5) s, sent with the data after it, as a
# restamp does. W (2 s) outlasts the hole, so the GAP alone carries the mixer over it.
r = Rig("audiomixer", [{}, {"props": {"silence-floor": 2 * S}}], record=True)
r.run({0: [("rt", 0, 300, 300), ("eos",)],
       1: [("rt", 0, 100, 0), ("at", 1500),
           ("call", lambda: r.srcs[1].send_event(Gst.Event.new_gap(r.at(1000), 500 * MS))),
           ("rt", 150, 300, 0), ("eos",)]})
eos = r.wait(lambda: r.eos_at is not None)
gaps = r.released(1, "gap")
fade = r.buf_at(1, 1000)
# Its first 5 ms are the fade-out (B-83): the GAP goes on from there in pieces of the block.
check(f"hole: the GAP went on after the 5 ms fade-out as 50 pieces of at most the 10 ms block, none "
      f"zero-length (fade {fade and fade[0]}; got {len(gaps)}, {sorted({g[3] // MS for g in gaps})} ms)",
      fade is not None and fade[0] == FADE and len(gaps) == 50
      and all(0 < g[3] <= 10 * MS for g in gaps) and gaps[0][2] == r.at(1005)
      and gaps[-1][2] + gaps[-1][3] == r.at(1500)
      and all(b[2] == a[2] + a[3] for a, b in zip(gaps, gaps[1:])))
t1500, pace = out_at(r, 1500), r.prop(1, "pace")
check(f"hole: the block after it out at the pace, no block more for a fence ("
      f"{in_ms(t1500 - r.at(1500) - pace) if t1500 else None} ms after it)",
      t1500 is not None and t1500 - r.at(1500) - pace <= 5 * MS)
check(f"hole: input 0 alone over it, nothing dropped (got {r.levels(3000)})",
      r.levels(3000) == [(0, 1000, VAL[0] + VAL[1]), (1000, 1500, VAL[0]),
                         (1500, 3000, VAL[0] + VAL[1])])
check("hole: input 1 never absent, EOS, no error",
      r.prop(1, "absences") == 0 and eos and not r.errors)
r.stop()

# Past a second (a content jump) one GAP and its fence: a block more once, not a GAP a block.
r = Rig("audiomixer", [{}, {"props": {"silence-floor": 2 * S}}], record=True)
r.run({0: [("rt", 0, 300, 300), ("eos",)],
       1: [("rt", 0, 100, 0), ("at", 2500),
           ("call", lambda: r.srcs[1].send_event(Gst.Event.new_gap(r.at(1000), 1500 * MS))),
           ("rt", 250, 300, 0), ("eos",)]})
eos = r.wait(lambda: r.eos_at is not None)
gaps = [(g[2] - r.at(0), g[3]) for g in r.released(1, "gap")]
check(f"jump: the 5 ms fade-out, the rest of the 1.5 s GAP whole, then its fence (got "
      f"{[(a // MS, d // MS) for a, d in gaps]})",
      (r.buf_at(1, 1000) or (0,))[0] == FADE and gaps == [(1005 * MS, 1495 * MS), (2500 * MS, 0)])
check(f"jump: input 0 alone over it, nothing dropped (got {r.levels(3000)})",
      r.levels(3000) == [(0, 1000, VAL[0] + VAL[1]), (1000, 2500, VAL[0]),
                         (2500, 3000, VAL[0] + VAL[1])] and eos and not r.errors)
r.stop()

print("\n--- mpegtsmux: (2h) a hole longer than the time bound, absent over it: no full queue ---")
# A producer silent past max-size-time: the demux's GAP over the hole, sent with the data after it,
# reaches back past the horizon, where it goes out clipped: no queued time (B-134, B-187); counted from its
# start it read as a full queue. The 500 ms pace keeps the GAP's tail queued as that data comes in.
r = Rig("mpegtsmux", [{"props": {"seed-lateness": 500 * MS}}, {"props": {"max-size-time": 1500 * MS}}])
r.run({0: [("rt", 0, 500, 500), ("eos",)],
       1: [("rt", 0, 100, 0), ("at", 4000),
           ("call", lambda: r.srcs[1].send_event(Gst.Event.new_gap(r.at(1000), 3000 * MS))),
           ("rt", 400, 500, 0), ("eos",)]})
eos = r.wait(lambda: r.eos_at is not None)
with r.lock:
    full = [f for _t, src, f in r.msgs if src == "aw1" and f["reason"] == "full"]
    back = [f["level-time"] for t, src, f in r.msgs if src == "aw1" and f["reason"] == "state"
            and f["state"] == "present" and t >= r.at(3500)]
check(f"long hole: input 1 absent once over its 3 s silence; back, its queue counted from the "
      f"horizon, under its 1.5 s bound (level-time {back[0] // MS if back else None} ms, about the "
      f"pace), never full (full-count {r.prop(1, 'full-count')}, {len(full)} `full` messages)",
      r.prop(1, "absences") == 1 and back and back[0] < 1500 * MS
      and r.prop(1, "full-count") == 0 and not full)
after = [(t, d) for t, d in r.pes().get(PID0 + 1, []) if t is not None and t >= pts90(r.at(4000))]
check(f"long hole: its data after the hole all written at its PTS, EOS, no error ({len(after)} of 100)",
      after == [(pts90(r.at(k * 10)), payload(1, k)) for k in range(400, 500)] and eos and not r.errors)
r.stop()


def s302m_pes(r, ks, val):
    """{k: the TS of block k's PES}: 10 ms stereo blocks of `val` at content k x 10 ms through
    avenc_s302m ! mpegtsmux, as every 302M module encodes; PSI rides with the PES before it."""
    gen = Gst.parse_launch(
        f'appsrc name=pcm format=time caps="{CAPS["audiomixer"]}" ! avenc_s302m strict=experimental'
        " ! mpegtsmux latency=0 alignment=7 ! appsink name=ts sync=false max-buffers=0 drop=false")
    src, sink = gen.get_by_name("pcm"), gen.get_by_name("ts")
    gen.set_state(Gst.State.PLAYING)
    for k in ks:
        b = Gst.Buffer.new_wrapped(array.array("h", [val] * 2 * BLOCK).tobytes())
        b.pts, b.duration = r.at(k * 10), BLOCK * S // RATE
        src.emit("push-buffer", b)
    src.emit("end-of-stream")
    data = bytearray()
    while (smp := sink.emit("try-pull-sample", 5 * S)) is not None:
        buf = smp.get_buffer()
        data += buf.extract_dup(0, buf.get_size())
    gen.set_state(Gst.State.NULL)
    chunks, cur, pes = [], bytearray(), False
    for off in range(0, len(data) - 187, 188):
        p = data[off:off + 188]
        afc = (p[3] >> 4) & 3
        body = p[5 + p[4]:] if afc == 3 else p[4:]
        if p[1] & 0x40 and afc & 1 and body[:3] == b"\0\0\1":   # a PES starts here
            if pes:
                chunks.append(bytes(cur))
                cur = bytearray()
            pes = True
        cur += p
    chunks.append(bytes(cur))
    return dict(zip(ks, chunks)) if len(chunks) == len(ks) else {}


print("\n--- audiomixer: (2i) a 302M fan-in branch dark past the 5 s bound: no full queue ---")
# The release line's fan-in from its demux on (decode302m, build302mMixBranch's caps, alignWatch's
# hold-on-eos), fed a remote's 302M TS whose link drops 6 s: first back is the demux's GAP over the
# hole (B-187). Input 0's 300 ms pace keeps the data after it ahead of the horizon.
if Gst.ElementFactory.find("avenc_s302m") and Gst.ElementFactory.find("avdec_s302m"):
    FANIN = ("mrtsdemux name=dmx1 select=audio/x-smpte-302m ! avdec_s302m ! audioconvert"
             " ! audioresample ! capsfilter caps=audio/x-raw,rate=48000,channels=2")
    r = Rig("audiomixer", [{"props": {"seed-lateness": 300 * MS}},
                           {"chain": FANIN, "props": {"hold-on-eos": True},
                            "caps": "video/mpegts,systemstream=(boolean)true,packetsize=(int)188"}])
    ks = list(range(0, 100)) + list(range(700, 900))
    ts = s302m_pes(r, ks, VAL[1])

    def _remote():
        for k in ks if ts else ():   # each PES once its 10 ms block is whole
            r.sleep_until(r.at(k * 10 + 10))
            r.srcs[1].emit("push-buffer", Gst.Buffer.new_wrapped(ts[k]))

    r.run({0: [("rt", 0, 900, 300), ("eos",)], 1: [("call", _remote), ("eos",)]})
    r.wait(lambda: (r.reach() or 0) >= 9000, 6.0)
    with r.lock:
        full = [f for _t, src, f in r.msgs if src == "aw1" and f["reason"] == "full"]
        back = [f["level-time"] for t, src, f in r.msgs if src == "aw1" and f["reason"] == "state"
                and f["state"] == "present" and t >= r.at(6500)]
    gone = [t for t, s in r.states(1) if s == "absent" and r.at(1000) <= t < r.at(7000)]
    gaps = r.pipe.get_by_name("dmx1").get_property("gaps")
    check(f"302M fan-in: one PES a block ({len(ts)} of {len(ks)}), one demux GAP over the 6 s hole "
          f"({gaps}), input 1 absent once over it; back, its queue counted from the horizon, under "
          f"its 5 s bound (level-time {back[0] // MS if back else None} ms, about the pace), never "
          f"full (full-count {r.prop(1, 'full-count')}, {len(full)} `full` messages)",
          len(ts) == len(ks) and gaps == 1 and len(gone) == 1 and back and back[0] < 5000 * MS
          and r.prop(1, "full-count") == 0 and not full)
    check(f"302M fan-in: input 0 alone over the hole, input 1 mixed from its return, no error "
          f"(got {r.levels(9000)})",
          r.levels(9000) == [(0, 1000, VAL[0] + VAL[1]), (1000, 7000, VAL[0]),
                             (7000, 9000, VAL[0] + VAL[1])] and not r.errors)
    r.stop()
else:
    print("SKIP (2i) — gst-libav's avenc_s302m/avdec_s302m unavailable")

print("\n--- mpegtsmux: (2j) content 6 s ahead after a forward jump, no GAP over it: no full queue ---")
# Back from a short silence with its content 6 s on, past the 5 s bound, and no GAP over the jump (a
# tsdemux route makes none): the queue counts from that content's start, the later of it and the
# horizon (B-187); from the horizon alone it would read the jump, full, upstream held. Its second
# 6 s ahead (half of it before the jump) is steady: re-anchored back, kept whole (B-205).
r = Rig("mpegtsmux", [{}, {}])
r.run({0: [("rt", 0, 900, 0), ("eos",)], 1: [("rt", 0, 100, 0), ("rt", 720, 770, -6000), ("eos",)]})
eos = r.wait(lambda: r.eos_at is not None)
with r.lock:
    full = [f for _t, src, f in r.msgs if src == "aw1" and f["reason"] == "full"]
    held = [f["level-time"] for t, src, f in r.msgs if src == "aw1" and r.at(1200) <= t < r.at(7200)]
    moves = [f["anchor"] for _t, src, f in r.msgs if src == "aw1" and f["reason"] == "reanchored"]
check(f"forward jump: input 1's queue counted from its content after the jump, at most that 0.5 s (at "
      f"most {max(held, default=0) // MS} ms in {len(held)} reports), never full "
      f"(full-count {r.prop(1, 'full-count')}, {len(full)} `full` messages)",
      len(held) >= 4 and max(held) <= 600 * MS and r.prop(1, "full-count") == 0 and not full)
a = moves[0] if moves else 0
check(f"forward jump: input 0's data all written at its PTS; input 1's first second too, its content "
      f"after the jump re-anchored once, back by its 6 s less what it queued meanwhile ({in_ms(a)} "
      f"ms), all 50 written there; EOS, no error",
      r.pes_ok(0, range(900)) and len(moves) == 1 and -6 * S <= a <= -3 * S
      and r.pes().get(PID0 + 1, []) == [(pts90(r.at(k * 10) + (a if k >= 720 else 0)), payload(1, k))
                                        for k in list(range(100)) + list(range(720, 770))]
      and eos and not r.errors)
r.stop()

# A live add joins a running mixer: the joiner is gapped until its content catches up, so the
# others never stall on it; what it sends behind the gaps is stale (the rejoin rule) and gives its
# lateness, which the pace slews to at half speed (B-80): 0.5 s to count, 2 x 300 ms to slew.
print("\n--- audiomixer: (11) an input added while playing, 300 ms late ---")
r = Rig("audiomixer", [{}])
poll = Poller(r, 0)
r.run({0: [("rt", 0, 300, 0), ("eos",)],
       1: [("at", 950), ("call", lambda: r.add({}, live=True)), ("rt", 100, 300, 300), ("eos",)]})
eos = r.wait(lambda: r.eos_at is not None)
reads = poll.stop()
rel = [t - p for _k, t, p, _f in r.released(0) if p >= r.at(2500)]
check(f"joined: the pace rose to the joiner's 300 ms (got {r.prop(0, 'pace') / MS:.0f} ms, target "
      f"{r.prop(0, 'pace-target') / MS:.0f} ms)",
      abs(r.prop(0, "pace") - 300 * MS) <= SLACK
      and abs(r.prop(1, "pace") - r.prop(0, "pace")) <= 2 * MS
      and abs(r.prop(0, "pace-target") - 300 * MS) <= SLACK)
check(f"joined: the first input is held to it (median {median(rel) / MS:.0f} ms)",
      len(rel) > 30 and abs(median(rel) - 300 * MS) <= SLACK)
gap = out_gap(r, 900, 2900)
check(f"joined: the mixer never stops for the joiner, it slows: the longest wait between its "
      f"outputs {in_ms(gap)} ms", gap is not None and gap <= 20 * MS + SLACK)
lo = next((t for t, v in reversed(reads) if v <= 10 * MS), None)
hi = next((t for t, v in reads if v >= 290 * MS), None)
steps = [(b[1] - a[1]) - (b[0] - a[0]) // 2 for a, b in zip(reads, reads[1:])]
mono = all(b[1] >= a[1] for a, b in zip(reads, reads[1:]))
check(f"joined: the pace polled every 50 ms rises from 10 to 290 ms over 0.5-0.7 s, monotone, "
      f"never faster than the slew (rise {in_ms(hi - lo) if lo and hi else None} ms, largest "
      f"excess {in_ms(max(steps, default=0))} ms over half the time between reads)",
      lo is not None and hi is not None and 500 * MS <= hi - lo <= 700 * MS + SLACK and mono
      and max(steps, default=0) <= 10 * MS)
sp = r.levels()
h = sp[1][0] if len(sp) == 2 else None
stale = r.prop(1, "stale-buffers")
check(f"joined: mixed from where it caught up, about content 2.1 s, before that stale "
      f"({stale} buffers; got {sp})",
      len(sp) == 2 and sp[0] == (0, h, VAL[0]) and sp[1] == (h, 3000, VAL[0] + VAL[1])
      and 2050 <= h <= 2150 + SLACK / MS and kept_from(h, 1000, stale))
check("joined: no absence, EOS, no error",
      r.prop(1, "absences") == 0 and eos and not r.errors)
r.stop()

print("\n--- audiomixer: (11b) a dark 302M-shaped input added while playing ---")
joined = []


def _join_dark():
    joined.append(r.now())
    r.add({"chain": BRANCH, "caps": None}, live=True)


r = Rig("audiomixer", [{"chain": BRANCH}])
r.run({0: [("rt", 0, 350, 0)], 1: [("at", 950), ("call", _join_dark)]})
r.wait(lambda: (r.reach() or 0) >= 3500)
late = out_late(r, 900, 3400)
check(f"dark joiner: the mixer never waits for it (its output at most "
      f"{late / MS if late else None} ms late)", late is not None and late <= 20 * MS + SLACK)
check(f"dark joiner: the first input mixed throughout, nothing dropped (got {r.spans(3500)})",
      r.spans(3500) == [(0, 3500, VAL[0])])
gaps = r.released(1, "gap")
check(f"dark joiner: gapped from its join ({(gaps[0][1] - joined[0]) / MS if gaps else None} ms)",
      bool(gaps) and gaps[0][1] - joined[0] <= 20 * MS + SLACK)
absent = [t for t, s in r.states(1) if s == "absent"]
check(f"dark joiner: waiting, then absent at the 2 s ceiling (states {r.states(1)}, "
      f"{(absent[0] - joined[0]) / MS if absent else None} ms)",
      [s for _t, s in r.states(1)] == ["absent"]
      and 2000 * MS <= absent[0] - joined[0] <= 2002 * MS + 2 * SLACK)
check(f"dark joiner: the pace untouched (got {r.prop(0, 'pace') / MS:.1f} ms)",
      r.prop(0, "pace") <= 5 * MS)
check(f"dark joiner: no error (got {r.errors})", not r.errors)
r.stop()

print("\n--- audiomixer: (11c) an on-time input added while playing ---")
r = Rig("audiomixer", [{}])
r.run({0: [("rt", 0, 300, 0), ("eos",)],
       1: [("at", 950), ("call", lambda: r.add({}, live=True)), ("rt", 100, 300, 0), ("eos",)]})
eos = r.wait(lambda: r.eos_at is not None)
sp = r.levels()
h = sp[1][0] if len(sp) == 2 else None
check(f"on time: mixed from its first buffer (got {sp})",
      len(sp) == 2 and sp[0] == (0, h, VAL[0]) and sp[1] == (h, 3000, VAL[0] + VAL[1])
      and 1000 <= h <= 1020)
late = out_late(r, 900, 2900)
check(f"on time: no wait, at most one buffer stale (output at most "
      f"{late / MS if late is not None else None} ms late, stale {r.prop(1, 'stale-buffers')})",
      late is not None and late <= 20 * MS + SLACK and r.prop(1, "stale-buffers") <= 1)
check("on time: no absence, EOS, no error", r.prop(1, "absences") == 0 and eos and not r.errors)
r.stop()

print("\n--- audiomixer: (11d) a seeded input added while playing, 300 ms late ---")
# Its seed raises the target at the join (B-80): the pace slews from there, so it is 300 ms 0.6 s
# later and the joiner's content, which comes 0.35 s after its join, is kept from about 1.25 s.
r = Rig("audiomixer", [{}])
r.run({0: [("rt", 0, 300, 0), ("eos",)],
       1: [("at", 950), ("call", lambda: r.add({"props": {"seed-lateness": 300 * MS}}, live=True)),
           ("rt", 100, 300, 300), ("eos",)]})
eos = r.wait(lambda: r.eos_at is not None)
rel = [t - p for _k, t, p, _f in r.released(0) if p >= r.at(1700)]
check(f"seeded: the pace is the seed from the join + 0.6 s (got {r.prop(0, 'pace') / MS:.0f} ms), "
      f"the first input held to it (median {median(rel) / MS if rel else None} ms)",
      abs(r.prop(0, "pace") - 300 * MS) <= SLACK
      and bool(rel) and abs(median(rel) - 300 * MS) <= SLACK)
sp = r.levels()
h = sp[1][0] if len(sp) == 2 else None
stale = r.prop(1, "stale-buffers")
check(f"seeded: mixed from where it caught up, about content 1.25 s, before that stale (got {sp}, "
      f"stale {stale})",
      len(sp) == 2 and sp[0] == (0, h, VAL[0]) and sp[1] == (h, 3000, VAL[0] + VAL[1])
      and 1200 <= h <= 1300 + SLACK / MS and kept_from(h, 1000, stale))
gap = out_gap(r, 900, 2900)
check(f"seeded: the mixer never stops for it (longest wait between outputs {in_ms(gap)} ms)",
      gap is not None and gap <= 20 * MS + SLACK)
check("seeded: no absence, EOS, no error", r.prop(1, "absences") == 0 and eos and not r.errors)
r.stop()

print("\n--- audiomixer: (11e) a dark input added to a mixer running on gaps alone ---")
# Gaps out start the group as data does: the silent mix does not wait for the joiner either.
r = Rig("audiomixer", [{"chain": BRANCH, "caps": None}])
r.run({1: [("at", 2500), ("call", lambda: r.add({"chain": BRANCH, "caps": None}, live=True))]})
r.wait(lambda: (r.reach() or 0) >= 4600, 8.0)
late = out_late(r, 2400, 4500)
check(f"gaps alone: the silent mix never waits for the dark joiner (output at most "
      f"{late / MS if late else None} ms late)", late is not None and late <= 20 * MS + SLACK)
check(f"gaps alone: no error (got {r.errors})", not r.errors)
r.stop()

print("\n--- mpegtsmux: (11f) an input added while playing, 300 ms late ---")
# The same into the muxer (B-80, the round's F7): the TS slows, never stops, and the joiner's PES
# start where it caught up.
r = Rig("mpegtsmux", [{}])
r.run({0: [("rt", 0, 300, 0), ("eos",)],
       1: [("at", 950), ("call", lambda: r.add({}, live=True)), ("rt", 100, 300, 300), ("eos",)]})
eos = r.wait(lambda: r.eos_at is not None)
gap = out_gap(r, 900, 2900)
check(f"mux joiner: the TS never stops (longest wait between its buffers {in_ms(gap)} ms)",
      gap is not None and gap <= 20 * MS + SLACK)
k0 = 300 - len(r.pes().get(PID0 + 1, []))
stale = r.prop(1, "stale-buffers")
check(f"mux joiner: its PES from where it caught up, about content 2.1 s, each at its PTS, intact; "
      f"before that stale ({stale}; the first at {k0 * 10} ms)",
      r.pes_ok(1, range(k0, 300)) and 200 <= k0 <= 220 + SLACK // (10 * MS) and stale == k0 - 100)
check(f"mux joiner: the other input's buffers all written, the pace 300 ms (got "
      f"{in_ms(r.prop(0, 'pace'))} ms)",
      r.pes_ok(0, range(300)) and abs(r.prop(0, "pace") - 300 * MS) <= SLACK)
check("mux joiner: no absence, EOS, no error", r.prop(1, "absences") == 0 and eos and not r.errors)
r.stop()

print("\n--- audiomixer: (11g) a rejoin with a 2 s backlog: its drain moves no pace ---")
# Its stale arrivals are observed (B-81), but a backlog that comes at once falls over every
# stretch, so none counts (B-57): the target stays, and the input is kept from its first buffer
# past the gaps.
r = Rig("audiomixer", [{}, {}])
r.run({0: [("rt", 0, 450, 0), ("eos",)],
       1: [("rt", 0, 100, 0), ("at", 3000), ("now", 100, 300), ("rt", 300, 450, 0), ("eos",)]})
eos = r.wait(lambda: r.eos_at is not None)
target, stale = r.prop(1, "pace-target"), r.prop(1, "stale-buffers")
sp = r.levels(4500)
h = sp[2][0] if len(sp) == 3 else None
check(f"backlog rejoin: kept from its first buffer past the gaps, about content 3 s, the rest "
      f"stale ({stale}; got {sp})",
      len(sp) == 3 and sp[0] == (0, 1000, VAL[0] + VAL[1]) and sp[1][2] == VAL[0]
      and sp[2] == (h, 4500, VAL[0] + VAL[1]) and 2980 <= h <= 3020 + SLACK / MS
      and stale == int(h - 1000) // 10)
check(f"backlog rejoin: the drain moved the target by at most 5 ms (got {in_ms(target)} ms)",
      target <= 5 * MS)
check("backlog rejoin: absent once, EOS, no error",
      r.prop(1, "absences") == 1 and eos and not r.errors)
r.stop()

print("\n--- audiomixer: (11h) a joiner 40 ms later than the pace is waited for ---")
# Within 50 ms of the gaps' end and no rise under way, its catch-up ends at its first arrival
# (B-80): the mixer waits about 40 ms for it, under any downstream W, and keeps all but its first
# buffers, where a slew would have cost it half a second.
r = Rig("audiomixer", [{}])
r.run({0: [("rt", 0, 300, 0), ("eos",)],
       1: [("at", 950), ("call", lambda: r.add({}, live=True)), ("rt", 100, 300, 40), ("eos",)]})
eos = r.wait(lambda: r.eos_at is not None)
sp, stale, gap = r.levels(), r.prop(1, "stale-buffers"), out_gap(r, 900, 2900)
h = sp[1][0] if len(sp) == 2 else None
check(f"close joiner: mixed from about its first buffer, at most 6 stale ({stale}; got {sp})",
      len(sp) == 2 and sp[1] == (h, 3000, VAL[0] + VAL[1]) and 1000 <= h <= 1060 and stale <= 6
      and kept_from(h, 1000, stale))
check(f"close joiner: the mixer waits for it about 40 ms, once (longest wait {in_ms(gap)} ms)",
      gap is not None and gap <= 60 * MS + SLACK)
check(f"close joiner: the pace its 40 ms, stepped (got {in_ms(r.prop(0, 'pace'))} ms); no absence, "
      f"EOS, no error", abs(r.prop(0, "pace") - 40 * MS) <= SLACK and r.prop(1, "absences") == 0
      and eos and not r.errors)
r.stop()

print("\n--- audiomixer: (12) a seed sets the pace from the start ---")
# Input 1 behind an identity, which sends an ALLOCATION query (appsrc's own) downstream.
r = Rig("audiomixer", [{"props": {"seed-lateness": 800 * MS}}, {"chain": "identity"}])
r.run({0: [("rt", 0, 150, 0), ("eos",)], 1: [("rt", 0, 150, 0), ("eos",)]})
eos = r.wait(lambda: r.eos_at is not None)
rel = [[t - p for _k, t, p, _f in r.released(i) if p < r.at(1500)] for i in (0, 1)]
check(f"seed: the pace is the 800 ms seed though both inputs are on time (got "
      f"{r.prop(1, 'pace') / MS:.0f} ms)", r.prop(1, "pace") == 800 * MS)
check(f"seed: both released at the seed from their first buffer (first {rel[0][:1]}, {rel[1][:1]})",
      all(len(v) == 150 and abs(v[0] - 800 * MS) <= SLACK and abs(median(v) - 800 * MS) <= SLACK
          for v in rel))
check("seed: nothing dropped, EOS, no error",
      r.spans(1500) == [(0, 1500, VAL[0] + VAL[1])] and eos and not r.errors)
with r.lock:
    queries = [q[2] for q in r.rel[1] if q[0] == "query"]
check(f"queries: the ALLOCATION query taken in went on, in order through the queue "
      f"(out {queries[:3]})", Gst.QueryType.ALLOCATION in queries)
r.stop()

print("\n--- audiomixer: (13) a backlog as an input's first data leaves the pace alone ---")
# What an upstream aligner emits after waiting at its start (WI-P2-8 B2): 1.8 s of content at
# once, then 40 ms late. The pace is the 40 ms, not the backlog's (by arrivals about 700 ms).
# That first push comes 2.0 s after PLAYING (t0 is 0.2 s on): a 3 s start ceiling keeps it in.
r = Rig("audiomixer", [{}, {"props": {"silence-ceiling": 3 * S}}])
r.run({0: [("rt", 0, 300, 0), ("eos",)],
       1: [("at", 1800), ("now", 0, 180), ("rt", 180, 300, 40), ("eos",)]})
eos = r.wait(lambda: r.eos_at is not None)
pace = r.prop(1, "pace")
check(f"backlog first: the pace is the input's 40 ms after it (got {pace / MS:.1f} ms)",
      abs(pace - 40 * MS) <= 15 * MS and abs(r.prop(0, "pace") - pace) <= 2 * MS)
check(f"backlog first: it was waited for, nothing dropped (got {r.spans(3000)[:3]})",
      r.spans(3000) == [(0, 3000, VAL[0] + VAL[1])] and r.prop(1, "stale-buffers") == 0)
rel = [t - p for _k, t, p, _f in r.released(0) if p >= r.at(2500)]
check(f"backlog first: the other input is released at that pace once it is past (median "
      f"{median(rel) / MS if rel else None} ms)",
      len(rel) > 30 and abs(median(rel) - pace) <= SLACK)
check("backlog first: EOS, no error", eos and not r.errors)
r.stop()

print("\n--- audiomixer: (14) inputs held by a paced output still report each second ---")
# A tail that syncs late (audio-output-302m's identity sync=true and its sink's ts-offset) holds
# the mixer: each input's head is due whenever its push returns, so it releases on every pass.
r = Rig("audiomixer", [{}, {}],
        tail="identity sync=true ! fakesink sync=true ts-offset=200000000 async=false")
r.run({0: [("rt", 0, 300, 0), ("eos",)], 1: [("rt", 0, 300, 0), ("eos",)]})
r.wait(lambda: r.eos_at is not None)
with r.lock:
    reps = [[t for t, src, f in r.msgs if src == f"aw{i}" and f["reason"] == "interval"
             and t < r.at(2990)] for i in (0, 1)]
check(f"paced output: both inputs report each second while they release (got "
      f"{[len(x) for x in reps]} reports in the first 3 s)", all(len(x) >= 2 for x in reps))
check(f"paced output: all 3 s mixed, no error (got {r.spans(3000)[:2]})",
      r.spans(3000) == [(0, 3000, VAL[0] + VAL[1])] and not r.errors)
r.stop()

print("\n--- audiomixer: (15) at most one task pass per arrival while data flows ---")
# 10 ms inputs under a 2 ms tick, input 1 5 ms later than input 0: input 1's task runs for its
# arrival, not for a tick, its head due within the 1 ms slack; input 0, held 4 ms behind the
# pace, sleeps to its next buffer's release, which its arrival does not cut short (B-79).
r = Rig("audiomixer", [{"props": {"tick": 2 * MS}}, {"props": {"tick": 2 * MS}}])
r.run({0: [("rt", 0, 400, 0), ("eos",)], 1: [("rt", 0, 400, 5), ("eos",)]})
eos = r.wait(lambda: r.eos_at is not None)
per = []
with r.lock:
    reps = [[(t, f["passes"]) for t, src, f in r.msgs if src == f"aw{i}"
             and f["reason"] == "interval" and t < r.at(3990)] for i in (0, 1)]
for i, rep in enumerate(reps):
    if len(rep) >= 2:
        (ta, pa), (tb, pb) = rep[0], rep[-1]
        arrivals = sum(1 for k in range(400) if ta < r.at(k * 10 + 5 * i) <= tb)
        per.append(round((pb - pa) / max(arrivals, 1), 3))
held = median([t - p for _k, t, p, _f in r.released(0)[100:]])
check(f"one pass per arrival: each input's task ran once a buffer between its reports, a "
      f"report's own wake included, input 0 held {in_ms(held)} ms (got {per} passes per arrival)",
      len(per) == 2 and all(p <= 1.1 for p in per) and held is not None
      and 3 * MS <= held <= 5 * MS + SLACK)
check(f"one pass per arrival: all 4 s mixed, EOS, no error (got {r.spans(4000)[:2]})",
      r.spans(4000) == [(0, 4000, VAL[0] + VAL[1])] and eos and not r.errors)
r.stop()

print("\n--- audiomixer: (16) an absent input's pieces are the mixer's block at least ---")
# Its last buffers were 1 ms long: pieces of the 10 ms block, 100 a second, not 1,000 (B-79).
r = Rig("audiomixer", [{}, {}], record=True)


def _ms_buffers():
    """Input 1: content 0..1 s as 1 ms buffers at real time, then silence."""
    for k in range(1000):
        r.sleep_until(r.at(k))
        b = Gst.Buffer.new_wrapped(array.array("h", [VAL[1]] * 2 * (RATE // 1000)).tobytes())
        b.pts, b.dts, b.duration = r.at(k), NONE, MS
        r.srcs[1].emit("push-buffer", b)


r.run({0: [("rt", 0, 300, 0)], 1: [("call", _ms_buffers)]})
r.wait(lambda: (r.reach() or 0) >= 3000)
absent = [t for t, s in r.states(1) if s == "absent"]
gaps = r.released(1, "gap")
later = [g for g in gaps if absent and g[1] > absent[0] + 100 * MS]
span_s = (later[-1][1] - later[0][1]) / S if len(later) > 1 else 0
check(f"1 ms buffers: absent, then gapped from its last content (after the 5 ms fade-out of its "
      f"last five buffers) in pieces of the 10 ms block, about 100 a second (got "
      f"{sorted({g[3] // MS for g in later})} ms, {len(later)} in {span_s:.2f} s)",
      bool(absent) and bool(gaps) and gaps[0][2] == r.at(1005) and gaps[0][3] == 5 * MS
      and (r.buf_at(1, 1000) or (0,))[0] == FADE and len(later) >= 100
      and all(g[3] == 10 * MS for g in later) and len(later) <= 110 * span_s + 2
      and all(b[2] == a[2] + a[3] for a, b in zip(gaps, gaps[1:])))
check(f"1 ms buffers: mixed to 1 s, then input 0 alone (got {r.levels(3000)})",
      r.levels(3000) == [(0, 1000, VAL[0] + VAL[1]), (1000, 3000, VAL[0])])
check("1 ms buffers: no error", not r.errors)
r.stop()

# B-82: input 1 300 ms late for 2 s, then on time (its backlog at once). Its 300 ms holds the pace
# 2 to 3 buckets of fall-after / 2 after its last count, then falls in one skip; the FIFOs release
# what became due at once, nothing lost or repeated, and one input's message says by how much.
FA = {"props": {"fall-after": 3 * S}}
N17 = 850
for kind in KINDS:
    mux = kind == "mpegtsmux"
    print(f"\n--- {kind}: (17) the pace falls by itself (fall-after 3 s) ---")
    r = Rig(kind, [FA, FA])
    r.run({0: [("rt", 0, N17, 0), ("eos",)],
           1: [("rt", 0, 200, 300), ("rt", 200, N17, 0), ("eos",)]})
    eos = r.wait(lambda: r.eos_at is not None)
    steady = r.at(2290)   # input 1's last late buffer; its backlog, then on time
    with r.lock:
        fell = [(t, f) for t, _src, f in r.msgs if f["reason"] == "pace-fell"]
    at = fell[0][0] if fell else None
    with r.lock:
        before = [f["pace"] for t, src, f in r.msgs if src == "aw0" and f["reason"] == "interval"
                  and r.at(1600) <= t < (at or 0) - 200 * MS]
    check(f"{kind}: the pace holds input 1's 300 ms while its window holds it ({len(before)} "
          f"reports from 1.6 s, {in_ms(min(before, default=None))} to "
          f"{in_ms(max(before, default=None))} ms)",
          len(before) >= 3 and all(abs(p - 300 * MS) <= SLACK for p in before))
    got = [(in_ms(t - steady), in_ms(f["fell"])) for t, f in fell]
    check(f"{kind}: one fall, of about 300 ms, 3 to 5 s after input 1 went steady (half a second "
          f"to count, two to three buckets of 1.5 s; got {got})",
          len(fell) == 1 and 250 * MS <= fell[0][1]["fell"] <= 310 * MS
          and fell[0][1]["fall-after"] == 3 * S and 3 * S <= at - steady <= 5 * S + SLACK)
    check(f"{kind}: the pace after it at most 20 ms (got {in_ms(r.prop(0, 'pace'))} ms)",
          r.prop(0, "pace") <= 20 * MS and abs(r.prop(1, "pace") - r.prop(0, "pace")) <= 2 * MS)
    if mux:
        check(f"{kind}: every buffer of both inputs one PES at its PTS, intact, across the fall",
              r.pes_ok(0, range(N17)) and r.pes_ok(1, range(N17)))
    else:
        check(f"{kind}: the mix continuous, both inputs throughout, nothing lost or repeated, "
              f"no fade at the fall (B-83 F1; got {r.spans(N17 * 10)[:3]}, fades "
              f"{[r.prop(i, 'fades') for i in (0, 1)]}: the EOS's)",
              r.spans(N17 * 10) == [(0, N17 * 10, VAL[0] + VAL[1])]
              and [r.prop(i, "fades") for i in (0, 1)] == [1, 1])
        c = (at - r.t0) // MS - 30 if at else 0
        t_out = out_at(r, c)
        check(f"{kind}: what the fall made due left at once: content {c} ms out "
              f"{in_ms(t_out - at) if t_out else None} ms after the fall",
              t_out is not None and t_out - at <= 30 * MS + SLACK)
    check(f"{kind}: EOS, no error", eos and not r.errors)
    r.stop()

# B-272: with the default fall-after (180 s). Input 1 300 ms late for 12 s, then on time for good:
# its level fell, so the pace falls 60 s later (the slot it began in, and half a second to count).
# Input 1 300 ms late for 5 s, then never again: the pace falls 60 s after its absence.
print("\n--- (17c) audiomixer: an input's step down, (17d) mpegtsmux: an input gone for good ---")
N17C, N17D = 7900, 6800
rc, rd = Rig("audiomixer", [{}, {}]), Rig("mpegtsmux", [{}, {}])
_runs = [threading.Thread(target=rc.run, args=({
             0: [("rt", 0, N17C, 0), ("eos",)],
             1: [("rt", 0, 1200, 300), ("rt", 1200, N17C, 0), ("eos",)]},)),
         threading.Thread(target=rd.run, args=({
             0: [("rt", 0, N17D, 0)], 1: [("rt", 0, 500, 300)]},))]
for _t in _runs:
    _t.start()
for _t in _runs:
    _t.join()
eos = rc.wait(lambda: rc.eos_at is not None)
gone = next((t for t, s in rd.states(1) if s == "absent"), None)
for r, what, since, wait_s, slot_s in ((rc, "step down", rc.at(12290), 60, 4),
                                       (rd, "gone", gone, 60, 0)):
    with r.lock:
        fell = [(t, f) for t, _src, f in r.msgs if f["reason"] == "pace-fell"]
        before = [f["pace"] for t, src, f in r.msgs if src == "aw0" and f["reason"] == "interval"
                  and r.at(1600) <= t < (fell[0][0] if fell else r.now()) - 200 * MS]
    check(f"{what}: the pace holds input 1's 300 ms until it falls ({len(before)} reports, "
          f"{in_ms(min(before, default=None))} to {in_ms(max(before, default=None))} ms)",
          len(before) >= 3 and all(abs(p - 300 * MS) <= SLACK for p in before))
    got = [(in_ms(t - since), in_ms(f["fell"]), f["fall-after"] // S) for t, f in fell]
    check(f"{what}: one fall, of about 300 ms, {wait_s} to {wait_s + slot_s} s after input 1 "
          f"needed no more (ms after, ms, its fall-after in s: {got})",
          len(got) == 1 and 250 <= got[0][1] <= 310 and got[0][2] == wait_s
          and wait_s * 1000 - 100 <= got[0][0] <= (wait_s + slot_s + 1) * 1000)
    check(f"{what}: the pace after it at most 20 ms (got {in_ms(r.prop(0, 'pace'))} ms)",
          r.prop(0, "pace") <= 20 * MS)
    check(f"{what}: nothing stale", [r.prop(i, "stale-buffers") for i in (0, 1)] == [0, 0])
check(f"step down: the mix continuous, both inputs throughout (got {rc.spans(N17C * 10)[:3]})",
      rc.spans(N17C * 10) == [(0, N17C * 10, VAL[0] + VAL[1])])
rd.wait(lambda: (rd.reach() or 0) >= (N17D - 5) * 10)
_pes = rd.pes().get(PID0, [])
check(f"gone: input 0's {len(_pes)} PES in order at their PTS, intact, across the fall; input 1's",
      len(_pes) >= N17D - 5 and rd.pes_ok(1, range(500))
      and _pes == [(pts90(rd.at(k * 10)), payload(0, k)) for k in range(len(_pes))])
check("step down, gone: EOS, no error", eos and not rc.errors and not rd.errors)
rc.stop()
rd.stop()

print("\n--- audiomixer: (18) a fall wakes an input held behind the pace at its next arrival ---")
# 400 ms buffers: input 0 5 ms late, held 200 ms behind input 1's 205 ms, so its task sleeps to
# its next buffer's release (B-79). Input 1 leaves while it sleeps: the pace falls to 5 ms at once
# (B-82), and the next arrival is released as it comes, not at the release the task armed.
BIG = 400
r = Rig("audiomixer", [{}, {}])


def _big(i, k0, k1, lag_ms, rise_ms=0):
    def go():
        for k in range(k0, k1):
            # Built before the wait: building 400 ms of samples took 1.4-2.4 ms on the dev Pi.
            frames = RATE * BIG // 1000
            b = Gst.Buffer.new_wrapped(array.array("h", [VAL[i]] * 2 * frames).tobytes())
            b.pts, b.dts, b.duration = r.at(k * BIG), NONE, BIG * MS
            r.sleep_until(r.at(k * BIG + lag_ms + k * rise_ms))
            r.srcs[i].emit("push-buffer", b)
    return go


r.run({0: [("call", _big(0, 0, 9, 5)), ("eos",)],
       1: [("call", _big(1, 0, 5, 205, 1)), ("at", 4 * BIG + 300), ("call", lambda: r.remove(1))]})
eos = r.wait(lambda: r.eos_at is not None)
rel = {p: t for _k, t, p, _f in r.released(0)}
# Input 1's lateness counts at its third arrival (1.0 s): from content 1.2 s on input 0 is held.
# It rises 1 ms a buffer: a stretch over which it fell, push jitter alone, would not count (B-57).
held = [rel[r.at(k * BIG)] - r.at(k * BIG) for k in (3, 4) if r.at(k * BIG) in rel]
check(f"armed fall: input 0 held to input 1's 205-209 ms before it leaves "
      f"(got {[in_ms(h) for h in held]})",
      len(held) == 2 and all(abs(h - 205 * MS) <= SLACK for h in held))
nxt = rel.get(r.at(5 * BIG))
check(f"armed fall: after the leave its next buffer leaves on arrival (5 ms late, got "
      f"{in_ms(nxt - r.at(5 * BIG)) if nxt else None} ms), not at the 205 ms release armed",
      nxt is not None and nxt - r.at(5 * BIG) <= 5 * MS + SLACK)
check(f"armed fall: the pace 5 ms, both mixed to 2 s, then input 0 alone (got "
      f"{in_ms(r.prop(0, 'pace'))} ms, {r.spans()})",
      r.prop(0, "pace") <= 10 * MS
      and r.spans(9 * BIG) == [(0, 2000, VAL[0] + VAL[1]), (2000, 9 * BIG, VAL[0])])
check("armed fall: EOS, no error", eos and not r.errors)
r.stop()


# B-83: toward an audio aggregator under PCM caps every edge fades: the last 5 ms played back
# reversed under a half-Hann window at a dropout, a hole or an EOS, the window's complement over
# the first 5 ms back. Input 0 is silent (0) but present, so the mix is input 1's edge alone.
V = 10000
FV = (0, V)
DISCONT, GAPF = int(Gst.BufferFlags.DISCONT), int(Gst.BufferFlags.GAP)


def fade_out_of(v, n=FADE_FRAMES, code="h"):
    return [scaled(v, win(k, n), code) for k in range(n)]


def fade_in_of(v, n=FADE_FRAMES, code="h"):
    return [scaled(v, 1.0 - win(k, n), code) for k in range(n)]


def first_back(r, i, after_ms):
    """Input i's first buffer out after content `after_ms` that is not its fade-out:
    (content ms, duration, flags, samples)."""
    with r.lock:
        return next((((p - r.t0) / MS, d, f, v) for p, d, f, v in r.data[i]
                     if p > r.at(after_ms)), None)


def ramp_in_mix(r, ms, want, slop=2):
    """The offset (frames, within +-slop) at which the mix's first channel from content `ms`
    is `want` to the sample; None: nowhere."""
    got = r.frames_at(ms - slop / 48, len(want) + 2 * slop)
    if got is None:
        return None
    return next((o - slop for o in range(2 * slop + 1) if got[o:o + len(want)] == want), None)


print("\n--- audiomixer: (F1) an absence fades out ---")
r = Rig("audiomixer", [{}, {}], vals=FV, record=True)
r.run({0: [("rt", 0, 250, 0)], 1: [("rt", 0, 100, 0)]})
r.wait(lambda: (r.reach() or 0) >= 2000)
fade, want = r.buf_at(1, 1000), fade_out_of(V)
check(f"F1 absence: at the horizon 240 frames of V x w(k) on both channels, no GAP, no DISCONT "
      f"(got {fade and (fade[0], fade[1], list(fade[2][0:8:2]))})",
      fade is not None and fade[0] == FADE and not fade[1] & (GAPF | DISCONT)
      and list(fade[2][0::2]) == want and list(fade[2][1::2]) == want)
check(f"F1 absence: the mix follows the window from V to 0 to the sample, then 0 (first "
      f"{(r.frames_at(1000, 240) or [])[:4]})",
      r.frames_at(1000, 240) == want and r.frames_at(1005, 480) == [0] * 480)
check(f"F1 absence: one fade, absent once, no error (fades {r.prop(1, 'fades')})",
      r.prop(1, "fades") == 1 and r.prop(1, "absences") == 1 and not r.errors)
r.stop()

print("\n--- audiomixer: (F2) a rejoin fades in from the horizon ---")
r = Rig("audiomixer", [{}, {}], vals=FV, record=True)
r.run({0: [("rt", 0, 300, 0), ("eos",)],
       1: [("rt", 0, 100, 0), ("at", 2000), ("now", 100, 200), ("rt", 200, 300, 0), ("eos",)]})
eos = r.wait(lambda: r.eos_at is not None)
back = first_back(r, 1, 1000)
h = back and back[0]
check(f"F2 rejoin: its first buffer back carries DISCONT, its first 240 frames ramp 0 -> V on both "
      f"channels, then V (back at {h} ms, {back and list(back[3][0:8:2])})",
      back is not None and back[2] & DISCONT and list(back[3][0::2][:240]) == fade_in_of(V)
      and list(back[3][1::2][:240]) == fade_in_of(V) and set(back[3][480:]) == {V})
check("F2 rejoin: the mix ramps from the horizon to the sample, then V",
      h is not None and r.frames_at(h, 240) == fade_in_of(V) and r.frames_at(h + 5, 240) == [V] * 240)
check(f"F2 rejoin: fades out at the absence, in at the return, out at the EOS; absent once; EOS, "
      f"no error (fades {r.prop(1, 'fades')})",
      r.prop(1, "fades") == 3 and r.prop(1, "absences") == 1 and eos and not r.errors)
r.stop()

print("\n--- audiomixer: (F3) a hole the input reports: both edges fade ---")
r = Rig("audiomixer", [{}, {"props": {"silence-floor": 2 * S}}], vals=FV, record=True)
r.run({0: [("rt", 0, 300, 300), ("eos",)],
       1: [("rt", 0, 100, 0), ("at", 1500),
           ("call", lambda: r.srcs[1].send_event(Gst.Event.new_gap(r.at(1000), 500 * MS))),
           ("rt", 150, 300, 0), ("eos",)]})
eos = r.wait(lambda: r.eos_at is not None)
back = first_back(r, 1, 1000)
check(f"F3 GAP: the mix fades out at its start, is 0 over it, fades in at its end, to the sample "
      f"(back at {back and back[0]} ms, DISCONT {back and bool(back[2] & DISCONT)})",
      r.frames_at(1000, 240) == fade_out_of(V) and r.frames_at(1005, 4700) == [0] * 4700
      and back is not None and back[0] == 1500 and back[2] & DISCONT
      and r.frames_at(1500, 240) == fade_in_of(V) and r.frames_at(1505, 240) == [V] * 240)
check(f"F3 GAP: fades out, in, and out at the EOS; never absent; EOS, no error "
      f"(fades {r.prop(1, 'fades')})",
      r.prop(1, "fades") == 3 and r.prop(1, "absences") == 0 and eos and not r.errors)
r.stop()

print("\n--- audiomixer: (F4) a joiner's entry fades in from the horizon ---")
r = Rig("audiomixer", [{}], vals=FV, record=True)
r.run({0: [("rt", 0, 300, 0), ("eos",)],
       1: [("at", 950), ("call", lambda: r.add({}, live=True)), ("rt", 100, 300, 300), ("eos",)]})
eos = r.wait(lambda: r.eos_at is not None)
h, first, nxt = None, None, None
with r.lock:
    for rec in r.rel[1]:
        if rec[0] == "gap" and first is None:
            h = rec[2] + rec[3]          # where the joiner's gaps reached
        elif rec[0] == "buf" and first is None:
            first = rec[2]
    kept = [(p, f, v) for p, d, f, v in r.data[1] if first is not None and p >= first]
skip = (h - first) * RATE // S if h is not None and first is not None else None
ch0 = [x for _p, _f, v in kept[:2] for x in v[0::2]]
check(f"F4 joiner: its first buffer out carries DISCONT; what lies before the horizon is left "
      f"alone, from there it ramps 0 -> V over 240 frames, then V (skip {skip} frames)",
      skip is not None and 0 <= skip < BLOCK and kept and kept[0][1] & DISCONT
      and ch0[:skip] == [V] * skip and ch0[skip:skip + 240] == fade_in_of(V)
      and ch0[skip + 240:skip + 250] == [V] * 10)
off = ramp_in_mix(r, (h - r.t0) / MS, fade_in_of(V)) if h else None
check(f"F4 joiner: the mix ramps from where its gaps reached (offset {off} frames)", off is not None)
check(f"F4 joiner: fades in, then out at the EOS; EOS, no error (fades {r.prop(1, 'fades')})",
      r.prop(1, "fades") == 2 and eos and not r.errors)
r.stop()

print("\n--- audiomixer: (F5) an EOS forwarded: the fade-out goes before it ---")
r = Rig("audiomixer", [{}, {}], vals=FV, record=True)
r.run({0: [("rt", 0, 200, 0), ("eos",)], 1: [("rt", 0, 100, 0), ("eos",)]})
eos = r.wait(lambda: r.eos_at is not None)
with r.lock:
    last = [(rec[0], rec[2] if rec[0] == "buf" else None) for rec in r.rel[1]
            if rec[0] in ("buf", "eos")][-2:]
check(f"F5 EOS: input 1's last buffer is the fade-out at its end, then EOS (got {last})",
      last == [("buf", r.at(1000)), ("eos", None)] and (r.buf_at(1, 1000) or (0,))[0] == FADE)
check(f"F5 EOS: the mix fades it out to the sample, then 0; the stream ends once both ended",
      r.frames_at(1000, 240) == fade_out_of(V) and r.frames_at(1005, 480) == [0] * 480 and eos
      and r.prop(1, "fades") == 1 and r.prop(1, "absences") == 0 and not r.errors)
r.stop()

print("\n--- audiomixer: (F7) a 50 ms hole in the data, no GAP: placed by PTS, both edges fade ---")
r = Rig("audiomixer", [{}, {}], vals=FV, record=True)
r.run({0: [("rt", 0, 300, 0), ("eos",)], 1: [("rt", 0, 100, 0), ("rt", 105, 300, 0), ("eos",)]})
eos = r.wait(lambda: r.eos_at is not None)
back = first_back(r, 1, 1000)
check(f"F7 hole: the fade-out at the horizon, the data after the hole DISCONT at its own PTS, no GAP "
      f"(back at {back and back[0]} ms, gaps {len(r.released(1, 'gap'))})",
      (r.buf_at(1, 1000) or (0,))[0] == FADE and back is not None and back[0] == 1050
      and back[2] & DISCONT and not r.released(1, "gap"))
check(f"F7 hole: the mix fades out, 0 over the hole, fades in at 1050 ms, to the sample (got "
      f"{r.levels(3000)})",
      r.frames_at(1000, 240) == fade_out_of(V) and r.frames_at(1005, 45 * 48) == [0] * 45 * 48
      and r.frames_at(1050, 240) == fade_in_of(V)
      and r.levels(3000) == [(0, 1000, V), (1000, 1050, 0), (1050, 3000, V)])
check(f"F7 hole: never absent, fades out, in, and out at the EOS; EOS, no error "
      f"(fades {r.prop(1, 'fades')})",
      r.prop(1, "absences") == 0 and r.prop(1, "fades") == 3 and eos and not r.errors)
r.stop()

print("\n--- audiomixer: (F8) the formats and channel counts the mixer takes ---")
for fmt, ch, v in (("S16LE", 1, 10000), ("S16LE", 8, -12345), ("S32LE", 2, 1_500_000_000),
                   ("F32LE", 1, 0.5), ("F32LE", 2, -0.375), ("F64LE", 2, 0.25)):
    caps = (f"audio/x-raw,format={fmt},rate=48000,channels={ch},layout=interleaved"
            + (",channel-mask=(bitmask)0x0" if ch > 2 else ""))
    r = Rig("audiomixer", [{"caps": caps}, {"caps": caps}], channels=ch, fmt=fmt, vals=(0, v),
            record=True)
    r.run({0: [("rt", 0, 200, 0)], 1: [("rt", 0, 100, 0)]})
    r.wait(lambda: (r.reach() or 0) >= 1500)
    code, fade = SAMPLE[fmt], r.buf_at(1, 1000)
    want = fade_out_of(v, code=code)
    check(f"F8 {fmt} x {ch}: the fade-out V x w(k) on every channel, to the sample, and in the mix "
          f"(first {fade and list(fade[2][0:4 * ch:ch])})",
          fade is not None and fade[0] == FADE and len(fade[2]) == ch * 240
          and all(list(fade[2][c::ch]) == want for c in range(ch))
          and r.frames_at(1000, 240) == want and r.prop(1, "fades") == 1 and not r.errors)
    r.stop()

print("\n--- audiomixer: (F9) back in 2 ms buffers: the fade-in spans them ---")
r = Rig("audiomixer", [{}, {}], vals=FV, record=True)


def _short_back():
    """Input 1 back on time at 2.5 s in ten 2 ms buffers, then in 10 ms ones."""
    for j in range(10):
        r.sleep_until(r.at(2500 + 2 * j))
        r.push(1, 0, pts=r.at(2500 + 2 * j), frames=96)


r.run({0: [("rt", 0, 400, 300), ("eos",)],
       1: [("rt", 0, 100, 0), ("at", 2500), ("call", _short_back), ("rt", 252, 400, 0), ("eos",)]})
eos = r.wait(lambda: r.eos_at is not None)
with r.lock:
    back = [v for p, d, f, v in r.data[1] if r.at(2500) <= p < r.at(2520)]
ch0 = [x for v in back for x in v[0::2]]
check(f"F9 short buffers: the ramp continues across three 2 ms buffers to the sample, then V "
      f"({len(back)} buffers)",
      len(back) == 10 and ch0[:240] == fade_in_of(V) and ch0[240:] == [V] * (960 - 240)
      and r.frames_at(2500, 240) == fade_in_of(V))
check(f"F9 short buffers: fades out, in, and out at the EOS; EOS, no error "
      f"(fades {r.prop(1, 'fades')})", r.prop(1, "fades") == 3 and eos and not r.errors)
r.stop()

print("\n--- audiomixer: (F11) a discard with no silence before what follows: no fade ---")
# Input 1 repeats its last 50 ms (stale, discarded) and goes on: the DISCONT buffer after the discard
# follows sound, not an edge, so nothing fades (a dip from full scale would be a click of its own).
r = Rig("audiomixer", [{}, {}], vals=FV, record=True)
r.run({0: [("rt", 0, 300, 0), ("eos",)],
       1: [("rt", 0, 100, 0), ("now", 95, 100), ("rt", 100, 300, 0), ("eos",)]})
eos = r.wait(lambda: r.eos_at is not None)
back = first_back(r, 1, 990)
check(f"F11 no edge: 5 buffers stale, the next one DISCONT and unfaded, the mix V throughout "
      f"(stale {r.prop(1, 'stale-buffers')}, back at {back and back[0]} ms, {r.spans(3000)[:3]})",
      r.prop(1, "stale-buffers") == 5 and back is not None and back[0] == 1000
      and back[2] & DISCONT and set(back[3]) == {V} and r.spans(3000) == [(0, 3000, V)]
      and r.prop(1, "fades") == 1 and eos and not r.errors)
r.stop()

print("\n--- audiomixer: (F10) a stream younger than 1 ms fades nothing out ---")
r = Rig("audiomixer", [{}, {"props": {"silence-ceiling": 300 * MS}}], vals=FV, record=True)
r.run({0: [("rt", 0, 200, 0)], 1: [("call", lambda: r.push(1, 0, frames=24))]})
r.wait(lambda: (r.reach() or 0) >= 1500)
gaps = r.released(1, "gap")
with r.lock:
    bufs = [(p, d) for p, d, f, v in r.data[1]]
check(f"F10 young tail: no fade-out, its gaps from the end of its 0.5 ms as before (buffers {bufs}, "
      f"first gap {gaps[:1]})",
      bufs == [(r.at(0), MS // 2)] and bool(gaps) and gaps[0][2] == r.at(0) + MS // 2
      and r.prop(1, "fades") == 0 and not r.errors)
r.stop()

print("\n--- (9) a buffer list leaves as one list; its stale members go ---")
pipe = Gst.parse_launch(f"appsrc name=src is-live=true format=time caps=\"{CAPS['audiomixer']}\""
                        " ! mralignwatch name=aw ! fakesink sync=false async=false")
clock = Gst.SystemClock.obtain()
clock.set_property("clock-type", Gst.ClockType.MONOTONIC)
pipe.use_clock(clock)
pipe.set_start_time(NONE)
pipe.set_base_time(0)
seen = []


def _on_list(_pad, info):
    if info.type & Gst.PadProbeType.BUFFER_LIST:
        lst = info.get_buffer_list()
        seen.append([(lst.get(j).pts, int(lst.get(j).get_flags())) for j in range(lst.length())])
    else:
        b = info.get_buffer()
        seen.append((b.pts, int(b.get_flags())))
    return Gst.PadProbeReturn.OK


aw, src = pipe.get_by_name("aw"), pipe.get_by_name("src")
aw.get_static_pad("src").add_probe(Gst.PadProbeType.BUFFER | Gst.PadProbeType.BUFFER_LIST,
                                   _on_list)
pipe.set_state(Gst.State.PLAYING)
pipe.get_state(5 * S)
t0 = clock.get_time() // (10 * MS) * (10 * MS)


def _buf(ms):
    b = Gst.Buffer.new_wrapped(bytes(1920))
    b.pts, b.duration = t0 + ms * MS, 10 * MS
    return b


def _list(*ms):
    lst = Gst.BufferList.new()
    for m in ms:
        lst.insert(-1, _buf(m))
    return lst


def _wait_seen(n):
    deadline = time.monotonic() + 3
    while len(seen) < n and time.monotonic() < deadline:
        time.sleep(0.02)


src.emit("push-buffer-list", _list(0, 10, 20))
src.emit("push-buffer", _buf(100))
_wait_seen(2)   # released at its time: the horizon is now 110 ms
src.emit("push-buffer-list", _list(80, 90, 110))
_wait_seen(3)
check(f"lists: the first list leaves as one list of its 3 buffers (got {seen[:1]})",
      len(seen) >= 1 and [p for p, _f in seen[0]] == [t0, t0 + 10 * MS, t0 + 20 * MS])
check(f"lists: of a list behind the horizon only what is not stale goes, with DISCONT "
      f"(got {seen[2:3]}, stale {aw.get_property('stale-buffers')})",
      len(seen) == 3 and isinstance(seen[2], list) and [p for p, _f in seen[2]] == [t0 + 110 * MS]
      and seen[2][0][1] & int(Gst.BufferFlags.DISCONT) and aw.get_property("stale-buffers") == 2)
pipe.set_state(Gst.State.NULL)

print("\n--- mpegtsmux: (8) sparse: a late cue is forwarded at its own PTS ---")
cues = {50: b"\x06\x0e\x2b\x34cue-a", 150: b"\x06\x0e\x2b\x34cue-b", 250: b"\x06\x0e\x2b\x34cue-c"}


def _first_cue():
    """The cue source sends its caps with its first cue, long after the gaps began."""
    r.srcs[1].set_property("caps", Gst.Caps.from_string(KLV))
    r.push(1, 50, data=cues[50])


# Upstream's caps are fixed before any cue (a capsfilter here, tsdemux's pad in a mux route).
with StderrTap() as tap:
    r = Rig("mpegtsmux", [{}, {"caps": None, "chain": f"capsfilter caps={KLV}",
                               "props": {"sparse": True}}])
    r.run({0: [("rt", 0, 300, 0), ("eos",)],
           1: [("at", 500), ("call", _first_cue),
               ("at", 2300), ("call", lambda: r.push(1, 150, data=cues[150])),
               ("at", 2600), ("call", lambda: r.push(1, 250, data=cues[250])), ("eos",)]})
    eos = r.wait(lambda: r.eos_at is not None)
check(f"sparse: the gaps before the first cue went out under upstream's fixed caps, and the "
      f"cue's equal caps were not sent again (sticky {r.sticky(1)})", r.caps_then_segment(1))
check("sparse: no sticky event misordering on stderr", MISORDER not in tap.text)
with r.lock:
    late = [f for _t, src, f in r.msgs if src == "aw1" and f["reason"] == "late-cue"]
check(f"sparse: one late-cue message, the cue 800 ms late (got "
      f"{[round(f['cue-lateness'] / MS) for f in late]})",
      len(late) == 1 and abs(late[0]["cue-lateness"] - 800 * MS) <= SLACK
      and late[0]["cue-start"] == r.at(1500))
target, pace = r.prop(1, "pace-target"), r.prop(1, "pace")
check(f"sparse: the pace's target is raised by it (got {target / MS:.0f} ms), the pace slewing to "
      f"it ({pace / MS:.0f} ms, B-80)", target >= 800 * MS - SLACK and 0 < pace <= target
      and abs(r.prop(0, "pace") - pace) <= 2 * MS)
klv = r.pes().get(PID0 + 1, [])
check(f"sparse: every cue written at its own PTS, intact, the late one included (got "
      f"{[(t, d) for t, d in klv]})",
      klv == [(pts90(r.at(k * 10)), cues[k]) for k in (50, 150, 250)])
check("sparse: the other input's buffers all written", r.pes_ok(0, range(300)))
check(f"sparse: never absent, gaps between cues (gaps {r.prop(1, 'gaps')})",
      r.prop(1, "absences") == 0 and r.prop(1, "gaps") > 20)
check("sparse: EOS, no error", eos and not r.errors)
r.stop()

print("\n--- mpegtsmux: (8b) sparse, its caps known only with its first cue ---")
# Nothing tells the gaps' caps before the first cue: they go out caps-less (mpegtsmux takes
# that, and creates the stream at the cue), never under caps made up from what the mux takes.
with StderrTap(expected=MISORDER) as tap:
    r = Rig("mpegtsmux", [{}, {"caps": None, "props": {"sparse": True}}])
    r.run({0: [("rt", 0, 300, 0), ("eos",)],
           1: [("at", 500), ("call", _first_cue),
               ("at", 2300), ("call", lambda: r.push(1, 150, data=cues[150])), ("eos",)]})
    eos = r.wait(lambda: r.eos_at is not None)
print(f"NOTE caps with the first cue: GStreamer warns of segment-before-caps on this path, as "
      f"expected ({tap.text.count(MISORDER)} warnings captured)")
st = r.sticky(1)
check(f"caps with the first cue: the gaps went out caps-less, the cue's caps came after their "
      f"segment (sticky {st})", st.count("caps") == 1 and "segment" in st
      and st.index("segment") < st.index("caps"))
klv = r.pes().get(PID0 + 1, [])
check(f"caps with the first cue: both cues written at their own PTS, intact (got {klv})",
      klv == [(pts90(r.at(k * 10)), cues[k]) for k in (50, 150)])
check("caps with the first cue: the other input's buffers all written, EOS, no error",
      r.pes_ok(0, range(300)) and eos and not r.errors)
r.stop()

# B-204 (MR-034, FRA-Master01 2 Nov): no pace past its 4 s ceiling; what came after the aligner held
# upstream sets no pace; a held input behind its pace is silent, so it is gapped and the aggregator
# never waits on it. B-205 (the owner's rule): an input steadily past the ceiling, late or ahead, is
# re-anchored: its running time moves by its anchor, it plays late, one `reanchored` message; the
# stale catch-up is the one drop.
CEILING = 4 * S
print("\n--- mpegtsmux: (B1) one input 157 s behind, one current: both go out, the late one re-anchored ---")
# The 'VV' muxer: its N-1 legs read about +157 s, 'SCC -> MUL' -51 ms. The pace took the legs'
# 157 s and held the current input past its queue: 0 kbps for three hours. Up to c27 the leg was
# left out for good; now it plays 157 s late.
r = Rig("mpegtsmux", [{}, {}])
poll = Poller(r, 0)


def _behind(i, n, late):
    def go():
        for k in range(n):
            r.sleep_until(r.at(k * 10))
            r.push(i, k, pts=r.at(k * 10) - late)
    return go


def _moves(r, i):
    """[(anchor, anchor-was)] of input i's `reanchored` messages."""
    with r.lock:
        return [(f["anchor"], f["anchor-was"]) for _t, src, f in r.msgs
                if src == f"aw{i}" and f["reason"] == "reanchored"]


def _placed(r, i, ks, raw, anchor):
    """Of input i's buffers ks (content at raw(k) ns), those written at their own PTS and those
    written moved by `anchor`, by payload."""
    got = {d: t for t, d in r.pes().get(PID0 + i, [])}
    own = [k for k in ks if got.get(payload(i, k)) == pts90(raw(k))]
    moved = [k for k in ks if got.get(payload(i, k)) == pts90(raw(k) + anchor)]
    return own, moved


r.run({0: [("rt", 0, 400, 0), ("eos",)], 1: [("call", _behind(1, 400, 157 * S)), ("eos",)]})
eos = r.wait(lambda: r.eos_at is not None)
paces = [p for _t, p in poll.stop()]
moves = _moves(r, 1)
a = moves[0][0] if moves else 0
own, moved = _placed(r, 1, range(400), lambda k: r.at(k * 10) - 157 * S, a)
check("157 s behind: the current input's buffers all written at their PTS", r.pes_ok(0, range(400)))
check(f"157 s behind: the pace never past the ceiling (at most {max(paces, default=0) / MS:.0f} ms, "
      f"{r.prop(0, 'pace') / MS:.0f} ms at the end); one `reanchored` message, by its 157 s "
      f"({[in_ms(m) for m, _w in moves]} ms), its property the same; never absent",
      max(paces, default=0) <= CEILING and r.prop(0, "pace") <= 200 * MS and len(moves) == 1
      and moves[0][1] == 0 and 0 <= a - 157 * S <= SLACK and r.prop(1, "anchor") == a
      and r.prop(1, "absences") == 0)
check(f"157 s behind: all 400 of its buffers written, moved by its anchor ({len(moved)}; {len(own)} "
      f"at their own PTS: with nothing out yet, none went out 157 s back while it was told apart); "
      f"none discarded (stale {r.prop(1, 'stale-buffers')}), no queue full, EOS, no error",
      moved == list(range(400)) and not own and r.prop(1, "stale-buffers") == 0
      and r.prop(0, "full-count") == 0 and r.prop(1, "full-count") == 0 and eos and not r.errors)
r.stop()


def _out_lateness(rows, a_ms, b_ms, t0):
    """(median, max) of when each output of content a..b ms left, after its PTS (ns)."""
    late = sorted(t - pts for t, pts in rows if t0 + a_ms * MS <= pts < t0 + b_ms * MS)
    return (late[len(late) // 2], late[-1]) if late else (None, None)


print("\n--- mpegtsmux: (B1b) one input 2 h ahead (a stamp off the clock): re-anchored, it plays ---")
# The gate's muxers held their video 4.37 h ahead (MR-033): a stamp one wrap on. Up to c27 an input 1 h
# or more ahead was left out; now it moves back by its 2 h, less what it queued meanwhile, kept.
r = Rig("mpegtsmux", [{}, {}])


def _ahead(i, n, by):
    def go():
        for k in range(n):
            r.sleep_until(r.at(k * 10))
            r.push(i, k, pts=r.at(k * 10) + by)
    return go


r.run({0: [("rt", 0, 300, 0), ("eos",)], 1: [("call", _ahead(1, 300, 2 * 3600 * S)), ("eos",)]})
eos = r.wait(lambda: r.eos_at is not None)
moves = _moves(r, 1)
a = moves[0][0] if moves else 0
own, moved = _placed(r, 1, range(300), lambda k: r.at(k * 10) + 2 * 3600 * S, a)
check(f"2 h ahead: one `reanchored` message, back by its 2 h less what it queued while told apart "
      f"(by {in_ms(a)} ms, at most 3 s less)",
      len(moves) == 1 and -2 * 3600 * S <= a <= -2 * 3600 * S + 3 * S and r.prop(1, "anchor") == a)
check(f"2 h ahead: the other input's buffers all written; all 300 of its own, moved back by its "
      f"anchor ({len(moved)}); none discarded ({r.prop(1, 'stale-buffers')}), its queue never full; "
      f"EOS, no error",
      r.pes_ok(0, range(300)) and moved == list(range(300)) and r.prop(1, "stale-buffers") == 0
      and r.prop(1, "full-count") == 0 and eos and not r.errors)
r.stop()

print("\n--- audiomixer: (B1c) one input 157 s behind from the start: the mix starts on time ---")
# Nothing out yet, its first data would start the mixer 157 s back and burst the 157 s after: it
# waits for its group to re-anchor it instead, then plays in the mix with the other.
r = Rig("audiomixer", [{}, {}])
r.run({0: [("rt", 0, 300, 0), ("eos",)], 1: [("call", _behind(1, 300, 157 * S)), ("eos",)]})
eos = r.wait(lambda: r.eos_at is not None)
moves = _moves(r, 1)
with r.lock:
    first = min((p for _t, p, nf, _d, _c in r.out if nf), default=None)
lv = r.levels(3000)
check(f"157 s behind into a mixer: one `reanchored` message ({[in_ms(m) for m, _w in moves]} ms); "
      f"the mix starts at content 0, not 157 s back ({in_ms(first - r.t0) if first else None} ms), "
      f"both inputs mixed all along ({lv}); none discarded, never absent; EOS, no error",
      len(moves) == 1 and 0 <= moves[0][0] - 157 * S <= SLACK and first is not None
      and abs(first - r.t0) <= 10 * MS and len(lv) == 1 and lv[0][2] == VAL[0] + VAL[1]
      and lv[0][1] - lv[0][0] >= 2980 and r.prop(1, "stale-buffers") == 0
      and r.prop(1, "absences") == 0 and eos and not r.errors)
r.stop()

print("\n--- mpegtsmux: (B1d) a query behind a held start: answered within the 2 s wait, not held ---")
# Its upstream asks a serialized query on its streaming thread 0.4 s into its 157 s late start:
# nothing arrives while it waits, so nothing re-anchors it; the start's wait ends 2 s on.
r = Rig("mpegtsmux", [{}, {"chain": "identity name=asker"}])
asked = []


def _ask(pad, info):
    b = info.get_buffer()
    if b.pts == r.at(400) - 157 * S and not asked:
        t = r.now()
        res = pad.peer_query(Gst.Query.new_drain())
        asked.append((t, r.now(), res))
    return Gst.PadProbeReturn.OK


r.pipe.get_by_name("asker").get_static_pad("src").add_probe(Gst.PadProbeType.BUFFER, _ask)
r.run({0: [("rt", 0, 400, 0), ("eos",)], 1: [("call", _behind(1, 400, 157 * S)), ("eos",)]})
eos = r.wait(lambda: r.eos_at is not None, 8.0)
answered = (asked[0][1] - r.t0) if asked else None
got = len(r.pes().get(PID0 + 1, []))
check(f"held start, a query behind it: answered {in_ms(answered)} ms after its first data, at the "
      f"end of the 2 s wait; all 400 of its buffers written ({got}), the other's all at their PTS; "
      f"EOS, no error",
      answered is not None and 2 * S - SLACK <= answered <= 2 * S + SLACK and got == 400
      and r.pes_ok(0, range(400)) and eos and not r.errors)
r.stop()

print("\n--- mpegtsmux: (B5) one input 8 s ahead: re-anchored, the mux never held ---")
# Up to c27 an input under 1 h early was held to its time: 8 s here, past its 5 s queue, the mux
# waiting on it. Now it is gapped while its group tells how far off it is, then moved back, kept.
r = Rig("mpegtsmux", [{}, {}])
poll = Poller(r, 0)
r.run({0: [("rt", 0, 400, 0), ("eos",)], 1: [("call", _ahead(1, 400, 8 * S)), ("eos",)]})
eos = r.wait(lambda: r.eos_at is not None)
paces = [p for _t, p in poll.stop()]
moves = _moves(r, 1)
a = moves[0][0] if moves else 0
own, moved = _placed(r, 1, range(400), lambda k: r.at(k * 10) + 8 * S, a)
gap = out_gap(r, 200, 3800)
with r.lock:
    first = min((t for t, _p, _n, _d, _c in r.out), default=None)
check(f"8 s ahead: one `reanchored` message, back by its 8 s less what it queued while told apart "
      f"({in_ms(a)} ms)", len(moves) == 1 and -8 * S <= a <= -5 * S and r.prop(1, "anchor") == a)
check(f"8 s ahead: the mux never waits on it (its first output {in_ms(first - r.t0) if first else None} "
      f"ms after content 0, the longest wait between outputs {in_ms(gap)} ms, content 0.2-3.8 s); the "
      f"pace never past the ceiling (at most {max(paces, default=0) / MS:.0f} ms)",
      first is not None and first - r.t0 <= 200 * MS and gap is not None and gap <= 300 * MS
      and max(paces, default=0) <= CEILING)
check(f"8 s ahead: the other's buffers all written at their PTS; all 400 of its own, moved back by "
      f"its anchor ({len(moved)}); none discarded ({r.prop(1, 'stale-buffers')}), no queue full; "
      f"EOS, no error",
      r.pes_ok(0, range(400)) and moved == list(range(400)) and r.prop(1, "stale-buffers") == 0
      and r.prop(0, "full-count") == 0 and r.prop(1, "full-count") == 0 and eos and not r.errors)
r.stop()

print("\n--- mpegtsmux: (B9) an input added while playing, 157 s behind: gapped, then re-anchored ---")
# A joiner is gapped (B-80): what it sends 157 s back goes behind the gaps, stale, while its group
# tells how far off it is, never out at its own time into a running mux; then it plays moved.
r = Rig("mpegtsmux", [{}])


def _behind_from(i, k0, k1, late):
    def go():
        for k in range(k0, k1):
            r.sleep_until(r.at(k * 10))
            r.push(i, k, pts=r.at(k * 10) - late)
    return go


r.run({0: [("rt", 0, 400, 0), ("eos",)],
       1: [("at", 1000), ("call", lambda: r.add({}, live=True)),
           ("call", _behind_from(1, 100, 400, 157 * S)), ("eos",)]})
eos = r.wait(lambda: r.eos_at is not None)
moves = _moves(r, 1)
a = moves[0][0] if moves else 0
own, moved = _placed(r, 1, range(100, 400), lambda k: r.at(k * 10) - 157 * S, a)
stale = r.prop(1, "stale-buffers")
gap = out_gap(r, 1200, 3800)
check(f"joined 157 s behind: one `reanchored` message ({[in_ms(m) for m, _w in moves]} ms); none of "
      f"its buffers out at its own time ({len(own)}), {len(moved)} of 300 moved by its anchor, the "
      f"rest behind the gaps while it was told apart ({stale} stale, under 1.5 s)",
      len(moves) == 1 and 0 <= a - 157 * S <= SLACK and not own
      and moved == list(range(400 - len(moved), 400)) and len(moved) + stale == 300
      and stale <= 150)
check(f"joined 157 s behind: the other's buffers all written at their PTS, the mux never waits on "
      f"the joiner (longest wait between outputs {in_ms(gap)} ms, content 1.2-3.8 s); EOS, no error",
      r.pes_ok(0, range(400)) and gap is not None and gap <= 300 * MS and eos and not r.errors)
r.stop()

print("\n--- mpegtsmux: (B6) 157 s behind, then back on time: re-anchored, then cleared ---")
# Its anchor clears once it is within 3 s of house time: it rejoins as from an absence, the overlap
# the gaps already covered while it was told apart trimmed by the catch-up.
r = Rig("mpegtsmux", [{}, {}])


def _back(i, n, late, until):
    def go():
        for k in range(n):
            r.sleep_until(r.at(k * 10))
            r.push(i, k, pts=r.at(k * 10) - (late if k < until else 0))
    return go


r.run({0: [("rt", 0, 800, 0), ("eos",)], 1: [("call", _back(1, 800, 157 * S, 300)), ("eos",)]})
eos = r.wait(lambda: r.eos_at is not None)
moves = _moves(r, 1)
a = moves[0][0] if moves else 0
_own, before = _placed(r, 1, range(300), lambda k: r.at(k * 10) - 157 * S, a)
on_time, _m = _placed(r, 1, range(300, 800), lambda k: r.at(k * 10), 0)
stale = r.prop(1, "stale-buffers")
check(f"back on time: re-anchored by its 157 s, then its anchor cleared within 3 s of house time: "
      f"two `reanchored` messages ({[(in_ms(m), in_ms(w)) for m, w in moves]} ms), its anchor 0",
      len(moves) == 2 and 0 <= a - 157 * S <= SLACK and moves[1] == (0, a)
      and r.prop(1, "anchor") == 0)
check(f"back on time: what it sent while 157 s behind written moved by its anchor ({len(before)} of "
      f"300); from the clear on at its own PTS ({len(on_time)} of 500), the overlap the catch-up "
      f"trimmed under 1.5 s ({stale} buffers); never absent; the other's all written; EOS, no error",
      before == list(range(300)) and on_time == list(range(800 - len(on_time), 800))
      and len(on_time) >= 350
      and len(on_time) + stale == 500 and stale <= 150 and r.prop(1, "absences") == 0
      and r.pes_ok(0, range(800)) and eos and not r.errors)
r.stop()

print("\n--- mpegtsmux: (B7) one input hovering at the ceiling, 3.5-4.5 s: one re-anchor ---")
# Its clock drifts: 4 s +-0.5 s over 5 s. It moves once, the first time it is past 4 s, and stays
# anchored (it clears only within 3 s of house time), so the warning is one, not one a crossing.
r = Rig("mpegtsmux", [{}, {}])
poll = Poller(r, 0)


def _hover(k):
    return 4 * S + int(500 * MS * math.sin(2 * math.pi * k / 500))


def _hovering(i, n):
    def go():
        for k in range(n):
            r.sleep_until(r.at(k * 10))
            r.push(i, k, pts=r.at(k * 10) - _hover(k))
    return go


r.run({0: [("rt", 0, 1200, 0), ("eos",)], 1: [("call", _hovering(1, 1200)), ("eos",)]})
eos = r.wait(lambda: r.eos_at is not None)
paces = [p for _t, p in poll.stop()]
moves = _moves(r, 1)
a = moves[0][0] if moves else 0
own, moved = _placed(r, 1, range(1200), lambda k: r.at(k * 10) - _hover(k), a)
check(f"hovering: one `reanchored` message in 12 s, four crossings of 4 s ({[in_ms(m) for m, _w in moves]} "
      f"ms), its anchor kept; never absent",
      len(moves) == 1 and 4 * S <= a <= 4600 * MS and r.prop(1, "anchor") == a
      and r.prop(1, "absences") == 0)
check(f"hovering: all 1200 of its buffers written ({len(own)} before its move, {len(moved)} moved), "
      f"none discarded; the other's all at their PTS; the pace never past the ceiling (at most "
      f"{max(paces, default=0) / MS:.0f} ms); EOS, no error",
      len(own) + len(moved) == 1200 and moved == list(range(1200 - len(moved), 1200))
      and r.prop(1, "stale-buffers") == 0 and r.pes_ok(0, range(1200))
      and max(paces, default=0) <= CEILING and eos and not r.errors)
r.stop()

print("\n--- audiomixer: (B2) an N-1 matrix, one input back 402.5 s stale: re-anchored, in the mix ---")
# n1-mixer-302m's shape (n1Mixer302mPipeline.ts): each input summed once (inmix<i>), tee'd, a matrix
# link (mralignwatch, aligner omix<o>, W floor 500 ms) into every output mix but its own. FRA's
# English: in3 'Master -> ENG' live; in0 'SCC -> ENG' dark, then back with its audio 402.5 s stale.
# Its stale return took inmix0's pace, the links after it every omix pace, and the held in3 links
# kept them there, falling 1 s a minute. Up to c27 it was left out; now it plays 402.5 s late.
caps = CAPS["audiomixer"]


def _n1_matrix():
    """The matrix, on the house clock: (pipeline, clock, content time 0, {o: [(t, pts, values)]},
    [(element, reason, anchor)], lock)."""
    mix = "audiomixer latency=0 start-time-selection=first"
    link = "mralignwatch aligner={o} input={i} silence-floor=500000000 name={o}_aw_{i}"
    n1 = Gst.parse_launch(
        f"{mix} name=inmix0 ! capsfilter caps={caps} ! tee name=in0t"
        f" {mix} name=inmix3 ! capsfilter caps={caps} ! tee name=in3t"
        f" {mix} name=omix0 ! fakesink name=out0 sync=false async=false"
        f" {mix} name=omix1 ! fakesink name=out1 sync=false async=false"
        f" in3t. ! {link.format(o='omix0', i='in3')} ! omix0."
        f" in0t. ! {link.format(o='omix1', i='in0')} ! omix1."
        f" in3t. ! {link.format(o='omix1', i='in3')} ! omix1."
        f" appsrc name=src0 is-live=true format=time max-bytes=0 caps={caps}"
        f" ! mralignwatch name=inmix0_aw aligner=inmix0 input=c0 hold-on-eos=true ! inmix0."
        f" appsrc name=src3 is-live=true format=time max-bytes=0 caps={caps}"
        f" ! mralignwatch name=inmix3_aw aligner=inmix3 input=c3 hold-on-eos=true ! inmix3.")
    clock = Gst.SystemClock.obtain()
    clock.set_property("clock-type", Gst.ClockType.MONOTONIC)
    n1.use_clock(clock)
    n1.set_start_time(NONE)
    n1.set_base_time(0)
    rows, msgs, lock = {0: [], 1: []}, [], threading.Lock()

    def out(o):
        def probe(_pad, info):
            b, t = info.get_buffer(), clock.get_time()
            v = array.array("h", b.extract_dup(0, b.get_size()))
            with lock:
                rows[o].append((t, b.pts, tuple(sorted(set(v)))))
            return Gst.PadProbeReturn.OK
        return probe

    def on_msg(_bus, m):
        s = m.get_structure()
        if m.type == Gst.MessageType.ELEMENT and s is not None and s.get_name() == "mralignwatch":
            with lock:
                msgs.append((m.src.get_name(), s.get_string("reason"), s.get_value("anchor")))
        return Gst.BusSyncReply.DROP

    for o in (0, 1):
        n1.get_by_name(f"out{o}").get_static_pad("sink").add_probe(Gst.PadProbeType.BUFFER, out(o))
    n1.get_bus().set_sync_handler(on_msg)
    n1.set_state(Gst.State.PLAYING)
    t0 = clock.get_time() // (10 * MS) * (10 * MS) + 200 * MS
    return n1, clock, t0, rows, msgs, lock


def _n1_push(n1, clock, name, at, pts, val):
    """One 10 ms buffer of `val` from src `name`, pushed at clock time `at`, content at `pts`."""
    while clock.get_time() < at:
        time.sleep(0.002)
    b = Gst.Buffer.new_wrapped(array.array("h", [val] * 2 * BLOCK).tobytes())
    b.pts, b.dts, b.duration = pts, NONE, 10 * MS
    n1.get_by_name(name).emit("push-buffer", b)


def _n1_feed(n1, clock, t0, name, k0, k1, val, late=0):
    def go():
        for k in range(k0, k1):
            t = t0 + k * 10 * MS
            _n1_push(n1, clock, name, t, t - late, val)
        n1.get_by_name(name).emit("end-of-stream")
    return go


def _n1_run(n1, feeds):
    threads = [threading.Thread(target=f) for f in feeds]
    for th in threads:
        th.start()
    for th in threads:
        th.join()
    time.sleep(0.5)


STALE = 402500 * MS
n1, clock, t0, n1_rows, n1_msgs, n1_lock = _n1_matrix()
_n1_run(n1, [_n1_feed(n1, clock, t0, "src3", 0, 1300, VAL[1]),
             _n1_feed(n1, clock, t0, "src0", 200, 1300, VAL[0], STALE)])
with n1_lock:
    rows = {o: [(t, p) for t, p, _v in n1_rows[o]] for o in (0, 1)}
    vals = {o: {v for _t, p, vs in n1_rows[o] if t0 + 500 * MS <= p < t0 + 12500 * MS for v in vs}
            for o in (0, 1)}
    both = [vs == (VAL[0] + VAL[1],) for _t, p, vs in n1_rows[1] if t0 + 4 * S <= p < t0 + 12500 * MS]
    moves = [(n, a) for n, reason, a in n1_msgs if reason == "reanchored"]
late = {o: _out_lateness(rows[o], 500, 12500, t0) for o in (0, 1)}
back = {o: _out_lateness(rows[o], 3000, 12500, t0) for o in (0, 1)}
check(f"N-1: both output mixes within the ceiling of house time throughout (median, max ms: "
      f"{ {o: (in_ms(a), in_ms(b)) for o, (a, b) in late.items()} }; the start waits out the dark "
      f"input's 2 s W), and on time from its stale return on ({ {o: in_ms(b) for o, (_a, b) in back.items()} })",
      all(b is not None and b <= CEILING and a <= 500 * MS for a, b in late.values())
      and all(b is not None and b <= 500 * MS for _a, b in back.values()))
check(f"N-1: the stale input in its output mix from about 1 s after its return, with the live one "
      f"({sum(both)} of {len(both)} blocks from content 4 s both), the live one alone in the other "
      f"(sample values {vals})",
      vals[0] == {VAL[1]} and VAL[0] + VAL[1] in vals[1] and len(both) >= 800
      and sum(both) == len(both))
aw0 = n1.get_by_name("inmix0_aw")
check(f"N-1: re-anchored at its input sum once, by its 402.5 s ({[(n, in_ms(a)) for n, a in moves]} "
      f"ms); what it sent while told apart the catch-up's ({aw0.get_property('stale-buffers')} "
      f"buffers, under 1.5 s); no link full",
      len(moves) == 1 and moves[0][0] == "inmix0_aw" and 0 <= moves[0][1] - STALE <= SLACK
      and aw0.get_property("anchor") == moves[0][1] and aw0.get_property("stale-buffers") <= 150
      and all(n1.get_by_name(f"{o}_aw_{i}").get_property("full-count") == 0
              for o, i in (("omix0", "in3"), ("omix1", "in0"), ("omix1", "in3"))))
n1.set_state(Gst.State.NULL)

print("\n--- audiomixer: (B8) the N-1 matrix, one input back with a 20 s backlog: caught up, no anchor ---")
# The held backlog of MR-034's return, drained 4 times faster than real time: its lateness falls, so
# no level counts and nothing re-anchors it; what ends behind the gaps is discarded as stale, the
# catch-up (the one drop), and it rejoins where it caught up. No pace stays up after it.
n1, clock, t0, n1_rows, n1_msgs, n1_lock = _n1_matrix()


def _n1_backlog(name, at_ms, behind_ms, speed, end_ms, val):
    """From content at_ms - behind_ms at clock at_ms, `speed` times real time until on time, then
    at real time, to content end_ms."""
    def go():
        c0 = at_ms - behind_ms
        for c in range(c0, end_ms, 10):
            wall = max(t0 + at_ms * MS + (c - c0) * MS // speed, t0 + c * MS)
            _n1_push(n1, clock, name, wall, t0 + c * MS, val)
        n1.get_by_name(name).emit("end-of-stream")
    return go


_n1_run(n1, [_n1_feed(n1, clock, t0, "src3", 0, 1500, VAL[1]),
             _n1_backlog("src0", 2000, 20000, 4, 15000, VAL[0])])
with n1_lock:
    rows = {o: [(t, p) for t, p, _v in n1_rows[o]] for o in (0, 1)}
    both = [vs == (VAL[0] + VAL[1],) for _t, p, vs in n1_rows[1] if t0 + 10 * S <= p < t0 + 14500 * MS]
    moves = [(n, a) for n, reason, a in n1_msgs if reason == "reanchored"]
late = {o: _out_lateness(rows[o], 500, 14500, t0) for o in (0, 1)}
paces = {n: n1.get_by_name(n).get_property("pace")
         for n in ("inmix0_aw", "inmix3_aw", "omix0_aw_in3", "omix1_aw_in0", "omix1_aw_in3")}
aw0 = n1.get_by_name("inmix0_aw")
stale_s = aw0.get_property("stale-time") / S
check(f"backlog: never re-anchored ({moves}); its played-out part discarded as stale ({stale_s:.1f} s "
      f"of the 26.7 s it sent fast), no link full",
      not moves and 15 <= stale_s <= 27
      and all(n1.get_by_name(f"{o}_aw_{i}").get_property("full-count") == 0
              for o, i in (("omix0", "in3"), ("omix1", "in0"), ("omix1", "in3"))))
check(f"backlog: both output mixes within the ceiling of house time throughout (median, max ms: "
      f"{ {o: (in_ms(a), in_ms(b)) for o, (a, b) in late.items()} }), the returning input in its mix "
      f"once caught up ({sum(both)} of {len(both)} blocks from content 10 s both), every pace under "
      f"300 ms at the end ({ {n: in_ms(p) for n, p in paces.items()} } ms)",
      all(b is not None and b <= CEILING for _a, b in late.values()) and len(both) >= 400
      and sum(both) == len(both) and all(p <= 300 * MS for p in paces.values()))
n1.set_state(Gst.State.NULL)

print("\n--- mpegtsmux: (B3) FRA's hole doubling: a held input's holes, the late one stalled ---")
# The 'VV' muxer's first 8 min: its holes doubled, 5.5 -> 171.7 s. An input on time held past its
# queue and its leaky ingress (5 s each there, 1 s here) loses what the ingress sheds; the mux
# waited through each hole (held time was no silence); the late input, held by that wait, came out
# later by it and stepped the pace by it. Now the held input is silent across a hole and gapped,
# and what came after a hold sets no pace.
LEAKY = "queue leaky=2 max-size-time=1000000000 max-size-buffers=0 max-size-bytes=0"
r = Rig("mpegtsmux", [{"chain": LEAKY, "props": {"max-size-time": 1000 * MS}},
                      {"chain": LEAKY, "props": {"max-size-time": 1000 * MS}}])
poll = Poller(r, 0)
r.run({0: [("rt", 0, 2500, 0), ("eos",)], 1: [("call", _behind(1, 2500, 3500 * MS)), ("eos",)]})
eos = r.wait(lambda: r.eos_at is not None, 10.0)
reads = poll.stop()
late_paces = [p for t, p in reads if t >= r.at(5000)]
gap = out_gap(r, 8000, 24000)
check(f"hole doubling: the pace stays at the late input's 3.5 s, never doubling (at most "
      f"{max(late_paces, default=0) / MS:.0f} ms from 5 s on)",
      late_paces and max(late_paces) <= 3500 * MS + 300 * MS)
check(f"hole doubling: the mux keeps sending (longest wait between outputs {in_ms(gap)} ms, "
      f"content 8-24 s), the held input gapped across each of its holes ({r.prop(0, 'gaps')} gaps, "
      f"absent {r.prop(0, 'absences')} times: a hole before queued data is gapped present, "
      f"B-259), EOS, no error",
      gap is not None and gap <= 500 * MS and r.prop(0, "gaps") >= 5 and eos and not r.errors)
r.stop()

print("\n--- mpegtsmux: (B4) a held input with a hole at its head is silent, so gapped ---")
# Held time is no silence while the queue keeps the pace (case 7 stands); behind it, the
# aggregator waits on this input, so it is. Input 0's content jumps 2 s on, arriving as it did:
# its queue holds 300 ms of a 3 s wait, the hole before its head was waited through for 2 s.
r = Rig("mpegtsmux", [{"props": {"max-size-time": 300 * MS}}, {"props": {"seed-lateness": 1000 * MS}}])


def _jump():
    for k in range(400):
        kk = k if k < 100 else k + 200
        r.sleep_until(r.at(k * 10))
        r.push(0, kk)


r.run({0: [("call", _jump), ("eos",)], 1: [("rt", 0, 600, 1000), ("eos",)]})
eos = r.wait(lambda: r.eos_at is not None, 8.0)
gap = out_gap(r, 1500, 4000)
check(f"held hole: the mux never waits through it (longest wait between outputs {in_ms(gap)} ms, "
      f"content 1.5-4 s), input 0 gapped over it ({r.prop(0, 'gaps')} gaps, absent "
      f"{r.prop(0, 'absences')}: B-259)",
      gap is not None and gap <= 600 * MS and r.prop(0, "gaps") >= 1)
check("held hole: both inputs' buffers all written at their PTS, EOS, no error",
      r.pes_ok(0, list(range(100)) + list(range(300, 600))) and r.pes_ok(1, range(600))
      and eos and not r.errors)
r.stop()

# B-209 (MR-045, the .103 test box 3 Nov): an N-1 input's stamps jumped 8 s on, the demux's GAP over
# the hole first; its fan-in released the GAP whole, its mixer ran 8 s ahead, B-205's move then put the
# input's audio behind that, and every link released under the anchor of the moment stalled the mixes.
LEAD = 100 * MS   # each input arrives this much before its content time, as the box's did


def _n1_jump(jump, late=0, at_ms=3000, secs=16):
    """n1Mixer302mPipeline.ts's matrix for 3 inputs on the house clock, each LEAD early; input 1 starts
    `late` behind and from content at_ms its content is `jump` on, the demux's GAP over the hole first.
    {"t0", "msgs" [(t, element, reason, state, anchor)], "outs" {o: [(t, pts, ms, values)]}, "in1"}."""
    n, mix = 3, "audiomixer latency=0 start-time-selection=first"
    d = [f"{mix} name=inmix{i} ! capsfilter caps={caps} ! tee name=in{i}t" for i in range(n)]
    d += [f"{mix} name=omix{o} ! fakesink name=out{o} sync=false async=false" for o in range(n)]
    d += [f"in{i}t. ! mralignwatch aligner=omix{o} input=in{i} silence-floor=500000000"
          f" name=omix{o}_aw{i} ! omix{o}." for o in range(n) for i in range(n) if i != o]
    d += [f"appsrc name=src{i} is-live=true format=time max-bytes=0 caps={caps} ! mralignwatch"
          f" name=inmix{i}_aw aligner=inmix{i} input=c{i} hold-on-eos=true ! inmix{i}."
          for i in range(n)]
    p = Gst.parse_launch(" ".join(d))
    clock = Gst.SystemClock.obtain()
    clock.set_property("clock-type", Gst.ClockType.MONOTONIC)
    p.use_clock(clock)
    p.set_start_time(NONE)
    p.set_base_time(0)
    lock, res = threading.Lock(), {"msgs": [], "outs": {o: [] for o in range(n)}, "in1": []}

    def on_msg(_bus, m):
        s = m.get_structure()
        if m.type == Gst.MessageType.ELEMENT and s is not None and s.get_name() == "mralignwatch":
            with lock:
                res["msgs"].append((clock.get_time(), m.src.get_name(), s.get_string("reason"),
                                    s.get_string("state"), s.get_value("anchor")))
        return Gst.BusSyncReply.DROP

    def out(o):
        def probe(_pad, info):
            b, t = info.get_buffer(), clock.get_time()
            v = array.array("h", b.extract_dup(0, b.get_size()))
            with lock:
                res["outs"][o].append((t, b.pts, len(v) // 2 * 1000 // RATE, frozenset(v)))
            return Gst.PadProbeReturn.OK
        return probe

    def fan_in(_pad, info):
        with lock:
            res["in1"].append((clock.get_time(), info.get_buffer().pts))
        return Gst.PadProbeReturn.OK

    for o in range(n):
        p.get_by_name(f"out{o}").get_static_pad("sink").add_probe(Gst.PadProbeType.BUFFER, out(o))
    p.get_by_name("inmix1").get_static_pad("src").add_probe(Gst.PadProbeType.BUFFER, fan_in)
    p.get_bus().set_sync_handler(on_msg)
    p.set_state(Gst.State.PLAYING)
    t0 = res["t0"] = clock.get_time() // (10 * MS) * (10 * MS) + 300 * MS
    kj = at_ms // 10

    def feed(i):
        def go():
            for k in range(secs * 100):
                at, pts = t0 + k * 10 * MS - LEAD, t0 + k * 10 * MS
                if i == 1:
                    pts += (jump if k >= kj else 0) - late
                    if k == kj:   # mrtsdemux's jump rule: the hole from what it emitted, then the PES
                        while clock.get_time() < at:
                            time.sleep(0.001)
                        p.get_by_name("src1").send_event(
                            Gst.Event.new_gap(t0 + kj * 10 * MS - late, jump))
                _n1_push(p, clock, f"src{i}", at, pts, VAL[i])
            p.get_by_name(f"src{i}").emit("end-of-stream")
        return go

    _n1_run(p, [feed(i) for i in range(n)])
    res["end"] = t0 + (secs - 1) * S
    res["props"] = {e: {k: p.get_by_name(e).get_property(k)
                        for k in ("anchor", "stale-time", "full-count")}
                    for e in ("inmix1_aw", "omix0_aw1", "omix2_aw1")}
    p.set_state(Gst.State.NULL)
    return res


def _n1_report(res, from_ms):
    """What the checks read off a _n1_jump run, from content from_ms to its end."""
    t0, end = res["t0"], res["end"]
    lo = t0 + from_ms * MS
    moves = [a for t, e, reason, _s, a in res["msgs"] if e == "inmix1_aw" and reason == "reanchored"]
    links = [(e, reason, st) for t, e, reason, st, _a in res["msgs"] if e.startswith("omix") and t < end
             and (reason == "reanchored" or st == "absent")]
    # Input 1 in mix o: a block whose samples hold the others' sum with its value (o != 1).
    missing = {o: sum(ms for _t, pts, ms, vs in res["outs"][o] if lo <= pts < end and
                      sum(VAL[i] for i in range(3) if i != o) not in vs) for o in (0, 2)}
    late = max(((t - pts, round((pts - t0) / S, 2)) for o in range(3)
                for t, pts, _ms, _v in res["outs"][o] if lo <= pts < end), default=(None, None))
    ahead = max((pts - t for t, pts in res["in1"] if pts < end), default=None)
    return moves, links, missing, late, ahead


print("\n--- audiomixer: (N1) the N-1 matrix, one input's stamps 8 s on with the demux's GAP: no loss ---")
res = _n1_jump(8 * S)
moves, links, missing, late, ahead = _n1_report(res, 2000)
pr = res["props"]["inmix1_aw"]
check(f"jump on: its fan-in never ran ahead of house time, a block at most ({in_ms(ahead)} ms; MR-045 "
      f"5011 ms), its queue never full (full-count {pr['full-count']})",
      ahead is not None and ahead <= 10 * MS + 5 * MS and pr["full-count"] == 0)
check(f"jump on: re-anchored once at its input sum, back by the jump less the half second it took "
      f"to tell ({[in_ms(m) for m in moves]} ms), nothing stale ({in_ms(pr['stale-time'])} ms)",
      len(moves) == 1 and -8 * S < moves[0] <= -6500 * MS and pr["anchor"] == moves[0]
      and pr["stale-time"] == 0)
check(f"jump on: no mix's link re-anchored or absent ({links}); the input out of its mixes no longer "
      f"than that half second ({missing} ms); every mix on time (latest {in_ms(late[0])} ms, content "
      f"{late[1]} s)",
      not links and all(v < 1000 + SLACK / MS for v in missing.values()) and late[0] is not None
      and late[0] < 100 * MS + SLACK)

print("\n--- audiomixer: (N2) the N-1 matrix, an input re-anchored 10 s late back on time: cleared ---")
# The offset removed: its stamps snap 10 s on, the demux's GAP first; its anchor clears. The half
# second its group takes to tell is behind the gaps (the clear's catch-up), and nothing more.
res = _n1_jump(10 * S, late=10 * S)
moves, links, missing, late, ahead = _n1_report(res, 2000)
pr = res["props"]["inmix1_aw"]
check(f"back on time: re-anchored late, then cleared ({[in_ms(m) for m in moves]} ms); only the "
      f"clear's catch-up stale ({in_ms(pr['stale-time'])} ms, MR-045 9900), never ahead "
      f"({in_ms(ahead)} ms)", len(moves) == 2 and 9 * S <= moves[0] <= 10 * S and moves[1] == 0
      and pr["anchor"] == 0 and pr["stale-time"] < 600 * MS + SLACK
      and ahead is not None and ahead <= 15 * MS)
check(f"back on time: no mix's link re-anchored or absent ({links}); the input out of its mixes for "
      f"that catch-up at most ({missing} ms); every mix on time (latest {in_ms(late[0])} ms, content "
      f"{late[1]} s)",
      not links and all(v < 1000 + SLACK / MS for v in missing.values()) and late[0] is not None
      and late[0] < 100 * MS + SLACK)

print("\n--- audiomixer: (N3) the same at 25 s late (MR-034's return): the loss stays the catch-up ---")
res = _n1_jump(25 * S, late=25 * S)
moves, links, missing, late, ahead = _n1_report(res, 2000)
pr = res["props"]["inmix1_aw"]
check(f"25 s back on time: re-anchored, cleared ({[in_ms(m) for m in moves]} ms), stale "
      f"{in_ms(pr['stale-time'])} ms (MR-045: the anchor's 24.9 s), out of its mixes {missing} ms, "
      f"no link moved or absent ({links}), every mix on time (latest {in_ms(late[0])} ms, content "
      f"{late[1]} s)",
      len(moves) == 2 and moves[1] == 0 and pr["stale-time"] < 600 * MS + SLACK and not links
      and all(v < 1000 + SLACK / MS for v in missing.values()) and late[0] is not None
      and late[0] < 100 * MS + SLACK)

print("\n--- mpegtsmux: (N4) a move keeps the prefix it queued at its own PTS: only the suffix moves ---")
# Input 1 1.5 s late holds 1.5 s of input 0 queued when input 0's stamps jump 6 s back: what it queued
# before leaves at its own PTS, under the segment it was placed by; only what came past the ceiling
# moves, under the new anchor (B-205's suffix rule, B-209). The half second to tell is the catch-up.
r = Rig("mpegtsmux", [{}, {}])


def _jump_back(i, n, at_k, by):
    def go():
        for k in range(n):
            r.sleep_until(r.at(k * 10))
            r.push(i, k, pts=r.at(k * 10) - (by if k >= at_k else 0))
    return go


r.run({0: [("call", _jump_back(0, 800, 400, 6 * S)), ("eos",)], 1: [("rt", 0, 800, 1500), ("eos",)]})
eos = r.wait(lambda: r.eos_at is not None, 8.0)
moves = _moves(r, 0)
a = moves[0][0] if moves else 0
own, _m = _placed(r, 0, range(400), lambda k: r.at(k * 10), 0)
_o, moved = _placed(r, 0, range(400, 800), lambda k: r.at(k * 10) - 6 * S, a)
stale = r.prop(0, "stale-buffers")
gap = out_gap(r, 4000, 7000)
check(f"jump back under a pace: re-anchored once, by its 6 s ({[in_ms(m) for m, _w in moves]} ms); "
      f"all 400 it sent before, the 1.5 s queued then included, at their own PTS ({len(own)})",
      len(moves) == 1 and 6 * S <= a <= 6 * S + SLACK and own == list(range(400)))
check(f"jump back under a pace: what came after the move written moved by its anchor ({len(moved)}), "
      f"the half second it took to tell behind the gaps ({stale} stale), nothing else lost; the "
      f"other input's all at their PTS; the mux never waits on that hole: gapped until the moved "
      f"content goes out (longest wait {in_ms(gap)} ms, content 4-7 s); EOS, no error",
      moved == list(range(800 - len(moved), 800)) and len(moved) + stale == 400 and stale <= 80
      and r.pes_ok(1, range(800)) and gap is not None and gap <= 300 * MS and eos and not r.errors)
r.stop()

print("\n--- audiomixer: (N4b) a jump on under a pace, the demux's GAP first: nothing missing ---")
# The same pace, input 0 8 s on with the GAP over the hole: its group tells the jump while its prefix
# still plays, the content after it moves back to right after that prefix, and the mix never misses
# it: the GAP is no queued time (no full queue to hold it up), and the prefix keeps its own anchor.
r = Rig("audiomixer", [{}, {}])


def _jump_on(i, n, at_k, by):
    def go():
        for k in range(n):
            r.sleep_until(r.at(k * 10) - LEAD)
            if k == at_k:
                r.srcs[i].send_event(Gst.Event.new_gap(r.at(at_k * 10), by))
            r.push(i, k, pts=r.at(k * 10) + (by if k >= at_k else 0))
    return go


r.run({0: [("call", _jump_on(0, 800, 400, 8 * S)), ("eos",)], 1: [("rt", 0, 800, 1500), ("eos",)]})
eos = r.wait(lambda: r.eos_at is not None, 8.0)
moves = _moves(r, 0)
lv = r.levels(8000)
check(f"jump on under a pace: re-anchored once, back by the jump to the ms "
      f"({[in_ms(m) for m, _w in moves]} ms); none stale ({r.prop(0, 'stale-buffers')}), its queue "
      f"never full ({r.prop(0, 'full-count')})",
      len(moves) == 1 and abs(moves[0][0] + 8 * S) <= MS and r.prop(0, "stale-buffers") == 0
      and r.prop(0, "full-count") == 0)
check(f"jump on under a pace: both inputs in every block of the 8 s mix (got {lv}); the mixer's "
      f"longest wait {in_ms(out_gap(r, 3000, 7000))} ms; EOS, no error",
      lv == [(0, 8000, VAL[0] + VAL[1])] and out_gap(r, 3000, 7000) <= 20 * MS + SLACK
      and eos and not r.errors)
r.stop()

print("\n--- mpegtsmux: (B1e) 157 s behind, a 3 s GAP its first item: held at the start as data is ---")
# A route that starts inside a reported hole: the start hold's 2 s counts from the GAP's arrival, not
# from its start plus a lateness read off its end (B-209), so the GAP waits for the placement too.
r = Rig("mpegtsmux", [{}, {}])


def _behind_after_gap(i, n, late, hole):
    def go():
        for k in range(n):
            r.sleep_until(r.at(k * 10))
            if k == 0:
                r.srcs[i].send_event(Gst.Event.new_gap(r.at(0) - late - hole, hole))
            r.push(i, k, pts=r.at(k * 10) - late)
    return go


r.run({0: [("rt", 0, 300, 0), ("eos",)],
       1: [("call", _behind_after_gap(1, 300, 157 * S, 3 * S)), ("eos",)]})
eos = r.wait(lambda: r.eos_at is not None)
moves = _moves(r, 1)
a = moves[0][0] if moves else 0
own, moved = _placed(r, 1, range(300), lambda k: r.at(k * 10) - 157 * S, a)
check(f"a GAP first, 157 s behind: one `reanchored` message ({[in_ms(m) for m, _w in moves]} ms); all "
      f"300 of its buffers moved by it ({len(moved)}), none at its own time ({len(own)}), none stale "
      f"({r.prop(1, 'stale-buffers')}); the other's all written; EOS, no error",
      len(moves) == 1 and 0 <= a - 157 * S <= SLACK and moved == list(range(300)) and not own
      and r.prop(1, "stale-buffers") == 0 and r.pes_ok(0, range(300)) and eos and not r.errors)
r.stop()

print("\n--- mpegtsmux: (8c) sparse, 20 s behind: re-anchored, no cue it placed reads behind the gaps ---")
# Its cues before the move are behind the gaps, forwarded at their own PTS with a message each; the
# cue that moves it is judged after the move (B-209), as data is, so it reads in time.
r = Rig("mpegtsmux", [{}, {"caps": None, "chain": f"capsfilter caps={KLV}", "props": {"sparse": True}}])


def _cue(k):
    return b"\x06\x0e\x2b\x34" + k.to_bytes(2, "big")


def _cues_behind(i, n, late):
    def go():
        r.srcs[i].set_property("caps", Gst.Caps.from_string(KLV))
        for k in range(0, n, 10):   # a cue every 100 ms
            r.sleep_until(r.at(k * 10))
            r.push(i, k, data=_cue(k), pts=r.at(k * 10) - late)
    return go


r.run({0: [("rt", 0, 400, 0), ("eos",)], 1: [("call", _cues_behind(1, 400, 20 * S)), ("eos",)]})
eos = r.wait(lambda: r.eos_at is not None)
moves = _moves(r, 1)
a = moves[0][0] if moves else 0
with r.lock:
    late = [f for _t, src, f in r.msgs if src == "aw1" and f["reason"] == "late-cue"]
got = {d: t for t, d in r.pes().get(PID0 + 1, [])}
own = [k for k in range(0, 400, 10) if got.get(_cue(k)) == pts90(r.at(k * 10) - 20 * S)]
moved = [k for k in range(0, 400, 10) if got.get(_cue(k)) == pts90(r.at(k * 10) - 20 * S + a)]
check(f"sparse 20 s behind: one `reanchored` message ({[in_ms(m) for m, _w in moves]} ms); each cue "
      f"before it behind the gaps by about 20 s ({[round(f['cue-behind'] / S, 1) for f in late]} s), "
      f"none from the move on", len(moves) == 1 and 0 <= a - 20 * S <= SLACK and late
      and len(late) == len(own) and all(f["cue-behind"] > 15 * S for f in late))
check(f"sparse 20 s behind: every cue written, those before the move at their own PTS ({len(own)}), "
      f"the rest moved by its anchor ({len(moved)}); the other's all written; EOS, no error",
      own == list(range(0, 10 * len(own), 10)) and len(own) + len(moved) == 40
      and r.pes_ok(0, range(400)) and eos and not r.errors)
r.stop()


# (19) Our own process standing still (p4-20). The least invasive freeze in one process: the
# pipeline on a GstTestClock, its time jumped while nothing pushes and no clock wait is released,
# so neither the src task nor the chain runs over the jump; then one or the other runs first.
def _freeze(jump_ms, first, floor_ms=100, late_ms=30, before_s=3, after_s=3, kind="mpegtsmux"):
    """One input 30 ms late every 10 ms into `kind`; the clock jumped `jump_ms` at `before_s`
    with the backlog pushed `first` ("chain") or after the task's release ("task"). -> props."""
    clock = GstCheck.TestClock.new_with_start_time(0)
    pipe = Gst.parse_launch(f"mralignwatch name=aw aligner=frz input=in0 silence-floor={floor_ms * MS} "
                            f"! {AGG[kind]} ! fakesink sync=false async=false")
    pipe.use_clock(clock)
    pipe.set_start_time(NONE)
    pipe.set_base_time(0)
    aw = pipe.get_by_name("aw")
    src = Gst.Pad.new("src", Gst.PadDirection.SRC)
    src.set_active(True)
    src.link(aw.get_static_pad("sink"))
    pipe.set_state(Gst.State.PLAYING)
    pipe.get_state(5 * S)
    src.push_event(Gst.Event.new_stream_start("frz"))
    src.push_event(Gst.Event.new_caps(Gst.Caps.from_string(CAPS[kind])))
    seg = Gst.Segment()
    seg.init(Gst.Format.TIME)
    src.push_event(Gst.Event.new_segment(seg))
    paces, k = [], 0

    def release(now):
        # Every wait due by `now`, each after the task re-armed (it always sleeps on the clock).
        while True:
            give_up = time.monotonic() + 2
            while clock.peek_id_count() < 1:   # (the wait call's id list does not cross to Python)
                if time.monotonic() > give_up:
                    return
                time.sleep(0.0002)
            t = clock.get_next_entry_time()
            if t == NONE or t > now:
                return
            clock.crank()   # the clock is past it already: only releases the wait

    def push_due(now):
        nonlocal k
        while 200 * MS + k * 10 * MS + late_ms * MS <= now:
            b = Gst.Buffer.new_wrapped(payload(0, k) if kind == "mpegtsmux" else bytes(4 * BLOCK))
            b.pts = b.dts = 200 * MS + k * 10 * MS
            b.duration = 10 * MS
            src.push(b)
            k += 1

    def run(from_ns, to_ns):
        for now in range(from_ns, to_ns, 10 * MS):
            clock.set_time(now)
            push_due(now)
            release(now)
            paces.append((now, aw.get_property("pace")))
    try:
        run(10 * MS, before_s * S)
        freeze = before_s * S + jump_ms * MS
        clock.set_time(freeze)
        if first == "chain":
            push_due(freeze)
            release(freeze)
        else:
            release(freeze)
            push_due(freeze)
        run(freeze + 10 * MS, freeze + after_s * S)
        pre = [p for t, p in paces if before_s * S - S <= t < before_s * S]
        post = [p for t, p in paces if t >= freeze]
        return {"absences": aw.get_property("absences"), "stale": aw.get_property("stale-buffers"),
                "gaps": aw.get_property("gaps"), "pre": max(pre), "post": max(post), "pushed": k}
    finally:
        src.set_active(False)
        pipe.set_state(Gst.State.NULL)


def _pause(back_ms, n, holed):
    """`n` inputs of one mixer, 30 ms late every 10 ms, the first with a hole it reports at 0.5 s
    if `holed`, all quiet from 1 s and back with what they held `back_ms` after their last arrival,
    on a test clock moved a millisecond at a time. -> [(absent after ms or None, stale buffers)]."""
    clock = GstCheck.TestClock.new_with_start_time(0)
    pipe = Gst.parse_launch(f"{AGG['audiomixer']} name=mix ! fakesink sync=false async=false " + " ".join(
        f"mralignwatch name=aw{i} aligner=pse input=in{i} ! mix." for i in range(n)))
    pipe.use_clock(clock)
    pipe.set_start_time(NONE)
    pipe.set_base_time(0)
    aws = [pipe.get_by_name(f"aw{i}") for i in range(n)]
    srcs = [Gst.Pad.new(f"src{i}", Gst.PadDirection.SRC) for i in range(n)]
    for src, aw in zip(srcs, aws):
        src.set_active(True)
        src.link(aw.get_static_pad("sink"))
    pipe.set_state(Gst.State.PLAYING)
    pipe.get_state(5 * S)
    seg = Gst.Segment()
    seg.init(Gst.Format.TIME)
    for i, src in enumerate(srcs):
        for ev in (Gst.Event.new_stream_start(f"pse{i}"),
                   Gst.Event.new_caps(Gst.Caps.from_string(CAPS["audiomixer"])), Gst.Event.new_segment(seg)):
            src.push_event(ev)

    def release(now):
        while True:   # every wait due by `now`, each once all the tasks sleep on the clock again
            give_up = time.monotonic() + 2
            while clock.peek_id_count() < n and time.monotonic() < give_up:
                time.sleep(0.0002)
            t = clock.get_next_entry_time()
            if t == NONE or t > now:
                return
            clock.crank()

    gone = [None] * n
    try:
        k, last, back = 0, 1000, 1000 + back_ms
        for now in range(30, back + 1000):
            clock.set_time(now * MS)
            while k * 10 + 30 <= now and not last < now < back:
                b = Gst.Buffer.new_wrapped(bytes(4 * BLOCK))
                b.pts = b.dts = k * 10 * MS
                b.duration = 10 * MS
                for i, src in enumerate(srcs):
                    if holed and i == 0 and k == 50:
                        src.push_event(Gst.Event.new_gap(b.pts, b.duration))
                    else:
                        src.push(b.copy())
                k += 1
            release(now * MS)
            for i, aw in enumerate(aws):
                if gone[i] is None and last < now and aw.get_property("absences"):
                    gone[i] = now - last
        return [(g, aw.get_property("stale-buffers")) for g, aw in zip(gone, aws)]
    finally:
        for src in srcs:
            src.set_active(False)
        pipe.set_state(Gst.State.NULL)


try:
    gi.require_version("GstCheck", "1.0")
    from gi.repository import GstCheck  # noqa: E402
except (ImportError, ValueError):
    GstCheck = None
if GstCheck is None:
    print("SKIP freeze — GstCheck (the test clock) unavailable")
else:
    # 5 s, past the 4 s ceiling: a freeze is carried whole however long (B-243, for the owner).
    for jump, first in ((2000, "chain"), (2000, "task"), (5000, "chain"), (5000, "task")):
        f = _freeze(jump, first)
        check(f"freeze {jump // 1000} s, the {first} first after it: no absence ({f['absences']}), "
              f"0 stale ({f['stale']}), no gap ({f['gaps']}), the pace unchanged "
              f"({in_ms(f['pre'])} -> {in_ms(f['post'])} ms)",
              f["absences"] == 0 and f["stale"] == 0 and f["gaps"] == 0 and f["post"] <= f["pre"] + 2 * MS)
    # Under W (1.5 s) a common silence holds nothing by itself: only the overdue task tells.
    short = _freeze(800, "chain", floor_ms=1500)
    check(f"freeze 800 ms under a W of 1.5 s: no absence ({short['absences']}), the pace unchanged "
          f"({in_ms(short['pre'])} -> {in_ms(short['post'])} ms)",
          short["absences"] == 0 and short["post"] <= short["pre"] + 2 * MS)
    # Toward a mixer too, where a common silence is not held; and a stop past W under FREEZE_NS: the
    # late wake looks again a tick on, so what waited at the door is kept.
    for jump, first in ((2000, "chain"), (2000, "task"), (150, "chain"), (150, "task")):
        f = _freeze(jump, first, kind="audiomixer")
        check(f"freeze {jump} ms into a mixer, the {first} first after it: no absence ({f['absences']}), "
              f"0 stale ({f['stale']}), no gap ({f['gaps']}), the pace unchanged "
              f"({in_ms(f['pre'])} -> {in_ms(f['post'])} ms)",
              f["absences"] == 0 and f["stale"] == 0 and f["gaps"] == 0 and f["post"] <= f["pre"] + 2 * MS)
    # The 250 ms boundary: the element's own word for it (the task's wake against its deadline).
    woke = []

    def _on_log(_cat, _level, _file, _fn, _line, _obj, msg, *_a):
        if "held as delay" in msg.get():
            woke.append(msg.get())
    Gst.debug_remove_log_function(Gst.debug_log_default)   # this case's lines only to _on_log
    Gst.debug_set_threshold_for_name("mrtshouse", Gst.DebugLevel.INFO)
    Gst.debug_add_log_function(_on_log, None)
    seen = {}
    for jump in (300, 200):
        woke.clear()
        _freeze(jump, "task", floor_ms=1500, after_s=1)
        seen[jump] = list(woke)
    Gst.debug_remove_log_function(_on_log)
    Gst.debug_set_threshold_for_name("mrtshouse", Gst.DebugLevel.NONE)
    Gst.debug_add_log_function(Gst.debug_log_default, None)
    check(f"freeze boundary: a 300 ms stop is a freeze ({seen[300][:1]}), a 200 ms one is not ({seen[200][:1]})",
          len(seen[300]) == 1 and not seen[200])

# (19b) A common stall of 500 ms, W 100 and 800 ms: input 0 is held past its W while input 1 is
# still under its own, so only the hold's end makes input 0's backlog a burst (B-243). Input 1
# comes back at its current content, so the backlog that could move the pace is input 0's alone.
r = Rig("mpegtsmux", [{"props": {"silence-floor": 100 * MS}}, {"props": {"silence-floor": 800 * MS}}])
poll = Poller(r, 0)
r.run({0: [("rt", 0, 300, 30), ("at", 3520), ("now", 300, 350), ("rt", 350, 900, 30), ("eos",)],
       1: [("rt", 0, 300, 30), ("at", 3520), ("rt", 350, 900, 30), ("eos",)]})
eos = r.wait(lambda: r.eos_at is not None)
reads = poll.stop()
pre = max(p for t, p in reads if r.at(2000) <= t < r.at(3000))
post = max(p for t, p in reads if t >= r.at(3000))
check(f"common stall 500 ms, W 100 / 800 ms: no absence ({[r.prop(i, 'absences') for i in (0, 1)]}), "
      f"no gap ({[r.prop(i, 'gaps') for i in (0, 1)]}), 0 stale, the held input's backlog moves no pace "
      f"({in_ms(pre)} -> {in_ms(post)} ms); every PES written; EOS, no error",
      all(r.prop(i, k) == 0 for i in (0, 1) for k in ("absences", "gaps", "stale-buffers"))
      and post <= pre + 2 * MS and r.pes_ok(0, range(900))
      and r.pes_ok(1, list(range(300)) + list(range(350, 900))) and eos and not r.errors)
r.stop()

# (19e) A mixer whose every input goes silent goes on by itself: it sends the hole on as silence at
# its time, W late at its start, never as silence the hole's length late. A feed 750 ms late and
# one on time, alone; two inputs that lose the same second (one link under both).
print("\n--- audiomixer: (19e) every input silent: the mix goes on, on time ---")
for late, n in ((750, 1), (20, 1), (20, 2)):
    r = Rig("audiomixer", [{} for _ in range(n)])
    poll = Poller(r, 0)
    r.run({i: [("rt", 0, 300, late), ("rt", 400, 600, late), ("eos",)] for i in range(n)})
    eos = r.wait(lambda: r.eos_at is not None)
    reads = poll.stop()
    pre = max(p for t, p in reads if r.at(2000) <= t < r.at(3000))
    post = max(p for t, p in reads if t >= r.at(3000))
    worst = out_late(r, 3000, 6000)
    check(f"{n} input(s) {late} ms late, content 3..4 s lost: the mix at most W (100 ms) behind its "
          f"pace over it (worst {in_ms(worst - pre)} ms), the pace unchanged ({in_ms(pre)} -> "
          f"{in_ms(post)} ms), absent once each, at most 2 blocks stale at the rejoin "
          f"({[r.prop(i, 'stale-buffers') for i in range(n)]}); EOS, no error",
          worst - pre <= 100 * MS + SLACK and post <= pre + 2 * MS
          and all(r.prop(i, "absences") == 1 and r.prop(i, "stale-buffers") <= 2 for i in range(n))
          and eos and not r.errors)
    r.stop()

# (19i) The edge, to the millisecond. A mixer waits for a silent input to its W, 100 ms, and for one
# that has reported a hole 40 ms less: that wait is a pause in every stage after the mixer, which
# must not come near the W of an input there (back 1 ms after it, the pause's content is stale).
if GstCheck is not None:
    print("\n--- audiomixer: (19i) a pause just under and just over what is waited for ---")
    for n, holed, back, want in ((1, False, 99, [None]), (1, False, 101, [100]),
                                 (1, True, 59, [None]), (1, True, 61, [60]),
                                 (2, False, 99, [None, None]), (2, False, 101, [100, 100]),
                                 (2, True, 61, [60, None]), (2, True, 101, [60, 100])):
        got = _pause(back, n, holed)
        check(f"{n} input(s){', the first with a hole before' if holed else ''}, back {back} ms after "
              f"the last arrival: absent after {want} ms, nothing stale but there (got {got})",
              [g for g, _ in got] == want and all((g is not None) == (stale > 0) for g, stale in got))

# (19f) A backlog after the hole: toward a mixer stale where it comes in, its time gone out as
# silence; toward mpegtsmux carried late (Q-A). It moves no pace, also when it is under twice the
# pace late and its burst so over at its first arrival.
print("\n--- (19f) every input silent, then its backlog: no pace moves ---")
for kind in KINDS:
    r = Rig(kind, [{}])
    poll = Poller(r, 0)
    r.run({0: [("rt", 0, 300, 750), ("at", 4350), ("now", 300, 360), ("rt", 360, 700, 750), ("eos",)]})
    eos = r.wait(lambda: r.eos_at is not None)
    reads = poll.stop()
    pre = max(p for t, p in reads if r.at(2500) <= t < r.at(3500))
    post = max(p for t, p in reads if t >= r.at(3500))
    stale, gone = r.prop(0, "stale-buffers"), r.prop(0, "absences")
    if r.mux:
        ok = gone == 0 and stale == 0 and r.pes_ok(0, range(700))
        what = f"every PES out, no absence ({gone}), 0 stale ({stale})"
    else:
        worst = out_late(r, 3700, 7000)
        ok = gone == 1 and 40 <= stale <= 62 and worst - pre <= SLACK
        what = (f"absent at W ({gone}), the backlog stale ({stale} blocks), the mix on time after it "
                f"(worst {in_ms(worst - pre)} ms behind its pace)")
    check(f"{kind}: 750 ms late, 600 ms of it held up and sent at once: the pace unchanged "
          f"({in_ms(pre)} -> {in_ms(post)} ms); {what}; EOS, no error",
          post <= pre + 2 * MS and ok and eos and not r.errors)
    r.stop()

# (19g) W is the input's rhythm, not its losses: a hole it reports (a GAP) comes off the wait before
# it. 12 holes of 60 ms in 164 deliveries, each wait under W.
print("\n--- audiomixer: (19g) the holes an input reports lengthen no W ---")
r = Rig("audiomixer", [{}])
steps, k = [], 0
for _ in range(12):
    steps += [("rt", k, k + 12, 20), ("at", (k + 18) * 10 + 20),
              ("call", lambda a=k + 12: r.srcs[0].send_event(Gst.Event.new_gap(r.at(a * 10), 60 * MS)))]
    k += 18
r.run({0: steps + [("rt", k, k + 20, 20)]})
w = r.prop(0, "silence-limit")
check(f"12 reported holes of 60 ms: W still its 100 ms floor (got {in_ms(w)} ms)", w == 100 * MS)
r.stop()

# (19h) An ingest whose feed is out reports the hole so far every 250 ms (a GAP): no return, the
# input stays absent until data comes, alone in the mixer or beside a flowing one. One that never
# had data is absent once, W after its tenth report (W is 2 s before), and the mix waits no more.
print("\n--- audiomixer: (19h) an outage's markers end no absence ---")
def outage(r, frm_ms, n):
    """`n` such markers for the content from `frm_ms`, 20 ms after each one's end."""
    return [s for a in range(frm_ms, frm_ms + n * 250, 250) for s in (
        ("at", a + 270), ("call", lambda a=a: r.srcs[0].send_event(Gst.Event.new_gap(r.at(a), 250 * MS))))]


for n, data in ((1, True), (2, True), (2, False)):
    r = Rig("audiomixer", [{} for _ in range(n)])
    feed = [("rt", 0, 100, 20)] + outage(r, 1000, 8) + [("rt", 300, 500, 20)] if data else outage(r, 0, 19)
    r.run({0: feed + [("eos",)], **{i: [("rt", 0, 500, 20), ("eos",)] for i in range(1, n)}})
    eos = r.wait(lambda: r.eos_at is not None)
    seen = [s for t, s in r.states(0) if t >= r.at(1000)] if data else [s for _t, s in r.states(0)][-1:]
    gone = r.prop(0, "absences")
    worst = out_late(r, 1000 if data else 2800, 4500)
    pace = r.prop(0, "pace")
    stale = r.prop(0, "stale-buffers")
    check(f"{n} input(s), one {'out for 2 s' if data else 'never with data'}, the hole reported every "
          f"250 ms: absent once ({gone}), back at its data only (states {seen}), {stale} of it stale; the "
          f"mix at most W behind its pace (worst {in_ms(worst - pace)} ms, pace {in_ms(pace)} ms), EOS, "
          "no error", gone == 1 and stale <= 2 and seen == (["absent", "present"] if data else ["absent"])
          and worst - pace <= 100 * MS + SLACK and eos and not r.errors)
    r.stop()
# Nor a stall's end: back 300 ms later than it was, it loses its first 2 x 300 + 500 ms (B-80), no more.
r = Rig("audiomixer", [{}])
r.run({0: [("rt", 0, 100, 20)] + outage(r, 1000, 8) + [("rt", 300, 800, 320), ("eos",)]})
eos = r.wait(lambda: r.eos_at is not None)
stale = r.prop(0, "stale-time")
check(f"... and back 300 ms later for good: {in_ms(stale)} ms of it stale (1.1 s and the fade), the pace "
      f"{in_ms(r.prop(0, 'pace'))} ms, EOS, no error",
      stale <= 1100 * MS + SLACK and r.prop(0, "pace") >= 310 * MS and eos and not r.errors)
r.stop()

# (19c) A backlog long due, queued while the task posts its report: the task's next wait is
# already past and ends at once, no freeze (p4-20). The test clock holds that wait until cranked,
# so a second member's arrival in between reads the published sleep as well (PaceGroup::hear).
def _post_backlog(other, back_ms=1800, late_ms=40, after_s=3):
    """Input 0's first data, `back_ms` of it at once from the bus handler of its first report
    after that content, then `late_ms` late. `other`: input 0 on time after it, and input 1 on time
    until then, `late_ms` late after, its next arrival pushed before the crank. -> props."""
    clock = GstCheck.TestClock.new_with_start_time(0)
    n_in = 2 if other else 1
    # Each into a sink of its own: an aggregator would hold one task in a push to it.
    pipe = Gst.parse_launch(" ".join(
        f"mralignwatch name=aw{i} aligner=pst input=in{i} silence-ceiling={3 * S} ! "
        "fakesink sync=false async=false" for i in range(n_in)))
    pipe.use_clock(clock)
    pipe.set_start_time(NONE)
    pipe.set_base_time(0)
    aws = [pipe.get_by_name(f"aw{i}") for i in range(n_in)]
    srcs = []
    for aw in aws:
        src = Gst.Pad.new("src", Gst.PadDirection.SRC)
        src.set_active(True)
        src.link(aw.get_static_pad("sink"))
        srcs.append(src)
    st = {"armed": False, "poke": False, "k": [0, 0]}
    back_to = 200 * MS + back_ms * MS

    def buf(i, k):
        b = Gst.Buffer.new_wrapped(payload(i, k))
        b.pts = b.dts = 200 * MS + k * 10 * MS
        b.duration = 10 * MS
        return b

    def due(i, k, now):
        pts = 200 * MS + k * 10 * MS
        if other:   # only input 1's lateness after the backlog can set the pace
            lag = late_ms * MS if i == 1 and pts >= back_to - late_ms * MS else 0
        else:
            lag = late_ms * MS
        return pts + lag <= now

    def push_due(i, now):
        while due(i, st["k"][i], now):
            srcs[i].push(buf(i, st["k"][i]))
            st["k"][i] += 1

    def on_msg(_bus, m):
        s = m.get_structure()
        if (st["armed"] and m.type == Gst.MessageType.ELEMENT and s is not None
                and m.src is aws[0] and s.get_string("reason") == "interval"):
            st["armed"] = False   # the task is in aw_post_now, its lock dropped
            for k in range(back_ms // 10):
                srcs[0].push(buf(0, k))
            st["k"][0] = back_ms // 10
            st["poke"] = other
        return Gst.BusSyncReply.DROP
    pipe.get_bus().set_sync_handler(on_msg)
    pipe.set_state(Gst.State.PLAYING)
    pipe.get_state(5 * S)
    for i, src in enumerate(srcs):
        src.push_event(Gst.Event.new_stream_start(f"pst{i}"))
        src.push_event(Gst.Event.new_caps(Gst.Caps.from_string(CAPS["mpegtsmux"])))
        seg = Gst.Segment()
        seg.init(Gst.Format.TIME)
        src.push_event(Gst.Event.new_segment(seg))
    started = False

    def release(now):
        while True:
            give_up = time.monotonic() + 2
            while clock.peek_id_count() < n_in:
                if time.monotonic() > give_up:
                    return
                time.sleep(0.0002)
            if st["poke"]:   # input 0's task waits on its past deadline: input 1 arrives now
                st["poke"] = False
                push_due(1, now)
            t = clock.get_next_entry_time()
            if t == NONE or t > now:
                return
            clock.crank()
    try:
        for now in range(10 * MS, back_to + after_s * S, 10 * MS):
            clock.set_time(now)
            if now >= back_to and not started:
                st["armed"], started = True, True
            if not st["armed"] and started:
                push_due(0, now)
            release(now)
            if other and not st["armed"]:   # armed: its next arrival waits for the poke
                push_due(1, now)
        return {"pace": aws[0].get_property("pace"),
                "absences": sum(aw.get_property("absences") for aw in aws),
                "stale": sum(aw.get_property("stale-buffers") for aw in aws)}
    finally:
        for src in srcs:
            src.set_active(False)
        pipe.set_state(Gst.State.NULL)


if GstCheck is not None:
    woke = []

    def _on_woke(_cat, _level, _file, _fn, _line, _obj, msg, *_a):
        if "held as delay" in msg.get():
            woke.append(msg.get())
    Gst.debug_remove_log_function(Gst.debug_log_default)
    Gst.debug_set_threshold_for_name("mrtshouse", Gst.DebugLevel.INFO)
    Gst.debug_add_log_function(_on_woke, None)
    pb = {}
    for other in (False, True):
        woke.clear()
        pb[other] = (_post_backlog(other), list(woke))
    Gst.debug_remove_log_function(_on_woke)
    Gst.debug_set_threshold_for_name("mrtshouse", Gst.DebugLevel.NONE)
    Gst.debug_add_log_function(Gst.debug_log_default, None)
    f, w = pb[False]
    check(f"backlog while posting: no freeze ({w[:1]}), the 40 ms after it sets the pace "
          f"(got {in_ms(f['pace'])} ms), no absence, 0 stale",
          not w and abs(f["pace"] - 40 * MS) <= 2 * MS and f["absences"] == 0 and f["stale"] == 0)
    f, w = pb[True]
    check(f"backlog while posting, another input arriving during that wait: no freeze ({w[:1]}), "
          f"its 40 ms sets the pace (got {in_ms(f['pace'])} ms), no absence, 0 stale",
          not w and abs(f["pace"] - 40 * MS) <= 2 * MS and f["absences"] == 0 and f["stale"] == 0)


# (19d) A real stop while the task posts its report (its lock dropped), its head 30 ms from its
# release: the wait is then past by the stop, a freeze against the pass's clock read (p4-20).
def _post_freeze(jump_ms=800, floor_ms=1500, late_ms=30, before_s=3, after_s=3):
    """One input into mpegtsmux, `late_ms` late until 1.7 s, then on time; the clock jumped
    `jump_ms` from the bus handler of the task's first report after `before_s`. -> props."""
    clock = GstCheck.TestClock.new_with_start_time(0)
    pipe = Gst.parse_launch(f"mralignwatch name=aw aligner=pfz input=in0 silence-floor={floor_ms * MS} "
                            "! mpegtsmux latency=0 ! fakesink sync=false async=false")
    pipe.use_clock(clock)
    pipe.set_start_time(NONE)
    pipe.set_base_time(0)
    aw = pipe.get_by_name("aw")
    src = Gst.Pad.new("src", Gst.PadDirection.SRC)
    src.set_active(True)
    src.link(aw.get_static_pad("sink"))
    st = {"armed": False, "end": None}

    def on_msg(_bus, m):
        s = m.get_structure()
        if (st["armed"] and m.type == Gst.MessageType.ELEMENT and s is not None
                and m.src is aw and s.get_string("reason") == "interval"):
            st["armed"] = False   # the task is in aw_post_now, its lock dropped: the stop
            st["end"] = clock.get_time() + jump_ms * MS
            clock.set_time(st["end"])
        return Gst.BusSyncReply.DROP
    pipe.get_bus().set_sync_handler(on_msg)
    pipe.set_state(Gst.State.PLAYING)
    pipe.get_state(5 * S)
    src.push_event(Gst.Event.new_stream_start("pfz"))
    src.push_event(Gst.Event.new_caps(Gst.Caps.from_string(CAPS["mpegtsmux"])))
    seg = Gst.Segment()
    seg.init(Gst.Format.TIME)
    src.push_event(Gst.Event.new_segment(seg))
    paces, k = [], 0

    def release(now):
        while True:
            give_up = time.monotonic() + 2
            while clock.peek_id_count() < 1:
                if time.monotonic() > give_up:
                    return
                time.sleep(0.0002)
            if st["end"] is not None and now < st["end"]:
                return   # the stop came: the loop goes on from its end
            t = clock.get_next_entry_time()
            if t == NONE or t > now:
                return
            clock.crank()

    def push_due(now):
        nonlocal k
        while 200 * MS + k * 10 * MS + (late_ms if k < 150 else 0) * MS <= now:
            b = Gst.Buffer.new_wrapped(payload(0, k))
            b.pts = b.dts = 200 * MS + k * 10 * MS
            b.duration = 10 * MS
            src.push(b)
            k += 1
    try:
        now = 10 * MS
        while st["end"] is None and now <= 8 * S:
            clock.set_time(now)
            push_due(now)
            st["armed"] = st["armed"] or now >= before_s * S
            release(now)
            paces.append((now, aw.get_property("pace")))
            now += 10 * MS
        end = st["end"] or now
        pre = [p for t, p in paces if t >= end - jump_ms * MS - S]
        post = []
        push_due(end)   # the chain first after it
        release(end)
        for now in range(end + 10 * MS, end + after_s * S, 10 * MS):
            clock.set_time(now)
            push_due(now)
            release(now)
            post.append(aw.get_property("pace"))
        return {"stopped": st["end"] is not None, "absences": aw.get_property("absences"),
                "stale": aw.get_property("stale-buffers"), "pre": max(pre), "post": max(post)}
    finally:
        src.set_active(False)
        pipe.set_state(Gst.State.NULL)


def _gap_held(jump_ms=400, floor_ms=100, stop_s=1, after_s=2):
    """Two inputs on time, input 0 into mpegtsmux; it stops at `stop_s`, absent and gapped while
    input 1 flows; its first gap a second later held `jump_ms` downstream (a probe in that push
    waits while the clock runs on). -> held, and input 0 absent once."""
    clock = GstCheck.TestClock.new_with_start_time(0)
    pipe = Gst.parse_launch(
        f"mralignwatch name=aw0 aligner=gph input=in0 silence-floor={floor_ms * MS} ! mpegtsmux latency=0 ! "
        f"fakesink sync=false async=false mralignwatch name=aw1 aligner=gph input=in1 "
        f"silence-floor={floor_ms * MS} ! fakesink sync=false async=false")
    pipe.use_clock(clock)
    pipe.set_start_time(NONE)
    pipe.set_base_time(0)
    aws = [pipe.get_by_name(f"aw{i}") for i in (0, 1)]
    srcs = []
    for aw in aws:
        src = Gst.Pad.new("src", Gst.PadDirection.SRC)
        src.set_active(True)
        src.link(aw.get_static_pad("sink"))
        srcs.append(src)
    st = {"armed": False, "until": None, "go": threading.Event()}

    def on_gap(_pad, info):
        if st["armed"] and info.get_event().type == Gst.EventType.GAP:
            st["armed"], st["until"] = False, clock.get_time() + jump_ms * MS
            st["go"].wait(10)   # input 0's task sits in this push; input 1 runs on
        return Gst.PadProbeReturn.OK
    aws[0].get_static_pad("src").add_probe(Gst.PadProbeType.EVENT_DOWNSTREAM, on_gap)
    pipe.set_state(Gst.State.PLAYING)
    pipe.get_state(5 * S)
    for i, src in enumerate(srcs):
        src.push_event(Gst.Event.new_stream_start(f"gph{i}"))
        src.push_event(Gst.Event.new_caps(Gst.Caps.from_string(CAPS["mpegtsmux"])))
        seg = Gst.Segment()
        seg.init(Gst.Format.TIME)
        src.push_event(Gst.Event.new_segment(seg))

    def release(now):
        while True:
            give_up = time.monotonic() + 2
            while clock.peek_id_count() < (1 if st["until"] and not st["go"].is_set() else 2):
                if time.monotonic() > give_up:
                    return
                time.sleep(0.0002)
            t = clock.get_next_entry_time()
            if t == NONE or t > now:
                return
            clock.crank()
    try:
        now, k = 10 * MS, [0, 0]
        while now < (stop_s + 1 + after_s) * S:
            clock.set_time(now)
            if st["until"] is not None and now >= st["until"]:
                st["go"].set()
            for i in (0, 1):
                while 200 * MS + k[i] * 10 * MS <= (min(now, stop_s * S) if i == 0 else now):
                    b = Gst.Buffer.new_wrapped(payload(i, k[i]))
                    b.pts = b.dts = 200 * MS + k[i] * 10 * MS
                    b.duration = 10 * MS
                    srcs[i].push(b)
                    k[i] += 1
            st["armed"] = st["armed"] or (st["until"] is None and now >= (stop_s + 1) * S)
            release(now)
            now += 10 * MS
        return st["go"].is_set() and aws[0].get_property("absences") == 1
    finally:
        st["go"].set()
        for src in srcs:
            src.set_active(False)
        pipe.set_state(Gst.State.NULL)


if GstCheck is not None:
    stops = []

    def _on_stop(_cat, _level, _file, _fn, _line, _obj, msg, *_a):
        if "held as delay" in msg.get():
            stops.append(msg.get())
    # Its own list: PyGObject's debug_remove_log_function by function removes nothing (returns 0).
    Gst.debug_set_threshold_for_name("mrtshouse", Gst.DebugLevel.INFO)
    Gst.debug_add_log_function(_on_stop, None)
    f = _post_freeze()
    froze, stops[:] = list(stops), []
    held = _gap_held()
    Gst.debug_set_threshold_for_name("mrtshouse", Gst.DebugLevel.NONE)
    check(f"freeze 800 ms while the task posts, W 1.5 s: a freeze ({froze[:1]}), the pace unchanged "
          f"({in_ms(f['pre'])} -> {in_ms(f['post'])} ms), no absence ({f['absences']}), 0 stale ({f['stale']})",
          f["stopped"] and len(froze) == 1 and f["post"] <= f["pre"] + 2 * MS
          and f["absences"] == 0 and f["stale"] == 0)
    # A push held downstream is no freeze, a gap's as a buffer's (B-56).
    check(f"a gap push held 400 ms downstream, the input absent: no freeze ({stops[:1]})",
          held and not stops)

# (M) MR-065: a burn-in transcoder's video into mpegtsmux, 40 ms access units with no duration (as
# mrtsdemux's video pads), beside a 302M input on time. A short stall's in-flight backlog is
# discarded without lifting the pace; a later return, a long absence or audio still lift it (B-81).
H264_AU = "video/x-h264,stream-format=(string)byte-stream,alignment=(string)au"


def _video(i, plan, dur=None):
    """Input i's 40 ms access units: plan [(k0, k1, lag_ms)], unit k at content k x 40 ms + lag; a
    callable in the plan runs there."""
    def go():
        for step in plan:
            if callable(step):
                step()
                continue
            k0, k1, lag = step
            for k in range(k0, k1):
                r.sleep_until(r.at(k * 40 + lag))
                b = Gst.Buffer.new_wrapped(b"\x00\x00\x00\x01\x09\xf0" + k.to_bytes(4, "big") * 8)
                b.pts = r.at(k * 40)
                if dur is not None:
                    b.duration = dur
                r.srcs[i].emit("push-buffer", b)
    return go


def _run_video(plan, end_ms=6000):
    """Input 0 the video by `plan`, input 1 302M on time to `end_ms`: (EOS seen, pace reads)."""
    global r
    r = Rig("mpegtsmux", [{"caps": H264_AU}, {}])
    poll = Poller(r, 0)
    r.run({0: [("call", _video(0, plan)), ("eos",)], 1: [("rt", 0, end_ms // 10, 0), ("eos",)]})
    eos = r.wait(lambda: r.eos_at is not None)
    return eos, poll.stop()


def _kept_from(i, ms):
    return [x for x in r.released(i) if x[2] >= r.at(ms)]


def _reached(reads, ns, from_ms):
    """Content ms at which the pace first read `ns` or more, from content `from_ms` on."""
    t = [c for c, p in reads if c >= r.at(from_ms) and p >= ns]
    return in_ms(t[0] - r.t0) if t else None


print("\n--- mpegtsmux: (M1) a short stall of a video without durations: its backlog lifts no pace ---")
# 300 ms late; at content 3 s its producer's 600 ms in flight come 200 ms later (silent 240 ms,
# absent past W 120 ms), then a 200 ms hole in its content and on at 300 ms again (the gate's splice).
eos, reads = _run_video([(0, 75, 300), (75, 90, 500), (95, 150, 300)])
check(f"short stall: absent once, its in-flight backlog stale ({r.prop(0, 'stale-buffers')} units), "
      f"the pace stays at its 300 ms (max {in_ms(max(p for _c, p in reads))} ms, target "
      f"{in_ms(r.prop(0, 'pace-target'))} ms)",
      r.prop(0, "absences") == 1 and r.prop(0, "stale-buffers") >= 10
      and max(p for _c, p in reads) <= 300 * MS + SLACK and r.prop(0, "pace-target") <= 300 * MS + SLACK)
check(f"short stall: what follows the hole goes out ({len(_kept_from(0, 3800))} of 55 units); EOS, no error",
      len(_kept_from(0, 3800)) >= 50 and eos and not r.errors)
r.stop()

print("\n--- mpegtsmux: (M2) back steadily 300 ms later after a short stall, no durations: the pace follows ---")
# The HIGH case of the review: a duration-less input must not stay discarded. The window is 1 s
# of running time, so the pace starts rising then, and slews (B-80).
eos, reads = _run_video([(0, 75, 300), (75, 200, 600)], end_ms=8000)
up = _reached(reads, 570 * MS, 3000)
check(f"later after a short stall: the pace reaches its 600 ms (at content {up} ms, by 6.5 s); "
      f"absent once", up is not None and up <= 6500 and r.prop(0, "absences") == 1)
check(f"later after a short stall: released again ({len(_kept_from(0, 6000))} of 50 units from 6 s); "
      f"EOS, no error", len(_kept_from(0, 6000)) >= 45 and eos and not r.errors)
r.stop()

print("\n--- mpegtsmux: (M3) a video 300 ms late from its start: no window, the pace as before ---")
eos, reads = _run_video([(0, 100, 300)], end_ms=4000)
up = _reached(reads, 270 * MS, 0)
check(f"start: the pace reaches its 300 ms by content 1.5 s (at {up} ms); EOS, no error",
      up is not None and up <= 1500 and eos and not r.errors)
r.stop()

print("\n--- mpegtsmux: (M4) the same stall twice within 10 s: the second backlog counts ---")
# A flapping input gets one window: the second stall's 200 ms is its lateness (B-81).
eos, reads = _run_video([(0, 50, 300), (50, 65, 500), (70, 100, 300), (100, 115, 500), (120, 200, 300)],
                        end_ms=8000)
check(f"two stalls 2 s apart: absent twice, the first moves no pace, the second lifts it toward "
      f"500 ms (target {in_ms(r.prop(0, 'pace-target'))} ms)",
      r.prop(0, "absences") == 2 and max(p for c, p in reads if c < r.at(3900)) <= 300 * MS + SLACK
      and r.prop(0, "pace-target") >= 450 * MS)
check("two stalls: EOS, no error", eos and not r.errors)
r.stop()

print("\n--- mpegtsmux: (M5) the same stall on a 302M input: its replay counts as before (B-81) ---")
r = Rig("mpegtsmux", [{}, {}])
r.run({0: [("rt", 0, 300, 300), ("rt", 300, 360, 500), ("rt", 380, 600, 300), ("eos",)],
       1: [("rt", 0, 600, 0), ("eos",)]})
eos = r.wait(lambda: r.eos_at is not None)
check(f"302M stall: absent once, the target takes its 500 ms (got {in_ms(r.prop(0, 'pace-target'))} ms); "
      f"EOS, no error", r.prop(0, "absences") == 1 and r.prop(0, "pace-target") >= 450 * MS
      and eos and not r.errors)
r.stop()

print("\n--- mpegtsmux: (M6) a blip that keeps nothing out, then a stall 7 s later: no pace either time ---")
# The blip: 200 ms of content missing, back early (nothing stale): its window keeps nothing out and
# so leaves the next one free (B-258); the stall 7 s on is the gate's splice.
eos, reads = _run_video([(0, 25, 300), (30, 50, 250), (50, 200, 300), (200, 215, 500), (220, 260, 300)],
                        end_ms=10400)
check(f"blip then stall: absent twice, the pace stays at its 300 ms (max {in_ms(max(p for _c, p in reads))} "
      f"ms, target {in_ms(r.prop(0, 'pace-target'))} ms); EOS, no error",
      r.prop(0, "absences") == 2 and max(p for _c, p in reads) <= 300 * MS + SLACK
      and r.prop(0, "pace-target") <= 300 * MS + SLACK and eos and not r.errors)
r.stop()

_seen = {}


def _note(key):
    def go():
        _seen[key] = r.prop(0, "backlog-window")
    return go


def _sink_event(make):
    """Sends make() into input 0's watch, made then: the rig is the case's own."""
    def go():
        r.aws[0].get_static_pad("sink").send_event(make())
    return go


print("\n--- mpegtsmux: (M7) a short absence ended by a GAP: no window, its backlog counts (B-81) ---")
_seen.clear()
eos, reads = _run_video([(0, 75, 300), lambda: r.sleep_until(r.at(3000 + 500)),
                         _sink_event(lambda: Gst.Event.new_gap(r.at(3000), 40 * MS)), _note("gap"),
                         (76, 90, 500), (95, 150, 300)])
check(f"GAP rejoin: no window after it ({_seen.get('gap')}), the target takes its 500 ms "
      f"({in_ms(r.prop(0, 'pace-target'))} ms); EOS, no error",
      _seen.get("gap") is False and r.prop(0, "pace-target") >= 450 * MS and eos and not r.errors)
r.stop()

print("\n--- mpegtsmux: (M8) a flush ends an open window ---")
_seen.clear()
eos, reads = _run_video([(0, 75, 300), (75, 80, 500), _note("open"),
                         _sink_event(Gst.Event.new_flush_start),
                         _sink_event(lambda: Gst.Event.new_flush_stop(True)), _note("flushed")], end_ms=3400)
check(f"flush: the window open on the rejoin ({_seen.get('open')}), closed by the flush "
      f"({_seen.get('flushed')})", _seen.get("open") is True and _seen.get("flushed") is False)
r.stop()


def _pause_play():
    r.pipe.set_state(Gst.State.PAUSED)
    r.pipe.get_state(2 * S)
    _seen["paused"] = r.prop(0, "backlog-window")
    r.pipe.set_state(Gst.State.PLAYING)


print("\n--- mpegtsmux: (M9) PLAYING -> PAUSED ends an open window ---")
_seen.clear()
eos, reads = _run_video([(0, 75, 300), (75, 80, 500), _note("open"), _pause_play], end_ms=3400)
check(f"pause: the window open on the rejoin ({_seen.get('open')}), closed by the pause "
      f"({_seen.get('paused')})", _seen.get("open") is True and _seen.get("paused") is False)
r.stop()

print("\n--- mpegtsmux: (M10) a GAP rejoin while a used window is open closes it ---")
# The window opened at 3.5 s and kept the backlog out; a second absence ended by a GAP at 3.9 s
# must close it, so the 680 ms of stale content that follows counts (B-81; over the 0.5 s span).
_seen.clear()
eos, reads = _run_video([(0, 75, 300), (75, 80, 500), _note("open"), lambda: r.sleep_until(r.at(3900)),
                         _sink_event(lambda: Gst.Event.new_gap(r.at(3360), 40 * MS)), _note("gap"),
                         (85, 102, 520), (106, 160, 300)], end_ms=6600)
check(f"GAP rejoin in an open window: open ({_seen.get('open')}), closed by the GAP rejoin "
      f"({_seen.get('gap')}), what follows lifts the target ({in_ms(r.prop(0, 'pace-target'))} ms); "
      f"EOS, no error", _seen.get("open") is True and _seen.get("gap") is False
      and r.prop(0, "pace-target") >= 450 * MS and eos and not r.errors)
r.stop()

print("\n--- mpegtsmux: (M11) an absence of 560 ms while a used window is open closes it ---")
# Silent from 3.66 s, absent from about 3.78 s, back at about 4.34 s: inside the first window's
# 1 s, but no stall: the window closes and the 740 ms late content counts (B-81).
_seen.clear()
eos, reads = _run_video([(0, 75, 300), (75, 80, 500), _note("open"), (90, 92, 740), _note("back"),
                         (92, 110, 740), (115, 200, 300)], end_ms=8000)
check(f"long absence in an open window: open ({_seen.get('open')}), closed on the return "
      f"({_seen.get('back')}), absent twice, the target takes its 740 ms "
      f"({in_ms(r.prop(0, 'pace-target'))} ms); EOS, no error",
      _seen.get("open") is True and _seen.get("back") is False and r.prop(0, "absences") == 2
      and r.prop(0, "pace-target") >= 650 * MS and eos and not r.errors)
r.stop()

# (S) MR-065 follow-up, B-259: a content hole (the OCC sim's splice) is no stall and no wait. The
# burn-in's video watch (toward no aggregator, a group of its own, held 600 ms by its cues as on
# the gate) feeds the muxer's video watch, beside a 302M input on time.
BURNIN = "mralignwatch name=bi aligner=burnin input=video seed-lateness=600000000"
HOLD = "queue min-threshold-buffers=16 max-size-buffers=0 max-size-time=0 max-size-bytes=0"


def _burnin(plan, end_ms, hold=False, props=None, member=False):
    """Input 0 the video by `plan` through the burn-in watch (and a chain held by 16 frames, as a
    decode/encode chain is), input 1 302M on time; `member`: input 2 another burn-in member, heard
    throughout. (EOS seen, [(clock, pts)] the burn-in pushed)."""
    global r
    chain = BURNIN + (" ! " + HOLD if hold else "")
    inputs = [{"caps": H264_AU, "chain": chain, "props": props or {}}, {}]
    if member:
        inputs.append({"chain": "mralignwatch name=bi2 aligner=burnin input=cue seed-lateness=600000000"})
    r = Rig("mpegtsmux", inputs)
    out = []

    def probe(_pad, info):
        out.append((r.now(), info.get_buffer().pts))
        return Gst.PadProbeReturn.OK
    r.pipe.get_by_name("bi").get_static_pad("src").add_probe(Gst.PadProbeType.BUFFER, probe)
    plans = {0: [("call", _video(0, plan)), ("eos",)], 1: [("rt", 0, end_ms // 10, 0), ("eos",)]}
    if member:
        plans[2] = [("rt", 0, end_ms // 10, 100), ("eos",)]
    r.run(plans)
    eos = r.wait(lambda: r.eos_at is not None)
    return eos, out


def _late(out, a_ms, b_ms):
    """Median of how late the burn-in pushed its units of content a..b ms (ns)."""
    return median([t - p for t, p in out if r.at(a_ms) <= p < r.at(b_ms)])


def _first_late(out, ms):
    return next((t - p for t, p in out if p == r.at(ms)), None)


def _wait(out, a_ms, b_ms):
    """The longest wait between two of the burn-in's pushes of content a..b ms (ns)."""
    ts = [t for t, p in out if r.at(a_ms) <= p < r.at(b_ms)]
    return max((b - a for a, b in zip(ts, ts[1:])), default=None)


print("\n--- burn-in: (S1) a 200 ms hole keeps the frame step, and the lead is given back ---")
# The gate's splice: units 75-79 (content 3.0-3.2 s) never come. The unit after the hole goes out
# one step after the last, 200 ms ahead of its pace; that lead falls by 1/50 of each step, ~10 s.
eos, out = _burnin([(0, 75, 100), (80, 350, 100)], 14000)
warm, first = _late(out, 1000, 2960), _first_late(out, 3200)
mid, end = _late(out, 7800, 8200), _late(out, 13400, 14000)
check(f"200 ms hole: no pause (longest wait {in_ms(_wait(out, 2500, 4000))} ms), the unit after it "
      f"out 200 ms ahead ({in_ms(first)} ms late against {in_ms(warm)} ms)",
      _wait(out, 2500, 4000) <= 100 * MS and first is not None and first <= warm - 150 * MS)
check(f"200 ms hole: the lead given back, ~100 ms at 5 s ({in_ms(mid)} ms late), none at 10 s "
      f"({in_ms(end)} ms late)",
      mid is not None and abs(mid - (warm - 100 * MS)) <= 25 * MS
      and end is not None and abs(end - warm) <= 15 * MS)
check(f"200 ms hole: the muxer's video never absent ({r.prop(0, 'absences')}), nothing stale "
      f"({r.prop(0, 'stale-buffers')}); EOS, no error",
      r.prop(0, "absences") == 0 and r.prop(0, "stale-buffers") == 0 and eos and not r.errors)
r.stop()

print("\n--- burn-in: (S2) a 600 ms hole waits as before ---")
eos, out = _burnin([(0, 75, 100), (90, 200, 100)], 8000)
warm, first = _late(out, 1000, 2960), _first_late(out, 3600)
check(f"600 ms hole: waited out (longest wait {in_ms(_wait(out, 2500, 4500))} ms), the unit after "
      f"it at its pace ({in_ms(first)} ms late against {in_ms(warm)} ms); EOS, no error",
      _wait(out, 2500, 4500) >= 600 * MS and first is not None and abs(first - warm) <= 15 * MS
      and eos and not r.errors)
r.stop()

print("\n--- burn-in: (S2b) two holes within 10 s add up to 500 ms at most ---")
# 280 ms at 2.0 s is closed up; 320 ms at 4.28 s with ~235 ms of lead left would make 555: waited
# out, the lead it still has kept.
eos, out = _burnin([(0, 50, 100), (57, 107, 100), (115, 200, 100)], 8000)
warm, second = _late(out, 1000, 1960), _first_late(out, 4600)
check(f"two holes: the first closed up (longest wait {in_ms(_wait(out, 1500, 2500))} ms), the "
      f"second waited out ({in_ms(_wait(out, 4000, 5000))} ms), the lead kept "
      f"({in_ms(second)} ms late against {in_ms(warm)} ms); EOS, no error",
      _wait(out, 1500, 2500) <= 100 * MS and _wait(out, 4000, 5000) >= 320 * MS
      and second is not None and abs(second - (warm - 235 * MS)) <= 25 * MS and eos and not r.errors)
r.stop()

print("\n--- mpegtsmux: (S3) a present input's hole is gapped at its own time, the mux never waits ---")
# Input 0 100 ms late under a 600 ms pace, content 3.0-3.2 s missing: its next data is queued, so
# the hole goes as a GAP at 3.0 s + pace, not after W (250 ms here, as the gate's 121-233 ms).
r = Rig("mpegtsmux", [{"props": {"silence-floor": 250 * MS}}, {"props": {"seed-lateness": 600 * MS}}])
r.run({0: [("rt", 0, 300, 100), ("rt", 320, 600, 100), ("eos",)], 1: [("rt", 0, 600, 0), ("eos",)]})
eos = r.wait(lambda: r.eos_at is not None)
hole = [g for g in r.released(0, "gap") if r.at(2990) <= g[2] <= r.at(3010)]
gap = out_gap(r, 2500, 4500)
check(f"present hole: a GAP from 3.0 s ({len(hole)}) pushed at the pace "
      f"({in_ms(hole[0][1] - hole[0][2]) if hole else None} ms after its time), never absent "
      f"({r.prop(0, 'absences')})",
      hole and abs(hole[0][1] - hole[0][2] - 600 * MS) <= SLACK and r.prop(0, "absences") == 0)
check(f"present hole: the mux never waits (longest wait between outputs {in_ms(gap)} ms); both "
      f"inputs' buffers written at their PTS, EOS, no error",
      gap is not None and gap <= 120 * MS and r.pes_ok(0, list(range(300)) + list(range(320, 600)))
      and r.pes_ok(1, range(600)) and eos and not r.errors)
r.stop()


def _pes_late(r, i, a_ms, b_ms):
    """(content ms, how late it left the mux, ns) of input i's PES of content a..b ms."""
    with r.lock:
        out = list(r.out)
    res = []
    for t, _p, _n, data, _c in out:
        for off in range(0, len(data) - 187, 188):
            p = data[off:off + 188]
            pid, afc = ((p[1] & 0x1F) << 8) | p[2], (p[3] >> 4) & 3
            if pid != PID0 + i or not p[1] & 0x40 or not afc & 1:
                continue
            h = (p[5 + p[4]:] if afc == 3 else p[4:])[9:14]
            pts = ((h[0] >> 1) & 7) << 30 | h[1] << 22 | (h[2] >> 1) << 15 | h[3] << 7 | h[4] >> 1
            rt = r.t0 + (pts - pts90(r.t0)) % WRAP * S // 90000
            if r.at(a_ms) <= rt < r.at(b_ms):
                res.append(((rt - r.t0) / MS, t - rt))
    return res


print("\n--- mpegtsmux: (S4) a splice through the burn-in and a 16-frame chain: D_e does not rise ---")
# The gate's chain: the burn-in watch, a chain held by frame count, the muxer's video watch (W at
# least 230 ms, as muy0d6's 228) and a 302M input. Before B-259 the burn-in paused for the hole,
# the chain stopped, and the mux held the 302M input for W: RIST D_e rose (1020 -> 1230).
_PY = os.path.normpath(os.path.join(_HERE, "..", "..", "..", "..", "plugins", "mpegts-core", "py"))
sys.path.insert(0, _PY)
import egress_core as ec  # noqa: E402

eos, out = _burnin([(0, 100, 100), (105, 250, 100)], 10000, hold=True,
                   props={"silence-floor": 230 * MS})
late = _pes_late(r, 1, 2000, 9000)
delay = ec.EgressDelay(ec.EgressConfig())
raises = [e for c, lam in late for e in delay.on_pes(lam, ec.EgressDelay.eps_ns(1200), int(c * MS))
          if e[0] == "d-e-raise"]
# The chain is 640 ms deep: the video's hole at 4.0 s meets the 302M input's content near 3.3 s.
before = max((lam for c, lam in late if c < 3000), default=None)
after = max((lam for c, lam in late if 3000 <= c < 5000), default=None)
check(f"splice: the 302M input's take at the splice (content 3-5 s) {in_ms(after)} ms against "
      f"{in_ms(before)} ms before, D_e {in_ms(delay.d_e)} ms with no raise ({len(raises)})",
      before is not None and after is not None and after <= before + 40 * MS and not raises)
check(f"splice: the muxer's video never absent ({r.prop(0, 'absences')}), nothing stale "
      f"({r.prop(0, 'stale-buffers')}); EOS, no error",
      r.prop(0, "absences") == 0 and r.prop(0, "stale-buffers") == 0 and eos and not r.errors)
r.stop()

print("\n--- burn-in: (S5) back after a 4.6 s outage: at its pace, nothing pulled ---")
# The hole is measured in content, not from the horizon the gaps moved on; an absence ends
# what the watch learnt of its step and lead.
eos, out = _burnin([(0, 75, 100), (190, 300, 100)], 12000)
bi = r.pipe.get_by_name("bi")
warm, first, later = _late(out, 1000, 2960), _first_late(out, 7600), _first_late(out, 8600)
check(f"4.6 s outage: absent ({bi.get_property('absences')}), back at its pace ({in_ms(first)} ms, "
      f"{in_ms(later)} ms 1 s on, against {in_ms(warm)} ms); EOS, no error",
      bi.get_property("absences") >= 1 and first is not None and abs(first - warm) <= 15 * MS
      and later is not None and abs(later - warm) <= 15 * MS and eos and not r.errors)
r.stop()

print("\n--- burn-in: (S5b) a 600 ms hole while another member is heard: absent, back at its pace ---")
eos, out = _burnin([(0, 75, 100), (90, 200, 100)], 8000, member=True)
bi = r.pipe.get_by_name("bi")
warm, first = _late(out, 1000, 2960), _first_late(out, 3600)
check(f"600 ms hole, a member heard: absent ({bi.get_property('absences')}), back at its pace "
      f"({in_ms(first)} ms against {in_ms(warm)} ms); EOS, no error",
      bi.get_property("absences") >= 1 and first is not None and abs(first - warm) <= 15 * MS
      and eos and not r.errors)
r.stop()

print("\n--- mpegtsmux: (S6) S3 through a language route's taginject: gapped, nothing pulled ---")
# The muxer builds `mralignwatch ! taginject ! mpegtsmux` for a language: the watch feeds the mux.
r = Rig("mpegtsmux", [{"props": {"silence-floor": 250 * MS}, "after": "taginject tags=language-code=nor"},
                      {"props": {"seed-lateness": 600 * MS}}])
r.run({0: [("rt", 0, 300, 100), ("rt", 320, 600, 100), ("eos",)], 1: [("rt", 0, 600, 0), ("eos",)]})
eos = r.wait(lambda: r.eos_at is not None)
hole = [g for g in r.released(0, "gap") if r.at(2990) <= g[2] <= r.at(3010)]
back = next((t - p for _k, t, p, _f in r.released(0) if p == r.at(3200)), None)
gap = out_gap(r, 2500, 4500)
check(f"language route: a GAP from 3.0 s ({len(hole)}), what follows at the pace ({in_ms(back)} ms "
      f"after its time, not 200 ms ahead), the mux never waits ({in_ms(gap)} ms); PES at their PTS, "
      f"EOS, no error",
      hole and back is not None and abs(back - 600 * MS) <= SLACK and gap is not None
      and gap <= 120 * MS and r.pes_ok(0, list(range(300)) + list(range(320, 600)))
      and r.pes_ok(1, range(600)) and eos and not r.errors)
r.stop()

print("\n--- burn-in: (S7) a lone unit between two 200 ms holes: both closed up ---")
# The step is not learnt across the first hole, so the second is a hole too.
eos, out = _burnin([(0, 75, 100), (80, 81, 100), (86, 200, 100)], 8000)
warm, second = _late(out, 1000, 2960), _first_late(out, 3440)
check(f"lone unit: no pause (longest wait {in_ms(_wait(out, 2500, 4000))} ms), the unit after the "
      f"second hole 400 ms ahead ({in_ms(second)} ms late against {in_ms(warm)} ms); EOS, no error",
      _wait(out, 2500, 4000) <= 100 * MS and second is not None
      and abs(second - (warm - 400 * MS)) <= 25 * MS and eos and not r.errors)
r.stop()

print("\n--- burn-in: (S8) two 200 ms holes 2 s apart fit under the cap: both closed up ---")
# 200 ms, ~35 ms given back over 44 steps, then 200 ms more: ~365 ms of lead, under 500.
eos, out = _burnin([(0, 75, 100), (80, 125, 100), (130, 250, 100)], 10000)
warm, second = _late(out, 1000, 2960), _first_late(out, 5200)
check(f"two holes under the cap: no pause (longest waits {in_ms(_wait(out, 2500, 4000))}, "
      f"{in_ms(_wait(out, 4500, 6000))} ms), the lead ~365 ms ({in_ms(second)} ms late against "
      f"{in_ms(warm)} ms); EOS, no error",
      _wait(out, 2500, 4000) <= 100 * MS and _wait(out, 4500, 6000) <= 100 * MS
      and second is not None and abs(second - (warm - 365 * MS)) <= 25 * MS and eos and not r.errors)
r.stop()

print()
if _failures:
    print(f"{len(_failures)} FAILURE(S) in gst_mralignwatch_element_test.py")
    sys.exit(1)
print("ALL gst_mralignwatch_element_test.py TESTS PASSED")
