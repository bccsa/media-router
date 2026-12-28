#include "ts_stc.h"

#include <algorithm>
#include <climits>
#include <cstddef>
#include <cstring>

namespace mrts {
namespace {

constexpr int64_t E9 = 1000000000;
constexpr int64_t Q16 = 65536;
constexpr int64_t DELTA_LIM = 1LL << 60;     // |σ - σ_ref| a mapping evaluates (36 years)
constexpr int64_t FIT_X_LIM = 1LL << 40;     // fit points within 1100 s of the newest
constexpr int64_t FIT_Y_LIM = 1LL << 30;     // fit d within ±1.07 s of the newest

// Floor semantics as ts_house.cpp (its helpers are file-local there).
int64_t floor_div(int64_t a, int64_t b) {
    const int64_t q = a / b;
    return (a % b != 0 && (a < 0) != (b < 0)) ? q - 1 : q;
}

int64_t clamp64(int64_t v, int64_t lo, int64_t hi) { return v < lo ? lo : v > hi ? hi : v; }

int64_t sat_add(int64_t a, int64_t b) {
    if (b > 0 && a > INT64_MAX - b) return INT64_MAX;
    if (b < 0 && a < INT64_MIN - b) return INT64_MIN;
    return a + b;
}

int64_t sat_sub(int64_t a, int64_t b) {
    if (b < 0 && a > INT64_MAX + b) return INT64_MAX;
    if (b > 0 && a < INT64_MIN + b) return INT64_MIN;
    return a - b;
}

// The window rule's history (the hold plus one run of buckets) stays within 100,000 buckets.
int64_t fall_hold_bound(const ClockLockConfig& c, int64_t ns) {
    const int64_t room = sat_sub(99998 * c.bucket_ns, std::max<int64_t>(c.step_hold_ns, 0));
    return clamp64(ns, 0, clamp64(room, 0, 10000 * E9));
}

// floor(x * ppb / 1e9) without forming x * ppb: x = q * 1e9 + r, 0 <= r < 1e9.
int64_t mul_ppb(int64_t x, int64_t ppb) {
    x = clamp64(x, -DELTA_LIM, DELTA_LIM);
    ppb = clamp64(ppb, -E9, E9);
    const int64_t q = floor_div(x, E9);
    return q * ppb + floor_div((x - q * E9) * ppb, E9);
}

// a - b on the PCR circle: the 33-bit base folded by fold33, the extension carried.
static_assert(PCR_MODULO == 300 * PTS_WRAP, "the PCR wraps exactly when its 33-bit base does");
int64_t pcr_delta(int64_t a, int64_t b) {
    const int64_t ab = floor_div(a, 300), bb = floor_div(b, 300);
    return fold33(ab - bb) * 300 + ((a - ab * 300) - (b - bb * 300));
}

int64_t median(std::vector<int64_t> v) {
    const size_t k = (v.size() - 1) / 2;
    std::nth_element(v.begin(), v.begin() + k, v.end());
    return v[k];
}

// Least squares in ms (x) by ns (y), centred on floor means so the cross terms
// stay tiny: for <= 1000 points, |x| <= 2.2e6 and |y| <= 2^31, every sum < 2^63.
bool ls_fit(const std::vector<int64_t>& X, const std::vector<int64_t>& Y, const std::vector<char>* keep,
            int64_t* mx, int64_t* my, int64_t* ppb) {
    int64_t n = 0, sx = 0, sy = 0;
    for (size_t i = 0; i < X.size(); i++) {
        if (keep && !(*keep)[i]) continue;
        n++;
        sx += X[i];
        sy += Y[i];
    }
    if (n < 3) return false;
    *mx = floor_div(sx, n);
    *my = floor_div(sy, n);
    int64_t cx = 0, cy = 0, sxx = 0, sxy = 0;
    for (size_t i = 0; i < X.size(); i++) {
        if (keep && !(*keep)[i]) continue;
        const int64_t x = X[i] - *mx, y = Y[i] - *my;
        cx += x;
        cy += y;
        sxx += x * x;
        sxy += x * y;
    }
    const int64_t den = sxx - cx * cx / n, num = sxy - cx * cy / n;
    if (den <= 0) return false;
    // ns per ms is ppm: ppb = 1000 * num / den, split so 1000 * remainder fits.
    const int64_t q = clamp64(num / den, -1000000, 1000000);
    *ppb = 1000 * q + 1000 * (num % den) / den;
    return true;
}

}  // namespace

int64_t StcLine::travel(int64_t sigma) const {
    if (slew_ns == 0 || slew_ppb == 0) return 0;
    const int64_t d = sat_sub(sigma, sigma_ref);
    if (d <= 0) return 0;
    const int64_t m = mul_ppb(d, slew_ppb);
    return slew_ns > 0 ? std::min(m, slew_ns) : -std::min(m, -slew_ns);
}

int64_t StcLine::house_of(int64_t sigma) const {
    const int64_t d = clamp64(sat_sub(sigma, sigma_ref), -DELTA_LIM, DELTA_LIM);
    return sat_add(sat_add(sat_add(house_ref, d), mul_ppb(d, rate_ppb)), travel(sigma));
}

ClockLock::ClockLock(const ClockLockConfig& cfg) : cfg_(cfg) {
    // Bounds that keep every product in 64 bits (see ls_fit and the Q16 loop).
    cfg_.bucket_ns = clamp64(cfg_.bucket_ns, 1000000, 10 * E9);
    cfg_.rate_buckets_min = (int)clamp64(cfg_.rate_buckets_min, 3, 1000);
    cfg_.rate_buckets_max = (int)clamp64(cfg_.rate_buckets_max, cfg_.rate_buckets_min, 1000);
    cfg_.rate_tau_ns = clamp64(cfg_.rate_tau_ns, cfg_.bucket_ns, 10000 * E9);
    cfg_.rate_max_ppm = clamp64(cfg_.rate_max_ppm, 0, 100000);
    cfg_.rate_warn_ppm = clamp64(cfg_.rate_warn_ppm, 0, 100000);
    cfg_.rate_refit_mads = (int)clamp64(cfg_.rate_refit_mads, 0, 1000);
    cfg_.offset_buckets = (int)clamp64(cfg_.offset_buckets, 1, 1000);
    cfg_.slew_acquire_ppm = clamp64(cfg_.slew_acquire_ppm, 0, 100000);
    cfg_.slew_track_ppm = clamp64(cfg_.slew_track_ppm, 0, 100000);
    cfg_.step_fall_hold_ns = fall_hold_bound(cfg_, cfg_.step_fall_hold_ns);
}

// A shorter hold trims the history at the next close. A longer one lets it grow: the run that held
// the line under the old hold is kept in it and holds the line until it is the new hold old.
void ClockLock::set_step_fall_hold(int64_t ns) {
    const int64_t v = fall_hold_bound(cfg_, ns);
    if (v == cfg_.step_fall_hold_ns) return;
    cfg_.step_fall_hold_ns = v;
    if (v > 0) return;
    fall_hist_.clear();   // off: the backlog rule; a later hold starts a window of its own
    fall_since_ = -1;
}

int64_t ClockLock::eps_ppb() const { return floor_div(eps_q16_ + Q16 / 2, Q16); }

int64_t ClockLock::ppb() const { return eps_ppb(); }

ClockLock::Phase ClockLock::phase() const {
    if (started_ && sat_sub(last_seen_h_, last_sample_h_) >= cfg_.lost_ns) return Phase::lost;
    return locked_ ? Phase::locked : Phase::acquiring;
}

void ClockLock::tick(int64_t now_ns) {
    if (now_ns > last_seen_h_) last_seen_h_ = now_ns;
}

void ClockLock::feed(int64_t sigma, int64_t h) {
    if (!started_) {
        // β from the first sample; the acquisition slew pulls it to the envelope.
        started_ = true;
        line_ = StcLine{sigma, h, eps_ppb(), 0, 0};
        origin_h_ = epoch_h_ = h;
        win_h_ = h;
        bucket_ = 0;
        cur_ = Point{sigma, h, Level::fit};
        last_sample_h_ = last_seen_h_ = h;
        resid_.push_back({h, 0});
        return;
    }
    last_sample_h_ = std::max(last_sample_h_, h);
    last_seen_h_ = std::max(last_seen_h_, h);
    resid_.push_back({h, sat_sub(h, line_.house_of(sigma))});
    while (resid_.front().first < sat_sub(last_sample_h_, cfg_.residual_window_ns)) resid_.pop_front();

    const int64_t k = floor_div(sat_sub(h, origin_h_), cfg_.bucket_ns);
    if (k > bucket_) {
        close_bucket(sigma, h);
        bucket_ = k;
        cur_ = Point{sigma, h, Level::fit};
    } else if (sat_sub(h, sigma) < sat_sub(cur_.house, cur_.sigma)) {
        cur_ = Point{sigma, h, Level::fit};
    }
}

bool ClockLock::fit(int64_t* ppb, int* n_out) const {
    size_t zi = hist_.size();
    while (zi > 0 && hist_[zi - 1].level != Level::fit) zi--;
    if (zi == 0) return false;
    const Point& z = hist_[zi - 1];
    const int64_t dz = sat_sub(z.house, z.sigma);
    const int64_t span = std::min(cfg_.rate_buckets_max * cfg_.bucket_ns, FIT_X_LIM);
    std::vector<int64_t> X, Y;
    for (size_t i = zi; i-- > 0 && (int)X.size() < cfg_.rate_buckets_max;) {
        const Point& p = hist_[i];
        if (p.level != Level::fit) continue;
        if (sat_sub(z.house, p.house) > span) break;   // an outage must not stretch the window
        const int64_t dx = sat_sub(p.sigma, z.sigma);
        if (dx < -FIT_X_LIM || dx > FIT_X_LIM) continue;
        X.push_back(floor_div(dx, 1000000));
        Y.push_back(clamp64(sat_sub(sat_sub(p.house, p.sigma), dz), -FIT_Y_LIM, FIT_Y_LIM));
    }
    const int n = (int)X.size();
    int64_t mx, my, first;
    if (n < cfg_.rate_buckets_min || !ls_fit(X, Y, nullptr, &mx, &my, &first)) return false;

    // Refit once without the points more than k MAD above the first line.
    std::vector<int64_t> r(n), dev(n);
    for (int i = 0; i < n; i++) r[i] = (Y[i] - my) - first * (X[i] - mx) / 1000;
    const int64_t mid = median(r);
    for (int i = 0; i < n; i++) dev[i] = r[i] > mid ? r[i] - mid : mid - r[i];
    const int64_t cut = cfg_.rate_refit_mads * median(dev);
    std::vector<char> keep(n);
    for (int i = 0; i < n; i++) keep[i] = r[i] <= cut;
    int64_t second;
    *ppb = ls_fit(X, Y, &keep, &mx, &my, &second) ? second : first;
    *n_out = n;
    return true;
}

// A bucket joins the fit's level within step_ns of the level's bucket `lag` before it,
// at that bucket's rate. lag: the most buckets in which no rate error within the clamps
// (2 x rate_max) reaches step_ns, so no fit is locked out and a step or faster drift shows.
void ClockLock::classify(int64_t house_now) {
    Point& b = hist_.back();
    const int64_t step = cfg_.step_ns;
    const int64_t drift = 2 * cfg_.rate_max_ppm * cfg_.bucket_ns / 1000000;   // per bucket
    const int lag = (int)clamp64(step / std::max<int64_t>(drift, 1), 1, cfg_.rate_buckets_max);
    const Point* ref = nullptr;
    int seen = 0;
    for (size_t i = hist_.size() - 1; i-- > 0 && seen < lag;)
        if (hist_[i].level == Level::fit) {
            ref = &hist_[i];
            seen++;
        }
    // Its own rate, so a ramp's first buckets cannot bend the fit that judges the rest.
    const int64_t eps = ref ? ref->eps : 0;
    auto u = [&](const Point& p) {   // minimum delay at b's σ along that rate
        return sat_sub(sat_sub(p.house, p.sigma), mul_ppb(sat_sub(p.sigma, b.sigma), eps));
    };
    auto set = [this](Level from, Level to) {
        for (Point& p : hist_)
            if (p.level == from) p.level = to;
    };
    int64_t cmin = INT64_MAX, cmax = INT64_MIN;
    for (const Point& p : hist_)
        if (p.level == Level::candidate) {
            cmin = std::min(cmin, u(p));
            cmax = std::max(cmax, u(p));
        }
    const int64_t ub = u(b);
    if (!ref || (sat_sub(ub, u(*ref)) <= step && sat_sub(u(*ref), ub) <= step)) {
        b.level = Level::fit;   // the first bucket opens the level
        if (!ref) level_h_ = b.house;
        if (cand_) set(Level::candidate, Level::out);   // a burst, or a dip, that passed
        cand_ = false;
        return;
    }
    // A candidate is a level only while its buckets lie within step_ns of each other.
    if (!cand_ || sat_sub(ub, cmin) > step || sat_sub(cmax, ub) > step) {
        set(Level::candidate, Level::out);
        cand_ = true;
        cand_h_ = sat_add(origin_h_, bucket_ * cfg_.bucket_ns);   // start of this bucket
    }
    b.level = Level::candidate;
    // Held step_hold_ns, the floor moved (a re-route either way): the fit restarts at
    // this bucket, as the candidate may open on the tail of a ramp.
    if (sat_sub(house_now, cand_h_) >= cfg_.step_hold_ns) {
        set(Level::fit, Level::out);
        set(Level::candidate, Level::out);
        b.level = Level::fit;
        level_h_ = b.house;
        cand_ = false;
        fit_valid_ = false;   // the last fit was of the old level: none until this one has its own
    }
}

// The fit level's buckets since it opened, of every bucket closed since (B-100).
void ClockLock::level_share(int* on, int* since) const {
    *on = *since = 0;
    for (const Point& p : hist_) {
        if (p.house < level_h_) continue;
        (*since)++;
        if (p.level == Level::fit) (*on)++;
    }
}

// The window's densest step_ns band, along the rate in force, becomes the level when it holds
// more buckets than the level does (B-100).
void ClockLock::seed_densest() {
    const size_t n = hist_.size();
    if (n < 2) return;
    const int64_t eps = eps_ppb();
    const Point& z = hist_.back();
    auto u = [&](const Point& p) {   // minimum delay at the newest bucket's σ along that rate
        return sat_sub(sat_sub(p.house, p.sigma), mul_ppb(sat_sub(p.sigma, z.sigma), eps));
    };
    auto within = [&](int64_t a, int64_t b) {   // within step_ns of each other
        return sat_sub(a, b) <= cfg_.step_ns && sat_sub(b, a) <= cfg_.step_ns;
    };
    int on = 0, since = 0;
    level_share(&on, &since);
    int best = -1;
    int64_t centre = 0;
    for (size_t i = 0; i < n; i++) {
        const int64_t ci = u(hist_[i]);
        int cnt = 0;
        for (size_t j = 0; j < n; j++) cnt += within(u(hist_[j]), ci);
        if (cnt > best) {
            best = cnt;
            centre = ci;
        }
    }
    if (best <= on) return;
    int64_t oldest = INT64_MAX;
    for (Point& p : hist_) {
        p.level = within(u(p), centre) ? Level::fit : Level::out;
        if (p.level == Level::fit) oldest = std::min(oldest, p.house);
    }
    level_h_ = oldest;
    cand_ = false;
}

void ClockLock::close_bucket(int64_t sigma_now, int64_t house_now) {
    hist_.push_back(cur_);
    const size_t cap = (size_t)std::max(cfg_.rate_buckets_max, cfg_.offset_buckets);
    while (hist_.size() > cap) hist_.pop_front();
    // The window rule keeps its own span: the fit's hist_ is 300 buckets, 150 s at a 0.5 s bucket.
    if (after_step_ && cfg_.step_fall_hold_ns > 0) {
        fall_hist_.push_back(cur_);
        const int64_t keep =
            sat_add(cfg_.step_fall_hold_ns, std::max<int64_t>(cfg_.step_hold_ns, 0)) / cfg_.bucket_ns + 2;
        while ((int64_t)fall_hist_.size() > keep) fall_hist_.pop_front();
    }

    // Re-pivot where the source is now: the mapping stays continuous.
    travel_ns_ += line_.travel(sigma_now);
    line_.house_ref = line_.house_of(sigma_now);
    line_.sigma_ref = sigma_now;
    line_.slew_ppb = line_.slew_ns = 0;
    hist_.back().eps = eps_ppb();
    classify(house_now);   // before the fit
    // A scattered delivery's level (under half of the buckets since it opened) holds 4-6 % of them
    // when a burst or a dip opened it, and 30 points of one burst cycle read its ramp: its first fit
    // waits for the full window of house time and is made on the window's densest band (B-100).
    bool wait = false;
    int on = 0, since = 0;
    level_share(&on, &since);
    const bool scattered = on * ClockLockConfig::kScatteredDen < since;
    if (!rate_known_ && scattered) {
        wait = sat_sub(house_now, win_h_) < cfg_.rate_buckets_max * cfg_.bucket_ns;
        if (!wait) seed_densest();
    }

    int64_t f;
    int n;
    if (!wait && fit(&f, &n)) {
        fit_valid_ = true;
        fit_ppb_ = f;
        fit_n_ = n;
        const int64_t lim = cfg_.rate_max_ppm * 1000;
        const int64_t fc = clamp64(f, -lim, lim);
        const int64_t gap = fc - eps_ppb();
        // A fit on more buckets than the ε in force is strictly better: take it. So is one the
        // track slew could not absorb, unless a scattered level made it on no more points (it reads
        // its burst cycle, B-100). Otherwise the τ loop, scaled by n / N_max.
        const bool off = gap > cfg_.slew_track_ppm * 1000 || gap < -cfg_.slew_track_ppm * 1000;
        if (!rate_known_ || n > rate_n_ || (off && !scattered)) {
            if (!rate_known_) rate_known_h_ = house_now;
            rate_known_ = true;
            eps_q16_ = fc * Q16;
            rate_n_ = n;
        } else {
            const int64_t g = std::min(Q16, cfg_.bucket_ns * n * Q16 /
                                                (cfg_.rate_tau_ns * cfg_.rate_buckets_max));
            eps_q16_ += floor_div((fc * Q16 - eps_q16_) * g, Q16);
        }
    }
    line_.rate_ppb = eps_ppb();

    // Fresh, the slew must follow up to rate_max until the first fit; acquire_ns
    // then counts from that fit (or from a re-lock that kept its rate).
    if (!locked_ && rate_known_ && sat_sub(house_now, std::max(epoch_h_, rate_known_h_)) >= cfg_.acquire_ns) {
        locked_ = true;
        travel_at_lock_ = travel_ns_;
    }

    // The first epoch takes the floor of its first two agreeing buckets, none once a pair
    // rises (a dip passed, B-37); while the minima keep falling (a backlog draining) it tests
    // again at every close until it locks (B-39). Then any epoch only a backlog's floor.
    if (hist_.size() >= 2) {
        if (fresh_ && !floor_found_ && !locked_) {
            floor_found_ = seed_floor(cfg_.step_ns) != Pair::fall;
        } else if (cfg_.backlog_ns > 0) {
            // A step-seeded line takes the window rule, the backlog's after a stale mark (B-95).
            if (!after_step_ || cfg_.step_fall_hold_ns <= 0 || stale_seen_) {
                seed_floor(cfg_.backlog_ns);
                fall_since_ = -1;
            } else {
                held_fall(house_now);
            }
        }
    }
    stale_seen_ = false;

    // β* - β_applied: min over the last M buckets of d_j - ε·σ_j, against the line
    // through the pivot.
    int64_t e = INT64_MAX;
    for (size_t i = hist_.size() - std::min(hist_.size(), (size_t)cfg_.offset_buckets); i < hist_.size(); i++)
        e = std::min(e, sat_sub(hist_[i].house, line_.house_of(hist_[i].sigma)));
    e = clamp64(e, -DELTA_LIM, DELTA_LIM);
    const Point& b = hist_.back();
    const int64_t rb = sat_sub(b.house, line_.house_of(b.sigma));   // the bucket just closed
    const int64_t cap_ppb = (locked_ ? cfg_.slew_track_ppm : cfg_.slew_acquire_ppm) * 1000;
    const int64_t ae = e < 0 ? -e : e;
    // Reach β* within one bucket when it is that close, else move at the cap.
    line_.slew_ppb = ae >= cap_ppb * cfg_.bucket_ns / E9 ? cap_ppb : ae * E9 / cfg_.bucket_ns;
    line_.slew_ns = e;

    if (!locked_ || step_fired_) {
        run_ = false;
        return;
    }
    const bool fall = cfg_.step_falls && rb < -cfg_.step_ns;
    if (rb > cfg_.step_ns || fall) {
        if (!run_ || run_fall_ != fall) {   // a run keeps one direction
            run_ = true;
            run_fall_ = fall;
            run_start_h_ = sat_add(origin_h_, bucket_ * cfg_.bucket_ns);   // start of that bucket
            run_min_ = rb;
        }
        run_min_ = std::min(run_min_, rb);   // delay is one-sided: the new floor either way
        if (sat_sub(house_now, run_start_h_) >= cfg_.step_hold_ns) {
            step_fired_ = true;
            step_size_ = run_min_;
        }
    } else {
        run_ = false;
    }
}

ClockLock::Residual ClockLock::residual() const {
    Residual out;
    if (resid_.empty()) return out;
    std::vector<int64_t> v;
    v.reserve(resid_.size());
    for (const auto& p : resid_) v.push_back(p.second);
    std::sort(v.begin(), v.end());
    const size_t n = v.size();
    out.min_ns = v.front();
    out.max_ns = v.back();
    out.p50_ns = v[(n - 1) / 2];
    out.p99_ns = v[(99 * n + 99) / 100 - 1];
    out.count = (uint32_t)n;
    return out;
}

// A transport's start burst, or a caller's backlog read at once, seeds the epoch far above
// the floor that follows: when the last two buckets agree on it (within step_ns) more than
// `below` under the line, move there at once. What already left on the seed and overlaps is
// the caller's to drop (the ingest guard does, R18).
ClockLock::Pair ClockLock::seed_floor(int64_t below) {
    const int64_t a = sat_sub(hist_[hist_.size() - 2].house, line_.house_of(hist_[hist_.size() - 2].sigma));
    const int64_t b = sat_sub(hist_.back().house, line_.house_of(hist_.back().sigma));
    if (sat_sub(b, a) > cfg_.step_ns) return Pair::rise;
    if (sat_sub(a, b) > cfg_.step_ns) return Pair::fall;
    const int64_t lo = std::min(a, b), hi = std::max(a, b);
    if (hi >= -below) return Pair::agree;
    line_.house_ref = sat_add(line_.house_ref, clamp64(lo, -DELTA_LIM, DELTA_LIM));
    resid_.clear();   // against the seed
    return Pair::agree;
}

// B-95: a step seeded this line on a late sample, so a burst's dip is no backlog. The window is the
// buckets closed in the last step_fall_hold_ns since its first close or the last move; L* is the
// highest, over it, of each step_hold_ns run's lowest residual: no run there would step from it.
void ClockLock::held_fall(int64_t house_now) {
    if (fall_hist_.empty()) return;
    if (fall_since_ < 0) fall_since_ = fall_hist_.back().house;
    if (sat_sub(house_now, fall_since_) < cfg_.step_fall_hold_ns) return;
    // The runs judged end in the window; their members may reach step_hold_ns before it.
    const int64_t from = std::max(fall_since_, sat_sub(house_now, cfg_.step_fall_hold_ns));
    const int64_t from_m = std::max(fall_since_, sat_sub(from, cfg_.step_hold_ns));
    std::vector<std::pair<int64_t, int64_t>> w;   // (house, residual)
    for (const Point& p : fall_hist_)
        if (p.house >= from_m) w.emplace_back(p.house, sat_sub(p.house, line_.house_of(p.sigma)));
    int64_t land = INT64_MIN;
    for (size_t i = 0, j = 0; i < w.size(); i++) {
        if (w[i].first < from) continue;
        while (j < i && w[j].first <= sat_sub(w[i].first, cfg_.step_hold_ns)) j++;
        int64_t lo = INT64_MAX;
        for (size_t k = j; k <= i; k++) lo = std::min(lo, w[k].second);
        land = std::max(land, lo);
    }
    // A rise shorter than a run is tolerated lateness; a run that could have stepped holds the line.
    if (land == INT64_MIN || land >= -cfg_.backlog_ns) return;
    line_.house_ref = sat_add(line_.house_ref, clamp64(land, -DELTA_LIM, DELTA_LIM));
    resid_.clear();   // against the held line
    fall_since_ = -1;
}

int64_t ClockLock::floor_gap_ns() const {
    if (!started_) return 0;
    int64_t r = sat_sub(cur_.house, line_.house_of(cur_.sigma));
    if (!hist_.empty()) r = std::min(r, sat_sub(hist_.back().house, line_.house_of(hist_.back().sigma)));
    return r < 0 ? sat_sub(0, r) : 0;
}

void ClockLock::relock(bool keep_rate, bool after_step) {
    started_ = false;
    fresh_ = false;
    after_step_ = after_step;
    fall_since_ = -1;
    stale_seen_ = false;
    fall_hist_.clear();
    hist_.clear();
    cand_ = false;
    resid_.clear();
    fit_valid_ = false;
    locked_ = false;
    run_ = step_fired_ = false;
    step_size_ = 0;
    travel_ns_ = travel_at_lock_ = 0;
    if (!keep_rate) {
        rate_known_ = false;
        eps_q16_ = 0;
        rate_n_ = 0;
    }
}

// β* over the step's own buckets, not the last M (which may span both levels): the
// floor to bucket-minimum precision, where a relock starts from one sample's delay.
void ClockLock::step_to_floor() {
    if (!step_fired_) return;
    while (!hist_.empty() && hist_.front().house < run_start_h_) hist_.pop_front();   // the old level
    int64_t e = INT64_MAX;
    for (const Point& p : hist_) e = std::min(e, sat_sub(p.house, line_.house_of(p.sigma)));
    if (e != INT64_MAX) {
        e = clamp64(e, -DELTA_LIM, DELTA_LIM);
        line_.house_ref = sat_add(line_.house_ref, e);
        travel_ns_ += e;
    }
    line_.slew_ppb = line_.slew_ns = 0;
    resid_.clear();   // against the old floor
    fit_valid_ = false;   // as at a level adoption: the fit was of the buckets just gone
    run_ = step_fired_ = false;
    step_size_ = 0;
}

// --- PcrValidator ---------------------------------------------------------------

PcrValidator::PcrValidator(const PcrValidatorConfig& cfg) : cfg_(cfg) {
    cfg_.pcr_interval_fail_ns = std::max<int64_t>(cfg_.pcr_interval_fail_ns, 1000000);
    cfg_.pcr_interval_cap_ns = std::max(cfg_.pcr_interval_cap_ns, cfg_.pcr_interval_fail_ns);
    cfg_.cadence_factor = std::max(cfg_.cadence_factor, 1);
    cfg_.cadence_intervals = (int)clamp64(cfg_.cadence_intervals, 1, 1000);
    cfg_.rate_max_ppm = clamp64(cfg_.rate_max_ppm, 0, 100000);
}

// The late threshold (B-86): the cadence's multiple between the floor and the cap; the cap
// alone while the cadence is unknown (a start, a PCR PID change, a program without PCR).
int64_t PcrValidator::late_ns() const {
    if (cadence_ns_ <= 0) return cfg_.pcr_interval_cap_ns;
    const int64_t by_cadence = cadence_ns_ > cfg_.pcr_interval_cap_ns / cfg_.cadence_factor
                                   ? cfg_.pcr_interval_cap_ns
                                   : cadence_ns_ * cfg_.cadence_factor;
    return std::min(cfg_.pcr_interval_cap_ns, std::max(cfg_.pcr_interval_fail_ns, by_cadence));
}

// A bad observation at which its row's failure condition holds (its count or its hold): the
// recovery clock restarts. An isolated one (a freeze pair, a crossing, a leap, a short excursion)
// does not, so a jittery delivery cannot hold a program degraded (B-90).
void PcrValidator::bad(int64_t h) {
    if (!any_bad_ || h > last_bad_h_) last_bad_h_ = h;
    any_bad_ = true;
    seen_bad_ = seen_;
}

bool PcrValidator::fail(Reason r) {
    if (reason_ != Reason::none) return false;
    reason_ = r;
    return true;
}

void PcrValidator::on_packet(int64_t h) {
    if (h > now_) now_ = h;
    if (!have_act_) {
        have_act_ = true;
        last_act_h_ = h;
        if (!have_pcr_) open_h_ = h;   // a program with no PCR at all fails cadence too
        return;
    }
    const int64_t gap = sat_sub(h, last_act_h_);
    last_act_h_ = std::max(last_act_h_, h);
    const int64_t crossed = std::max<int64_t>(0, (sat_sub(h, open_h_) - 1) / late_ns());
    if (gap >= cfg_.pcr_interval_fail_ns) {   // silence: an outage, skip what it spanned
        open_outage_ = true;
        open_counted_ = std::max(open_counted_, crossed);
        return;
    }
    if (gap > 0) seen_ += gap;
    const bool late = open_counted_ < crossed;
    while (open_counted_ < crossed) {   // packets keep arriving, the PCR does not
        open_counted_++;
        longs_.push_back(h);
        gap_max_ = std::max(gap_max_, sat_sub(h, open_h_));
    }
    while (!longs_.empty() && longs_.front() < sat_sub(h, cfg_.cadence_fail_window_ns)) longs_.pop_front();
    if (longs_.empty()) gap_max_ = 0;
    warn_ = !longs_.empty();
    // A program with no PCR yet, or none since its PCR PID changed, has none to wait for: its
    // first crossing of the cap fails (a crossing counted before the change does not).
    if ((int)longs_.size() >= cfg_.cadence_fail_count || (!have_pcr_ && late)) {
        if (late) bad(h);
        fail(Reason::cadence);
    }
}

void PcrValidator::feed_activity(int64_t arrival_ns) { on_packet(arrival_ns); }

PcrValidator::Verdict PcrValidator::feed_pcr(int64_t pcr27, bool di, int64_t h) {
    on_packet(h);
    if (!have_pcr_) {
        have_pcr_ = true;
        last_pcr_ = fz_pcr_ = pcr27;
        last_pcr_h_ = fz_h_ = first_pcr_h_ = h;
        freeze_run_ = 0;
        open_h_ = h;
        open_counted_ = 0;
        open_outage_ = false;
        return Verdict::ok;
    }
    const int64_t dh = sat_sub(h, last_pcr_h_);
    interval_max_ = std::max(interval_max_, dh);
    const bool late = open_counted_ > 0 && !open_outage_, outage = open_outage_;
    if (late) gap_max_ = std::max(gap_max_, dh);
    open_h_ = h;
    open_counted_ = 0;
    open_outage_ = false;

    const int64_t ds = pcr27_to_ns(pcr_delta(pcr27, last_pcr_));
    last_pcr_ = pcr27;
    last_pcr_h_ = h;
    // Against the rate in force, so a long outage of a drifting source is no leap.
    const int64_t miss = sat_sub(sat_add(ds, mul_ppb(ds, rate_ppb_)), dh);
    const bool leap = miss > cfg_.leap_ns || miss < -cfg_.leap_ns;
    // The cadence learns from intervals the source timed itself that could be on time at any
    // accepted cadence (within the cap); a late one still teaches a new cadence (B-86).
    // An interval of no PCR time (a stuck or duplicated PCR) is no cadence (B-101).
    if (!di && !leap && !outage && ds > 0 && ds <= cfg_.pcr_interval_cap_ns) {
        cadence_.push_back(ds);
        while ((int)cadence_.size() > cfg_.cadence_intervals) cadence_.pop_front();
        cadence_ns_ = *std::max_element(cadence_.begin(), cadence_.end());
    }
    if (di) {
        freeze_run_ = 0;
        fz_pcr_ = pcr27;
        fz_h_ = h;
        return Verdict::discontinuity;
    }
    if (leap) {
        last_leap_ = sat_sub(ds, dh);
        leaps_.push_back(h);
        while (leaps_.front() < sat_sub(h, cfg_.leap_window_ns)) leaps_.pop_front();
        freeze_run_ = 0;
        fz_pcr_ = pcr27;
        fz_h_ = h;
        if ((int)leaps_.size() < cfg_.leap_fail_count) return Verdict::leap;
        bad(h);
        return fail(Reason::leap) ? Verdict::fail : Verdict::leap;
    }
    // Freeze pairs span >= 30 ms, so a dense PCR still shows its stall; frozen = the PCR did not
    // advance over the span (a bursty relay's stalls and a lost PCR's long interval are not, B-101).
    const int64_t fdh = sat_sub(h, fz_h_);
    if (fdh >= cfg_.freeze_min_dh_ns) {
        const int64_t fds = pcr27_to_ns(pcr_delta(pcr27, fz_pcr_));
        fz_pcr_ = pcr27;
        fz_h_ = h;
        if (fds <= 0) {
            freeze_run_++;
            if (freeze_run_ >= cfg_.freeze_count) {
                bad(h);
                if (fail(Reason::freeze)) return Verdict::fail;
            }
        } else {
            freeze_run_ = 0;
        }
    }
    return Verdict::ok;
}

void PcrValidator::feed_rate(int64_t fit_ppb, int64_t h) {
    if (h > now_) now_ = h;
    const int64_t lim = cfg_.rate_max_ppm * 1000;
    rate_ppb_ = clamp64(fit_ppb, -lim, lim);
    if (fit_ppb <= lim && fit_ppb >= -lim) {
        rate_bad_ = false;
        return;
    }
    if (!rate_bad_) {
        rate_bad_ = true;
        rate_bad_since_ = h;
    }
    if (sat_sub(h, rate_bad_since_) >= cfg_.rate_hold_ns) {
        bad(h);
        fail(Reason::rate);
    }
}

void PcrValidator::feed_lead(int pid, int64_t arrival_ns, int64_t stream_ns) {
    Lead& l = leads_[pid];
    if (arrival_ns != NO_LEAD) judge(l.arrival, arrival_ns, INT64_MIN, cfg_.lead_max_ns, false);
    if (stream_ns != NO_LEAD) judge(l.stream, stream_ns, cfg_.lead_min_ns, INT64_MAX, true);
}

// One half of the lead row: its 1 s median outside [lo, hi] for lead_hold_ns fails.
void PcrValidator::judge(Window& l, int64_t lead_ns, int64_t lo, int64_t hi, bool stream) {
    const int64_t t = now_;
    if (!l.w.empty() && sat_sub(t, l.w.back().first) >= cfg_.lead_hold_ns) l.bad = false;   // silent PID: start over
    l.w.push_back({t, lead_ns});
    while (l.w.front().first < sat_sub(t, cfg_.lead_median_window_ns)) l.w.pop_front();
    std::vector<int64_t> v;
    for (const auto& p : l.w) v.push_back(p.second);
    const int64_t med = median(std::move(v));
    if (med >= lo && med <= hi) {
        l.bad = false;
        return;
    }
    if (!l.bad) {
        l.bad = true;
        l.bad_since = t;
    }
    if (sat_sub(t, l.bad_since) >= cfg_.lead_hold_ns) {
        bad(t);
        stream_failed_ |= stream;
        if (fail(Reason::lead)) lead_stream_ = stream;
    }
}

int64_t PcrValidator::clean_ns(int64_t now_ns) const {
    if (any_bad_) return sat_sub(now_ns, last_bad_h_);
    return have_pcr_ ? sat_sub(now_ns, first_pcr_h_) : 0;
}

int64_t PcrValidator::take_interval_max() {
    const int64_t v = interval_max_;
    interval_max_ = 0;
    return v;
}

const char* reason_name(PcrValidator::Reason r) {
    switch (r) {
        case PcrValidator::Reason::cadence: return "cadence";
        case PcrValidator::Reason::rate: return "rate";
        case PcrValidator::Reason::freeze: return "freeze";
        case PcrValidator::Reason::leap: return "leap";
        case PcrValidator::Reason::lead: return "lead";
        default: return "none";
    }
}

const char* event_name(StcEvent::Kind k) {
    switch (k) {
        case StcEvent::Kind::relock: return "relock";
        case StcEvent::Kind::degraded: return "degraded";
        case StcEvent::Kind::recovered: return "recovered";
        case StcEvent::Kind::envelope_step: return "envelope-step";
        case StcEvent::Kind::lead_clamp: return "lead-clamp";
        default: return "leap";
    }
}

// --- VirtualStc -----------------------------------------------------------------

VirtualStc::VirtualStc(const ClockLockConfig& clock, const PcrValidatorConfig& pcr)
    : pcr_(clock), ref_(clock), val_(pcr), hold_window_ns_(pcr.lead_relapse_ns), hold_retry_ns_(pcr.lead_retry_ns) {}

int64_t VirtualStc::house_in(const Epoch& e, int64_t sigma) const {
    return e.live ? lock_of(e.src).house_of(sigma) : e.line.house_of(sigma);
}

void VirtualStc::freeze_current() {
    if (epochs_.empty() || !epochs_.back().live) return;
    epochs_.back().line = lock_of(epochs_.back().src).line();
    epochs_.back().live = false;
}

void VirtualStc::open_epoch(Src src, int64_t sigma, int64_t h, bool continuous) {
    freeze_current();
    if (continuous && !epochs_.empty()) epochs_.back().continuous = true;
    for (auto& kv : leads_) {   // the straddle tie-break compares against these
        PidLeads& p = kv.second;
        while (!p.w.empty() && p.w.front().first < sat_sub(h, LEAD_WINDOW_NS)) p.w.pop_front();
        p.has_before = !p.w.empty();
        if (!p.has_before) continue;
        std::vector<int64_t> v;
        for (const auto& e : p.w) v.push_back(e.second);
        p.before = median(std::move(v));
    }
    epochs_.push_back(Epoch{next_epoch_++, src, true, StcLine(), sat_sub(sigma, RANGE_BEFORE_NS),
                            sat_add(sigma, RANGE_AFTER_NS), h});
}

void VirtualStc::grow_epoch(Src src, int64_t sigma, int64_t h) {
    if (epochs_.empty() || !epochs_.back().live || epochs_.back().src != src) return;
    Epoch& e = epochs_.back();
    e.hi = std::max(e.hi, sat_add(sigma, RANGE_AFTER_NS));
    e.last_h = std::max(e.last_h, h);
}

void VirtualStc::emit(StcEvent::Kind k, const char* why, int64_t h, int64_t value, int pid) {
    events_.push_back(StcEvent{k, why, h, epochs_.empty() ? 0u : epochs_.back().id, value, pid});
}

void VirtualStc::check_failure(int64_t h) {
    if (!degraded_ && val_.failed()) enter_degraded(h);
}

void VirtualStc::enter_degraded(int64_t h) {
    degraded_ = true;
    degraded_reason_ = val_.reason();
    // B-270: the lead row's stream half failing again soon after it recovered is the source's mux, not
    // a fault that passes (vMix over SRT: a PCR from a constant-rate model, sent unpaced, runs up to
    // 0.75 s ahead of its own PTS on a busy picture). Each switch moves the timeline by that lead, a gap
    // one way and an overlap the other, so the program keeps the reference PID's timing, which the
    // bursts do not move, until it has been clean for the hold's wait. The arrival half is no mux fault,
    // and a reference PID not live has no timing to keep.
    held_ = val_.stream_failed() && lead_recovered_ && hold_window_ns_ > 0 &&
            sat_sub(h, lead_recovered_h_) <= hold_window_ns_ && ref_live();
    if (held_) hold_doublings_ = recovered_held_ ? std::min(hold_doublings_ + 1, 64) : 0;
    clamps_.clear();
    freeze_current();
    pcr_.relock(true);   // the bad PCR must not train it; its ε is the guess on recovery
    pcr_pending_ = false;
    ref_pending_ = !ref_.started();
    // One timeline with the frozen epoch, unless the leap row failed: that timeline jumped (B-96).
    if (!ref_pending_) open_epoch(Src::ref, ref_sigma_, h, degraded_reason_ != PcrValidator::Reason::leap);
    emit(StcEvent::Kind::degraded, reason_name(degraded_reason_), h, 0);
}

void VirtualStc::try_recover(int64_t sigma, int64_t h) {
    if (!pcr_.started() || pcr_.phase() != ClockLock::Phase::locked) return;
    if (held_ && !hold_over()) return;
    if (val_.clean_ns(h) < val_.config().recover_ns) return;
    const bool arm = val_.stream_failed();   // B-270: a stream-half relapse within the window holds
    val_.clear_failure();
    degraded_ = false;
    ref_pending_ = false;
    clamps_.clear();
    open_epoch(Src::pcr, sigma, h, true);   // the estimate moved, not the timeline (B-96)
    emit(StcEvent::Kind::recovered, reason_name(degraded_reason_), h, 0);
    if (arm) {
        lead_recovered_ = true;
        lead_recovered_h_ = h;
        recovered_held_ = held_;
    }
    held_ = false;
    degraded_reason_ = PcrValidator::Reason::none;
}

// B-270: the reference PID sent a PES within lost_ns of the program seen.
bool VirtualStc::ref_live() const {
    return have_ref_ && sat_sub(val_.seen_ns(), ref_seen_) < ref_.config().lost_ns;
}

// B-270: a hold ends once seen clean for its wait (a retry; an outage is no clean time). It gives way
// once its reference PID has sent nothing for 2 lost_ns of the program seen, the PCR going on: its
// timing went with it. An outage stops both; at its end the reference PES is back within a frame.
bool VirtualStc::hold_over() {
    if (sat_sub(val_.seen_ns(), ref_seen_) >= 2 * ref_.config().lost_ns) {
        give_way();
        return true;
    }
    const int64_t wait = hold_wait_ns();
    return wait > 0 && val_.seen_clean_ns() >= wait;
}

// A hold given way (its reference silent, the source restarted, or the window set to 0): the episode
// recovers as any does (recover_ns clean) and arms the window as an episode never held, so a relapse
// after it waits lead_retry_ns, not twice the last wait. Not held, nothing changes.
void VirtualStc::give_way() { held_ = false; }

// B-270: a new PCR PID (relock()) is judged afresh: no hold, no window, and the episode in progress
// arms nothing unless its stream half fails again (the owner, 2026-12-11). The next hold waits
// lead_retry_ns: the recovery that arms the window again cannot be a held episode's.
void VirtualStc::fresh_start() {
    held_ = lead_recovered_ = false;
    val_.forget_stream_failure();
}

// lead_retry_ns, doubled per relapse after a retry, up to a day (a longer lead_retry_ns is its own
// cap); 0: no retry.
int64_t VirtualStc::hold_wait_ns() const {
    if (hold_retry_ns_ <= 0) return 0;
    int64_t w = hold_retry_ns_;
    for (int i = 0; i < hold_doublings_ && w < LEAD_RETRY_MAX_NS; i++)
        w = w > LEAD_RETRY_MAX_NS / 2 ? LEAD_RETRY_MAX_NS : w * 2;
    return w;
}

void VirtualStc::feed_pcr(int64_t pcr27, bool discontinuity, int64_t h) {
    pcr_unwrapped_ = have_pcr_ ? pcr_unwrapped_ + pcr_delta(pcr27, pcr_unwrapped_) : pcr27;
    have_pcr_ = true;
    const int64_t sigma = pcr27_to_ns(pcr_unwrapped_);
    const PcrValidator::Verdict v = val_.feed_pcr(pcr27, discontinuity, h);
    const bool leap = v == PcrValidator::Verdict::leap ||
                      (v == PcrValidator::Verdict::fail && val_.reason() == PcrValidator::Reason::leap);
    if (leap) emit(StcEvent::Kind::leap, "", h, val_.last_leap_ns());
    if (v == PcrValidator::Verdict::discontinuity || v == PcrValidator::Verdict::leap) {
        if (!degraded_ && pcr_.started()) {
            freeze_current();
            pcr_pending_ = true;
            pcr_why_ = leap ? "leap" : "discontinuity";
        }
        pcr_.relock(true);
    }
    check_failure(h);   // a failing row degrades (and relocks the PCR lock) first

    pcr_.feed(sigma, h);
    if (pcr_.envelope_step()) {
        const int64_t step = pcr_.step_size_ns();
        if (!degraded_) {
            emit(StcEvent::Kind::envelope_step, "", h, step);
            freeze_current();
            pcr_pending_ = true;
            pcr_why_ = "envelope-step";
        }
        pcr_.relock(true, true);   // a step-seeded line, also while degraded (B-95)
        pcr_.feed(sigma, h);
    }
    if (!degraded_) {
        if (epochs_.empty() || pcr_pending_) {
            open_epoch(Src::pcr, sigma, h, pcr_pending_ && !std::strcmp(pcr_why_, "envelope-step"));
            if (pcr_pending_) {
                relocks_++;
                emit(StcEvent::Kind::relock, pcr_why_, h, 0);
            }
            pcr_pending_ = false;
        } else {
            grow_epoch(Src::pcr, sigma, h);
        }
    }
    if (pcr_.has_fit()) val_.feed_rate(pcr_.fit_ppb(), h);
    check_failure(h);
    if (degraded_) try_recover(sigma, h);
}

void VirtualStc::feed_ref_pes(int pid, int64_t pts90k_unwrapped, int64_t h) {
    val_.feed_activity(h);
    check_failure(h);
    pcr_.tick(h);
    const int64_t sigma = pts90k_to_ns(pts90k_unwrapped);
    const int64_t leap = val_.config().leap_ns;
    bool restart = false, restarted = false, floor = !have_ref_;
    const char* why = "";
    if (have_ref_ && pid != ref_pid_) {
        restart = restarted = true;
        why = "ref-change";
    } else if (have_ref_) {
        const int64_t ds = sat_sub(sigma, ref_sigma_);
        const int64_t miss = sat_sub(sat_add(ds, mul_ppb(ds, ref_.ppb())), sat_sub(h, ref_h_));
        if (miss > leap || miss < -leap) {
            restart = true;
            why = "leap";
            if (degraded_) emit(StcEvent::Kind::leap, "", h, sat_sub(ds, sat_sub(h, ref_h_)));
        }
        // B-270: a restarted source. Forward against the floor, the PES furthest ahead of its arrival
        // since the last restart, this PES's place against it carried from the PES before at the
        // reference lock's rate of the moment (a later step of that rate rescales nothing back to the
        // floor, review 4). A path's delay that builds faster than that lock follows (a stall, a queue
        // building) puts a PES behind the floor, so the loss or flush that ends one reads on the floor
        // again, not as a leap past it; a slower build is the lock's rate, and its flush a leap. How far
        // the stream runs behind the floor (a lasting rise in the delay, one PES early) hides a forward
        // restart up to that plus leap_ns. Backward against the PES before: no delay moves a timeline back.
        const int64_t ma = sat_add(behind_, miss);
        restarted = ma > leap || ds < -leap;
        floor = ma >= 0;
        behind_ = ma;
    }
    if (floor || restarted) behind_ = 0;
    have_ref_ = true;
    ref_pid_ = pid;
    ref_sigma_ = sigma;
    ref_h_ = h;
    ref_seen_ = val_.seen_ns();
    if (restarted) give_way();   // B-270: the restarted source's PCR gets its chance (the owner, 2026-12-11)
    bool pending = false;
    if (restart) {
        if (degraded_ && ref_.started()) {
            freeze_current();
            pending = true;
        }
        ref_.relock(true);
    }
    ref_.feed(sigma, h);
    if (ref_.envelope_step()) {
        if (degraded_) {
            emit(StcEvent::Kind::envelope_step, "", h, ref_.step_size_ns());
            freeze_current();
            pending = true;
            why = "envelope-step";
        }
        ref_.relock(true, true);   // a step-seeded line, also in PCR mode (B-95)
        ref_.feed(sigma, h);
    }
    if (!degraded_) return;
    if (pending || ref_pending_) {
        // An entry that found the reference lock cold opens its epoch here, one timeline alike (B-96).
        const bool cold = ref_pending_ && !pending && degraded_reason_ != PcrValidator::Reason::leap;
        open_epoch(Src::ref, sigma, h, (pending && !std::strcmp(why, "envelope-step")) || cold);
        if (pending) {
            relocks_++;
            emit(StcEvent::Kind::relock, why, h, 0);
        }
        ref_pending_ = false;
    } else {
        grow_epoch(Src::ref, sigma, h);
    }
}

VirtualStc::Mapping VirtualStc::map(int pid, int64_t pts90k_unwrapped, int64_t h) {
    return map_sigma(pid, pts90k_to_ns(pts90k_unwrapped), h, true);
}

VirtualStc::Mapping VirtualStc::map_pcr(int64_t h) {
    if (!have_pcr_) {
        Mapping m;
        m.house_ns = h;
        return m;
    }
    return map_sigma(PCR_KEY, pcr27_to_ns(pcr_unwrapped_), h, false);
}

VirtualStc::Mapping VirtualStc::map_sigma(int pid, int64_t sigma, int64_t h, bool lead_row) {
    val_.feed_activity(h);
    pcr_.tick(h);
    ref_.tick(h);
    // The lead row, also while degraded (recovery needs it): its upper bound on the PCR mapping, but
    // not what that line maps stale, a backlog's lead measuring the line (B-39, B-48); its lower bound
    // on the PES's own lead over its last PCR, which no delivery lag moves (B-90).
    if (lead_row) {
        int64_t arrival = PcrValidator::NO_LEAD, own = PcrValidator::NO_LEAD;
        if (pcr_.started()) {
            const int64_t house = pcr_.house_of(sigma);
            if (!stale(pcr_, house, h)) arrival = sat_sub(house, h);
        }
        if (have_pcr_) own = sat_sub(sigma, pcr27_to_ns(pcr_unwrapped_));
        val_.feed_lead(pid, arrival, own);
    }
    check_failure(h);

    for (size_t i = 0; i + 1 < epochs_.size();) {
        if (sat_sub(h, epochs_[i].last_h) > RANGE_KEEP_NS) epochs_.erase(epochs_.begin() + (std::ptrdiff_t)i);
        else i++;
    }
    Mapping m;
    m.house_ns = h;
    PidLeads& pl = leads_[pid];
    auto keep = [&]() {
        pl.w.push_back({h, sat_sub(m.house_ns, h)});
        while (pl.w.front().first < sat_sub(h, LEAD_WINDOW_NS)) pl.w.pop_front();
    };
    const bool clamping = degraded_ && lead_row && pid != ref_pid_;
    if (clamping && clamps_.count(pid) && !(held_ && clamp_over(pid, sigma, h))) {
        clamp(pid, sigma, h, m);   // on its own envelope, whatever the reference does
        if (m.valid) keep();
        return m;
    }
    if (epochs_.empty()) return m;

    // Straddle (OQ-11): the one range holding σ; none, the newest; several, the
    // lead closest to this PID's median lead before the re-lock (ties: newer).
    // The tie-break tells timelines apart, so one timeline's older ranges give way.
    const int64_t same = pcr_.config().step_ns;
    auto holds = [&](const Epoch& e) { return sigma >= e.lo && sigma <= e.hi; };
    // One timeline: closed by an envelope step, a recovery or a degraded entry off the leap row
    // (B-96), or mapping σ within step_ns of a newer range (a same-clock PCR PID); left to the
    // tie-break, jitter would flip PIDs.
    auto candidate = [&](size_t i) {
        if (epochs_[i].continuous || !holds(epochs_[i])) return false;
        const int64_t at = house_in(epochs_[i], sigma);
        for (size_t j = i + 1; j < epochs_.size(); j++) {
            if (!holds(epochs_[j])) continue;
            const int64_t d = sat_sub(house_in(epochs_[j], sigma), at);
            if (d <= same && d >= -same) return false;
        }
        return true;
    };
    const Epoch* pick = nullptr;
    int hits = 0;
    for (size_t i = 0; i < epochs_.size(); i++) {
        if (!candidate(i)) continue;
        hits++;
        pick = &epochs_[i];
    }
    if (hits == 0) {
        pick = &epochs_.back();
    } else if (hits > 1 && pl.has_before) {
        int64_t best = INT64_MAX;
        for (size_t i = 0; i < epochs_.size(); i++) {
            if (!candidate(i)) continue;
            const Epoch& e = epochs_[i];
            const int64_t d = sat_sub(sat_sub(house_in(e, sigma), h), pl.before);
            const int64_t ad = d < 0 ? sat_sub(0, d) : d;
            if (ad <= best) {
                best = ad;
                pick = &e;
            }
        }
    }
    if (pick->live && stale(lock_of(pick->src), house_in(*pick, sigma), h)) {
        m.stale = true;
        return m;
    }
    m.house_ns = house_in(*pick, sigma);
    m.epoch = pick->id;
    m.valid = true;
    if (clamping) clamp(pid, sigma, h, m);
    if (m.valid) keep();
    return m;
}

// B-39: stale while the live line lies further above its floor than any source lead, or past
// backlog_ns above it (a backlog's) with the PES that far ahead by the floor's doing (the PCR lags
// a fast drain); nearer the floor the gap is jitter, so a PID ahead is the source's (B-8, B-48).
bool VirtualStc::stale(const ClockLock& lock, int64_t house, int64_t h) const {
    const int64_t gap = lock.floor_gap_ns(), lim = val_.config().lead_max_ns, lead = sat_sub(house, h);
    const int64_t backlog = std::max(lock.config().step_ns, lock.config().backlog_ns);
    const bool second = gap > backlog && lead > lim && sat_sub(lead, gap) <= lim;
    if (second) lock.note_stale();   // a step-seeded line then moves as a backlog's (B-95)
    return gap > lim || second;
}

// B-8 (part 4.3): degraded, a PID further ahead of arrival than lead_clamp_ns under the
// reference mapping leaves on its own lower envelope (lead 0 at its earliest arrival) until
// the program recovers (held: see clamp_over); a leap or a step relocks that envelope, as
// feed_ref_pes's.
void VirtualStc::clamp(int pid, int64_t sigma, int64_t h, Mapping& m) {
    auto it = clamps_.find(pid);
    const int64_t lead = sat_sub(m.house_ns, h);   // under the reference mapping, when m is valid
    if (it == clamps_.end()) {
        if (lead <= val_.config().lead_clamp_ns) return;
        it = clamps_.emplace(pid, Clamp(ref_.config())).first;
        it->second.epoch = next_epoch_++;
        it->second.lead_ns = lead;
        it->second.told_h = h;
        emit(StcEvent::Kind::lead_clamp, "", h, lead, pid);
    } else if (sat_sub(h, it->second.told_h) >= LEAD_CLAMP_REPEAT_NS) {
        it->second.told_h = h;
        emit(StcEvent::Kind::lead_clamp, "", h, it->second.lead_ns, pid);
    }
    Clamp& c = it->second;
    if (c.have) {
        const int64_t ds = sat_sub(sigma, c.sigma);
        const int64_t miss = sat_sub(sat_add(ds, mul_ppb(ds, c.lock.ppb())), sat_sub(h, c.h));
        if (miss > val_.config().leap_ns || miss < -val_.config().leap_ns) {
            c.lock.relock(true);
            c.epoch = next_epoch_++;
        }
    }
    c.have = true;
    c.sigma = sigma;
    c.h = h;
    c.lock.feed(sigma, h);
    if (c.lock.envelope_step()) {
        c.lock.relock(true, true);
        c.lock.feed(sigma, h);
        c.epoch = next_epoch_++;
    }
    if (stale(c.lock, c.lock.house_of(sigma), h)) {
        m = Mapping();
        m.house_ns = h;
        m.stale = true;
        return;
    }
    m.house_ns = c.lock.house_of(sigma);
    m.epoch = c.epoch;
    m.valid = true;
}

// B-270: held, the program stays degraded for the hold's wait, where a clamp lasted until recovery, so
// recover_ns once the PCR is clean (B-8). Held, a clamp also ends once its PID has mapped within
// lead_clamp_ns under the reference line for recover_ns: one PES far ahead puts its PID off the
// reference's timing that long, not for the hold. The PID then maps as any (and may clamp again).
bool VirtualStc::clamp_over(int pid, int64_t sigma, int64_t h) {
    Clamp& c = clamps_.at(pid);
    if (!ref_.started() || sat_sub(ref_.house_of(sigma), h) > val_.config().lead_clamp_ns) {
        c.back = false;
        return false;
    }
    if (!c.back) {
        c.back = true;
        c.back_h = h;
    }
    if (sat_sub(h, c.back_h) < val_.config().recover_ns) return false;
    clamps_.erase(pid);
    return true;
}

void VirtualStc::tick(int64_t now_ns) {
    pcr_.tick(now_ns);
    ref_.tick(now_ns);
}

void VirtualStc::relock() {
    if (!degraded_ && pcr_.started()) {
        freeze_current();
        pcr_pending_ = true;
        pcr_why_ = "external";
    }
    pcr_.relock(true);
    val_.restart_pcr();
    fresh_start();   // B-270
}

void VirtualStc::set_pcr_hold(int64_t window_ns, int64_t retry_ns) {
    hold_window_ns_ = window_ns;
    hold_retry_ns_ = retry_ns;
    if (held_ && window_ns <= 0) give_way();   // never held: nor the hold in force
}

void VirtualStc::set_step_fall_hold(int64_t ns) {
    pcr_.set_step_fall_hold(ns);
    ref_.set_step_fall_hold(ns);   // a clamp lock made later copies its config
    for (auto& kv : clamps_) kv.second.lock.set_step_fall_hold(ns);
}

VirtualStc::State VirtualStc::state() const {
    if (degraded_) return ref_.phase() == ClockLock::Phase::lost ? State::lost : State::degraded;
    switch (pcr_.phase()) {
        case ClockLock::Phase::lost: return State::lost;
        case ClockLock::Phase::locked: return State::locked;
        default: return State::acquiring;
    }
}

VirtualStc::Stats VirtualStc::stats() {
    Stats s;
    const ClockLock& a = degraded_ ? ref_ : pcr_;
    s.state = state();
    s.reason = degraded_ ? degraded_reason_ : PcrValidator::Reason::none;
    s.ppb = a.ppb();
    s.offset_drift_ns = a.offset_drift_ns();
    s.residual = a.residual();
    s.pcr_interval_max_ns = val_.take_interval_max();
    s.relocks = relocks_;
    s.epoch = epochs_.empty() ? 0 : epochs_.back().id;
    s.cadence_warning = val_.cadence_warning();
    s.pcr_cadence_ns = val_.pcr_cadence_ns();
    s.pcr_gap_max_ns = val_.pcr_gap_max_ns();
    s.held = held_;
    s.hold_retry_ns = held_ ? hold_wait_ns() : 0;
    const int64_t w = a.config().rate_warn_ppm * 1000;
    s.rate_warning = s.ppb > w || s.ppb < -w;
    return s;
}

VirtualStc::LeadStats VirtualStc::lead(int pid) const {
    LeadStats out;
    const auto it = leads_.find(pid);
    if (it == leads_.end() || it->second.w.empty()) return out;
    std::vector<int64_t> v;
    for (const auto& p : it->second.w) v.push_back(p.second);
    std::sort(v.begin(), v.end());
    out.min_ns = v.front();
    out.max_ns = v.back();
    out.median_ns = v[(v.size() - 1) / 2];
    out.count = (uint32_t)v.size();
    return out;
}

std::vector<VirtualStc::EpochInfo> VirtualStc::epochs() const {
    std::vector<EpochInfo> out;
    for (const Epoch& e : epochs_) out.push_back(EpochInfo{e.id, e.lo, e.hi});
    return out;
}

int64_t VirtualStc::source_stc_90k() const {
    if (have_pcr_) return floor_div(pcr_unwrapped_, 300);
    return have_ref_ ? ns_to_pts90k(ref_sigma_) : 0;
}

std::vector<StcEvent> VirtualStc::take_events() {
    std::vector<StcEvent> out;
    out.swap(events_);
    return out;
}

}  // namespace mrts
