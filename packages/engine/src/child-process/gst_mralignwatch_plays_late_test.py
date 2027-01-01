#!/usr/bin/env python3
"""mralignwatch plays-late (#919): a feed behind a Restamp ingest plays late, and the programme mixed with it
never waits. Two stages, as an N-1 mixer's fan-in and the audio mixer after it: the feed's input into mixer
m1; m1's output and the programme, each through its own input, into mixer m2, whose pace is what every later
stage would take on.

Every sample says which it is: the programme's index on the left, the feed's on the right (mono floats at a
low rate), so what was lost, repeated or moved is read off m2's output, not off the element's counters.

A pattern is a list of (arrival ms, stamp ms, duration ms). Skips (exit 0) without GStreamer, the elements or
the built plugin. `<file> <pattern file>...` plays pattern files ("arrival start duration" a line) instead."""
import array
import math
import os
import signal
import subprocess
import sys
import threading
import time

try:
    import gi

    gi.require_version("Gst", "1.0")
    from gi.repository import Gst
except (ImportError, ValueError) as exc:  # pragma: no cover - environment gate
    print(f"SKIP gst_mralignwatch_plays_late_test.py — GStreamer unavailable ({exc})")
    sys.exit(0)

Gst.init(None)
_HERE = os.path.dirname(os.path.abspath(__file__))
_PLUGINS = os.environ.get("MR_PLUGINS_DIR") or os.path.normpath(
    os.path.join(_HERE, "..", "..", "..", "..", "plugins"))
_SO = os.path.join(_PLUGINS, "mpegts-core", "native", "mrtshouse", "libgstmrtshouse.so")
if not os.path.exists(_SO):
    print(f"SKIP gst_mralignwatch_plays_late_test.py — {_SO} not built (make native)")
    sys.exit(0)
Gst.Plugin.load_file(_SO)
for _f in ("mralignwatch", "audiomixer", "appsrc", "fakesink"):
    if Gst.ElementFactory.find(_f) is None:
        print(f"SKIP gst_mralignwatch_plays_late_test.py — {_f} unavailable")
        sys.exit(0)

MS, S = Gst.MSECOND, Gst.SECOND
RATE = 4000                        # 4 samples a ms
PER_MS = RATE // 1000
CAPS = f"audio/x-raw,format=F64LE,rate={RATE},channels=2,layout=interleaved"
MIXER = "audiomixer name={0} force-live=false latency=0 start-time-selection=first ! capsfilter caps=\"{1}\""
G = 60                             # ms the mixer waits for a feed past its due time, at most
_failures = []


def check(name, cond):
    print(("PASS " if cond else "FAIL ") + name, flush=True)
    if not cond:
        _failures.append(name)


