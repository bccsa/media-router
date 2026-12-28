// The virtual STC (design §5.1-§5.3; plan ch. 5 parts 4.3-4.4): the source clock
// locked to PCR arrivals, its validation and the per-program epochs. Integer-only,
// so a replay is bit-exact on every machine.
#pragma once
#include <cstdint>
#include <deque>
#include <map>
#include <utility>
#include <vector>

#include "ts_house.h"

namespace mrts {

// Every constant of part 4.3, at the values WI-P1-6's replay sweep chose (ADR-0029).
struct ClockLockConfig {
    int64_t bucket_ns = 1000000000;            // bucket minima: 1 s of house time
    int rate_buckets_min = 30;                 // first rate fit
    static constexpr int kScatteredDen = 2;    // a level under 1/2 of its buckets is a scattered delivery's (B-100)
    int rate_buckets_max = 300;                // fit window grows to 5 min (clamped to 1000)
    int64_t rate_tau_ns = 120000000000LL;      // ε_applied's first-order loop
    int64_t rate_warn_ppm = 100;
    int64_t rate_max_ppm = 1000;               // ε_applied is clamped here
    int rate_refit_mads = 2;                   // refit without points this many MADs above the line
    int offset_buckets = 10;                   // M: β* = min over the last M buckets
    int64_t slew_acquire_ppm = 2000;
    int64_t acquire_ns = 5000000000LL;
    int64_t slew_track_ppm = 20;
    int64_t step_ns = 20000000;                // envelope step: the minimum delay rose this much
    int64_t step_hold_ns = 10000000000LL;      // ... for this long
    bool step_falls = false;                   // ... or fell this much (mrasrc: two-sided)
    // Two buckets agreeing on a floor this far below the line: a drained backlog, moved onto
    // in any epoch and phase (B-39). leap_ns's 500 ms less the acquire slew's 10 ms, so a backlog
    // that relocks still lies past it when its floor shows (B-48, the owner's). 0: off (mrasrc).
    int64_t backlog_ns = 490000000;
    // On a line an envelope step's sample seeded, a floor past backlog_ns under it moves the line only
    // once no step_hold_ns run has come within backlog_ns of it for this long (B-95); the fit
    // window. 0: the backlog rule as on any other line. A network ingest's live Smoothing Cooldown.
    int64_t step_fall_hold_ns = 300000000000LL;
    int64_t lost_ns = 5000000000LL;            // no sample this long: phase lost
    int64_t residual_window_ns = 2000000000;   // residual stats window (stats-interval-ms)
};

// One mapping segment: house(σ) = house_ref + Δ + Δ·rate + the β slew, Δ = σ - sigma_ref.
// The slew runs at slew_ppb only until it has moved slew_ns, so a late next
// bucket cannot overshoot β*; behind sigma_ref the plain rate line applies.
struct StcLine {
    int64_t sigma_ref = 0;
    int64_t house_ref = 0;
    int64_t rate_ppb = 0;      // ε applied
    int64_t slew_ppb = 0;      // |β velocity|
    int64_t slew_ns = 0;       // β travel left (signed)
    int64_t house_of(int64_t sigma) const;
    int64_t travel(int64_t sigma) const;   // slew moved by the time σ is reached
};

// Lower-envelope lock of remote (source) time to arrival time. No TS knowledge:
// the PCR here, a PES PTS in degraded mode, a frame counter in mrasrc.
// Scaling: times and β in ns, ε in ppb (loop state ppb * 2^16). The rate fit is least
// squares on x in ms by y in ns, <= 1000 buckets within 1100 s, y clamped to ±2^30 ns.
class ClockLock {
  public:
    enum class Phase { acquiring, locked, lost };
    // r = arrival - house(σ) before the sample moves the mapping; 0s when count is 0.
    struct Residual {
        int64_t min_ns = 0, p50_ns = 0, p99_ns = 0, max_ns = 0;
        uint32_t count = 0;
    };

