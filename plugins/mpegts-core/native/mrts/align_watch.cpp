#include "align_watch.h"

#include <algorithm>
#include <cmath>

namespace mrts {

// --- ArrivalRhythm -----------------------------------------------------------------------

void ArrivalRhythm::arrive(int64_t now_ns, int64_t hole_ns) {
    if (arrivals_ > 0 && now_ns - first_ns_ < TOGETHER_NS) {   // the same delivery
        last_ns_ = now_ns;
        return;
    }
    if (arrivals_ > 0) {
        const int64_t gap = std::max<int64_t>(now_ns - last_ns_ - std::max<int64_t>(hole_ns, 0), 0);
        if (gaps_.size() < (size_t)WINDOW) gaps_.push_back(gap);
        else gaps_[next_] = gap;
        next_ = (next_ + 1) % WINDOW;
    }
    first_ns_ = last_ns_ = now_ns;
    arrivals_++;
}

void ArrivalRhythm::resume(int64_t now_ns) {
    last_ns_ = now_ns;
    if (arrivals_ > 0 && now_ns - first_ns_ < TOGETHER_NS) return;   // the same delivery
    first_ns_ = now_ns;
    arrivals_++;
}

int64_t ArrivalRhythm::p95_ns() const {
    const size_t n = gaps_.size();
    if (n == 0) return 0;
    const size_t rank = (95 * n + 99) / 100;   // ceil(0.95 n), 1-based
    std::vector<int64_t> v(gaps_);
    std::nth_element(v.begin(), v.begin() + (rank - 1), v.end());
    return v[rank - 1];
}

int64_t ArrivalRhythm::limit_ns(const Config& cfg) const {
    if (arrivals_ < (uint64_t)MIN_ARRIVALS) return cfg.ceiling_ns;
    const double w = cfg.factor * (double)p95_ns();
    // The ceiling bounds W even below the floor, so a bad pair of settings cannot raise it.
    if (w >= (double)cfg.ceiling_ns) return cfg.ceiling_ns;
    int64_t out = (int64_t)std::llround(w);
    if (out < cfg.floor_ns) out = cfg.floor_ns;
    return std::min(out, cfg.ceiling_ns);
}

void ArrivalRhythm::reset() { *this = ArrivalRhythm(); }

// --- PaceGroup ---------------------------------------------------------------------------

// Before the group runs, the target; then a rise is a slew from (base, base_at), and once the
// target is at or under base the pace holds there until a skip lowers it.
int64_t PaceGroup::Snapshot::pace_at(int64_t now_ns) const {
    if (!started) return target;
    if (target <= base) return base;
    const int64_t rise = now_ns > base_at ? (now_ns - base_at) / RISE_DIV : 0;
    return std::min(target, base + rise);
}

PaceGroup::PaceGroup(int64_t fall_after_ns)
    : fall_after_ns_(fall_after_ns), bucket_ns_(std::max<int64_t>(fall_after_ns / 2, 1)) {}

int64_t PaceGroup::next_at() const {
    if (!has_clock_) return 0;   // the first time a member has starts the clock
    int64_t at = next_rotation_;
    if (started_ && target_ <= base_ - FALL_MIN_NS) at = std::min(at, next_skip_);
    for (const auto& kv : members_)
        if (kv.second.gone_at != NONE)
            at = std::min(at, kv.second.gone_at + wait(kv.second, GONE_NS));
    return at;
}

// The writer side of the seqlock (Boehm 2012): odd while the fields change, relaxed stores
// between two fences. One writer at a time.
void PaceGroup::publish() {
    const int64_t next = next_at();
    if (pub_target_.load(std::memory_order_relaxed) == target_ &&
        pub_base_.load(std::memory_order_relaxed) == base_ &&
        pub_base_at_.load(std::memory_order_relaxed) == base_at_ &&
        pub_next_at_.load(std::memory_order_relaxed) == next &&
        pub_started_.load(std::memory_order_relaxed) == started_)
        return;
    const uint32_t s = seq_.load(std::memory_order_relaxed);
    seq_.store(s + 1, std::memory_order_relaxed);
    std::atomic_thread_fence(std::memory_order_release);
    pub_target_.store(target_, std::memory_order_relaxed);
    pub_base_.store(base_, std::memory_order_relaxed);
    pub_base_at_.store(base_at_, std::memory_order_relaxed);
    pub_next_at_.store(next, std::memory_order_relaxed);
    pub_started_.store(started_, std::memory_order_relaxed);
    seq_.store(s + 2, std::memory_order_release);
}

PaceGroup::Snapshot PaceGroup::snapshot() const {
    Snapshot v;
    for (;;) {
        const uint32_t s0 = seq_.load(std::memory_order_acquire);
        v.target = pub_target_.load(std::memory_order_relaxed);
        v.base = pub_base_.load(std::memory_order_relaxed);
        v.base_at = pub_base_at_.load(std::memory_order_relaxed);
        v.next_at = pub_next_at_.load(std::memory_order_relaxed);
        v.started = pub_started_.load(std::memory_order_relaxed);
        std::atomic_thread_fence(std::memory_order_acquire);
        if (!(s0 & 1) && seq_.load(std::memory_order_relaxed) == s0) return v;
    }
}

int64_t PaceGroup::pace_at(int64_t now_ns) const {
    Snapshot s;
    s.target = target_;
    s.base = base_;
    s.base_at = base_at_;
    s.started = started_;
    return s.pace_at(now_ns);
}

int64_t PaceGroup::pace() const { return pace_at(has_clock_ ? clock_ : -1); }

// The clock never runs back: members' calls cross on the lock in any order.
int64_t PaceGroup::advance(int64_t now_ns) {
    if (now_ns >= 0) {
        if (!has_clock_) {
            has_clock_ = true;
            clock_ = now_ns;
            next_rotation_ = now_ns + bucket_ns_;
        } else if (now_ns > clock_) {
            clock_ = now_ns;
        }
    }
    return has_clock_ ? clock_ : -1;
}

// Each due rotation drops every member's oldest bucket and opens a new one; a value so ages
// out two to three buckets after it came.
void PaceGroup::rotate() {
    if (!has_clock_) return;
    for (auto& kv : members_) {
        State& s = kv.second;
        if (s.gone_at == NONE) continue;
        const int64_t after = wait(s, GONE_NS);
        if (clock_ - s.gone_at < after) continue;
        forget_window(s);
        give_back(s, s.gone_at, after);
        s.gone_at = NONE;
    }
    if (clock_ < next_rotation_) return;
    const int64_t n = (clock_ - next_rotation_) / bucket_ns_ + 1;
    next_rotation_ += n * bucket_ns_;
    for (auto& kv : members_) {
        int64_t* p = kv.second.peaks;
        for (int64_t k = 0; k < std::min<int64_t>(n, BUCKETS); k++) {
            for (int i = 0; i + 1 < BUCKETS; i++) p[i] = p[i + 1];
            p[BUCKETS - 1] = NONE;
        }
    }
    lower(fall_after_ns_);
}

void PaceGroup::lower(int64_t after) {
    const int64_t t = window_target();
    if (t >= target_) return;
    target_ = t;
    quiet_ = after < 0;
    after_ = after;
}

void PaceGroup::enter(State& s, int64_t v) {
    if (v > PACE_CEILING_NS || v < -LATENESS_LIMIT_NS) return;
    int64_t& open = s.peaks[BUCKETS - 1];
    open = std::max(open, v);
    target_ = std::max(target_, v);
}

// The slot at `t`, a new one with nothing in it if the last is over.
PaceGroup::Slot& PaceGroup::slot_at(State& s, int64_t t) {
    if (!s.slots.empty() && s.slots.back().at < 0) s.slots.back().at = t;   // before the clock
    if (s.slots.empty() || t - s.slots.back().at >= SLOT_NS)
        s.slots.push_back(Slot{t, PACE_CEILING_NS, NONE});
    return s.slots.back();
}

void PaceGroup::spike(State& s, int64_t v, int64_t t) {
    Slot& c = slot_at(s, t);
    c.hi = std::max(c.hi, v);
    enter(s, v);
}

void PaceGroup::follow(State& s, int64_t v, int64_t t) {
    // Until its window is past what came before the absence, that may count once more.
    if (s.gone_at != NONE && t - s.gone_at >= WINDOW_NS) s.gone_at = NONE;
    // The pace has to come back up for half of what it gave back: that was too soon.
    if (s.left_at != NONE && v > std::max(target_ + FALL_MIN_NS, s.left)) {
        const int64_t down = t - s.left_at;
        if (down < BUCKETS * bucket_ns_) {
            s.patience = std::max(wait(s, 0), 2 * down);
            s.patience_at = t;
        }
        s.left_at = NONE;
    }
    Slot& c = slot_at(s, t);
    const bool opened = c.hi == NONE;
    c.lo = std::min(c.lo, v);
    spike(s, v, t);
    if (!opened) return;
    while (s.slots.front().at < t - BUCKETS * bucket_ns_ - LEVEL_NS) s.slots.pop_front();
    const int64_t after = wait(s, STEP_NS);
    give_back(s, t - after, after);
}

void PaceGroup::give_back(State& s, int64_t since, int64_t after) {
    const int64_t was = target_;
    if (was - window_target() < LEVEL_FALL_NS) return;
    lower(after);
    s.left_at = since;
    s.left = target_ + (was - target_) / 2;
}

int64_t PaceGroup::wait(const State& s, int64_t least) const {
    return s.patience && clock_ - s.patience_at < PATIENCE_NS ? std::max(least, s.patience) : least;
}

// Each slot's level: the most its needs stayed at or over for LEVEL_NS around it. What a slot
// showed counts less the fall of the level since; the slot a step is in takes its neighbour's.
int64_t PaceGroup::held(const State& s) const {
    const int64_t peak = *std::max_element(s.peaks, s.peaks + BUCKETS);
    const size_t n = s.slots.size(), w = LEVEL_NS / SLOT_NS;
    if (peak == NONE || n < w) return peak;
    std::vector<int64_t> level(n + 2, -LATENESS_LIMIT_NS);   // slot i's at i + 1
    for (size_t j = 0; j + w <= n; j++) {
        int64_t low = PACE_CEILING_NS;
        for (size_t i = j; i < j + w; i++) {
            const int64_t lo = s.slots[i].lo;   // at the ceiling: no need in it, so no level
            low = std::min(low, lo < PACE_CEILING_NS ? lo : -LATENESS_LIMIT_NS);
        }
        for (size_t i = j; i < j + w; i++) level[i + 1] = std::max(level[i + 1], low);
    }
    // Now: the most over the wait, the slot it began in and this one beside it.
    const size_t last = std::min<size_t>(n, wait(s, STEP_NS) / SLOT_NS + 2);
    const int64_t now = *std::max_element(level.end() - 1 - last, level.end() - 1);
    if (now == -LATENESS_LIMIT_NS) return peak;   // it stepped down to nothing it showed
    int64_t h = NONE;
    for (size_t i = 0; i < n; i++) {
        if (s.slots[i].at + SLOT_NS + BUCKETS * bucket_ns_ <= clock_) continue;   // context only
        const int64_t was = std::max({level[i], level[i + 1], level[i + 2]});
        h = std::max(h, s.slots[i].hi - std::max<int64_t>(was - now, 0));
    }
    return std::min(peak, h);
}

void PaceGroup::forget_window(State& s) {
    std::fill(s.peaks, s.peaks + BUCKETS, NONE);
    s.slots.clear();
    s.left_at = NONE;
}

int64_t PaceGroup::window_target() const {
    int64_t t = 0;
    for (const auto& kv : members_) t = std::max(t, held(kv.second));
    return t;
}

void PaceGroup::settle(int64_t t, int64_t cur, int64_t was, Event* ev, bool skip, int64_t floor) {
    if (started_) {
        if (t < 0) {
            base_ = target_;   // no time yet: nothing is paced, it steps
        } else if (target_ > cur) {
            const int64_t to = std::max(cur, std::min(floor, target_));
            if (to > cur || was <= cur) {   // a step or a new rise; one under way keeps its line
                base_ = to;
                base_at_ = t;
            }
        } else {
            if (target_ != was) {   // a rise ends where it is
                base_ = cur;
                base_at_ = t;
            }
            if (skip && cur - target_ >= FALL_MIN_NS && t >= next_skip_) {
                base_ = std::max(target_, cur - FALL_MAX_NS);
                base_at_ = t;
                next_skip_ = t + FALL_SPACING_NS;
                if (ev && !quiet_) {
                    ev->fell_ns = cur - base_;
                    ev->after_ns = after_;
                }
            }
        }
    }
    publish();
}

void PaceGroup::join(Member m, int64_t seed_ns, int64_t now_ns) {
    const int64_t t = advance(now_ns);
    const int64_t cur = pace_at(t), was = target_;
    rotate();
    State& s = members_[m];
    s = State();
    s.asleep = std::make_shared<std::atomic<int64_t>>(NONE);
    if (seed_ns >= 0) spike(s, seed_ns, t);
    // A fall a rotation made due waits for the members' next tick: the joiner reports none.
    settle(t, cur, was, nullptr, false);
}

void PaceGroup::leave(Member m, int64_t now_ns) {
    auto it = members_.find(m);
    if (it == members_.end()) return;
    const int64_t t = advance(now_ns);
    const int64_t cur = pace_at(t), was = target_;
    rotate();
    members_.erase(it);
    lower(-1);
    settle(t, cur, was, nullptr);
}

// Falling: over the newer half (the stretches that end after now - span / 2) nothing counts,
// or its median is more than FALL_NS under the level: half its counted length lies there.
bool PaceGroup::falling(const State& s, int64_t now_ns) {
    const int64_t after = now_ns - s.span / 2, under = s.level - FALL_NS;
    int64_t newer = 0, below = 0;
    for (const Counted& c : s.counted) {
        const int64_t len = c.end > after ? c.len : 0;
        newer += len;
        below += c.mid < under ? len : 0;
    }
    return newer == 0 || 2 * below >= newer;
}

// The median of the newer half alone: what a re-anchor takes, so a step's own stretch (its mid
// halfway) is no anchor.
int64_t PaceGroup::recent(const State& s, int64_t now_ns) {
    const int64_t after = now_ns - s.span / 2;
    int64_t total = 0;
    for (const Counted& c : s.counted) total += c.end > after ? c.len : 0;
    int64_t acc = 0;
    for (const Counted& c : s.counted) {
        if (c.end <= after) continue;
        acc += c.len;
        if (2 * acc >= total) return c.mid;
    }
    return s.level;
}

int64_t PaceGroup::anchor_for(Member m, int64_t raw, int64_t anchor_min) const {
    const int64_t own = members_.at(m).anchor;
    int64_t a = raw;
    if (anchor_min != NONE && anchor_min > raw && anchor_min - raw <= ANCHOR_BAND_NS &&
        anchor_min != own)
        a = anchor_min;
    // The nearest anchor of the others within the band, its own aside; ties to the first member.
    int64_t best = a, dist = ANCHOR_BAND_NS + 1;
    for (const auto& kv : members_) {
        const int64_t o = kv.second.anchor;
        if (kv.first == m || o == 0 || o == own) continue;
        const int64_t d = o > a ? o - a : a - o;
        if (d < dist) {
            best = o;
            dist = d;
        }
    }
    return best;
}

void PaceGroup::move_anchor(State& s, int64_t raw, int64_t a) {
    s.anchor = a;
    s.window.clear();
    s.counted.clear();
    s.span = s.len = 0;
    s.has_last = false;
    s.has_need = false;
    s.slots.clear();   // the level too (B-272)
    s.left_at = NONE;
    s.level = std::clamp(raw - a, -LATENESS_LIMIT_NS, LATENESS_LIMIT_NS);
}

void PaceGroup::observe(Member m, int64_t now_ns, int64_t lateness_ns, bool fresh, bool gapped,
                        Event* ev, bool held, int64_t anchor_min) {
    auto it = members_.find(m);
    if (it == members_.end()) return;
    const int64_t t = advance(now_ns);
    const int64_t cur = pace_at(t), was = target_;
    rotate();
    State& s = it->second;
    // Clamped for the shown lateness only: past the ceiling it sets no pace (B-204).
    const int64_t l = std::clamp(lateness_ns, -LATENESS_LIMIT_NS, LATENESS_LIMIT_NS);
    const int64_t len = now_ns - s.last_at;
    // The stretch since the run's last arrival; it counts unless the lateness fell over it. A held
    // arrival is none's end nor start: its lateness is our hold (B-204).
    if (s.has_last && !fresh && !held && len > 0) {
        const bool counts = l >= s.last_lateness;
        const Stretch st{now_ns, len, (s.last_lateness + l) / 2, counts};
        s.window.push_back(st);
        s.span += len;
        if (counts) {
            s.len += len;
            const Counted c{st.mid, len, now_ns};
            s.counted.insert(std::upper_bound(s.counted.begin(), s.counted.end(), c), c);
        }
    }
    s.has_last = !held;
    s.last_at = now_ns;
    s.last_lateness = l;
    while (!s.window.empty() && s.window.front().end <= now_ns - WINDOW_NS) {
        const Stretch& f = s.window.front();
        s.span -= f.len;
        if (f.counts) {
            s.len -= f.len;
            s.counted.erase(std::lower_bound(s.counted.begin(), s.counted.end(),
                                             Counted{f.mid, f.len, f.end}));
        }
        s.window.pop_front();
    }
    // The median: the smallest mid with at least half the counted length at or below it; the
    // arrival's own lateness while none counts.
    s.level = l;
    int64_t acc = 0;
    for (const Counted& c : s.counted) {
        acc += c.len;
        if (2 * acc >= s.len) {
            s.level = c.mid;
            break;
        }
    }
    s.has_level = true;
    // Taken once the stretches span half a second and a third of that counts (jitter counts
    // half of a steady input's, a catch-up much less); taking again the need the open bucket
    // holds changes nothing, but for an anchored member, whose anchor may clear.
    const bool same =
        s.anchor == 0 && s.has_need && s.level == s.need && s.peaks[BUCKETS - 1] >= s.need;
    int64_t floor = NONE;
    bool moved = false;
    if (!held && !same && s.span >= SPAN_NS && 3 * s.len >= s.span && !falling(s, now_ns)) {
        // Off the house timeline by its anchor and its newer half; at the clamp, by this
        // arrival whole.
        const int64_t lvl = recent(s, now_ns);
        const int64_t off = lvl >= LATENESS_LIMIT_NS || lvl <= -LATENESS_LIMIT_NS
                                ? std::clamp(lateness_ns, -ANCHOR_LIMIT_NS, ANCHOR_LIMIT_NS)
                                : lvl;
        const int64_t raw = std::clamp(s.anchor + off, -ANCHOR_LIMIT_NS, ANCHOR_LIMIT_NS);
        if (s.anchor != 0 && raw >= -ANCHOR_BAND_NS && raw <= ANCHOR_BAND_NS) {
            // Back on the house timeline: the anchor clears; its rejoin is a catch-up (B-205).
            move_anchor(s, raw, 0);
            moved = true;
        } else if (s.level > PACE_CEILING_NS || s.level < -PACE_CEILING_NS) {
            // Steadily past the ceiling either way: no pace can align it, so it is re-anchored
            // (the owner's rule, B-205). Its peaks leave the window as on a leave (B-204).
            move_anchor(s, raw, anchor_for(m, raw, anchor_min));
            moved = true;
            forget_window(s);
            lower(-1);
        } else {
            s.need = s.level;
            s.has_need = true;
            follow(s, s.need, t);
            if (!gapped) floor = s.need;   // the aggregator waits on its data: a step stops nothing
        }
    } else if (!held && same) {
        follow(s, s.need, t);   // its level is told by time (B-272)
    }
    if (ev) {
        ev->anchor_ns = s.anchor;
        ev->reanchored = moved;
    }
    settle(t, cur, was, ev, true, floor);
}

void PaceGroup::raise(Member m, int64_t pace_ns, int64_t now_ns, Event* ev) {
    auto it = members_.find(m);
    if (it == members_.end()) return;
    const int64_t t = advance(now_ns);
    const int64_t cur = pace_at(t), was = target_;
    rotate();
    spike(it->second, pace_ns, t);
    if (ev) ev->anchor_ns = it->second.anchor;
    settle(t, cur, was, ev);
}

void PaceGroup::tick(int64_t now_ns, Event* ev) {
    const int64_t t = advance(now_ns);
    const int64_t cur = pace_at(t), was = target_;
    rotate();
    settle(t, cur, was, ev);
}

void PaceGroup::start() {
    if (started_) return;
    started_ = true;
    base_ = target_;
    base_at_ = has_clock_ ? clock_ : 0;
    publish();
}

bool PaceGroup::lateness(Member m, int64_t* out) const {
    auto it = members_.find(m);
    if (it == members_.end() || !it->second.has_level) return false;
    *out = it->second.level;
    return true;
}

bool PaceGroup::need(Member m, int64_t* out) const {
    auto it = members_.find(m);
    if (it == members_.end() || !it->second.has_need) return false;
    *out = it->second.need;
    return true;
}

bool PaceGroup::peak(Member m, int64_t* out) const {
    auto it = members_.find(m);
    if (it == members_.end()) return false;
    int64_t p = NONE;
    for (const int64_t v : it->second.peaks) p = std::max(p, v);
    if (p == NONE) return false;
    *out = p;
    return true;
}

int64_t PaceGroup::anchor(Member m) const {
    auto it = members_.find(m);
    return it != members_.end() ? it->second.anchor : 0;
}

bool PaceGroup::hear(Member m, int64_t now_ns, int64_t limit_ns) {
    auto it = members_.find(m);
    if (it == members_.end()) return false;
    // A task overdue, or every member that counts silent past its W until now: the process, or
    // what feeds the whole group, stood still (a common stall) and this arrival ends it.
    bool any = false, common = true;
    for (const auto& kv : members_) {
        const State& o = kv.second;
        const int64_t a = o.asleep ? o.asleep->load(std::memory_order_acquire) : NONE;
        if (a != NONE && now_ns - a > FREEZE_NS) thaw(now_ns);
        if (o.heard == NONE) continue;
        any = true;
        if (now_ns - o.heard < o.limit) common = false;
    }
    if (any && common) thaw(now_ns);
    State& s = it->second;
    const bool froze = s.heard != NONE && froze_to_ != NONE && froze_to_ > s.heard;
    // The stretch over a stall would count half of it as lateness (a burst up to twice the pace
    // late is over at its first arrival).
    if (froze || (s.heard != NONE && now_ns - s.heard >= limit_ns)) s.has_last = false;
    // A first arrival (or one after a mute) flows since before anyone's silence: no grace.
    if (s.heard == NONE) s.flow_from = NONE;
    else if (now_ns - s.heard > s.limit / 2) s.flow_from = now_ns;
    s.heard = now_ns;
    s.limit = limit_ns;
    return froze;
}

void PaceGroup::thaw(int64_t now_ns) { froze_to_ = std::max(froze_to_, now_ns); }

std::shared_ptr<std::atomic<int64_t>> PaceGroup::sleeper(Member m) const {
    auto it = members_.find(m);
    return it != members_.end() ? it->second.asleep : nullptr;
}

void PaceGroup::mute(Member m, int64_t now_ns) {
    auto it = members_.find(m);
    if (it == members_.end()) return;
    State& s = it->second;
    s.heard = s.flow_from = NONE;
    const int64_t t = advance(now_ns);
    if (s.gone_at == NONE && t >= 0) s.gone_at = t;
    publish();
}

void PaceGroup::forget(Member m, int64_t now_ns) {
    auto it = members_.find(m);
    if (it == members_.end()) return;
    const int64_t t = advance(now_ns);
    const int64_t cur = pace_at(t), was = target_;
    rotate();
    State& s = it->second;
    forget_window(s);
    s.window.clear();
    s.counted.clear();
    s.span = s.len = 0;
    s.has_last = s.has_need = false;
    s.gone_at = NONE;
    lower(-1);
    settle(t, cur, was, nullptr);
}

// Another member flowed while this one was silent: heard well after its last arrival (half its W:
// in a common stall they stop together), and for a whole W since its run began, so a group's
// resume gives the slower member its W (p4-20).
PaceGroup::Quiet PaceGroup::quiet(Member m, int64_t last_ns, int64_t limit_ns,
                                  int64_t now_ns) const {
    const int64_t silent = now_ns - last_ns;
    if (silent < limit_ns) return Quiet::no;
    if (silent >= PACE_CEILING_NS) return Quiet::absent;
    // One that never came in, or not since it was absent, stalled nothing: absent at W as before.
    auto me = members_.find(m);
    if (me == members_.end() || me->second.heard == NONE) return Quiet::absent;
    for (const auto& [o, s] : members_) {
        if (o == m || s.heard == NONE) continue;
        if (s.heard > last_ns + limit_ns / 2 && now_ns >= std::max(s.flow_from, last_ns) + limit_ns)
            return Quiet::absent;
    }
    return Quiet::held;
}

// --- PaceRegistry ------------------------------------------------------------------------

PaceRegistry& PaceRegistry::global() {
    // Never destroyed: a streaming thread may still reach it while the process exits.
    static PaceRegistry* r = new PaceRegistry();
    return *r;
}

// A map's node never moves: the pointer holds until the group is erased, at its last leave.
PaceRegistry::Membership PaceRegistry::join(const std::string& key, int64_t seed_ns,
                                            int64_t fall_after_ns, int64_t now_ns) {
    std::lock_guard<std::mutex> lk(mu_);
    Membership m;
    m.key = key;
    m.member = ++next_;
    PaceGroup& g = groups_.try_emplace(key, fall_after_ns).first->second;
    m.late = g.started();
    m.group = &g;
    g.join(m.member, seed_ns, now_ns);
    m.asleep = g.sleeper(m.member);
    return m;
}

void PaceRegistry::leave(Membership* m, int64_t now_ns) {
    if (!m || !m->member) return;
    std::lock_guard<std::mutex> lk(mu_);
    if (m->group) {
        m->group->leave(m->member, now_ns);
        if (m->group->size() == 0) groups_.erase(m->key);
    }
    m->member = 0;
    m->group = nullptr;
    m->asleep.reset();
}

void PaceRegistry::observe(const Membership& m, int64_t now_ns, int64_t lateness_ns, bool fresh,
                           bool gapped, PaceGroup::Event* ev, bool held, int64_t anchor_min) {
    std::lock_guard<std::mutex> lk(mu_);
    if (m.member && m.group)
        m.group->observe(m.member, now_ns, lateness_ns, fresh, gapped, ev, held, anchor_min);
}

void PaceRegistry::raise(const Membership& m, int64_t pace_ns, int64_t now_ns,
                         PaceGroup::Event* ev) {
    std::lock_guard<std::mutex> lk(mu_);
    if (m.member && m.group) m.group->raise(m.member, pace_ns, now_ns, ev);
}

bool PaceRegistry::hear(const Membership& m, int64_t now_ns, int64_t limit_ns) {
    std::lock_guard<std::mutex> lk(mu_);
    return m.member && m.group && m.group->hear(m.member, now_ns, limit_ns);
}

void PaceRegistry::thaw(const Membership& m, int64_t now_ns) {
    std::lock_guard<std::mutex> lk(mu_);
    if (m.member && m.group) m.group->thaw(now_ns);
}

void PaceRegistry::mute(const Membership& m, int64_t now_ns) {
    std::lock_guard<std::mutex> lk(mu_);
    if (m.member && m.group) m.group->mute(m.member, now_ns);
}

void PaceRegistry::forget(const Membership& m, int64_t now_ns) {
    std::lock_guard<std::mutex> lk(mu_);
    if (m.member && m.group) m.group->forget(m.member, now_ns);
}

PaceGroup::Quiet PaceRegistry::quiet(const Membership& m, int64_t last_ns, int64_t limit_ns,
                                     int64_t now_ns) const {
    std::lock_guard<std::mutex> lk(mu_);
    if (m.member && m.group) return m.group->quiet(m.member, last_ns, limit_ns, now_ns);
    return now_ns - last_ns < limit_ns ? PaceGroup::Quiet::no : PaceGroup::Quiet::absent;
}

void PaceRegistry::tick(const Membership& m, int64_t now_ns, PaceGroup::Event* ev) {
    std::lock_guard<std::mutex> lk(mu_);
    if (m.member && m.group) m.group->tick(now_ns, ev);
}

void PaceRegistry::start(const Membership& m) {
    std::lock_guard<std::mutex> lk(mu_);
    if (m.member && m.group) m.group->start();
}

int64_t PaceRegistry::Membership::pace_ns(int64_t now_ns) const {
    return member && group ? group->snapshot().pace_at(now_ns) : 0;
}

PaceGroup::Snapshot PaceRegistry::Membership::snapshot() const {
    return member && group ? group->snapshot() : PaceGroup::Snapshot();
}

PaceRegistry::View PaceRegistry::view(const Membership& m, int64_t now_ns) const {
    std::lock_guard<std::mutex> lk(mu_);
    View v;
    if (!m.member || !m.group) return v;
    const PaceGroup& g = *m.group;
    v.pace_ns = now_ns >= 0 ? g.pace_at(now_ns) : g.pace();
    v.target_ns = g.target();
    v.has_lateness = g.lateness(m.member, &v.lateness_ns);
    v.anchor_ns = g.anchor(m.member);
    v.members = g.size();
    return v;
}

size_t PaceRegistry::groups() const {
    std::lock_guard<std::mutex> lk(mu_);
    return groups_.size();
}

// --- GapPlanner --------------------------------------------------------------------------

bool GapPlanner::stale(int64_t start_ns, int64_t end_ns) const {
    return has_ && (end_ns < horizon_ || (end_ns == horizon_ && start_ns < end_ns));
}

void GapPlanner::emitted(int64_t end_ns) {
    if (!has_ || end_ns > horizon_) {
        horizon_ = end_ns;
        has_ = true;
    }
}

bool GapPlanner::take(int64_t now_ns, int64_t pace_ns, const int64_t* next_ns, Gap* out) {
    int64_t target = now_ns - pace_ns;
    if (next_ns && *next_ns < target) target = *next_ns;
    if (target < 0) return false;   // running time cannot go there
    if (!has_) {
        has_ = true;
        horizon_ = target;
        *out = Gap{target, target};
        return true;
    }
    if (target <= horizon_) return false;
    *out = Gap{horizon_, target};
    horizon_ = target;
    return true;
}

bool GapPlanner::take_piece(int64_t now_ns, int64_t pace_ns, int64_t piece_ns,
                            const int64_t* next_ns, Gap* out) {
    const int64_t due = now_ns - pace_ns;
    if (due < 0 || piece_ns <= 0) return false;
    const int64_t start = has_ ? horizon_ : due;
    if (start > due) return false;
    int64_t end = start + piece_ns;
    if (next_ns) {
        if (*next_ns <= start) return false;
        end = std::min(end, *next_ns);
    }
    has_ = true;
    horizon_ = end;
    *out = Gap{start, end};
    return true;
}

void GapPlanner::reset() {
    has_ = false;
    horizon_ = 0;
}

}  // namespace mrts