class Chain:
    """`feed`: the pattern; `props`: of the feed's input; `live`: [(ms, fn(chain))] run at those times."""

    def __init__(self, feed, props=None, secs=None, live=(), other=None):
        self.feed, self.live = sorted(feed), list(live)
        self.secs = secs if secs is not None else max(a for a, _s, _d in feed) / 1000 + 1.5
        props = {"plays-late": True, **(props or {})}
        text = (f"{MIXER.format('m1', CAPS)} ! mralignwatch name=aw2 aligner=m2 input=link silence-floor=500000000 ! m2. "
                f"{MIXER.format('m2', CAPS)} ! fakesink sync=false async=false "
                "mralignwatch name=aw1 aligner=m1 input=feed ! m1. "
                "mralignwatch name=awp aligner=m2 input=programme ! m2. ")
        if other is not None:
            text += "mralignwatch name=awo aligner=m1 input=other ! m1. "
        self.other = other
        self.pipe = Gst.parse_launch(text)
        self.aw1, self.aw2 = (self.pipe.get_by_name(n) for n in ("aw1", "aw2"))
        for k, v in props.items():
            if v is not False or self.aw1.find_property(k):
                self.aw1.set_property(k, v)
        self.src = {}
        for name, aw in (("feed", "aw1"), ("prog", "awp")) + ((("other", "awo"),) if other else ()):
            s = Gst.ElementFactory.make("appsrc", name)
            for k, v in (("is-live", True), ("format", Gst.Format.TIME), ("max-bytes", 0),
                         ("caps", Gst.Caps.from_string(CAPS))):
                s.set_property(k, v)
            self.pipe.add(s)
            s.link(self.pipe.get_by_name(aw))
            self.src[name] = s
        self.clock = Gst.SystemClock.obtain()
        self.clock.set_property("clock-type", Gst.ClockType.MONOTONIC)
        self.pipe.use_clock(self.clock)
        self.pipe.set_start_time(Gst.CLOCK_TIME_NONE)
        self.pipe.set_base_time(0)
        self.msgs, self.errors, self.out1, self.out2, self.reads = [], [], [], [], []
        self.lock = threading.Lock()
        self.pipe.get_bus().set_sync_handler(self._msg)
        self.pipe.get_by_name("m1").get_static_pad("src").add_probe(Gst.PadProbeType.BUFFER, self._out, self.out1)
        self.pipe.get_by_name("m2").get_static_pad("src").add_probe(Gst.PadProbeType.BUFFER, self._out, self.out2)
        self.sent, self.seg = [], None      # what left the feed's input: [(running from, to, is a gap)]
        self.aw1.get_static_pad("src").add_probe(
            Gst.PadProbeType.BUFFER | Gst.PadProbeType.EVENT_DOWNSTREAM, self._leaves)
        self.worst_sleep, self.fed = 0, None

    def now(self):
        return self.clock.get_time()

    def _msg(self, _bus, m):
        s = m.get_structure()
        if m.type == Gst.MessageType.ELEMENT and s and s.get_name() == "mralignwatch":
            f = {s.nth_field_name(j): s.get_value(s.nth_field_name(j)) for j in range(s.n_fields())}
            with self.lock:
                self.msgs.append((self.now(), m.src.get_name(), f))
        elif m.type == Gst.MessageType.ERROR:
            self.errors.append(m.parse_error()[0].message)
        return Gst.BusSyncReply.DROP

    def _out(self, _pad, info, into):
        b = info.get_buffer()
        into.append((self.now(), b.pts, b.extract_dup(0, b.get_size())))
        return Gst.PadProbeReturn.OK

    def _leaves(self, _pad, info):
        ev = info.get_event() if info.type & Gst.PadProbeType.EVENT_DOWNSTREAM else None
        if ev is None:
            b = info.get_buffer()
            a, d, gap = b.pts, b.duration, False
        elif ev.type == Gst.EventType.SEGMENT:
            self.seg = ev.parse_segment()
            return Gst.PadProbeReturn.OK
        elif ev.type == Gst.EventType.GAP:
            (a, d), gap = ev.parse_gap(), True
        else:
            return Gst.PadProbeReturn.OK
        at = self.seg.to_running_time(Gst.Format.TIME, a)
        self.sent.append((at, at + d, gap))
        return Gst.PadProbeReturn.OK

    def _push(self, name, start_ms, dur_ms, code):
        """`dur_ms` from stamp `start_ms`; the samples carry their own index on `code`'s side (1 up)."""
        if name == "feed":       # mrtsdemux reports a hole of more than two frames as a GAP before what follows
            if self.fed is not None and start_ms > self.fed + 2 * dur_ms:
                self.src[name].send_event(Gst.Event.new_gap(self.t0 + self.fed * MS, (start_ms - self.fed) * MS))
            self.fed = start_ms + dur_ms
        n, k = dur_ms * PER_MS, start_ms * PER_MS + 1
        v = array.array("d", bytes(16 * n))
        if code is not None:
            v[code::2] = array.array("d", range(k, k + n))
        b = Gst.Buffer.new_wrapped(v.tobytes())
        b.pts, b.duration = self.t0 + start_ms * MS, dur_ms * MS
        self.src[name].emit("push-buffer", b)

    def _sleep(self, t):
        while (d := t - self.now()) > 0:
            time.sleep(min(d / S, 0.02))
        self.worst_sleep = max(self.worst_sleep, -d)

    def _steps(self, items):
        for at_ms, fn in items:
            self._sleep(self.t0 + int(at_ms * MS))
            fn()

    def _poll(self):
        end = self.t0 + int(self.secs * S)
        while self.now() < end:
            self.reads.append((self.now(), self.aw1.get_property("pace"), self.aw2.get_property("pace")))
            time.sleep(0.05)

    def run(self):
        self.pipe.set_state(Gst.State.PLAYING)
        self.t0 = self.now() // (10 * MS) * (10 * MS) + 300 * MS
        plans = [[(a, lambda s=s, d=d: self._push("feed", s, d, 1)) for a, s, d in self.feed],
                 [(k * 10 + 2, lambda k=k: self._push("prog", k * 10, 10, 0)) for k in range(int(self.secs * 100))]]
        if self.other is not None:
            plans.append([(k * 10 + self.other(k * 10), lambda k=k: self._push("other", k * 10, 10, None))
                          for k in range(int(self.secs * 100))])
        if self.live:
            plans.append([(ms, lambda fn=fn: fn(self)) for ms, fn in self.live])
        ts = [threading.Thread(target=self._steps, args=(p,)) for p in plans] + [threading.Thread(target=self._poll)]
        for t in ts:
            t.start()
        for t in ts:
            t.join()
        time.sleep(0.3)
        self.final = {k: self.aw1.get_property(k) for k in ("stale-time", "absences", "pace", "anchor", "full-count")}
        by = [f["late-by"] for _t, src, f in self.msgs if src == "aw1" and "late-by" in f]
        self.final["late-by"] = by[-1] if by else 0
        self.final2 = {k: self.aw2.get_property(k) for k in ("stale-time", "absences", "pace")}
        self.pipe.set_state(Gst.State.NULL)
        return self

    # --- what came out ---

    def seams(self):
        """The most two neighbours that left the feed's input overlap or leave open, in ms."""
        return max((abs(b[0] - a[1]) for a, b in zip(self.sent, self.sent[1:])), default=0) / MS

    def by(self):
        """The feed's `late-by` over time: [(ms, ms)]."""
        return [((t - self.t0) / MS, f["late-by"] / MS) for t, src, f in self.msgs if src == "aw1" and "late-by" in f]

    def late1(self, a_ms=500, b_ms=None):
        """How late m1's output left, at most, in ms of its content a..b."""
        v = [t - p for t, p, _d in self.out1
             if p >= self.t0 + a_ms * MS and (b_ms is None or p < self.t0 + b_ms * MS)]
        return max(v) / MS if v else None

    def late1p(self, q):
        v = sorted(t - p for t, p, _d in self.out1 if p >= self.t0 + 500 * MS)
        return v[int((len(v) - 1) * q)] / MS if v else 0

    def late2(self, a_ms=500):
        """How late m2's output left, at most, in ms, from content a_ms to the programme's last: what its
        listeners wait."""
        return max((t - p for t, p, _d in self.out2
                    if self.t0 + a_ms * MS <= p < self.t0 + (self.secs * 1000 - 100) * MS), default=0) / MS

    def pace2(self, a_ms=0):
        return max((p2 for t, _p1, p2 in self.reads if t >= self.t0 + a_ms * MS), default=0) / MS

    def track(self, side):
        """[(content ms, out ms, length ms)]: the runs of consecutive samples on `side` of m2's output."""
        res = []
        for _t, pts, data in self.out2:
            v = array.array("d", data)[side::2]
            at = round((pts - self.t0) * RATE / S)
            j, n = 0, len(v)
            while j < n:
                x = v[j]
                if x < 1 or x != int(x):
                    j += 1
                    continue
                k = j + 1
                while k < n and v[k] == x + (k - j):
                    k += 1
                if res and res[-1][0] + res[-1][2] == x and res[-1][1] + res[-1][2] == at + j:
                    res[-1][2] += k - j
                elif k - j > 1:
                    res.append([x, at + j, k - j])
                j = k
        return [((c - 1) / PER_MS, o / PER_MS, n / PER_MS) for c, o, n in res]

    def spliced(self):
        """Cuts in the voice with no fade: content left out with under 5 ms between its two sides."""
        tr = self.track(1)
        return sum(1 for (c0, o0, n0), (c1, o1, _n) in zip(tr, tr[1:])
                   if (o1 - c1) - (o0 - c0) < -1 and o1 - (o0 + n0) < 5)

    def prog_bad(self, a_ms=500, b_ms=None):
        """Programme ms lost or repeated at m2, from content a_ms on."""
        b_ms = b_ms if b_ms is not None else self.secs * 1000 - 800
        tr = [(c, o, n) for c, o, n in self.track(0) if c + n > a_ms and c < b_ms]
        if not tr:
            return b_ms - a_ms
        bad = max(tr[0][0] - a_ms, 0) + max(b_ms - tr[-1][0] - tr[-1][2], 0)
        for (c0, o0, n0), (c1, o1, _n1) in zip(tr, tr[1:]):
            bad += abs(c1 - (c0 + n0)) + abs((o1 - c1) - (o0 - c0))
        return bad

    def voice(self, a_ms=0):
        """The feed at m2: {lost: ms pushed that never came out, edges: the breaks in it, late: [(out ms,
        ms behind its stamp)], repeated}, of what has a stamp from `a_ms` on. A fade costs up to 5 ms a side of each edge, which is not `lost`."""
        tr = self.track(1)
        pushed = set()
        for _a, s, d in self.feed:
            if s >= a_ms:
                pushed.update(range(s, s + d))
        got = set()
        rep = 0
        for c, _o, n in tr:
            ms = range(math.floor(c), math.ceil(c + n))
            rep += sum(1 for m in ms if m in got and c <= m and m + 1 <= c + n)
            got.update(ms)
        end = self.secs * 1000 - 800
        lost, run, last = 0, 0, None
        played_to = max((c + n for c, _o, n in tr), default=0)
        for m in sorted(x for x in pushed if x not in got and x < played_to):
            if last is not None and m == last + 1:
                run += 1
            else:
                lost += max(run - 11, 0)
                run = 1
            last = m
        lost += max(run - 11, 0)
        return {"lost": lost, "edges": len(tr), "late": [(o, o - c) for c, o, _n in tr], "repeated": rep,
                "to": played_to, "end": end}

    def line(self):
        v = self.voice()
        late = [x for _o, x in v["late"]]
        return (f"m1 late {self.late1p(.5):5.1f} {self.late1p(.99):5.1f} {self.late1():6.1f} | m2 pace {self.pace2():6.1f} late {self.late2():6.1f} | programme bad {self.prog_bad():6.1f} | "
                f"voice lost {v['lost']:6d} rep {v['repeated']:4d} late max {max(late, default=0):7.1f} end {late[-1] if late else 0:7.1f} "
                f"edges {v['edges']:4d} | stale {self.final['stale-time'] / MS:7.1f} abs {self.final['absences']} "
                f"late-by {self.final.get('late-by', 0) / MS:7.1f} | sleep {self.worst_sleep / MS:5.1f} err {len(self.errors)}")