    explicit ClockLock(const ClockLockConfig& cfg = ClockLockConfig());

    void feed(int64_t remote_ns, int64_t arrival_ns);
    // House time passed with no sample: lets an outage turn the phase to lost.
    void tick(int64_t now_ns);
    // locked once the rate is known (first fit, or kept by relock) and acquire_ns has
    // passed since; lost while no sample came for lost_ns (feed or tick). The mapping
    // survives lost: the next sample resumes the previous phase.
    Phase phase() const;
    bool started() const { return started_; }
    int64_t house_of(int64_t remote_ns) const { return line_.house_of(remote_ns); }
    const StcLine& line() const { return line_; }
    int64_t ppb() const;                        // ε applied
    bool has_fit() const { return fit_valid_; }
    int64_t fit_ppb() const { return fit_ppb_; }  // last raw fit, unclamped (validator)
    int fit_n() const { return fit_n_; }           // ... and its buckets
    bool rate_known() const { return rate_known_; }   // ε from a fit, or kept by relock
    Residual residual() const;
    // β travel since the phase became locked: how far the minimum delay wandered.
    int64_t offset_drift_ns() const { return locked_ ? travel_ns_ - travel_at_lock_ : 0; }
    // A rise of the minimum delay makes content late, so it re-locks; a fall only adds
    // latency and is slewed (no overlap, nothing dropped), unless step_falls: a capture
    // labelled on its floor is late by any fall.
    bool envelope_step() const { return step_fired_; }
    int64_t step_size_ns() const { return step_size_; }
    // How far the line lies above the floor its open and last closed buckets show; delay is
    // one-sided, so one early sample proves it. 0 when the line is on or under it.
    int64_t floor_gap_ns() const;
    // New epoch from the next sample; ε stays as the starting guess with keep_rate. The first
    // epoch moves onto its first two agreeing buckets' floor (seed_floor), any other onto a
    // backlog's (backlog_ns), one an envelope step's sample seeded by the window rule (held_fall).
    void relock(bool keep_rate, bool after_step = false);
    bool after_step() const { return after_step_; }
    // The stale rule's second clause marked a PES on this line: the next close moves it as the
    // backlog rule does, so a stale run never outlasts a move (B-48 (1), B-95).
    void note_stale() const { stale_seen_ = true; }
    // Live step_fall_hold_ns, within the constructor's bound, from the next close: a longer hold
    // waits until the history spans it, 0 is the backlog rule, and a return from 0 starts afresh.
    void set_step_fall_hold(int64_t ns);
    // After a step: the mapping onto the floor the step's buckets measured, at once,
    // keeping ε and the phase (mrasrc). A program's STC never steps; it relocks.
    void step_to_floor();
    const ClockLockConfig& config() const { return cfg_; }
    // The fit level's buckets among those closed since it opened (B-100; the tests read it).
    void level_share(int* on, int* since) const;

  private:
    // The rate fit runs on one floor level: a bucket off it by more than step_ns is a
    // candidate level, which replaces the fit's after step_hold_ns or is left out.
    enum class Level : uint8_t { fit, candidate, out };
    // The last two buckets' minima: within step_ns, or the newer that far above or below.
    enum class Pair : uint8_t { agree, rise, fall };
    struct Point {
        int64_t sigma, house;
        Level level;
        int64_t eps = 0;   // the rate in force when it closed: what judges against it
    };
    void close_bucket(int64_t sigma_now, int64_t house_now);
    Pair seed_floor(int64_t below);
    void held_fall(int64_t house_now);
    void classify(int64_t house_now);
    void seed_densest();
    bool fit(int64_t* ppb, int* n) const;
    int64_t eps_ppb() const;

