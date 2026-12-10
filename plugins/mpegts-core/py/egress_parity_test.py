#!/usr/bin/env python3
"""mrts::EgressCore against its reference (ch. 15.4 B-222, WI-P5-2, p5-2b): `mrts_cli egress`
replays a recording as egress_core.py's CLI does, and its output bytes and every line it prints
(events, stats, counters, the output's digest) must equal egress_core.py's, on

  - every tests/fixtures/egress case with its clock file (a bus sidecar where it names one), and
    the non-sidecar ones again in 188- and 1000-byte buffers (a packet split across buffers);
  - generated streams (fixture_gen --ts egress): a D_e ramp, its max, audio-only (sparse PCR),
    no PCR PID, both, the error class's hold, a timeline change, the PCR PID moved to the audio
    (video PCRs on a non-PCR PID), a re-epoch moving E alone, lateness below 0 and past 60 s,
    unknown E with a PTP grandmaster, a bus silence, and syn-wrap-33bit with the wire's 2^33
    wrap mid-file, re-epoched back across it and forward again (both directions of the wrap),
    a dedicated PCR PID that never carries payload, two programmes sharing one PMT PID, known
    false with an eNs set, buffers spanning about 400 ms (lateness on the latest reading), the
    audio and a private ES listed before the video under PCR_PID 0x1FFF, a clock error past the
    50 ms cap, one and three adaptation-only packets behind a split header, a new PMT of a
    PCR-less programme, and a 4 ms gap.

Then each of egress_ref_test.py's mutants replays the cases, and parity must tell it from
mrts_cli. Fails without the built mrts_cli (make native): a gate must not pass on a skip (B-251).

Run:  python3 egress_parity_test.py
"""
import atexit
import json
import os
import shutil
import subprocess
import sys
import tempfile

import egress_core as ec
import egress_ref_test as rt

HERE = os.path.dirname(os.path.abspath(__file__))
CLI = os.path.join(HERE, "..", "native", "mrts", "mrts_cli")
FIX, EGRESS, MS, SEC, PKT = rt.FIX, rt.EGRESS, ec.MS, ec.SEC, ec.PKT

_failures = 0
_tmp = tempfile.mkdtemp(prefix="egress-parity-")
atexit.register(shutil.rmtree, _tmp, True)


def check(name, cond):
    global _failures
    print(("PASS " if cond else "FAIL ") + name)
    if not cond:
        _failures += 1


def _write(name, data, mode="wb"):
    path = os.path.join(_tmp, name)
    with open(path, mode) as f:
        f.write(data)
    return path


class Case:
    def __init__(self, name, ts_path, spec, bus=None, chunk=None):
        self.name, self.ts_path, self.spec, self.bus, self.chunk = name, ts_path, spec, bus, chunk
        with open(ts_path, "rb") as f:
            self.data = f.read()
        self.spec_path = _write(name + ".clock.json", json.dumps(spec), "w")
        self.bus_path = None
        if bus is not None:
            self.bus_path = _write(name + ".bus.jsonl", "".join(json.dumps(b) + "\n" for b in bus), "w")

    def ref(self):
        out, lines = ec.replay(self.data, self.spec, self.bus, self.chunk)
        return out, [ec.dump_line(x) for x in lines]

    def native(self):
        out_path = os.path.join(_tmp, self.name + ".out.ts")
        cmd = [CLI, "egress", self.ts_path, "--clock", self.spec_path, "--out", out_path]
        if self.bus_path:
            cmd += ["--bus", self.bus_path]
        if self.chunk:
            cmd += ["--chunk", str(self.chunk)]
        p = subprocess.run(cmd, capture_output=True, text=True)
        if p.returncode != 0:
            return None, ["rc %d: %s" % (p.returncode, p.stderr.strip())]
        with open(out_path, "rb") as f:
            return f.read(), p.stdout.splitlines()


def _gen(name, *args):
    return _write(name + ".ts", rt.gen(*args))


def _silence_bus(data, chunk=1316, lost_s=2):
    """Buffers of `chunk` bytes with about `lost_s` s of the middle never sent: a bus silence."""
    cut = len(data) // 2 // PKT * PKT
    skip = int(lost_s * len(data) / 8 / chunk) * chunk     # the stream is 8 s long
    return [{"off": o, "len": min(chunk, len(data) - o), "pts": None, "dts": None, "dur": None,
             "flags": 0} for o in range(0, len(data), chunk) if not cut - skip <= o < cut]