def read_pattern(path, secs):
    out = []
    with open(path) as f:
        for ln in f:
            p = ln.split()
            if ln.startswith("#") or len(p) < 3:
                continue
            a, s, d = int(p[0]), int(p[1]), int(p[2])
            if a < secs * 1000:
                out.append((a, s, d))
    return out


def play(paths):
    secs, flag = float(os.environ.get("SECS", "60")), os.environ.get("FLAG", "1") == "1"
    jobs = int(os.environ.get("JOBS", "8"))

    def one(p):
        c = Chain(read_pattern(p, secs), {} if flag else {"plays-late": False}, secs=secs)
        return p, c.run()
    for i in range(0, len(paths), jobs):
        got, ts = {}, []
        for p in paths[i:i + jobs]:
            t = threading.Thread(target=lambda p=p: got.__setitem__(p, one(p)[1]))
            t.start()
            ts.append(t)
        for t in ts:
            t.join()
        for p in paths[i:i + jobs]:
            print(f"{os.path.basename(p)[:-4][:38]:38s} {got[p].line()}", flush=True)


# --- feeds: [(arrival, stamp, length)] in ms -----------------------------------------------------------

def talk(secs, late=5, ms=20, pauses=()):
    """Sound for `secs` in pieces of `ms`, each `late` (a number, or a function of its stamp) after its
    stamp and none before the one it follows; none for what is in `pauses` [(from, to)]."""
    f, at, out = late if callable(late) else lambda _t: late, 0, []
    for t in range(0, int(secs * 1000), ms):
        if not any(a <= t < b for a, b in pauses):
            at = max(t + f(t), at)
            out.append((at, t, ms))
    return out