    ClockLockConfig cfg_;
    bool started_ = false;
    bool fresh_ = true;               // no relock yet: the epoch the pipeline started with
    bool floor_found_ = false;        // its floor decided: two buckets agreed, or a dip passed
    bool after_step_ = false;         // an envelope step's sample seeded this line (B-95)
    int64_t fall_since_ = -1;         // the window's left edge: its first close or the last move
    mutable bool stale_seen_ = false; // a stale mark since the last close (note_stale)
    StcLine line_;
    int64_t origin_h_ = 0;            // bucket grid of this epoch
    int64_t level_h_ = 0;             // house of the fit level's first bucket (B-100)
    int64_t win_h_ = 0;               // house of the epoch's first sample: the first-fit window counts from it
    int64_t bucket_ = 0;              // index of the open bucket
    Point cur_{0, 0, Level::fit};     // its min-d sample
    std::deque<Point> hist_;          // closed buckets, newest last
    std::deque<Point> fall_hist_;     // the window rule's own: the hold plus one run of them
    bool cand_ = false;               // a candidate level is open since cand_h_
    int64_t cand_h_ = 0;
    bool rate_known_ = false;
    int64_t eps_q16_ = 0;             // ε applied, ppb * 2^16
    int rate_n_ = 0;                  // buckets behind the ε in force
    int64_t rate_known_h_ = 0;
    bool fit_valid_ = false;
    int64_t fit_ppb_ = 0;
    int fit_n_ = 0;
    int64_t epoch_h_ = 0;
    bool locked_ = false;
    bool run_ = false;                // buckets past step_ns since run_start_h_
    bool run_fall_ = false;           // ... below the line (step_falls)
    int64_t run_start_h_ = 0;
    int64_t run_min_ = 0;
    bool step_fired_ = false;
    int64_t step_size_ = 0;
    int64_t travel_ns_ = 0, travel_at_lock_ = 0;
    int64_t last_sample_h_ = 0, last_seen_h_ = 0;
    std::deque<std::pair<int64_t, int64_t>> resid_;   // (arrival, r)
};

struct PcrValidatorConfig {
    // Cadence (B-86): a PCR is late once its open interval passes cadence_factor times the PCR's own
    // cadence, never under pcr_interval_fail_ns nor over pcr_interval_cap_ns (the threshold while the
    // cadence is unknown); cadence_fail_count late crossings in the window fail, one warns.
    int64_t pcr_interval_fail_ns = 500000000;     // the floor; packets this far apart: an outage
    int cadence_factor = 2;
    int64_t pcr_interval_cap_ns = 4000000000LL;   // under lost_ns; longer intervals teach nothing
    int cadence_intervals = 8;                    // the cadence: the longest of this many intervals
    int64_t cadence_fail_window_ns = 60000000000LL;
    int cadence_fail_count = 3;
    int64_t rate_max_ppm = 1000;
    int64_t rate_hold_ns = 30000000000LL;
    int freeze_count = 3;
    // A freeze pair spans this much arrival; frozen = the PCR did not advance over it (B-101).
    int64_t freeze_min_dh_ns = 30000000;
    int64_t leap_ns = 500000000;                  // above the gate egress's delivery stalls (WI-P1-6)
    int leap_fail_count = 3;
    int64_t leap_window_ns = 60000000000LL;
    int64_t lead_min_ns = -200000000;             // the stream lead: PTS (DTS for video) less the last PCR
    int64_t lead_max_ns = 4000000000LL;           // the lead against arrival under the PCR line
    int64_t lead_median_window_ns = 1000000000;   // the median that must stay out ...
    int64_t lead_hold_ns = 5000000000LL;          // ... this long
    int64_t recover_ns = 30000000000LL;           // no row failing this long before leaving degraded
    // The lead row's stream half failing again this soon after the recovery of an episode it failed
    // in holds the program degraded (B-270): the source's PCR and PTS disagree by the stream, not by
    // a fault that passes. <= 0: never held.
    int64_t lead_relapse_ns = 600000000000LL;
    // A hold retries the PCR once seen clean this long (an outage is no clean time); a relapse after
    // a retry waits twice the last hold's wait (the owner, 2026-12-11). <= 0: no retry, held until it
    // gives way (its reference silent, the source restarted, the window set to 0), the PCR PID changes
    // or the module restarts.
    int64_t lead_retry_ns = 1800000000000LL;
    // Degraded: a PID further ahead of arrival under the reference mapping gets its own
    // envelope (lead 0), under the 5 s bus ingress queue (part 4.3, B-8).
    int64_t lead_clamp_ns = 4000000000LL;
};

// The PCR checks of §5.3, one row each (part 4.3's table).
class PcrValidator {
  public:
    // discontinuity, leap: the caller re-locks. fail: the edge of the first failing
    // row; rows fed elsewhere (cadence, rate, lead) show it through failed().
    enum class Verdict { ok, discontinuity, leap, fail };
    enum class Reason { none, cadence, rate, freeze, leap, lead };

