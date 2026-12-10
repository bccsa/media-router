// ts_egress (WI-P5-2, p5-2b, B-222): mrts::EgressCore and EgressDelay on generated streams, one
// case per rule of plan ch. 9; the input is never written. Byte parity with py/egress_core.py
// is egress_parity_test.py's.
#include <algorithm>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <deque>
#include <functional>
#include <map>
#include <set>
#include <string>
#include <vector>

#include "../ts_egress.h"
#include "../ts_gap.h"
#include "../ts_house.h"
#include "check.h"
#include "ts_gen.h"

using namespace mrts;
using ts_gen::Bytes;

namespace {

constexpr int64_t MS = 1000000, SEC = 1000000000;
constexpr int64_t E1 = 1760283215123456789LL;    // a TAI - MONOTONIC of 2025

ClockDecl clock_e(int64_t e = E1) {
    ClockDecl c;
    c.e_ns = e;
    c.seq = 3;
    c.known = c.traceable = c.disciplined = true;
    c.source = hcdesc::SYNC_NTP;
    c.tai_offset_s = 37;
    c.error_us = 1200;
    return c;
}

int64_t floor_div128(__int128 a, __int128 b) {
    __int128 q = a / b;
    if (a % b != 0 && ((a < 0) != (b < 0))) q -= 1;
    return (int64_t)q;
}

// The content clock of a recording (py/egress_core.py content_anchors): the first PCR PID's
// PCRs - 1 h, else the first timing PID's DTS/PTS, linear by byte offset, held outside.
struct Content {
    std::vector<std::pair<int64_t, int64_t>> pts;
    explicit Content(const Bytes& d) {
        int pcr_pid = -1;
        for (size_t o = 0; o + PKT <= d.size() && pcr_pid < 0; o += PKT)
            if (read_pcr(d.data() + o) >= 0) pcr_pid = ts_pid(d.data() + o);
        int64_t last = 0, u = 0;
        bool have = false;
        int tpid = -1;
        for (size_t o = 0; o + PKT <= d.size(); o += PKT) {
            const uint8_t* p = d.data() + o;
            if (pcr_pid >= 0) {
                const int64_t v = read_pcr(p);
                if (ts_pid(p) != pcr_pid || v < 0) continue;
                int64_t dd = ((v - last) % PCR_MODULO + PCR_MODULO) % PCR_MODULO;
                u = have ? u + (dd > PCR_MODULO / 2 ? dd - PCR_MODULO : dd) : v;
                last = v;
                have = true;
                pts.emplace_back((int64_t)o, pcr27_to_ns(u) - 3600 * SEC);
                continue;
            }
            uint8_t b[PKT];
            std::memcpy(b, p, PKT);
            PacketView v;
            parse_packet(b, &v);
            PesHeader h;
            if (!v.pusi || v.payload_off >= PKT || !parse_pes_header(b + v.payload_off, PKT - v.payload_off, &h) ||
                !h.complete || h.pts < 0 || !((h.sid & 0xF0) == 0xE0 || (h.sid & 0xE0) == 0xC0))
                continue;
            if (tpid < 0) tpid = v.pid;
            if (v.pid != tpid) continue;
            const int64_t t = h.dts >= 0 ? h.dts : h.pts;
            u = have ? u + fold33(t - last) : t;
            last = t;
            have = true;
            pts.emplace_back((int64_t)o, pts90k_to_ns(u) - 3600 * SEC);
        }
    }
    int64_t at(int64_t off) const {
        if (pts.empty()) return 0;
        size_t k = 0;
        while (k < pts.size() && pts[k].first <= off) k++;
        if (k == 0) return pts[0].second;
        if (k == pts.size()) return pts.back().second;
        const auto &a = pts[k - 1], &b = pts[k];
        return a.second + floor_div128((__int128)(b.second - a.second) * (off - a.first), b.first - a.first);
    }
};

struct OffClock : ClockReader {
    std::function<int64_t(int64_t)> now;
    int64_t off = 0;
    int64_t read(size_t i) const override { return now(off + (int64_t)i * PKT); }
};

struct Change {
    int64_t at_ns;                               // content since the first anchor
    std::function<void(ClockDecl&)> edit;
};

// A replay as the CLI's: `chunk`-byte buffers, now = content + lateness(content - first).
struct Run {
    Bytes out;
    std::vector<EgressEvent> ev;
    std::vector<EgressStats> st;
    EgressCounters counters;
    bool input_kept = true;                      // every buffer's bytes unchanged by process()
    bool apply_ok = true;                        // edits in index order, inserts first
};

Run replay(const Bytes& in, std::function<int64_t(int64_t)> lateness, size_t chunk = 1316,
           const ClockDecl& clock0 = clock_e(), const EgressConfig& cfg = EgressConfig(),
           std::vector<Change> changes = {}) {
    Run r;
    const Content content(in);
    const int64_t c0 = content.pts.empty() ? 0 : content.pts[0].second;
    OffClock clk;
    clk.now = [&](int64_t off) {
        const int64_t c = content.at(off);
        return c + lateness(c - c0);
    };
    EgressCore core(cfg);
    ClockDecl clock = clock0;
    core.set_clock(clock);
    for (size_t off = 0; off < in.size(); off += chunk) {
        while (!changes.empty() && content.at((int64_t)off) - c0 >= changes.front().at_ns) {
            changes.front().edit(clock);
            core.set_clock(clock);
            changes.erase(changes.begin());
        }
        const size_t n = std::min(chunk, in.size() - off);
        const Bytes before(in.begin() + off, in.begin() + off + n);
        clk.off = (int64_t)off;
        const EgressResult& res = core.process(in.data() + off, n, clk.now((int64_t)off), clk);
        r.input_kept = r.input_kept && std::equal(before.begin(), before.end(), in.begin() + off);
        uint32_t last = 0;
        bool own = false;
        for (const EgressEdit& e : res.edits()) {
            if (e.index < last || (e.index == last && own)) r.apply_ok = false;
            own = e.op != EgressEdit::Op::insert;
            last = e.index;
        }
        res.apply(r.out);
        for (const EgressEvent& e : core.take_events()) r.ev.push_back(e);
    }
    core.flush(r.out);
    for (int p : core.programs()) {
        EgressStats s;
        core.stats(p, &s);
        r.st.push_back(s);
    }
    r.counters = core.counters();
    return r;
}

std::function<int64_t(int64_t)> fixed(int64_t ms) {
    return [ms](int64_t) { return ms * MS; };
}

// A ramp of (content ms, lateness ms) points, linear between, held outside.
std::function<int64_t(int64_t)> ramp(std::vector<std::pair<int64_t, int64_t>> p) {
    return [p](int64_t c) {
        if (c <= p[0].first * MS) return p[0].second * MS;
        for (size_t k = 1; k < p.size(); k++) {
            if (c < p[k].first * MS) {
                const int64_t x0 = p[k - 1].first * MS, x1 = p[k].first * MS;
                return p[k - 1].second * MS + floor_div128((__int128)(p[k].second - p[k - 1].second) * MS * (c - x0), x1 - x0);
            }
        }
        return p.back().second * MS;
    };
}

int count(const std::vector<EgressEvent>& ev, EgressEvent::Kind k) {
    return (int)std::count_if(ev.begin(), ev.end(), [k](const EgressEvent& e) { return e.kind == k; });
}

// The records of an output TS in order: pes (a split header joined), pcr, pmt.
struct Rec {
    enum Kind { pes, pcr, pmt } kind;
    size_t idx;
    int pid;
    int64_t pts = -1, dts = -1, pcr27 = -1;
    uint8_t sid = 0;
    bool disc = false, af_only = false;
    uint8_t cc = 0;
    Pmt pmt_v;
    std::vector<uint8_t> section;
    Rec(Kind k, size_t i, int p) : kind(k), idx(i), pid(p) {}
};

struct Walk {
    std::vector<Rec> recs;
    std::vector<const uint8_t*> pkts;
    int pmt_pid = -1;
    explicit Walk(const Bytes& d) {
        for (size_t o = 0; o + PKT <= d.size(); o += PKT) pkts.push_back(d.data() + o);
        std::deque<TsPacket> pat;
        for (const uint8_t* p : pkts) {
            if (ts_pid(p) != PID_PAT) continue;
            TsPacket t;
            std::memcpy(t.b, p, PKT);
            pat.push_back(t);
            const auto progs = parse_pat(pat);
            if (!progs.empty()) {
                pmt_pid = progs[0].second;
                break;
            }
        }
        std::map<int, size_t> open;              // a PID's PUSI packet whose header continues
        for (size_t i = 0; i < pkts.size(); i++) {
            uint8_t b[PKT];
            std::memcpy(b, pkts[i], PKT);
            PacketView v;
            parse_packet(b, &v);
            if (v.af_pcr) {
                Rec r{Rec::pcr, i, v.pid};
                r.pcr27 = read_pcr(b);
                r.disc = v.af_discontinuity;
                r.af_only = v.payload_off >= PKT;
                r.cc = v.cc;
                recs.push_back(r);
            }
            if (v.pid == pmt_pid && v.pusi) {
                std::deque<TsPacket> one(1);
                std::memcpy(one[0].b, b, PKT);
                std::vector<uint8_t> sec;
                if (first_section(one, pmt_pid, sec)) {
                    Rec r{Rec::pmt, i, v.pid};
                    if (auto pm = parse_pmt(one, pmt_pid)) r.pmt_v = *pm;
                    r.section = sec;
                    recs.push_back(r);
                }
                continue;
            }
            if (v.payload_off >= PKT || v.pid == PID_PAT || v.pid == PID_NULL) continue;
            auto it = open.find(v.pid);
            if (it != open.end()) {
                uint8_t a[PKT];
                std::memcpy(a, pkts[it->second], PKT);
                PacketView va;
                parse_packet(a, &va);
                std::vector<uint8_t> buf(a + va.payload_off, a + PKT);
                buf.insert(buf.end(), b + v.payload_off, b + PKT);
                PesHeader h;
                if (!v.pusi && parse_pes_header(buf.data(), buf.size(), &h) && h.complete && h.pts >= 0) {
                    Rec r{Rec::pes, it->second, v.pid};
                    r.pts = h.pts, r.dts = h.dts, r.sid = h.sid;
                    recs.push_back(r);
                }
                open.erase(it);
            }
            if (!v.pusi) continue;
            PesHeader h;
            if (!parse_pes_header(b + v.payload_off, PKT - v.payload_off, &h)) continue;
            if (!h.complete) {
                open[v.pid] = i;
                continue;
            }
            if (h.pts < 0) continue;
            Rec r{Rec::pes, i, v.pid};
            r.pts = h.pts, r.dts = h.dts, r.sid = h.sid;
            recs.push_back(r);
        }
    }
    std::vector<Rec> of(Rec::Kind k, int pid = -1) const {
        std::vector<Rec> r;
        for (const Rec& x : recs)
            if (x.kind == k && (pid < 0 || x.pid == pid)) r.push_back(x);
        return r;
    }
};

bool decl_of(const Rec& pmt, HouseTimeDecl* d) { return hcdesc::find_in(pmt.pmt_v.program_info, d); }

int mrht_count(const std::vector<uint8_t>& pi) {
    int n = 0;
    for_each_descriptor(pi.data(), (int)pi.size(), [&](const Descriptor& d) {
        if (d.tag == 0x05 && d.len >= 4 && std::memcmp(d.data, "MRHT", 4) == 0) n++;
    });
    return n;
}

// --- the cases ---------------------------------------------------------------------------------

// Every output PES PTS/DTS is bus_to_net of its input's, PID by PID in order.
bool pes_mapped(const Bytes& in, const Bytes& out, int64_t e, bool* b_frames_ok = nullptr) {
    const Walk wi(in), wo(out);
    std::map<int, std::vector<Rec>> a, b;
    for (const Rec& r : wi.of(Rec::pes)) a[r.pid].push_back(r);
    for (const Rec& r : wo.of(Rec::pes)) b[r.pid].push_back(r);
    if (a.size() != b.size() || a.empty()) return false;
    bool bf = true;
    int behind = 0;
    for (auto& [pid, xs] : a) {
        const auto& ys = b[pid];
        if (xs.size() != ys.size()) return false;
        for (size_t k = 0; k < xs.size(); k++) {
            if (ys[k].pts != bus_to_net(xs[k].pts, NetEpoch{e})) return false;
            if ((xs[k].dts >= 0) != (ys[k].dts >= 0)) return false;
            if (xs[k].dts >= 0 && ys[k].dts != bus_to_net(xs[k].dts, NetEpoch{e})) return false;
            if (ys[k].dts >= 0) {
                bf = bf && fold33(ys[k].pts - ys[k].dts) >= 0;
                behind += fold33(ys[k].pts - ys[k].dts) > 0;
            }
        }
    }
    if (b_frames_ok) *b_frames_ok = bf && behind > 0;
    return true;
}

// An E of 2025 that puts the wire's 2^33 wrap at this bus PTS.
int64_t e_wrapping_at(int64_t pts_bus) {
    const int64_t e90 = 18400 * PTS_WRAP + (((MUX_CLOCK_BASE_90K - pts_bus) % PTS_WRAP) + PTS_WRAP) % PTS_WRAP;
    return -floor_div128(-(__int128)e90 * 100000, 9);
}

void test_wrap() {
    const Bytes in = ts_gen::wrap_33bit(5 * trace_gen::S);
    const Run r1 = replay(in, fixed(100));
    bool bf1 = false, bf2 = false;
    CHECK("wrap: every PES PTS/DTS = bus_to_net(in), E of 2025", pes_mapped(in, r1.out, E1, &bf1));
    const auto pes = Walk(in).of(Rec::pes);
    const int64_t e2 = e_wrapping_at(pes[pes.size() / 2].pts);
    const Run r2 = replay(in, fixed(100), 1316, clock_e(e2));
    const auto po = Walk(r2.out).of(Rec::pes);
    bool wraps = false;
    for (size_t k = 1; k < po.size(); k++)
        if (po[k].pid == po[0].pid) wraps = wraps || po[k].pts < 1000000;
    CHECK("wrap: an E that wraps the wire mid-file, every PES = bus_to_net(in), the wrap inside",
          pes_mapped(in, r2.out, e2, &bf2) && wraps);
    CHECK("wrap: B-frame DTS behind PTS across the wrap", bf1 && bf2);
    CHECK("wrap: the input array unchanged after every process()", r1.input_kept && r2.input_kept);
    CHECK("wrap: edits in index order, inserts before the packet's own", r1.apply_ok && r2.apply_ok);
}

void test_header_split() {
    const Bytes in = ts_gen::pes_header_split();
    const Run r = replay(in, fixed(100));
    CHECK("header split: every PES rewritten (PTS/DTS = bus_to_net(in))", pes_mapped(in, r.out, E1));
    // Other PIDs are never delayed behind the held video: each AAC packet has no more video
    // packets before it in the output than in the input.
    auto before_counts = [](const Bytes& d, int pid, int held) {
        std::vector<int> r;
        int n = 0;
        for (size_t o = 0; o + PKT <= d.size(); o += PKT) {
            const int p = ts_pid(d.data() + o);
            if (p == held && ts_has_payload(d.data() + o)) n++;   // inserted PCR-only packets aside
            if (p == pid) r.push_back(n);
        }
        return r;
    };
    const auto a = before_counts(in, 0x101, 0x100), b = before_counts(r.out, 0x101, 0x100);
    bool kept = a.size() == b.size() && !a.empty();
    for (size_t k = 0; kept && k < a.size(); k++) kept = b[k] <= a[k];
    CHECK("header split: AAC not delayed behind the held video", kept);
    CHECK("header split: held packets counted, nothing left held", r.counters.held > 0 && r.out.size() % PKT == 0);
}

// Three adaptation-only packets (private data byte = marker) behind each held video header.
void test_held_af() {
    const Bytes base = ts_gen::pes_header_split();
    Bytes in;
    int k = 0;
    for (size_t o = 0; o + PKT <= base.size(); o += PKT) {
        const uint8_t* b = base.data() + o;
        in.insert(in.end(), b, b + PKT);
        if (ts_pid(b) != 0x100 || !(b[1] & 0x40)) continue;
        for (int j = 0; j < 3; j++) {
            uint8_t a[PKT];
            std::memset(a, 0xFF, PKT);
            a[0] = 0x47, a[1] = b[1] & 0x1F, a[2] = b[2], a[3] = (uint8_t)(0x20 | (b[3] & 0x0F));
            a[4] = 183, a[5] = 0x02, a[6] = 1, a[7] = (uint8_t)(k++);
            in.insert(in.end(), a, a + PKT);
        }
    }
    const Run r = replay(in, fixed(100));
    // Each marker after its own header: the last payload packet on the PID before it is a PUSI.
    int want = 0;
    bool order = k > 0, behind = true;
    bool last_pusi = false;
    for (size_t o = 0; o + PKT <= r.out.size(); o += PKT) {
        const uint8_t* b = r.out.data() + o;
        if (ts_pid(b) != 0x100) continue;
        if (ts_has_payload(b)) {
            last_pusi = (b[1] & 0x40) != 0;
        } else if (b[4] > 2 && (b[5] & 0x02) && !(b[5] & 0x10)) {
            order = order && b[7] == want++;
            behind = behind && last_pusi;
        }
    }
    CHECK("held AF: every adaptation-only packet out once, in input order", order && want == k);
    CHECK("held AF: three behind a split header all follow it", behind);
}

// ns between consecutive PCRs on pid, a flagged one starting anew.
int64_t max_pcr_interval(const Bytes& out, int pid, size_t* n = nullptr) {
    int64_t worst = 0, last = -1;
    size_t k = 0;
    for (const Rec& r : Walk(out).of(Rec::pcr, pid)) {
        if (last >= 0 && !r.disc) {
            worst = std::max(worst, pcr27_to_ns(((r.pcr27 - last) % PCR_MODULO + PCR_MODULO) % PCR_MODULO));
            k++;
        }
        last = r.pcr27;
    }
    if (n) *n = k;
    return worst;
}

void test_sparse_pcr() {
    const Bytes in = ts_gen::egress(10 * SEC, true, false);
    // One packet a buffer, now 2 ms on per packet: the interval holds to 35 + 2 ms.
    EgressCore core;
    core.set_clock(clock_e());
    Bytes direct;
    for (size_t off = 0; off < in.size(); off += PKT)
        core.process(in.data() + off, PKT, 5000 * SEC + (int64_t)(off / PKT) * 2 * MS).apply(direct);
    size_t n = 0;
    EgressStats st;
    core.stats(1, &st);
    CHECK("sparse PCR: buffers 2 ms apart, the PCR PID's interval <= 35 + 2 ms",
          max_pcr_interval(direct, 0x101, &n) <= 37 * MS && n >= 20 && st.pcr_inserted > st.pcr_written);
    const Run r = replay(in, fixed(100));
    const Content c(in);
    int64_t spacing = 0;
    for (size_t o = 1316; o < in.size(); o += 1316) spacing = std::max(spacing, c.at((int64_t)o) - c.at((int64_t)o - 1316));
    CHECK("sparse PCR: a 1316-byte replay within 35 ms plus its buffer spacing",
          max_pcr_interval(r.out, 0x101) <= 35 * MS + spacing);
    const Walk w(direct);
    bool af = true, ccok = true;
    int last_cc = -1;
    CcTracker t;
    bool loss = false;
    for (const uint8_t* p : w.pkts) {
        uint8_t b[PKT];
        std::memcpy(b, p, PKT);
        PacketView v;
        parse_packet(b, &v);
        loss = loss || t.feed(v) == CcTracker::Result::Lost;
        if (v.pid != 0x101) continue;
        if (v.payload_off < PKT) {
            last_cc = v.cc;
        } else if (v.af_pcr && last_cc >= 0) {
            ccok = ccok && v.cc == last_cc;
            af = af && !v.has_payload;
        }
    }
    CHECK("sparse PCR: inserted packets adaptation-only with the PID's last payload CC", af && ccok);
    CHECK("sparse PCR: an output CcTracker reports no loss", !loss);
}

void test_no_pcr_pid() {
    const Bytes in = ts_gen::egress(5 * SEC, false, true);
    const Run r = replay(in, fixed(100));
    const auto pmts = Walk(r.out).of(Rec::pmt);
    bool crc = !pmts.empty(), pid = !pmts.empty();
    for (const Rec& p : pmts) {
        crc = crc && crc32_mpeg(p.section.data(), p.section.size()) == 0;
        pid = pid && p.pmt_v.pcr_pid == 0x100;
    }
    CHECK("no PCR PID: the video PID chosen, the PMT rewritten with it", pid && r.st[0].pcr_pid == 0x100);
    CHECK("no PCR PID: every output PMT's CRC valid", crc);
    CHECK("no PCR PID: one pcr-pid-assigned", count(r.ev, EgressEvent::Kind::pcr_pid_assigned) == 1);
    const Run ra = replay(ts_gen::egress(5 * SEC, true, true), fixed(100));
    CHECK("no PCR PID, audio only: the audio PID chosen", ra.st[0].pcr_pid == 0x101);
}

// A new PMT of a PCR-less program, same streams: the assigned PID is not announced again.
void test_no_pcr_pid_new_pmt() {
    Bytes in = ts_gen::egress(5 * SEC, false, true);
    const int pmt_pid = Walk(in).pmt_pid;
    for (size_t o = in.size() / 2 / PKT * PKT; o + PKT <= in.size(); o += PKT) {
        uint8_t* b = in.data() + o;
        PacketView v;
        if (!parse_packet(b, &v) || v.pid != pmt_pid || !v.pusi || v.payload_off >= PKT) continue;
        const size_t s0 = (size_t)v.payload_off + 1 + b[v.payload_off];
        const size_t n = 3 + (((size_t)(b[s0 + 1] & 0x0F) << 8) | b[s0 + 2]);
        b[s0 + 5] = (uint8_t)((b[s0 + 5] & 0xC1) | ((((b[s0 + 5] >> 1) + 1) & 0x1F) << 1));
        const uint32_t c = crc32_mpeg(b + s0, n - 4);
        for (int j = 0; j < 4; j++) b[s0 + n - 4 + j] = (uint8_t)(c >> (24 - 8 * j));
    }
    const Run r = replay(in, fixed(100));
    std::set<int> versions;
    for (const Rec& p : Walk(r.out).of(Rec::pmt)) versions.insert(p.pmt_v.version);
    CHECK("no PCR PID, new PMT: the PMT changed, one pcr-pid-assigned",
          versions.size() >= 2 && count(r.ev, EgressEvent::Kind::pcr_pid_assigned) == 1);
}

int64_t ceil10(int64_t v) { return (v + 10 * MS - 1) / (10 * MS) * (10 * MS); }

// DTS (PTS without) - the PCR in force when the PES left, per timing PES after the first.
int64_t dts_pcr_min(const Bytes& out, int pcr_pid) {
    const Walk w(out);
    int64_t pcr = -1, worst = INT64_MAX;
    bool first = true;
    for (const Rec& r : w.recs) {
        if (r.kind == Rec::pcr && r.pid == pcr_pid) pcr = r.pcr27;
        if (r.kind != Rec::pes || pcr < 0 || !((r.sid & 0xF0) == 0xE0 || (r.sid & 0xE0) == 0xC0)) continue;
        if (first) {
            first = false;
            continue;
        }
        const int64_t t = (r.dts >= 0 ? r.dts : r.pts) * 300;
        int64_t d = ((t - pcr) % PCR_MODULO + PCR_MODULO) % PCR_MODULO;
        if (d > PCR_MODULO / 2) d -= PCR_MODULO;
        worst = std::min(worst, pcr27_to_ns(d));
    }
    return worst;
}

void test_d_e() {
    const Bytes in = ts_gen::egress(20 * SEC, false, false);
    const Run r0 = replay(in, fixed(200));
    std::vector<EgressEvent> st;
    for (const EgressEvent& e : r0.ev)
        if (e.kind == EgressEvent::Kind::d_e_start) st.push_back(e);
    CHECK("D_e: start from the first PES, ceil10(lateness + margin + |eps|)",
          st.size() == 1 && st[0].to_ns == ceil10(st[0].lateness_ns + 150 * MS + 1200 * 1000) &&
              st[0].lateness_ns > 50 * MS && st[0].lateness_ns < 150 * MS);
    const Run r = replay(in, ramp({{0, 200}, {20000, 1000}}));
    std::vector<EgressEvent> raises;
    for (const EgressEvent& e : r.ev)
        if (e.kind == EgressEvent::Kind::d_e_raise) raises.push_back(e);
    bool apart = raises.size() >= 4;
    for (const EgressEvent& e : raises) apart = apart && e.to_ns - e.from_ns >= 130 * MS;
    CHECK("D_e: a lateness ramp 200 -> 1000 ms raises several times, each >= 130 ms", apart);
    // Each change: the PMT one version on, then a flagged PCR, nothing between.
    const Walk w(r.out);
    int flagged = 0;
    bool order = true;
    for (size_t k = 0; k < w.recs.size(); k++) {
        if (w.recs[k].kind != Rec::pcr || !w.recs[k].disc) continue;
        flagged++;
        order = order && k >= 1 && w.recs[k - 1].kind == Rec::pmt && w.recs[k - 1].idx + 1 == w.recs[k].idx;
        int prev = -1;
        for (size_t j = k - 1; j-- > 0;)
            if (w.recs[j].kind == Rec::pmt) {
                prev = w.recs[j].pmt_v.version;
                break;
            }
        order = order && prev >= 0 && w.recs[k - 1].pmt_v.version == (prev + 1) % 32;
    }
    CHECK("D_e: each change a PMT one version on, then a flagged PCR", order && flagged == (int)raises.size() + 1);
    CHECK("D_e: DTS - PCR >= headroom for every timing PES after the first", dts_pcr_min(r.out, 0x100) >= 20 * MS);
    EgressConfig cm;
    cm.max_ns = 500 * MS;
    const Run rm = replay(in, ramp({{0, 200}, {20000, 1000}}), 1316, clock_e(), cm);
    uint32_t top = 0;
    for (const Rec& p : Walk(rm.out).of(Rec::pmt)) {
        HouseTimeDecl d;
        if (decl_of(p, &d)) top = std::max(top, d.d_e_90k);
    }
    CHECK("D_e: max 500 ms holds, one d-e-max", count(rm.ev, EgressEvent::Kind::d_e_max) == 1 &&
                                                    top == (uint32_t)ns_to_pts90k(500 * MS) && rm.st[0].d_e_ns == 500 * MS);
}

void test_delay_unit() {
    EgressDelay d;
    EgressDelay::Change ch[2];
    d.on_pes(0, 0, 0, ch);
    CHECK("delay: floor + margin before, max(floor, need) at the first PES", d.started() && d.d_e() == 150 * MS);
    d.on_pes(2900 * MS, 0, 0, ch);
    const int64_t big = d.d_e();
    d.on_gap(10 * SEC, 2 * SEC);
    d.on_gap(10 * SEC, 1900 * MS);               // the same hole on another PID: no more
    const int n = d.on_pes(0, 0, 0, ch);
    CHECK("delay: a 2 s gap lowers by at most 2 s, its twin on another PID counted once",
          big == 3050 * MS && n == 1 && ch[0].kind == EgressDelay::Kind::lower && d.d_e() == big - 2 * SEC &&
              ch[0].gap_ns == 2 * SEC);
    EgressDelay s;
    s.on_pes(1000 * MS, 0, 0, ch);
    s.on_gap(20 * SEC, 4 * MS);                  // under one 10 ms step
    CHECK("delay: a gap under one step moves nothing and reports no d-e-lower",
          s.d_e() == 1150 * MS && s.on_pes(0, 0, 0, ch) == 0 && s.d_e() == 1150 * MS);
    EgressDelay e;
    e.on_pes(-500 * MS, 0, 0, ch);
    CHECK("S22: a lateness below 0 counts as 0", e.d_e() == 150 * MS && ch[0].lateness_ns == 0);
    CHECK("S22: past 60 s: counted off house, ignored",
          e.on_pes(61 * SEC, 0, 0, ch) == 0 && e.off_house() == 1 && e.d_e() == 150 * MS);
    CHECK("S22: exactly 60 s still drives D_e",
          e.on_pes(60 * SEC, 0, 0, ch) == 1 && e.d_e() == ceil10(60 * SEC + 150 * MS));
    CHECK("delay: |eps| = error capped at 50 ms, unknown 50 ms",
          EgressDelay::eps_ns(1200) == 1200000 && EgressDelay::eps_ns(90000) == 50 * MS &&
              EgressDelay::eps_ns(std::nullopt) == 50 * MS);
}

// --- B-265: the opt-in recover (py/egress_ref_test.py case_recover's twin) ------------------------

struct Fed {
    int64_t t_ms;
    EgressDelay::Change c;
};

// (t ms, lateness ms) points through on_pes at now = t, eps 0.
std::vector<Fed> feed(EgressDelay& d, const std::vector<std::pair<int64_t, int64_t>>& pts) {
    std::vector<Fed> out;
    EgressDelay::Change ch[2];
    for (const auto& [t, lam] : pts) {
        const int n = d.on_pes(lam * MS, 0, t * MS, ch);
        for (int k = 0; k < n; k++) out.push_back({t, ch[k]});
    }
    return out;
}

// A start at 0, a raise to need(3.5 s) at 1000 ms, then lam(t) every 20 ms to until_ms.
std::vector<std::pair<int64_t, int64_t>> after_raise(std::function<int64_t(int64_t)> lam, int64_t until_ms) {
    std::vector<std::pair<int64_t, int64_t>> p = {{0, 0}, {1000, 3500}};
    for (int64_t t = 1020; t < until_ms; t += 20) p.emplace_back(t, lam(t));
    return p;
}

std::function<int64_t(int64_t)> flat(int64_t ms) {
    return [ms](int64_t) { return ms; };
}

std::vector<Fed> recovers(const std::vector<Fed>& f) {
    std::vector<Fed> r;
    for (const Fed& x : f)
        if (x.c.kind == EgressDelay::Kind::recover) r.push_back(x);
    return r;
}

bool one_recover(const std::vector<Fed>& f, int64_t t_ms, int64_t from_ms, int64_t to_ms, int64_t peak_ms) {
    const auto r = recovers(f);
    return r.size() == 1 && r[0].t_ms == t_ms && r[0].c.from_ns == from_ms * MS && r[0].c.to_ns == to_ms * MS &&
           r[0].c.lateness_ns == peak_ms * MS && r[0].c.gap_ns == 0;
}

EgressConfig recover_cfg(int64_t after_ms) {
    EgressConfig c;
    c.recover_after_ns = after_ms * MS;
    return c;
}

void test_recover() {
    const EgressConfig dflt;
    EgressDelay off;
    const auto f0 = feed(off, after_raise(flat(100), 200000));
    CHECK("recover: off by default (recover_after 0, recover_min 500 ms): a raised D_e with low lateness never moves",
          dflt.recover_after_ns == 0 && dflt.recover_min_ns == 500 * MS && f0.size() == 2 &&
              f0[1].c.kind == EgressDelay::Kind::raise && off.d_e() == 3650 * MS);
    EgressDelay on(recover_cfg(2000));
    const auto f1 = feed(on, after_raise(flat(100), 10000));
    CHECK("recover: on (2 s), one recover 3650 -> need(100) = 250 ms after four whole 500 ms buckets (t 3000), "
          "not before",
          one_recover(f1, 3000, 3650, 250, 100) && f1.size() == 3 && on.d_e() == 250 * MS && on.changes() == 3);
    EgressDelay st(recover_cfg(60000));
    const auto stair = [](int64_t t) { return std::max<int64_t>(0, 3500 - 500 * ((t - 1000) / 1250)); };
    const auto f2 = feed(st, after_raise(stair, 300000));
    CHECK("recover: a lateness staircase 3.5 -> 0 s within 10 s still gives one step, to need(0) (t 76 s)",
          one_recover(f2, 76000, 3650, 150, 0) && f2.size() == 3);
    EgressDelay sm(recover_cfg(2000)), ed(recover_cfg(2000));
    const auto f3 = feed(sm, after_raise(flat(3050), 20000));
    const auto f4 = feed(ed, after_raise(flat(3000), 20000));
    CHECK("recover: an excess under recover_min (450 ms) moves nothing; one of 500 ms steps",
          recovers(f3).empty() && recovers(f4).size() == 1 && recovers(f4)[0].c.to_ns == 3150 * MS);
    EgressDelay sp(recover_cfg(2000));
    const auto f5 = feed(sp, after_raise([](int64_t t) -> int64_t { return t == 2600 ? 3300 : t == 4200 ? 800 : 100; },
                                         10000));
    const auto r5 = recovers(f5);
    CHECK("recover: a spike in the window defers the step until it ages out (t 5000); the target is the peak (800 -> "
          "950); the rest a whole window later (t 7000)",
          r5.size() == 2 && one_recover({r5[0]}, 5000, 3650, 950, 800) && one_recover({r5[1]}, 7000, 950, 250, 100));
    EgressDelay rr(recover_cfg(2000)), gl(recover_cfg(2000));
    const auto f6 = feed(rr, after_raise([](int64_t t) -> int64_t { return t == 2700 ? 3700 : 100; }, 10000));
    auto pts = after_raise(flat(100), 10000);
    const auto cut = std::find(pts.begin(), pts.end(), std::pair<int64_t, int64_t>(2020, 100));
    auto f7 = feed(gl, {pts.begin(), cut});
    gl.on_gap(2000 * MS, 600 * MS);
    const auto f7b = feed(gl, {cut, pts.end()});
    f7.insert(f7.end(), f7b.begin(), f7b.end());
    bool lower = false;
    for (const Fed& x : f7)
        lower = lower || (x.c.kind == EgressDelay::Kind::lower && x.t_ms == 2020 && x.c.from_ns == 3650 * MS &&
                          x.c.to_ns == 3050 * MS && x.c.gap_ns == 600 * MS);
    CHECK("recover: a raise restarts the window (step at 4700); so does a gap's lowering (4020), whose d-e-lower keeps "
          "its gap",
          recovers(f6).size() == 1 && recovers(f6)[0].t_ms == 4700 && lower && one_recover(f7, 4020, 3050, 250, 100));
    EgressConfig cf = recover_cfg(2000), cx = recover_cfg(2000);
    cf.floor_ns = 400 * MS;
    cx.max_ns = 2000 * MS;
    EgressDelay fl(cf), mx(cx);
    const auto f8 = feed(fl, after_raise(flat(0), 10000));
    const auto f9 = feed(mx, after_raise([](int64_t t) -> int64_t { return t == 4000 ? 3500 : 100; }, 5000));
    using K = EgressDelay::Kind;
    const std::vector<std::pair<int64_t, K>> want = {{0, K::start},   {1000, K::raise}, {1000, K::max},
                                                     {3000, K::recover}, {4000, K::raise}, {4000, K::max}};
    std::vector<std::pair<int64_t, K>> got;
    for (const Fed& x : f9) got.emplace_back(x.t_ms, x.c.kind);
    CHECK("recover: never below the floor (to 400 ms, need 150); from held at max, the next raise past max reports "
          "d-e-max again",
          one_recover(f8, 3000, 3650, 400, 0) && got == want && mx.d_e() == 2000 * MS);
    EgressDelay ho(recover_cfg(2000));
    auto hole = after_raise(flat(100), 10000);
    const auto in_hole = [](const auto& p) { return p.first >= 2000 && p.first < 2600; };
    hole.erase(std::remove_if(hole.begin(), hole.end(), in_hole), hole.end());
    const auto f10 = feed(ho, hole);
    CHECK("recover: a bucket with no timing PES restarts the window (step at 4600)",
          recovers(f10).size() == 1 && recovers(f10)[0].t_ms == 4600);

    // The core: a raise, then quiet; each recover a PMT one version on, then a flagged PCR.
    const Bytes in = ts_gen::egress(20 * SEC, false, false);
    const auto lat = ramp({{0, 100}, {3000, 100}, {3020, 1500}, {3040, 100}});
    const Run r = replay(in, lat, 1316, clock_e(), recover_cfg(2000));
    std::vector<EgressEvent> rec;
    int moved = 0;
    for (const EgressEvent& e : r.ev) {
        if (e.kind == EgressEvent::Kind::d_e_recover) rec.push_back(e);
        moved += (e.kind == EgressEvent::Kind::d_e_start || e.kind == EgressEvent::Kind::d_e_raise ||
                  e.kind == EgressEvent::Kind::d_e_lower || e.kind == EgressEvent::Kind::d_e_recover) &&
                 e.from_ns != e.to_ns;
    }
    CHECK("recover: in the core, one d-e-recover after the raise, to ceil10(its peak + margin + |eps|), under 400 ms",
          rec.size() == 1 && rec[0].to_ns == ceil10(rec[0].lateness_ns + 150 * MS + 1200 * 1000) &&
              rec[0].to_ns < 400 * MS && rec[0].from_ns > 400 * MS && rec[0].gap_ns == 0 &&
              r.st[0].d_e_ns == rec[0].to_ns && r.st[0].d_e_changes == (uint64_t)moved);
    const Walk w(r.out);
    int flagged = 0;
    bool order = true;
    for (size_t k = 0; k < w.recs.size(); k++) {
        if (w.recs[k].kind != Rec::pcr || !w.recs[k].disc) continue;
        flagged++;
        order = order && k >= 1 && w.recs[k - 1].kind == Rec::pmt && w.recs[k - 1].idx + 1 == w.recs[k].idx;
    }
    CHECK("recover: each D_e move (the recover's too) a PMT, then a flagged PCR; DTS - PCR >= headroom",
          order && flagged == moved && dts_pcr_min(r.out, 0x100) >= 20 * MS);
    const Run r0 = replay(in, lat), r1 = replay(in, lat, 1316, clock_e(), recover_cfg(0));
    CHECK("recover: recover_after 0 is byte for byte the default, with no d-e-recover",
          r0.out == r1.out && count(r0.ev, EgressEvent::Kind::d_e_recover) == 0 && r0.out != r.out);
}

// --- B-269: the opt-in ramp (py/egress_ref_test.py case_ramp's twin) ------------------------------

EgressConfig ramp_cfg(int64_t ppm = 100000, int64_t after_ms = 2000) {
    EgressConfig c;
    c.ramp_ppm = ppm;                            // 100000: 0.1 ms a ms
    c.ramp_after_ns = after_ms * MS;
    return c;
}

std::vector<Fed> ramps(const std::vector<Fed>& f) {
    std::vector<Fed> r;
    for (const Fed& x : f)
        if (x.c.kind == EgressDelay::Kind::ramp) r.push_back(x);
    return r;
}

bool is(const Fed& f, int64_t t_ms, EgressDelay::Kind k, int64_t from_ms, int64_t to_ms, int64_t lam_ms) {
    return f.t_ms == t_ms && f.c.kind == k && f.c.from_ns == from_ms * MS && f.c.to_ns == to_ms * MS &&
           f.c.lateness_ns == lam_ms * MS;
}

// A raise at content 1 s, its ramp (0.1 ms a ms) from about 5 s, then content [7 s, 12 s) never
// comes and the element's timer fills it (egress_ref_test.py's _ramp_silence).
struct RampSilence {
    Bytes out;
    std::map<size_t, int64_t> tick_at;           // output packet index -> clock reading of its tick
    std::map<int64_t, int64_t> st;               // clock reading -> d_e_ns after that tick
};

RampSilence ramp_silence() {
    const Bytes in = ts_gen::egress(15 * SEC, false, false);
    const Content c(in);
    const int64_t c0 = c.at(0), lo = c0 + 7 * SEC, hi = c0 + 12 * SEC;
    EgressCore core(ramp_cfg());
    core.set_clock(clock_e());
    RampSilence r;
    int64_t last = 0;
    bool held = false;
    for (size_t off = 0; off < in.size(); off += 1316) {
        const size_t n = std::min<size_t>(1316, in.size() - off);
        const int64_t at = c.at((int64_t)off);
        if (at >= lo && at < hi) {
            held = true;
            continue;
        }
        const int64_t now = at + (at >= c0 + SEC && at < c0 + SEC + 20 * MS ? 1500 * MS : 100 * MS);
        for (int64_t due; held && (due = core.pcr_due_at()) < now;) {
            const int64_t t = std::max(due, last);
            const EgressResult& res = core.tick(t);
            if (res.edits().empty()) break;
            const size_t first = r.out.size() / PKT;
            res.apply(r.out);
            for (size_t k = first; k < r.out.size() / PKT; k++) r.tick_at[k] = t;
            EgressStats es;
            core.stats(1, &es);
            r.st[t] = es.d_e_ns;
            last = t;
        }
        held = false;
        core.process(in.data() + off, n, now).apply(r.out);
        core.take_events();
        last = now;
    }
    return r;
}

void test_ramp() {
    using K = EgressDelay::Kind;
    const EgressConfig dflt;
    EgressDelay off;
    const auto f0 = feed(off, after_raise(flat(100), 200000));
    CHECK("ramp: off by default (ramp_ppm 0, ramp_after 60 s): a raised D_e with low lateness never moves, the "
          "descriptor declares D_e exactly",
          dflt.ramp_ppm == 0 && dflt.ramp_after_ns == 60 * SEC && f0.size() == 2 && off.d_e() == 3650 * MS &&
              !off.ramping() && off.published() == off.d_e());

    EgressDelay d(ramp_cfg());
    const auto f1 = feed(d, after_raise(flat(100), 3020));
    CHECK("ramp: one ramp 3650 -> need(100) = 250 ms once four whole 500 ms buckets have closed after the raise "
          "(t 3000), not counted",
          ramps(f1).size() == 1 && is(ramps(f1)[0], 3000, K::ramp, 3650, 250, 100) && d.changes() == 2 &&
              d.ramping());
    CHECK("ramp: at(t) holds before the start, falls 0.1 ms a ms from 3650 at t 3000, stops at 250 from t 37000",
          d.at(2000 * MS) == 3650 * MS && d.at(3000 * MS) == 3650 * MS && d.at(3001 * MS) == 3650 * MS - 100000 &&
              d.at(13000 * MS) == 2650 * MS && d.at(36999 * MS) == 250 * MS + 100000 && d.at(37000 * MS) == 250 * MS &&
              d.at(50000 * MS) == 250 * MS);
    const auto f1b = feed(d, {{13010, 100}});
    const int64_t pub = d.published();
    std::vector<std::pair<int64_t, int64_t>> rest;
    for (int64_t t = 13020; t < 40000; t += 20) rest.emplace_back(t, 100);
    const auto f1c = feed(d, rest);
    CHECK("ramp: mid-ramp the descriptor declares D_e floored to the step (2649 -> 2640 ms); the ramp reaches "
          "250 ms and stops there with no event",
          f1b.empty() && pub == 2640 * MS && f1c.empty() && d.d_e() == 250 * MS && !d.ramping() &&
              d.published() == 250 * MS);

    EgressDelay rr(ramp_cfg());
    const auto f2 = feed(rr, after_raise([](int64_t t) { return t == 10000 ? int64_t(3000) : int64_t(100); }, 15000));
    CHECK("ramp: a raise mid-ramp steps from where the ramp had got to (2950 -> 3150 at t 10000); the next ramp "
          "starts a whole window later (t 12000)",
          f2.size() == 5 && is(f2[2], 3000, K::ramp, 3650, 250, 100) && is(f2[3], 10000, K::raise, 2950, 3150, 3000) &&
              is(f2[4], 12000, K::ramp, 3150, 250, 100) && rr.changes() == 3);

    EgressDelay hi(ramp_cfg());
    auto lam3 = [](int64_t t) { return t >= 20020 && t < 22000 ? int64_t(1850) : int64_t(100); };
    const auto f3 = feed(hi, after_raise(lam3, 21000));
    const int64_t held = hi.d_e();
    std::vector<std::pair<int64_t, int64_t>> more;
    for (int64_t t = 21000; t < 30000; t += 20) more.emplace_back(t, lam3(t));
    const auto r3 = ramps(feed(hi, more));
    CHECK("ramp: a target that rises past the D_e reached (need(1850) = 2000 > 1948 ms at t 20020) finishes on the "
          "step below and holds at 1940 ms, no raise, no event; once 1850 leaves the window a ramp 1940 -> 250",
          f3.size() == 3 && held == 1940 * MS && r3.size() == 1 && r3[0].c.from_ns == 1940 * MS &&
              r3[0].c.to_ns == 250 * MS && r3[0].t_ms >= 24000 && r3[0].t_ms <= 24600);

    EgressDelay gp(ramp_cfg());
    auto pts = after_raise(flat(100), 10020);
    pts.emplace_back(10010, 100);
    feed(gp, pts);
    gp.on_gap(10010 * MS, 12 * MS);
    const auto f4 = feed(gp, {{10020, 100}});
    const bool mid = gp.ramping();
    gp.on_gap(12000 * MS, 600 * MS);
    const auto f5 = feed(gp, {{12000, 100}});
    CHECK("ramp: mid-ramp a gap lowers by whole steps only (12 ms at 2948 ms: no move, the ramp runs on); a 600 ms "
          "gap lowers 2750 -> 2150 as a step and ends the ramp",
          f4.empty() && mid && f5.size() == 1 && is(f5[0], 12000, K::lower, 2750, 2150, 100) &&
              f5[0].c.gap_ns == 600 * MS && !gp.ramping());

    EgressConfig rc = ramp_cfg();
    rc.recover_after_ns = 2000 * MS;
    EgressDelay rv(rc), sm(rc);
    const auto f6 = feed(rv, after_raise(flat(100), 5000));
    std::vector<std::pair<int64_t, int64_t>> small = {{0, 0}, {1000, 300}};
    for (int64_t t = 1020; t < 5000; t += 20) small.emplace_back(t, 0);
    const auto f7 = feed(sm, small);
    CHECK("ramp: with recover set, an excess of 500 ms or more recovers (one step, no ramp); under it "
          "(450 -> 150 ms) ramps",
          f6.size() == 3 && f6[2].c.kind == K::recover && rv.d_e() == 250 * MS && f7.size() == 3 &&
              is(f7[2], 3000, K::ramp, 450, 150, 0));

    EgressConfig mc = ramp_cfg();
    mc.max_ns = 2000 * MS;
    EgressDelay mx(mc);
    const auto f8 = feed(mx, after_raise([](int64_t t) { return t == 5000 ? int64_t(3500) : int64_t(100); }, 6000));
    std::vector<std::pair<int64_t, K>> got;
    for (const Fed& x : f8) got.emplace_back(x.t_ms, x.c.kind);
    const std::vector<std::pair<int64_t, K>> want = {{0, K::start}, {1000, K::raise}, {1000, K::max},
                                                     {3000, K::ramp}, {5000, K::raise}, {5000, K::max}};
    CHECK("ramp: from held at max a ramp clears the episode; the next raise past max (from 1800 ms) reports "
          "d-e-max again",
          got == want && f8[4].c.from_ns == 1800 * MS);

    EgressDelay ho(ramp_cfg());
    auto hole = after_raise(flat(100), 40000);
    hole.erase(std::remove_if(hole.begin(), hole.end(), [](const auto& p) { return p.first >= 5000 && p.first < 6200; }),
               hole.end());
    const auto f9 = feed(ho, hole);
    CHECK("ramp: a bucket with no timing PES mid-ramp restarts the window but keeps the target: one ramp, to "
          "250 ms by t 37000",
          ramps(f9).size() == 1 && ho.d_e() == 250 * MS && !ho.ramping());

    EgressDelay slow(ramp_cfg(1));
    feed(slow, after_raise(flat(100), 3020));
    CHECK("ramp: at(t) far past the end is the target (no overflow at 1 ppm)",
          slow.ramping() && slow.at(INT64_MAX / 2) == 250 * MS && slow.at(3000 * MS + SEC) == 3650 * MS - 1000);

    EgressConfig rvc = ramp_cfg();
    rvc.recover_after_ns = 4000 * MS;
    EgressDelay rm(rvc);
    const auto f10 = feed(rm, after_raise(flat(100), 6000));
    CHECK("ramp: a recover mid-ramp (recover 4 s, ramp 2 s) steps from where the ramp had got to (3450 -> 250 at "
          "t 5000) and ends the ramp: D_e stays at 250",
          f10.size() == 4 && is(f10[2], 3000, K::ramp, 3650, 250, 100) && is(f10[3], 5000, K::recover, 3450, 250, 100) &&
              rm.d_e() == 250 * MS && !rm.ramping() && rm.at(6000 * MS) == 250 * MS);

    EgressDelay lo(ramp_cfg());
    const auto f11 = feed(lo, after_raise([](int64_t t) { return t < 3000 ? int64_t(600) : int64_t(100); }, 40000));
    CHECK("ramp: a target that falls mid-ramp (need(600) = 750, then need(100) = 250 once 600 leaves the window at "
          "t 5000) moves the ramp's end on the same line: one ramp, D_e ends at 250 ms",
          f11.size() == 3 && is(f11[2], 3000, K::ramp, 3650, 750, 600) && lo.d_e() == 250 * MS && !lo.ramping());

    EgressDelay ms(mc);
    const auto f12 = feed(ms, after_raise([](int64_t t) { return t == 3020 ? int64_t(1990) : int64_t(100); }, 3100));
    ms.on_gap(3110 * MS, 9 * MS);
    const auto f12b = feed(ms, {{3120, 100}});
    CHECK("ramp: a raise to max from just under it mid-ramp (1998 ms at t 3020) is held, not a flagged step of "
          "2 ms: d-e-max alone, D_e stays at 1998 ms; held there, a 9 ms gap lowers nothing (not 1998 -> 1990)",
          f12.size() == 5 && is(f12[3], 3000, K::ramp, 2000, 250, 100) && is(f12[4], 3020, K::max, 1998, 1998, 1990) &&
              f12b.empty() && ms.changes() == 2 && ms.d_e() == 1998 * MS && !ms.ramping());

    EgressConfig fc = ramp_cfg();
    fc.floor_ns = 255 * MS;
    EgressDelay fo(fc);
    const auto f13 = feed(fo, after_raise([](int64_t t) { return t >= 36920 ? int64_t(200) : int64_t(100); }, 40000));
    CHECK("ramp: with a floor off the step (255 ms), a target that rises past the D_e reached (258 ms at t 36920) "
          "finishes at the floor, not on the step under it",
          f13.size() == 3 && f13[2].c.kind == K::ramp && fo.d_e() == 255 * MS && !fo.ramping());

    {
        const RampSilence rs = ramp_silence();
        const Walk sw(rs.out);
        struct Row {
            int64_t t, implied, decl;
            bool disc;
        };
        std::vector<Row> rows;
        int64_t decl = -1;
        int tick_pmts = 0;
        for (const Rec& x : sw.recs) {
            const auto it = rs.tick_at.find(x.idx);
            HouseTimeDecl dd;
            if (x.kind == Rec::pmt) {
                if (decl_of(x, &dd)) decl = pts90k_to_ns(dd.d_e_90k);
                if (it != rs.tick_at.end()) tick_pmts++;
            } else if (x.kind == Rec::pcr && it != rs.tick_at.end()) {
                const int64_t t = it->second;
                const int64_t d27 = ((ns_to_pcr27(t + E1) - x.pcr27) % PCR_MODULO + PCR_MODULO) % PCR_MODULO;
                rows.push_back({t, d27 * 1000 / 27, decl, x.disc});
            }
        }
        bool ok = rows.size() > 100;
        for (const Row& w : rows) {
            ok = ok && !w.disc && w.implied - w.decl >= -100 && w.implied - w.decl < 10 * MS + 100;
            const auto s = rs.st.find(w.t);
            ok = ok && s != rs.st.end() && std::llabs(s->second - w.implied) <= 100;
        }
        ok = ok && std::llabs((rows.front().implied - rows.back().implied) - (rows.back().t - rows.front().t) / 10) <= 200;
        CHECK("ramp: through a 5 s silence the timer's PCRs follow the ramp's line (0.1 ms a ms), unflagged; the "
              "descriptor follows them, a PMT per 10 ms (never above the PCR's D_e, never a step below); d_e_ns too",
              ok && tick_pmts >= 45);
    }

    // The core: a raise, then quiet; the ramp's PMTs one version on each 10 ms, no flagged PCR.
    const Bytes in = ts_gen::egress(25 * SEC, false, false);
    const auto lat = ramp({{0, 100}, {3000, 100}, {3020, 1500}, {3040, 100}});
    const Run r = replay(in, lat, 1316, clock_e(), ramp_cfg());
    std::vector<EgressEvent> rl;
    std::vector<int64_t> steps;
    for (const EgressEvent& e : r.ev) {
        if (e.kind == EgressEvent::Kind::d_e_ramp) rl.push_back(e);
        if ((e.kind == EgressEvent::Kind::d_e_start || e.kind == EgressEvent::Kind::d_e_raise ||
             e.kind == EgressEvent::Kind::d_e_lower || e.kind == EgressEvent::Kind::d_e_recover) &&
            e.from_ns != e.to_ns)
            steps.push_back(e.to_ns);
    }
    const int64_t end = r.st[0].d_e_ns;
    bool targets = !rl.empty() && rl[0].from_ns == steps.back();
    for (const EgressEvent& e : rl) targets = targets && e.to_ns == ceil10(e.lateness_ns + 150 * MS + 1200 * 1000);
    CHECK("ramp: in the core, d-e-ramp events from the raise's D_e, each to ceil10(peak + margin + |eps|); not "
          "counted; D_e ends at the last one's target",
          rl.size() == 2 && targets && r.st[0].d_e_changes == steps.size() && end == rl.back().to_ns);
    const Walk w(r.out);
    std::vector<int64_t> flagged_d, ramp_drops;
    int last_v = -1, flagged = 0;
    int64_t last_d = -1;
    size_t first_ramp = SIZE_MAX;
    bool versions = true;
    for (size_t k = 0; k < w.recs.size(); k++) {
        const Rec& x = w.recs[k];
        if (x.kind == Rec::pcr && x.pid == 0x100 && x.disc) flagged++;
        if (x.kind != Rec::pmt) continue;
        HouseTimeDecl dd;
        const int64_t de = decl_of(x, &dd) ? pts90k_to_ns(dd.d_e_90k) : -1;
        if (last_v >= 0 && x.pmt_v.version != last_v) {
            versions = versions && x.pmt_v.version == (last_v + 1) % 32;
            const bool disc = k + 1 < w.recs.size() && w.recs[k + 1].kind == Rec::pcr && w.recs[k + 1].disc;
            if (disc) {
                flagged_d.push_back(de);
            } else {
                ramp_drops.push_back(last_d - de);
                first_ramp = std::min(first_ramp, x.idx);
            }
        }
        last_v = x.pmt_v.version;
        last_d = de;
    }
    bool rising = true;
    int64_t prev = -1;
    int n = 0;
    for (const Rec& x : w.recs) {
        if (x.kind != Rec::pcr || x.pid != 0x100 || x.idx <= first_ramp) continue;
        if (prev >= 0) {
            const int64_t dd = ((x.pcr27 - prev) % PCR_MODULO + PCR_MODULO) % PCR_MODULO;
            rising = rising && dd > 0 && dd < PCR_MODULO / 2;
        }
        prev = x.pcr27;
        n++;
    }
    const bool drops10 = std::all_of(ramp_drops.begin(), ramp_drops.end(), [](int64_t v) { return v == 10 * MS; });
    CHECK("ramp: each step a PMT then a flagged PCR; the ramp a PMT per 10 ms down and no flagged PCR; from the "
          "first ramp PMT the PCR only rises; DTS - PCR >= headroom",
          versions && flagged == (int)steps.size() && (int64_t)ramp_drops.size() == (rl[0].from_ns - end) / (10 * MS) &&
              drops10 && rising && n > 1 && dts_pcr_min(r.out, 0x100) >= 20 * MS);
    const Run r0 = replay(in, lat), r1 = replay(in, lat, 1316, clock_e(), ramp_cfg(0));
    CHECK("ramp: ramp_ppm 0 is byte for byte the default, with no d-e-ramp",
          r0.out == r1.out && count(r0.ev, EgressEvent::Kind::d_e_ramp) == 0 && r0.out != r.out);
}

void test_gap_marker() {
    std::string bus;
    const Bytes in = ts_gen::gap_marker(&bus);
    // The sidecar's buffers: a GAP one goes to on_gap with its PTS, the others to process.
    const Content c(in);
    const int64_t c0 = c.pts[0].second;
    auto lat = ramp({{0, 1100}, {2900, 1100}, {2950, 200}});
    EgressCore core;
    core.set_clock(clock_e());
    Bytes out;
    std::vector<EgressEvent> ev;
    OffClock clk;
    clk.now = [&](int64_t off) { return c.at(off) + lat(c.at(off) - c0); };
    for (size_t at = 0; at < bus.size();) {
        size_t nl = bus.find('\n', at);
        const std::string l = bus.substr(at, nl - at);
        at = nl + 1;
        auto num = [&](const char* k) {
            const size_t p = l.find(std::string("\"") + k + "\":");
            return p == std::string::npos ? int64_t(-1) : std::strtoll(l.c_str() + p + std::strlen(k) + 3, nullptr, 10);
        };
        const int64_t off = num("off"), len = num("len"), flags = num("flags"), pts = num("pts");
        clk.off = off;
        const EgressResult& r = (flags & 2048) && pts >= 0
                                    ? core.on_gap(in.data() + off, (size_t)len, clk.now(off), pts, clk)
                                    : core.process(in.data() + off, (size_t)len, clk.now(off), clk);
        if ((flags & 2048) && pts >= 0) {
            bool all_dropped = r.edits().size() >= r.packets();
            for (const EgressEdit& e : r.edits())
                if (e.op == EgressEdit::Op::replace) all_dropped = false;
            CHECK("gap: a GAP buffer's every packet dropped", all_dropped);
        }
        r.apply(out);
        for (const EgressEvent& e : core.take_events()) ev.push_back(e);
    }
    std::vector<EgressEvent> low;
    for (const EgressEvent& e : ev)
        if (e.kind == EgressEvent::Kind::d_e_lower) low.push_back(e);
    CHECK("gap: one hole's two markers lower D_e once, by at most the gap",
          low.size() == 1 && low[0].from_ns - low[0].to_ns > 0 && low[0].from_ns - low[0].to_ns <= low[0].gap_ns);
    int markers = 0;
    for (size_t o = 0; o + PKT <= out.size(); o += PKT) markers += read_gap_length(out.data() + o) >= 0;
    CHECK("gap: markers consumed and not sent", markers == 0 && core.counters().gap_markers == 2);
}

void test_descriptor_relay() {
    const Bytes in = ts_gen::egress(5 * SEC, false, false);
    const Run r1 = replay(in, fixed(100));
    const Run r2 = replay(r1.out, fixed(150));
    bool once = true;
    int n = 0;
    for (const Rec& p : Walk(r2.out).of(Rec::pmt)) {
        once = once && mrht_count(p.pmt_v.program_info) == 1;
        n++;
    }
    CHECK("descriptor: present once in program_info on a relay of our own output", once && n > 5);
    const auto p1 = Walk(r1.out).of(Rec::pmt);
    HouseTimeDecl d;
    CHECK("descriptor: the declaration as given (TAI, traceable, NTP, 37 s, seq 3, class 11)",
          !p1.empty() && decl_of(p1[0], &d) && d.house_time_tai && d.traceable && d.disciplined &&
              d.sync_source == hcdesc::SYNC_NTP && d.tai_utc_offset_s == 37 && d.epoch_seq == 3 &&
              d.clock_error_class == 11 && !d.ptp_valid && d.ptp_domain == 0xFF);
}

void test_reepoch() {
    const Bytes in = ts_gen::egress(6 * SEC, false, false);
    const Run r = replay(in, fixed(100), 1316, clock_e(), EgressConfig(),
                         {{3 * SEC, [](ClockDecl& c) { c.e_ns += 2 * SEC; c.seq = 4; }}});
    const auto pmts = Walk(r.out).of(Rec::pmt);
    int seq3 = 0, seq4 = 0, bump = -1;
    for (size_t k = 0; k < pmts.size(); k++) {
        HouseTimeDecl d;
        if (!decl_of(pmts[k], &d)) continue;
        if (d.epoch_seq == 4 && seq4++ == 0 && k > 0) bump = (pmts[k].pmt_v.version - pmts[k - 1].pmt_v.version + 32) % 32;
        seq3 += d.epoch_seq == 3;
    }
    CHECK("re-epoch: epoch_seq 3 then 4, the PMT version one on", seq3 > 0 && seq4 > 0 && bump == 1);
    CHECK("re-epoch: one re-epoch event (seq 4 from 3, +2 s)",
          count(r.ev, EgressEvent::Kind::re_epoch) == 1 && r.counters.re_epochs == 1);
    int flagged = 0;
    for (const Rec& p : Walk(r.out).of(Rec::pcr)) flagged += p.disc;
    CHECK("re-epoch: a flagged PCR for it", flagged == 2);   // the start's and the re-epoch's
}

void test_error_hold() {
    const Bytes in = ts_gen::egress(16 * SEC, false, false);
    const Run r = replay(in, fixed(100), 1316, clock_e(), EgressConfig(),
                         {{2 * SEC, [](ClockDecl& c) { c.error_us = 5000; }},
                          {4 * SEC, [](ClockDecl& c) { c.error_us = 1300; }},
                          {4500 * MS, [](ClockDecl& c) { c.error_us = 5000; }}});
    const Content c(in);
    const int64_t c0 = c.pts[0].second;
    int64_t first13 = -1;
    std::vector<int> classes;
    for (const Rec& p : Walk(r.out).of(Rec::pmt)) {
        HouseTimeDecl d;
        if (!decl_of(p, &d)) continue;
        if (classes.empty() || classes.back() != d.clock_error_class) classes.push_back(d.clock_error_class);
        if (d.clock_error_class == 13 && first13 < 0) first13 = c.at((int64_t)(p.idx * PKT)) - c0;
    }
    CHECK("error class: 11 at start, 13 only once held 10 s (the return inside 10 s publishes nothing)",
          classes == std::vector<int>({11, 13}) && first13 >= 14500 * MS && first13 < 15000 * MS);
}

void test_timeline() {
    const Bytes in = ts_gen::egress(5 * SEC, false, false);
    const Run r = replay(in, fixed(100), 1316, clock_e(), EgressConfig(),
                         {{2500 * MS, [](ClockDecl& c) { c.timeline_id = 0x0123456789ABCDEFull; }}});
    int flagged = 0;
    for (const Rec& p : Walk(r.out).of(Rec::pcr)) flagged += p.disc;
    const auto pmts = Walk(r.out).of(Rec::pmt);
    HouseTimeDecl a, b;
    CHECK("timeline_id: 0, then the id; no flagged PCR, no D_e change for it",
          decl_of(pmts.front(), &a) && decl_of(pmts.back(), &b) && a.timeline_id == 0 &&
              b.timeline_id == 0x0123456789ABCDEFull && flagged == 1 && r.st[0].d_e_changes == 1);
}

void test_unknown_e() {
    const Bytes in = ts_gen::egress(3 * SEC, false, false);
    ClockDecl c;
    c.ptp_domain = 0;
    c.gm = 0x2CCF67FFFE76E669ull;
    c.source = hcdesc::SYNC_PTP;
    c.traceable = true;
    const Run r = replay(in, fixed(100), 1316, c);
    HouseTimeDecl d;
    const auto pmts = Walk(r.out).of(Rec::pmt);
    CHECK("unknown E: E 0 (PES = bus - 1 h), house_time_tai and traceable 0, the PTP grandmaster kept",
          pes_mapped(in, r.out, 0) && decl_of(pmts[0], &d) && !d.house_time_tai && !d.traceable && d.ptp_valid &&
              d.ptp_domain == 0 && d.gm_identity == 0x2CCF67FFFE76E669ull &&
              d.clock_error_class == hcdesc::ERROR_CLASS_UNKNOWN);
}

void test_lateness_cut() {
    const Bytes in = ts_gen::egress(10 * SEC, false, false);
    const Run r = replay(in, ramp({{0, 100}, {2000, -500}, {3000, -500}, {3001, 61000}, {6000, 61000}, {6001, 100}}));
    CHECK("S22: past 60 s counted latenessOffHouse, D_e not moved by it",
          r.st[0].lateness_off_house > 0 && r.st[0].lateness_max_ns <= 60 * SEC && r.st[0].d_e_ns < SEC);
}

// Outside PTS/DTS/PCR, PMT, inserted and dropped packets the output is the input.
void test_bytes() {
    const Bytes in = ts_gen::egress(4 * SEC, false, false);
    EgressCore core;
    core.set_clock(clock_e());
    const Content c(in);
    bool same = true;
    size_t passed = 0, replaced = 0;
    for (size_t off = 0; off < in.size(); off += 1316) {
        const size_t n = std::min<size_t>(1316, in.size() - off);
        const EgressResult& r = core.process(in.data() + off, n, c.at((int64_t)off) + 100 * MS);
        std::vector<const uint8_t*> own(r.packets(), nullptr);
        std::vector<bool> dropped(r.packets(), false);
        for (const EgressEdit& e : r.edits()) {
            if (e.op == EgressEdit::Op::replace) own[e.index] = r.bytes(e);
            if (e.op == EgressEdit::Op::drop) dropped[e.index] = true;
        }
        for (size_t i = 0; i < r.packets(); i++) {
            const uint8_t* a = r.packet(i);
            if (dropped[i] || ts_pid(a) == 0x1000) continue;
            if (!own[i]) {
                passed++;
                continue;
            }
            replaced++;
            uint8_t x[PKT], y[PKT];
            std::memcpy(x, a, PKT);
            std::memcpy(y, own[i], PKT);
            PacketView vx, vy;
            parse_packet(x, &vx);
            parse_packet(y, &vy);
            if (vx.af_pcr) std::memset(x + 6, 0, 6), std::memset(y + 6, 0, 6);
            PesHeader h;
            if (vx.pusi && vx.payload_off < PKT &&
                parse_pes_header(x + vx.payload_off, PKT - vx.payload_off, &h) && h.complete) {
                if (h.pts_off >= 0) std::memset(x + vx.payload_off + h.pts_off, 0, 5), std::memset(y + vx.payload_off + h.pts_off, 0, 5);
                if (h.dts_off >= 0) std::memset(x + vx.payload_off + h.dts_off, 0, 5), std::memset(y + vx.payload_off + h.dts_off, 0, 5);
            }
            same = same && std::memcmp(x, y, PKT) == 0;
        }
    }
    CHECK("bytes: outside PTS/DTS/PCR, PMT, inserted and dropped packets the output is the input",
          same && replaced > 100 && passed > 100);
    const EgressResult& r = core.process(nullptr, 0, 0);
    CHECK("bytes: an empty buffer gives no packets, no edits", r.packets() == 0 && r.edits().empty());
}

// F1 (B-250): the element's PCR timer. Ticks every 35 ms between sparse buffers and through a
// 1 s hole keep the PCR PID's interval within 35 ms, adaptation-only on the last payload CC,
// and move nothing else: the same events as without them.
struct Ticked {
    Bytes out;
    std::vector<EgressEvent> ev;
    int64_t ticks = 0, tick_pkts = 0;
    bool none = true;
    EgressWindow win;
    bool win_ok = false;
};

Ticked ticked(const Bytes& in, bool tick) {
    const Content c(in);
    EgressCore core;
    core.set_clock(clock_e());
    Ticked r;
    // The buffers of content [2 s, 3 s) never come.
    const int64_t c0 = c.at(0), from = c0 + 2 * SEC, to = c0 + 3 * SEC;
    int64_t next = c0;   // content time of the last call
    for (size_t off = 0; off < in.size(); off += 1316) {
        const size_t n = std::min<size_t>(1316, in.size() - off);
        const int64_t at = c.at((int64_t)off);
        if (at >= from && at < to) continue;
        // The element's timer: wake at the core's next PCR instant while no buffer comes.
        for (int64_t due; tick && (due = core.pcr_due_at()) <= at + 100 * MS;) {
            const EgressResult& t = core.tick(std::max(due, next + 100 * MS));
            next = std::max(due, next + 100 * MS) - 100 * MS;
            if (t.edits().empty()) break;
            r.none = r.none && t.packets() == 0;
            r.tick_pkts += (int64_t)t.edits().size();
            t.apply(r.out);
            r.ticks++;
        }
        next = at;
        core.process(in.data() + off, n, at + 100 * MS).apply(r.out);
        for (const EgressEvent& e : core.take_events()) r.ev.push_back(e);
    }
    r.win_ok = core.take_window(1, &r.win);
    EgressWindow again;
    r.win_ok = r.win_ok && core.take_window(1, &again) && again.lateness_n == 0 &&
               again.pcr_interval_max_ns == 0 && !core.take_window(7, &again);
    return r;
}

void test_tick() {
    const Bytes in = ts_gen::egress(5 * SEC, true, false);
    {
        EgressCore core;
        CHECK("tick: before any buffer, nothing", core.tick(5000 * SEC).edits().empty());
    }
    const Ticked t = ticked(in, true), plain = ticked(in, false);
    size_t k = 0;
    CHECK("tick: sparse buffers and a 1 s hole ticked every 35 ms keep the PCR interval <= 35 ms",
          max_pcr_interval(t.out, 0x101, &k) <= 35 * MS && k > 100 && t.ticks > 28 && t.tick_pkts > 28);
    CHECK("tick: without the ticks the interval passes 100 ms (TR 101 290's jump)",
          max_pcr_interval(plain.out, 0x101) > 100 * MS);
    CHECK("tick: inserts only, at 0 of a result without packets", t.none);
    bool same = t.ev.size() == plain.ev.size();
    for (size_t i = 0; same && i < t.ev.size(); i++)
        same = t.ev[i].kind == plain.ev[i].kind && t.ev[i].from_ns == plain.ev[i].from_ns &&
               t.ev[i].to_ns == plain.ev[i].to_ns && t.ev[i].gap_ns == plain.ev[i].gap_ns;
    CHECK("tick: the same events (D_e start, the hole's lowering) as without the ticks", same && !t.ev.empty());
    // Input-caused mismatches (the hole cut payload whose CC a later PCR-only packet carries)
    // are the plain run's too; the ticks add none.
    auto mismatches = [](const Bytes& out, size_t* af_pcrs) {
        int last_cc = -1, bad = 0;
        *af_pcrs = 0;
        for (const uint8_t* p : Walk(out).pkts) {
            uint8_t b[PKT];
            std::memcpy(b, p, PKT);
            PacketView v;
            parse_packet(b, &v);
            if (v.pid != 0x101) continue;
            if (v.payload_off < PKT) {
                last_cc = v.cc;
            } else if (v.af_pcr && last_cc >= 0) {
                (*af_pcrs)++;
                bad += v.cc != last_cc;
            }
        }
        return bad;
    };
    size_t na = 0, nb = 0;
    const int bad_t = mismatches(t.out, &na), bad_p = mismatches(plain.out, &nb);
    CHECK("tick: the ticked PCRs adaptation-only on the PID's last payload CC (no mismatch added)",
          bad_t == bad_p && na > nb + 28);
    const EgressWindow& w = t.win;
    CHECK("window: lateness min <= mean <= max over the run, the PCR gap within 35 ms",
          t.win_ok && w.lateness_n > 0 && w.lateness_min_ns <= w.lateness_sum_ns / (int64_t)w.lateness_n &&
              w.lateness_sum_ns / (int64_t)w.lateness_n <= w.lateness_max_ns && w.pcr_interval_max_ns <= 35 * MS);
    CHECK("window: reset by take_window; none for a program not in the PAT", t.win_ok);
}

// A PMT that passes 1024 bytes with the descriptor leaves without it, told once (B-250).
Bytes big_pmt(const Bytes& in, size_t target) {
    Bytes out;
    uint8_t cc = 0;
    for (size_t o = 0; o + PKT <= in.size(); o += PKT) {
        const uint8_t* p = in.data() + o;
        if (ts_pid(p) != 0x1000) {
            out.insert(out.end(), p, p + PKT);
            continue;
        }
        std::deque<TsPacket> one(1);
        std::memcpy(one[0].b, p, PKT);
        Pmt m = *parse_pmt(one, 0x1000);
        std::vector<uint8_t> pi;
        const size_t base = build_pmt_section(1, m.pcr_pid, pi, m.streams, m.version).size();
        for (size_t left = target - base; left > 0;) {
            const size_t n = std::min<size_t>(left, 257);
            pi.push_back(0x80);
            pi.push_back((uint8_t)(n - 2));
            pi.insert(pi.end(), n - 2, (uint8_t)0xA5);
            left -= n;
        }
        packetise_section(0x1000, build_pmt_section(1, m.pcr_pid, pi, m.streams, m.version), cc, out);
    }
    return out;
}

void test_descriptor_dropped() {
    const Bytes in = big_pmt(ts_gen::egress(3 * SEC, false, false), 1000);
    const Run r = replay(in, fixed(100));
    bool none = true, kept = true;
    size_t n = 0;
    std::deque<TsPacket> sec;
    for (size_t o = 0; o + PKT <= r.out.size(); o += PKT) {
        const uint8_t* p = r.out.data() + o;
        if (ts_pid(p) != 0x1000) continue;
        if (p[1] & 0x40) sec.clear();
        sec.emplace_back();
        std::memcpy(sec.back().b, p, PKT);
        const std::optional<Pmt> m = parse_pmt(sec, 0x1000);
        if (!m) continue;
        HouseTimeDecl d;
        none = none && !hcdesc::find_in(m->program_info, &d);
        kept = kept && m->program_info.size() == 1000 - 12 - 4 - 5 * 3 - 7;
        n++;
        sec.clear();
    }
    CHECK("descriptor dropped: a 1000-byte PMT leaves without MRHT, its own loop kept", n > 5 && none && kept);
    CHECK("descriptor dropped: told once", count(r.ev, EgressEvent::Kind::descriptor_dropped) == 1 &&
                                               std::string(egress_event_name(EgressEvent::Kind::descriptor_dropped)) ==
                                                   "descriptor-dropped");
    const Run ok = replay(big_pmt(ts_gen::egress(3 * SEC, false, false), 990), fixed(100));
    CHECK("descriptor dropped: at 990 bytes it fits (1024 with it) and nothing is told",
          count(ok.ev, EgressEvent::Kind::descriptor_dropped) == 0);
}

}  // namespace

int main() {
    test_wrap();
    test_header_split();
    test_held_af();
    test_sparse_pcr();
    test_no_pcr_pid();
    test_no_pcr_pid_new_pmt();
    test_d_e();
    test_delay_unit();
    test_recover();
    test_ramp();
    test_gap_marker();
    test_descriptor_relay();
    test_reepoch();
    test_error_hold();
    test_timeline();
    test_unknown_e();
    test_lateness_cut();
    test_bytes();
    test_tick();
    test_descriptor_dropped();
    return test_summary("ts_egress");
}