def stall(feed, a, b, speed=None):
    """The link stops at `a`; what it held comes at `b`, at once or at `speed` times its own pace."""
    out, k = [], 0
    for at, s, d in sorted(feed):
        if at >= a:
            at = max(at, b + (k * d / speed if speed else 0))
            k += 1
        out.append((at, s, d))
    return out


def until(a, b, late, then=5):
    return lambda t: late if a <= t < b else then


def jump(feed, at, by):
    """From `at` on the sender's stamps are `by` later; what is sent when stays."""
    return [(x, s + by if s >= at else s, d) for x, s, d in feed]


def batches(feed, a, b, every):
    """Between `a` and `b` the link delivers every `every` ms only."""
    return [((math.floor((x - a) / every) + 1) * every + a if a <= x < b else x, s, d) for x, s, d in feed]


def near(x, want, off):
    return abs(x - want) <= off


# What holds in every case: the programme whole and on time, by its own clock too, the stages behind without
# the feed's lateness, no overlap or hole in what the feed's input hands the mixer, and no cut in the voice
# without its fades.
PACE2, LATE2 = 70, 100


def holds(c, from_ms=500):
    own = c.worst_sleep / MS         # what this test pushed late itself
    return (c.prog_bad() <= 1 and c.pace2() <= PACE2 and c.late2(from_ms) <= LATE2 + own and c.seams() <= 1
            and not c.spliced() and not c.errors, f"{c.line()} | seams {c.seams():.1f} spliced {c.spliced()}")