    static constexpr int64_t NO_LEAD = INT64_MIN;   // feed_lead: that half not measured

    explicit PcrValidator(const PcrValidatorConfig& cfg = PcrValidatorConfig());

    Verdict feed_pcr(int64_t pcr27, bool di, int64_t arrival_ns);
    // Any other packet of the program: cadence counts PCR gaps only while
    // packets keep arriving, so an outage is not a PCR fault.
    void feed_activity(int64_t arrival_ns);
    void feed_rate(int64_t fit_ppb, int64_t arrival_ns);
    // One PES, timed by the latest feed (B-90): its lead against arrival, judged against
    // lead_max_ns, and its stream lead (its PTS less the program's last PCR), against
    // lead_min_ns, which a late delivery does not move. Either may be NO_LEAD.
    void feed_lead(int pid, int64_t arrival_ns, int64_t stream_ns);
    Reason reason() const { return reason_; }   // the first failing row; sticky
    bool failed() const { return reason_ != Reason::none; }
    // The lead row failed on its stream half (PTS against the PCR, lead_min_ns), not on arrival
    // (lead_max_ns, which a fall in path delay can trip): the half the reason names (B-270).
    bool lead_stream() const { return lead_stream_; }
    // The stream half met its fail condition since the last recovery, whichever row failed first:
    // only that half holds, and an episode it failed in arms the relapse window (B-270).
    bool stream_failed() const { return stream_failed_; }
    void forget_stream_failure() { stream_failed_ = false; }   // a fresh start (B-270)
    bool cadence_warning() const { return warn_; }          // a late crossing in the fail window
    int64_t pcr_cadence_ns() const { return cadence_ns_; }  // the PCR's own cadence; 0 while unknown
    int64_t pcr_gap_max_ns() const { return gap_max_; }     // the longest late interval in the window
    int64_t late_ns() const;                                // the late threshold in force
    int64_t clean_ns(int64_t now_ns) const;      // since a row last failed (bad())
    // The time the program was seen: its packets' gaps under pcr_interval_fail_ns (an outage adds
    // nothing); and how much of it since a row last failed, a hold's clean time (B-270).
    int64_t seen_ns() const { return seen_; }
    int64_t seen_clean_ns() const { return any_bad_ ? seen_ - seen_bad_ : seen_; }
    // Recovery: the windowed counts start afresh, else a crossing or leap younger than its
    // window fails the row again at the next packet (B-86).
    void clear_failure() {
        reason_ = Reason::none;
        lead_stream_ = false;
        stream_failed_ = false;
        longs_.clear();
        leaps_.clear();
        gap_max_ = 0;
        warn_ = false;
    }
    void restart_pcr() {                         // the PCR PID changed: its cadence is learned anew
        have_pcr_ = false;
        cadence_.clear();
        cadence_ns_ = 0;
    }
    int64_t last_leap_ns() const { return last_leap_; }   // Δσ - Δh of the last leap
    int64_t take_interval_max();                 // longest PCR interval since the last take
    const PcrValidatorConfig& config() const { return cfg_; }