def _split_with_afs(data, n=3):
    """Every split video header followed by n adaptation-only packets on its PID and CC."""
    out = bytearray()
    for i in range(0, len(data), PKT):
        p = data[i:i + PKT]
        out += p
        pid = (p[1] & 0x1F) << 8 | p[2]
        if pid != 0x100 or not p[1] & 0x40:
            continue
        for _ in range(n):
            out += bytes((0x47, p[1] & 0x1F, p[2], 0x20 | (p[3] & 0x0F), 183, 0x00)) + b"\xff" * 182
    return bytes(out)


def _pmt_version_bump(data):
    """The PMT's version bumped from the middle on: a new PMT with the same streams."""
    pk = bytearray(data)
    pat = pmt_pid = None
    for i in range(0, len(pk), PKT):
        if (pk[i + 1] & 0x1F) << 8 | pk[i + 2] == 0 and pk[i + 1] & 0x40:
            s0 = i + 4 + 1 + pk[i + 4]
            pmt_pid = (pk[s0 + 10] & 0x1F) << 8 | pk[s0 + 11]
            break
    for i in range(len(pk) // 2 // PKT * PKT, len(pk), PKT):
        if (pk[i + 1] & 0x1F) << 8 | pk[i + 2] != pmt_pid or not pk[i + 1] & 0x40 or (pk[i + 3] & 0x30) != 0x10:
            continue
        s0 = i + 4 + 1 + pk[i + 4]
        n = 3 + ((pk[s0 + 1] & 0x0F) << 8 | pk[s0 + 2])
        pk[s0 + 5] = (pk[s0 + 5] & 0xC1) | ((((pk[s0 + 5] >> 1) + 1) & 0x1F) << 1)
        pk[s0 + n - 4:s0 + n] = ec.crc32_mpeg(bytes(pk[s0:s0 + n - 4])).to_bytes(4, "big")
    return bytes(pk)


def cases():
    out = []
    for fn in sorted(os.listdir(EGRESS)):
        if not fn.endswith(".clock.json"):
            continue
        name = fn[:-len(".clock.json")]
        with open(os.path.join(EGRESS, fn)) as f:
            sp = json.load(f)
        ts = os.path.join(FIX, sp["input"])
        bus = ec.read_bus(os.path.join(FIX, sp["bus"])) if sp.get("bus") else None
        out.append(Case("fx-" + name, ts, sp, bus))
        if bus is None:
            out.append(Case("fx-" + name + "-c188", ts, sp, None, 188))
            out.append(Case("fx-" + name + "-c1000", ts, sp, None, 1000))
    ramp = ((0, 200), (20000, 1000))
    g20 = _gen("g20", "--duration", "20")
    out.append(Case("gen-ramp", g20, rt.spec(lateness=ramp)))
    out.append(Case("gen-ramp-max", g20, rt.spec(lateness=ramp, config={"maxMs": 500})))
    out.append(Case("gen-audio-only", _gen("ga", "--audio-only"), rt.spec(), None, 376))
    out.append(Case("gen-no-pcr-pid", _gen("gn", "--pcr-pid", "none"), rt.spec()))
    out.append(Case("gen-audio-no-pcr", _gen("gan", "--audio-only", "--pcr-pid", "none"), rt.spec(), None, 564))
    out.append(Case("gen-error-hold", _gen("g16", "--duration", "16"), rt.spec(changes=[
        {"atMs": 2000, "clock": {"errorUs": 5000}}, {"atMs": 4000, "clock": {"errorUs": 1300}},
        {"atMs": 4500, "clock": {"errorUs": 5000}}])))
    g5 = _gen("g5", "--duration", "5")
    out.append(Case("gen-timeline", g5, rt.spec(changes=[
        {"atMs": 2500, "clock": {"timelineId": "0123456789abcdef"}}])))
    out.append(Case("gen-pcr-on-audio", _write("gpa.ts", rt.pcr_on_audio(rt.gen("--duration", "5"))[0]),
                    rt.spec()))
    out.append(Case("gen-reepoch-e-only", g5, rt.spec(changes=[
        {"atMs": 2500, "clock": {"eNs": str(rt.E1 + 2500 * MS)}}])))
    g10 = _gen("g10")
    out.append(Case("gen-lateness-cut", g10, rt.spec(lateness=(
        (0, 100), (2000, -500), (3000, -500), (4000, 61000), (6000, 61000), (7000, 100)))))
    out.append(Case("gen-unknown-e-ptp", g10, rt.spec(
        known=False, ptpDomain=0, gm="2ccf67.fffe.76e669", source=3, errorUs=None, changes=[
            {"atMs": 3000, "clock": {"known": True, "seq": 4}},
            {"atMs": 6000, "clock": {"gm": "2C-CF-67-FF-FE-76-E6-6A", "taiOffsetS": 300}}])))
    g8 = rt.gen("--duration", "8")
    out.append(Case("gen-silence", _gen("g8", "--duration", "8"), rt.spec(lateness=((0, 1100), (4000, 200))),
                    _silence_bus(g8)))
    out.append(Case("gen-dedicated-pcr", _write("gdp.ts", rt.dedicated_pcr(rt.gen("--duration", "20"))),
                    rt.spec(lateness=ramp)))
    out.append(Case("gen-shared-pmt-pid", _write("gsp.ts", rt.shared_pmt_pid(rt.gen("--duration", "3"))),
                    rt.spec()))
    out.append(Case("gen-unknown-e-set", g5, rt.spec(known=False)))
    out.append(Case("gen-lateness-clock", g20, rt.spec(lateness=ramp), None, 188 * 150))
    out.append(Case("gen-pcr-pid-order", _write("gpo.ts", rt.pcr_pid_none_reordered(
        rt.gen("--pcr-pid", "none", "--duration", "3"))), rt.spec()))
    out.append(Case("gen-eps-cap", _gen("g2", "--duration", "2"), rt.spec(errorUs=80000)))
    sa = _write("gsa.ts", rt.split_with_af(rt.fixture("syn-pes-header-split.ts"))[0])
    out.append(Case("gen-split-af", sa, rt.spec()))
    out.append(Case("gen-split-af-c188", sa, rt.spec(), None, 188))
    out.append(Case("gen-split-3af", _write("gs3.ts", _split_with_afs(rt.fixture("syn-pes-header-split.ts"))),
                    rt.spec()))
    out.append(Case("gen-no-pcr-new-pmt", _write("gnv.ts", _pmt_version_bump(rt.gen("--pcr-pid", "none",
                    "--duration", "5"))), rt.spec()))
    gm = rt.fixture("syn-gap-marker.ts")
    sd, sb = rt.small_gap(gm, ec.read_bus(os.path.join(FIX, "syn-gap-marker.bus.jsonl")))
    out.append(Case("gen-small-gap", _write("gsg.ts", sd),
                    rt.spec(lateness=((0, 1100), (2900, 1100), (2950, 200))), sb))
    burst = ((0, 1900), (1870, 30))                  # B-267: a start on a 1.9 s backlog
    out.append(Case("gen-start-skip-av", g10, rt.spec(lateness=burst)))
    out.append(Case("gen-start-skip-av-c188", g10, rt.spec(lateness=burst), None, 188))
    out.append(Case("gen-start-skip-budget", _gen("ga20", "--audio-only", "--duration", "20"),
                    rt.spec(lateness=((0, 9000), (12000, 0)))))
    out.append(Case("gen-start-skip-split", os.path.join(FIX, "syn-pes-header-split.ts"),
                    rt.spec(lateness=((0, 900), (300, 30)))))
    out.append(Case("gen-start-skip-split-af-c188", sa, rt.spec(lateness=((0, 900), (300, 30))), None, 188))
    out.append(Case("gen-start-skip-pause", _gen("ga10", "--audio-only", "--duration", "10"),
                    rt.spec(lateness=((0, 1900), (300, 1600), (302, 1900), (2170, 30)))))
    out.append(Case("gen-start-skip-interleaved", _write("giv.ts", rt.interleaved(rt.gen("--duration", "10"))),
                    rt.spec(lateness=burst)))
    dp = rt.dedicated_pcr(rt.gen("--duration", "10"))
    out.append(Case("gen-start-skip-dedicated-pcr", _write("gsd.ts", dp), rt.spec(lateness=burst)))
    out.append(Case("gen-start-skip-ttx-only", _write("gst.ts", rt.timing_stops(dp)), rt.spec(lateness=((0, 900),))))
    out.append(Case("gen-start-skip-scrambled", _write("gss.ts", rt.scrambled(rt.gen("--duration", "10"), 0x103)),
                    rt.spec(lateness=burst)))
    out.append(Case("gen-start-skip-off-house", _gen("ga10b", "--audio-only", "--duration", "10"),
                    rt.spec(lateness=((0, 1900), (5, 1900), (6, 61000)))))
    out.append(Case("gen-start-skip-duplicate", _write("gsu.ts", rt.duplicated(rt.gen("--duration", "10", "--audio-only"))),
                    rt.spec(lateness=burst)))
    out.append(Case("gen-start-skip-pcr-moved", _write("gsm.ts", rt.pcr_moved(rt.gen("--duration", "20"), 2 * SEC)),
                    rt.spec(lateness=((0, 9000), (12000, 0)))))
    a20 = rt.gen("--duration", "20", "--audio-only")
    out.append(Case("gen-start-skip-silence", _write("gsl.ts", a20), rt.spec(lateness=((0, 9000), (12000, 0))),
                    rt.silence_in(a20, 0.15, 0.20)))
    out.append(Case("gen-start-skip-flush", _write("gsf.ts", rt.split_cut(rt.fixture("syn-pes-header-split.ts"))),
                    rt.spec(lateness=((0, 700), (250, 30)))))
    wrap = os.path.join(FIX, "syn-wrap-33bit.ts")
    with open(wrap, "rb") as f:
        wd = f.read()
    pes = rt.Walk(wd).of("pes")
    e2 = rt.e_wrapping_at(pes[len(pes) // 2][2]["pts"])
    out.append(Case("wrap-mid", wrap, rt.spec(eNs=str(e2))))
    out.append(Case("wrap-back-forward", wrap, rt.spec(eNs=str(e2), changes=[
        {"atMs": 2000, "clock": {"eNs": str(e2 + 3 * SEC), "seq": 4}},
        {"atMs": 6000, "clock": {"eNs": str(e2 - 1 * SEC), "seq": 5}},
        {"atMs": 8000, "clock": {"eNs": str(e2 + 2 * SEC), "seq": 6}}]), None, 1000))
    return out


def main():
    if not os.path.exists(CLI):
        print("FAIL egress_parity_test: %s not built (make native)" % CLI)
        return 1
    cs = cases()
    refs = {}
    for c in cs:
        ro, rl = c.ref()
        no, nl = c.native()
        refs[c.name] = (no, nl)
        nbytes = -1 if no is None else sum(1 for a, b in zip(ro, no) if a != b) + abs(len(ro) - len(no))
        same_lines = rl == nl
        if not same_lines:
            k = next((i for i, (a, b) in enumerate(zip(rl + [""] * len(nl), nl + [""] * len(rl))) if a != b), 0)
            print("  %s line %d:\n    py  %s\n    cpp %s" % (c.name, k + 1, (rl + [""])[min(k, len(rl))],
                                                         (nl + [""])[min(k, len(nl))]))
        check("parity %s: 0 differing bytes (%d bytes), identical lines (%d)" % (c.name, len(ro), len(rl)),
              nbytes == 0 and same_lines)
    check("parity: at least 40 cases", len(cs) >= 40)
    for label, patch, _case in rt.MUTANTS:
        undo = patch()
        told = False
        try:
            for c in cs:
                try:
                    ro, rl = c.ref()
                except Exception:                 # a mutant that breaks the run is told too
                    told = True
                    break
                no, nl = refs[c.name]
                if ro != no or rl != nl:
                    told = True
                    break
        finally:
            undo()
        check("parity tells the mutant from mrts_cli: %s" % label, told)
    if _failures:
        print("\n%d FAILURE(S) in egress_parity_test" % _failures)
        return 1
    print("\nALL egress_parity_test TESTS PASSED")
    return 0


if __name__ == "__main__":
    sys.exit(main())