def expect(lost=(0, 0), end=None, most=None, twice=0):
    """`lost`: voice lost, ms from..to; `end`: how late it plays at the end, ms from..to; `most`: ever;
    `twice`: stamps sent twice."""
    def judge(c):
        ok, text = holds(c)
        v = c.voice()
        late = [x for _o, x in v["late"]]
        ok = ok and lost[0] <= v["lost"] <= lost[1] and v["repeated"] <= twice and bool(late) and min(late) >= -1
        own = c.worst_sleep / MS     # what this test pushed late itself
        ok = ok and (end is None or end[0] <= late[-1] <= end[1] + own) and (most is None or max(late) <= most + own)
        ok = ok and (end is None or near(c.final["late-by"] / MS, late[-1], 8))
        return ok, text
    return judge


def past_ceiling(c):
    """Past 4 s late it is gapped and set to its new time, as any input: some voice goes, and it is heard again."""
    ok, text = holds(c)
    v = c.voice()
    return ok and v["lost"] <= 6000 and v["to"] >= max(s for _a, s, _d in c.feed) - 2000, text


def whole(c):
    """The voice whole, whatever another input of its mixer makes that one wait."""
    return c.voice()["lost"] == 0 and c.prog_bad() <= 1 and c.seams() <= 1 and not c.spliced(), c.line()


def today(c):
    """Off: the next stage takes the feed's lateness on, as before #919, and nothing says `late-by`."""
    return c.pace2() > 400 and c.prog_bad() <= 1 and not c.by(), c.line()


def on_late(c):
    down = [p1 for t, p1, _p2 in c.reads if t >= c.t0 + 6500 * MS]
    before = [p1 for t, p1, _p2 in c.reads if c.t0 + 5500 * MS < t < c.t0 + 5900 * MS]
    ok = min(before) > 500 * MS and max(down) <= 20 * MS and c.voice(5000)["lost"] == 0
    return ok and c.prog_bad() <= 1 and c.seams() <= 1, (
        f"{c.line()} | own pace {min(before) / MS:.0f} ms, then {max(down) / MS:.0f} ms")


def off_late(c):
    after = [p1 for t, p1, _p2 in c.reads if t >= c.t0 + 8500 * MS]
    ok = min(after) > 500 * MS and c.final["stale-time"] <= 640 * MS and near(c.voice()["late"][-1][1], 0, 1)
    # The first piece in its own time again may begin before the last one that was late ended.
    return ok and c.prog_bad() <= 1 and c.seams() < 20, f"{c.line()} | own pace then {min(after) / MS:.0f} ms"


def set_late(on):
    return lambda c: c.aw1.set_property("plays-late", on)