  private:
    struct Window {
        std::deque<std::pair<int64_t, int64_t>> w;   // (time, lead)
        bool bad = false;
        int64_t bad_since = 0;
    };
    struct Lead {
        Window arrival, stream;
    };
    void on_packet(int64_t h);
    void bad(int64_t h);
    bool fail(Reason r);
    void judge(Window& l, int64_t lead_ns, int64_t lo, int64_t hi, bool stream);

    PcrValidatorConfig cfg_;
    Reason reason_ = Reason::none;
    bool lead_stream_ = false;
    bool stream_failed_ = false;
    int64_t seen_ = 0, seen_bad_ = 0;   // seen_ns(); seen_ at the last bad()
    int64_t now_ = 0;
    bool have_pcr_ = false;
    int64_t last_pcr_ = 0, last_pcr_h_ = 0, first_pcr_h_ = 0;
    int64_t fz_pcr_ = 0, fz_h_ = 0;   // freeze anchor: the last PCR >= 30 ms back
    int freeze_run_ = 0;
    bool have_act_ = false;
    int64_t last_act_h_ = 0;
    int64_t open_h_ = 0;              // start of the open PCR interval
    int64_t open_counted_ = 0;        // late_ns() multiples counted in it
    bool open_outage_ = false;
    std::deque<int64_t> cadence_;     // PCR-time lengths of the last intervals the source timed itself
    int64_t cadence_ns_ = 0;
    int64_t gap_max_ = 0;
    std::deque<int64_t> longs_, leaps_;
    bool warn_ = false;
    int64_t interval_max_ = 0;
    int64_t last_leap_ = 0;
    int64_t rate_ppb_ = 0;
    bool rate_bad_ = false;
    int64_t rate_bad_since_ = 0;
    std::map<int, Lead> leads_;
    bool any_bad_ = false;
    int64_t last_bad_h_ = 0;
};

const char* reason_name(PcrValidator::Reason r);

struct StcEvent {
    enum class Kind { relock, degraded, recovered, envelope_step, leap, lead_clamp };
    Kind kind;
    const char* reason;   // static: the trigger, or the failing validator row
    int64_t house_ns;     // arrival of the sample that caused it
    uint32_t epoch;       // epoch in force after it
    int64_t value_ns;     // envelope_step: the step; leap: Δσ - Δh; lead_clamp: the lead
    int pid = -1;         // lead_clamp: the PID clamped; else the program
};

const char* event_name(StcEvent::Kind k);

// One program: the PCR lock, a warm lock on the caller's reference PID for
// degraded mode, the validator, and the epochs a straddling PES can still use.
class VirtualStc {
  public:
    enum class State { acquiring, locked, degraded, lost };
    struct Mapping {
        int64_t house_ns = 0;   // the arrival while !valid (no epoch yet)
        uint32_t epoch = 0;
        bool valid = false;
        // !valid: the live line, seeded on a backlog, lies more than lead_max_ns above its
        // floor, or more than backlog_ns above it and would put this PES that far ahead, which
        // the floor explains (B-39, B-48): stale.
        bool stale = false;
    };
    struct Stats {
        State state = State::acquiring;
        PcrValidator::Reason reason = PcrValidator::Reason::none;   // why degraded
        int64_t ppb = 0;
        int64_t offset_drift_ns = 0;
        ClockLock::Residual residual;
        int64_t pcr_interval_max_ns = 0;    // since the previous stats()
        uint64_t relocks = 0;
        uint32_t epoch = 0;
        bool cadence_warning = false;
        bool rate_warning = false;
        int64_t pcr_cadence_ns = 0;         // the PCR's own cadence (B-86); 0 while unknown
        int64_t pcr_gap_max_ns = 0;         // the longest late PCR interval of the last minute
        bool held = false;                  // degraded on a lead-row relapse (B-270)
        int64_t hold_retry_ns = 0;          // held: the clean time before it retries the PCR; 0: none
    };
    struct LeadStats {
        int64_t min_ns = 0, median_ns = 0, max_ns = 0;
        uint32_t count = 0;
    };
    struct EpochInfo {
        uint32_t id;
        int64_t lo_ns, hi_ns;   // source range for the straddle rule
    };

    // OQ-11 (decided): R = [first - 1 s, last + 4 s]; ranges idle 10 s are dropped.
    static constexpr int64_t RANGE_BEFORE_NS = 1000000000;
    static constexpr int64_t RANGE_AFTER_NS = 4000000000LL;
    static constexpr int64_t RANGE_KEEP_NS = 10000000000LL;
    static constexpr int64_t LEAD_WINDOW_NS = 10000000000LL;   // per-PID lead telemetry
    // A clamp in force tells it again this often, so part 10's 60 s alarm holds with it.
    static constexpr int64_t LEAD_CLAMP_REPEAT_NS = 30000000000LL;
    // B-270: a hold's retry wait doubles at each relapse up to this (or lead_retry_ns, if longer).
    static constexpr int64_t LEAD_RETRY_MAX_NS = 86400000000000LL;

    explicit VirtualStc(const ClockLockConfig& clock = ClockLockConfig(),
                        const PcrValidatorConfig& pcr = PcrValidatorConfig());

    void feed_pcr(int64_t pcr27, bool discontinuity, int64_t arrival_ns);
    // The reference PID's PES (PCR PID if it carries PES, else first video, else
    // first audio). For video pass DTS when present, so no frame lands before
    // its arrival in degraded mode.
    void feed_ref_pes(int pid, int64_t pts90k_unwrapped, int64_t arrival_ns);
    Mapping map(int pid, int64_t pts90k_unwrapped, int64_t arrival_ns);
    // The PCR last fed, mapped as a PES is (the straddle rule, on a lead history of its
    // own) but outside the lead row: its lag is minus the delay above the floor, which
    // the envelope step judges, not a PTS-PCR lead (part 4.3). Invalid before a PCR.
    Mapping map_pcr(int64_t arrival_ns);
    void tick(int64_t now_ns);
    void relock();   // external trigger (the PMT's PCR PID changed): the next PCR opens an epoch
    // Live: the window rule's hold on the PCR lock, the reference lock and every clamp lock.
    void set_step_fall_hold(int64_t ns);
    // Live (B-270): lead_relapse_ns from the next degraded entry, lead_retry_ns for a hold in force
    // too; a window <= 0 ends a hold in force.
    void set_pcr_hold(int64_t window_ns, int64_t retry_ns);
    State state() const;
    Stats stats();
    LeadStats lead(int pid) const;
    std::vector<EpochInfo> epochs() const;
    int64_t source_stc_90k() const;    // seed for the PES Unwrapper
    std::vector<StcEvent> take_events();
    // The two locks, read-only (the tests: the reference lock's own window while degraded, B-100).
    const ClockLock& pcr_lock() const { return pcr_; }
    const ClockLock& ref_lock() const { return ref_; }