STUTTER = batches(talk(11), 2000, 7700, 380)
CASES = [
    # name, feed, Chain's own arguments, judge
    ("off, the default: the stages behind wait for a late feed, as ever", talk(8, until(2000, 6000, 600)),
     {"props": {"plays-late": False}}, today),
    ("a feed on time plays when it comes", talk(6), {}, expect(end=(0, 20))),
    ("a feed early by 580 ms, with pauses, keeps its stamps",
     talk(8, -580, pauses=[(2000, 2300), (4000, 5500)]), {}, expect(end=(0, 1), most=1)),
    ("pieces of 43, 64 and 100 ms on time", talk(4, 5, 43), {}, expect(end=(0, 45))),
    ("... 64", talk(4, 5, 64), {}, expect(end=(0, 45))),
    ("... 100", talk(4, 5, 100), {}, expect(end=(0, 45))),
    ("late by 600 ms for 4 s: all of it heard, late, and it stays so", talk(9, until(2000, 6000, 600)), {},
     expect(end=(520, 610))),
    ("... a pause of 400 ms in the talk takes that much off", talk(10, until(2000, 6000, 600), pauses=[(7500, 7900)]), {},
     expect(end=(120, 215))),
    ("... a pause while it is late is no reason to drop anything", talk(9, until(2000, 20000, 600), pauses=[(4000, 4300)]), {},
     expect(end=(520, 610))),
    ("later and later, by 650 ms over 6 s", talk(10, lambda t: 5 + min(max(t - 2000, 0), 6000) * 650 // 6000), {},
     expect(end=(560, 660))),
    ("a stutter, a delivery every 380 ms for 6 s: nothing lost", STUTTER, {}, expect(end=(0, 400))),
    ("... in pieces of 100 ms", batches(talk(11, 5, 100), 2000, 8000, 300), {}, expect(end=(0, 420))),
    ("a break of 2 s: what it held up is discarded once, the voice is back in time",
     stall(talk(8), 2000, 4000), {}, expect(lost=(1900, 2000), end=(0, 60))),
    ("... its backlog at twice the pace of speech", stall(talk(11), 2000, 4000, 2), {},
     expect(lost=(1850, 2000), end=(0, 60))),
    ("... in two parts, 300 ms of sound between", stall(stall(talk(10), 2000, 3000), 3300, 4300), {},
     expect(lost=(900, 1000), end=(0, 60))),
    ("a break of a feed that was late by itself: only what the break added goes",
     stall(talk(12, until(2000, 20000, 600)), 6000, 7500), {}, expect(lost=(1300, 1500), end=(560, 660))),
    ("a break of a feed early by 580 ms: what the break added goes, no more, and it is never ahead",
     stall(talk(10, -580), 4000, 5000), {}, expect(lost=(380, 440), end=(0, 30))),
    ("a step to 600 ms late, its mixer waiting for another input just then: no break's backlog, the voice whole",
     talk(9, until(2000, 20000, 600)), {"other": lambda t: 300 if t >= 2300 else 2}, whole),
    ("a delivery every 450 ms, under a break once its rhythm is known: nothing lost",
     batches(talk(12), 2000, 8750, 450), {}, expect(end=(0, 470))),
    ("... every 600 ms, each a break: what the last left is discarded once",
     batches(talk(12), 2000, 9200, 600), {}, expect(lost=(500, 620), end=(0, 60))),
    ("silence of 4 s, absent, and back: nothing lost, late by one piece of the silence at most",
     talk(9, 5, pauses=[(2000, 6000)]), {}, expect(end=(0, 30))),
    ("stamps back by 500 ms: plays on, late by it", jump(talk(7), 3000, -500), {}, expect(end=(440, 520), twice=500)),
    ("stamps forward by 2 s: in time at once", jump(talk(7), 3000, 2000), {}, expect(end=(0, 1))),
    ("later and later past the 4 s ceiling: the stages behind never take it on",
     talk(13, lambda t: 5 + max(t - 1500, 0) * 2 // 5), {"secs": 16}, past_ceiling),
    ("... and about it, 3.96 and 4.04 s late by turns",
     talk(18, lambda t: 5 + max(t - 1500, 0) * 3 // 5 if t < 8100 else 4040 if t // 200 % 2 else 3960), {"secs": 22},
     past_ceiling),
    ("another input of its mixer late by 300 ms, which waits for it: the voice stays whole",
     talk(8), {"other": lambda t: 300 if 2000 <= t < 5000 else 2}, whole),
    ("a feed 1.5 s late from its first sound, switched on 150 ms after it: the stages behind never take it on",
     [x for x in talk(12, 1500) if x[1] >= 2000], {"live": [(3650, set_late(True))], "props": {"plays-late": False}},
     lambda c: holds(c, 3000)),
    ("switched on while the feed is 600 ms late: its mixer stops waiting for it at once",
     talk(10, until(2000, 20000, 600)), {"live": [(6000, set_late(True))], "props": {"plays-late": False}}, on_late),
    ("switched off while it plays late: what is late then is discarded once, and it is waited for",
     talk(11, until(2000, 20000, 600)), {"live": [(5000, set_late(False))]}, off_late),
]


def cases():
    jobs, got = int(os.environ.get("JOBS", "6")), {}
    todo = list(enumerate(CASES))
    lock = threading.Lock()

    def worker():
        while True:
            with lock:
                if not todo:
                    return
                i, (_name, feed, more, _judge) = todo.pop(0)
            got[i] = Chain(feed, **more).run()
    ts = [threading.Thread(target=worker) for _ in range(jobs)]
    for t in ts:
        t.start()
    for t in ts:
        t.join()
    for i, (name, _feed, _more, judge) in enumerate(CASES):
        ok, text = judge(got[i])
        check(f"{name} ({text})", ok)


def no_audio_mixer():
    """Toward anything but an audio aggregator the flag does nothing: a late feed keeps its stamps."""
    pipe = Gst.parse_launch(f'appsrc name=s is-live=true format=time caps="{CAPS}" ! '
                            "mralignwatch name=aw aligner=x plays-late=true ! fakesink name=k sync=false async=false")
    clock, seg, moved, by = Gst.SystemClock.obtain(), [None], [], []
    pipe.use_clock(clock)
    pipe.set_start_time(Gst.CLOCK_TIME_NONE)
    pipe.set_base_time(0)

    def out(_pad, info):
        if info.type & Gst.PadProbeType.BUFFER:
            b = info.get_buffer()
            moved.append(seg[0].to_running_time(Gst.Format.TIME, b.pts) - b.pts)
        elif info.get_event().type == Gst.EventType.SEGMENT:
            seg[0] = info.get_event().parse_segment()
        return Gst.PadProbeReturn.OK

    def msg(_bus, m):
        st = m.get_structure()
        if m.type == Gst.MessageType.ELEMENT and st and st.has_field("late-by"):
            by.append(st.get_value("late-by"))
        return Gst.BusSyncReply.DROP
    pipe.get_bus().set_sync_handler(msg)
    pipe.get_by_name("k").get_static_pad("sink").add_probe(
        Gst.PadProbeType.BUFFER | Gst.PadProbeType.EVENT_DOWNSTREAM, out)
    pipe.set_state(Gst.State.PLAYING)
    t0 = clock.get_time() + 100 * MS
    for at_ms, start, dur in talk(3, until(1000, 3000, 600)):
        while (d := t0 + at_ms * MS - clock.get_time()) > 0:
            time.sleep(d / S)
        b = Gst.Buffer.new_wrapped(bytes(16 * dur * PER_MS))
        b.pts, b.duration = t0 + start * MS, dur * MS
        pipe.get_by_name("s").emit("push-buffer", b)
    time.sleep(0.1)
    pipe.set_state(Gst.State.NULL)
    check(f"toward no audio aggregator it changes nothing and says nothing: every stamp as it came ({len(moved)} buffers)",
          len(moved) > 100 and set(moved) == {0} and not by)


def frozen():
    """Our own process stands still for 400 ms: no lateness of the feed, nothing lost."""
    child = subprocess.Popen([sys.executable, __file__, "--freeze"], stdout=subprocess.PIPE, text=True)
    child.stdout.readline()
    time.sleep(3)
    child.send_signal(signal.SIGSTOP)
    time.sleep(0.4)
    child.send_signal(signal.SIGCONT)
    text = child.stdout.read().strip()
    child.wait()
    check(f"the whole process stopped for 400 ms: nothing of the voice lost, and not late after ({text})",
          text.startswith("ok"))


if __name__ == "__main__" and sys.argv[1:] == ["--freeze"]:
    print("go", flush=True)
    c = Chain(talk(7)).run()
    v = c.voice()
    print("ok" if v["lost"] == 0 and v["late"][-1][1] <= 20 and c.prog_bad() <= 1 else "bad", c.line())
    sys.exit(0)
if __name__ == "__main__" and len(sys.argv) > 1:
    play(sys.argv[1:])
    sys.exit(0)
if __name__ == "__main__":
    cases()
    no_audio_mixer()
    frozen()
    print(f"{len(_failures)} failed" if _failures else "all passed")
    sys.exit(1 if _failures else 0)