  private:
    enum class Src { pcr, ref };
    struct Epoch {
        uint32_t id;
        Src src;
        bool live;
        StcLine line;           // frozen copy once superseded
        int64_t lo, hi, last_h;
        // Closed by an envelope step, a recovery or a degraded entry off the leap row: the
        // estimate moved, not the timeline (B-1, B-96).
        bool continuous = false;
    };
    struct PidLeads {
        std::deque<std::pair<int64_t, int64_t>> w;   // (arrival, lead) under the output mapping
        bool has_before = false;
        int64_t before = 0;                         // median at the last epoch switch
    };
    // Degraded: a PID past lead_clamp_ns on its own lower envelope, until the program recovers or,
    // held, the PID has been back within lead_clamp_ns for recover_ns (B-270).
    struct Clamp {
        explicit Clamp(const ClockLockConfig& c) : lock(c) {}
        ClockLock lock;
        uint32_t epoch = 0;       // its own: a timeline of its own for the PID's gap and guard
        bool have = false;
        int64_t sigma = 0, h = 0;  // its last PES, for the leap check
        int64_t lead_ns = 0;      // its lead under the reference mapping when clamped
        int64_t told_h = 0;       // the last lead_clamp event
        bool back = false;        // held: within lead_clamp_ns under the reference line ...
        int64_t back_h = 0;       // ... since this arrival (B-270)
    };
    static constexpr int PCR_KEY = -1;   // map_pcr's lead history: no PID is negative
    const ClockLock& lock_of(Src s) const { return s == Src::pcr ? pcr_ : ref_; }
    Mapping map_sigma(int pid, int64_t sigma, int64_t h, bool lead_row);
    bool stale(const ClockLock& lock, int64_t house, int64_t h) const;
    void clamp(int pid, int64_t sigma, int64_t h, Mapping& m);
    bool clamp_over(int pid, int64_t sigma, int64_t h);
    int64_t house_in(const Epoch& e, int64_t sigma) const;
    void freeze_current();
    void open_epoch(Src src, int64_t sigma, int64_t h, bool continuous = false);
    void grow_epoch(Src src, int64_t sigma, int64_t h);
    void check_failure(int64_t h);
    void enter_degraded(int64_t h);
    void try_recover(int64_t sigma, int64_t h);
    bool ref_live() const;
    bool hold_over();
    void give_way();
    void fresh_start();
    int64_t hold_wait_ns() const;
    void emit(StcEvent::Kind k, const char* why, int64_t h, int64_t value, int pid = -1);

    ClockLock pcr_, ref_;
    PcrValidator val_;
    bool degraded_ = false;
    PcrValidator::Reason degraded_reason_ = PcrValidator::Reason::none;
    // B-270: an episode the lead row's stream half failed in arms the window at its recovery; a
    // stream-half failure inside the window, its reference PID live, holds the program degraded until
    // it has been seen clean for its wait (a retry) or it gives way: its reference PID silent, the
    // source restarted, or the window set to 0. A new PCR PID is a fresh start. A relapse after a
    // retry doubles the wait.
    int64_t hold_window_ns_, hold_retry_ns_;   // lead_relapse_ns, lead_retry_ns; set_pcr_hold
    bool held_ = false;               // this episode is held (to a retry, or until it gives way)
    bool lead_recovered_ = false;     // the window armed ...
    int64_t lead_recovered_h_ = 0;    // ... at this recovery ...
    bool recovered_held_ = false;     // ... of a held episode: the next hold doubles the wait
    int hold_doublings_ = 0;          // the hold's wait: hold_retry_ns_ doubled this often
    int64_t ref_seen_ = 0;            // val_.seen_ns() at the reference PID's last PES
    // The restart test's floor, the reference PES furthest ahead of its arrival since the last restart:
    // how far the last reference PES lies behind it (<= 0), carried PES to PES at the reference lock's rate.
    int64_t behind_ = 0;
    bool have_pcr_ = false;
    int64_t pcr_unwrapped_ = 0;      // 27 MHz
    bool pcr_pending_ = false;       // relocked: the next PCR opens an epoch
    const char* pcr_why_ = "";
    bool have_ref_ = false;
    int ref_pid_ = -1;
    int64_t ref_sigma_ = 0, ref_h_ = 0;
    bool ref_pending_ = false;       // degraded with a cold ref lock
    std::vector<Epoch> epochs_;
    uint32_t next_epoch_ = 1;
    std::map<int, PidLeads> leads_;
    std::map<int, Clamp> clamps_;
    std::vector<StcEvent> events_;
    uint64_t relocks_ = 0;
};

}  // namespace mrts
