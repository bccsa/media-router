/* mrasrc (WI-P1-8, WI-P3-5, WI-P4-4): mrts::AsrcServo commands GstAudioResampler's ratio, a house-rate counter
 * PTS_out(m) = T0 + m / out_rate; modes capture (cycle-input: B-180, B-181), decode (`bypass-below-ppm`), device
 * (`device-sink`: its sink's clock read on a timer, B-166) and both (S17), B-148's breaks; the device modes keep a
 * margin in the sink (B-249) and drain their built-up latency (mrts::DrainServo on the timer, B-179); ADR-0029. */
#include <gst/audio/gstaudiobasesink.h>
#include <gst/audio/gstaudioclock.h>
#include <gst/base/gstbasetransform.h>
#include <fcntl.h>
#include <unistd.h>

#include <algorithm>
#include <atomic>
#include <cmath>
#include <cstdio>
#include <cstring>
#include <deque>
#include <mutex>
#include <new>
#include <set>
#include <string>
#include <utility>
#include <vector>

#include "mrasrc_resampler.h"
#include "mrts/asrc_servo.h"
#include "mrts/drain_servo.h"
#include "mrtshouse.h"

#define GST_CAT_DEFAULT mrtshouse_debug

using mrts::AsrcDeviceEvent;
using mrts::AsrcDeviceTerm;
using mrts::AsrcEvent;
using mrts::AsrcServo;

enum {
    PROP_0,
    PROP_OUT_RATE,
    PROP_QUALITY,
    PROP_CYCLE_INPUT,
    PROP_STATS,
    PROP_BYPASS_BELOW_PPM,
    PROP_DEVICE_SINK,
    PROP_GROUP_TARGET_NS,
    PROP_MARGIN_MS,
    PROP_UPSTREAM_QUEUE,
};

/* AsrcServo clamps its rates to this range, so the caps keep to it. */
#define RATE_MIN 1000
#define RATE_MAX 768000
#define DEFAULT_QUALITY GST_AUDIO_RESAMPLER_QUALITY_DEFAULT
/* Part 4.3's stats interval, on the output labels (house time, never backwards). */
static const gint64 STATS_INTERVAL_NS = 2 * GST_SECOND;
/* What passed, kept to prime the resampler at an engage: more than the filter's half length. */
static const gsize HISTORY_FRAMES = 64;
#define BYPASS_MAX_PPM 1000.0
/* The drain's starvation dead band (B-179): the fill reads within a tick's interpolation of the queue's delay on a
 * clean live link, so only a slack this far under 0 on two ticks running is the device starving. */
static const gint64 ASRC_STARVE_NS = 30 * GST_MSECOND;
#define MARGIN_MAX_MS 1000
/* The sink guard's cap (mrts::AsrcSinkGuard; sink_margin_ref.GUARD_MAX_MS). */
#define GUARD_MAX_MS 500

static mrts::AsrcSinkMargin asrc_margin(guint margin_ms, gint rate) {
    return mrts::AsrcSinkMargin((int64_t)margin_ms * rate / 1000, mrts::ASRC_SINK_REFILL_MAX_MS * rate / 1000);
}

/* What the capture branches produce (WI-P1-8), and a decoder through audioconvert (S15); the
 * format passes through unchanged. */
#define MRASRC_CAPS                                                                   \
    "audio/x-raw, format = (string) { S16LE, S32LE, F32LE }, rate = (int) [ 1000, 768000 ], " \
    "channels = (int) [ 1, MAX ], layout = (string) interleaved"

/* One output handed downstream: its offset, content running time (-1: none), when it was pushed (monotonic ns: its
 * time in a queue, B-249) and the frames pushed before it (the drain's anchor, B-179; what a flush took, c40). */
struct AsrcContent {
    uint64_t offset;
    int64_t rt, pushed, before;
};

/* The drain (B-179) as the stats carry it: a copy taken on the timer. */
struct AsrcDrainStats {
    int64_t ppb = 0, excess = 0, margin = 0, learned = -1, trough = 0, drained = 0, target = 0,
            group = mrts::DrainServo::GROUP_ALONE_NS;
    uint64_t raises = 0, underruns = 0, outages = 0;
    uint64_t reasons[mrts::UNDERRUN_REASONS] = {};   // B-240
    const char* state = "warm-up";
    bool capped = false, member = false;
};

/* The device term (WI-P4-4, B-166): a timer reads the sink's clock into mrts::AsrcDeviceTerm, a probe on its pad
 * maps each write to its content time and puts silence before a write the device cannot play (B-249's margin and
 * guard); all under `mu`, the streaming thread reads the atomics. The drain servo (B-179) runs on the same timer and
 * is the only rate controller; its delta reaches push() by an atomic. */
struct AsrcDevice {
    std::mutex mu;
    AsrcDeviceTerm term;
    mrts::AsrcRenderLateness lateness;
    std::string sink_name;
    std::atomic<int64_t> eps_ppb{0}, rate_ppb{0}, lateness_ns{0};
    std::atomic<bool> locked{false}, recalibrated{false};
    std::atomic<uint64_t> reads{0}, relocks{0}, stalls{0}, refills{0};
    std::atomic<int64_t> refill_ns{0};             // the silence the margin put before writes
    std::atomic<int64_t> guard_ns{0};              // the guard the last write was held to
    std::atomic<int64_t> pushed{0}, rendered{0};   // frames handed downstream; frames at the sink's pad
    // The probe's: the sink's caps, and the last buffer at its pad (its write position is read at the next).
    gint bpf = 0, rate = 0;
    GstAudioInfo info;                             // the sink's format: its silence
    guint margin_ms = 0;
    mrts::AsrcSinkMargin margin;
    bool own_ring = true;                          // a GstAudioSink: its thread hands each segment to the device
    mrts::AsrcSinkGuard guard;                     // otherwise (pulsesink): how far its server may have read
    bool have_prev = false;
    int64_t prev_frames = 0, prev_pts = 0, prev_pushed = 0;
    std::deque<AsrcContent> contents;   // outputs the probe has not met
    // The drain: the anchor (a rendered buffer's frames pushed before it and its write position), the pushes since
    // the last tick (clock time, frames pushed before), that tick's device position, a threshold queue's delay (ns).
    // Audio's 60 s window (M6b): a 30 s one plays away room a later rise needs.
    mrts::DrainServo drain{false, mrts::DrainServo::AUDIO_START_NS, mrts::DrainServo::AUDIO_FLOOR_NS,
                           mrts::DrainServo::AUDIO_WINDOW_NS};
    bool have_anchor = false, have_tick = false, was_locked = false;
    int64_t anchor_pushed = 0, anchor_write = 0, tick_mono = 0, tick_pos = 0, prefill_ns = 0;
    std::vector<std::pair<int64_t, int64_t>> pushes;
    // A starvation: the sink's write position jumping ahead (it underflowed and resynced, or the margin's silence
    // went before a write: a hole) since the last tick, or the slack under -ASRC_STARVE_NS on two ticks running.
    bool have_next = false;
    int64_t last_next = 0, last_frames = 0, skipped = 0, below_at = 0;
    int below_ticks = 0;
    std::atomic<int64_t> drain_ppb{0}, group_target{mrts::DrainServo::GROUP_ALONE_NS};
    std::atomic<uint64_t> group_seq{0};
    uint64_t group_seen = 0;
    std::atomic<bool> clear_pending{false}, epoch_break{false};
    AsrcDrainStats dstats;   // under mu
    // The sink's time on a push from mrasrc's own chain (no queue between): the last that blocked, when it ended.
    std::atomic<GThread*> probe_thread{nullptr};
    std::atomic<int64_t> probe_ns{0};              // when the probe last let a buffer on into the sink
    std::atomic<int64_t> block_ns{0}, block_end_ns{0};
    int64_t busy_ns = -1;   // the writing thread's CPU time, run and waiting, at its last write (c41; -1: unknown)
    bool push_unread_said = false;   // a push not read for want of schedstat, said once (c41b)
    // The frames a flush took from between mrasrc and the sink (c40).
    int64_t flushed = 0;
    // A flush reached the sink: `flushed` is counted again at the next buffer (c40); one not ours told to the term.
    bool recount = false, foreign = false;
    int64_t flushed_was = 0;
    explicit AsrcDevice(const char* name) : lateness(mrts::AsrcDeviceConfig().rate_hz), sink_name(name) {
        gst_audio_info_init(&info);
    }
};

#define GST_TYPE_MRASRC (gst_mrasrc_get_type())
G_DECLARE_FINAL_TYPE(GstMrAsrc, gst_mrasrc, GST, MRASRC, GstBaseTransform)

struct _GstMrAsrc {
    GstBaseTransform parent;

    /* Properties, under the object lock; they apply when a run is next built (a start, a caps
     * change or a flush), device-sink at READY->PAUSED. */
    gint out_rate;
    gint quality;
    gboolean cycle_input;
    gdouble bypass_below_ppm;
    gchar* device_sink;
    guint margin_ms;
    gchar* upstream_queue;

    /* The device term (AsrcDevice); its sink (a ref) and probe from READY->PAUSED to PAUSED->READY; its timer
     * thread from PAUSED->PLAYING to PLAYING->PAUSED, on the pipeline clock (the runners' house time). */
    AsrcDevice* dev;
    GstAudioBaseSink* sink;
    gulong probe_id;
    GThread* timer;
    GstClock* timer_clock;
    GstClockID timer_id;
    std::atomic<bool> timer_stop;
    std::atomic<bool> own_flush;          // the timer's device flush is under way: a FLUSHING push is a drop
    std::atomic<gint64> group_target_ns;  // the last group-target-ns set (B-179), for reads
    GstPadChainFunction parent_chain;
    gboolean device_only;     // the device term alone (bypass-below-ppm 0): no source lock
    GstElement* upq;          // upstream-queue (a ref), READY->PAUSED to PAUSED->READY: its level is in hand too

    /* Streaming state: set_caps, the transform and the serialized events, all on the streaming
     * thread. Built at negotiation, rebuilt by a flush. */
    GstAudioInfo in_info, out_info;
    gint bpf;
    AsrcServo* servo;               // null until negotiated
    GstAudioResampler* resampler;   // capture mode never resets it inside a run: a relock keeps its history
    gint32 cur_in_rate;             // the in_rate last given to the resampler
    AsrcServo::Command cmd;         // the command of the buffer being transformed
    gsize total;                    // ... the resampler's output for it, the first `discard` dropped
    gsize discard;                  // outputs still to drop after an engage's priming
    gboolean started;               // a buffer came since the build: there is a tail to drain
    gboolean need_discont;          // the next output opens an epoch (start, relock, flush)
    gboolean have_pts;              // a PTS-less buffer continues the previous one's ...
    gint64 last_pts;
    guint64 last_frames;
    gboolean pts_warned;
    gboolean have_stats_at;
    gint64 stats_at;
    guint64 buffers, updates;
    std::atomic<guint64> delay_ns;   // the filter's lookahead, for the latency query
    std::vector<guint8>* history;    // the last frames passed, at most HISTORY_FRAMES

    /* The `stats` snapshot, written at each stats post. */
    GMutex snap_lock;
    GstStructure* snapshot;

    MrtsHouseCommon common;   // no TS here: the counters stay 0
};

G_DEFINE_TYPE(GstMrAsrc, gst_mrasrc, GST_TYPE_BASE_TRANSFORM)

static GstStaticPadTemplate asrc_sink_tmpl =
    GST_STATIC_PAD_TEMPLATE("sink", GST_PAD_SINK, GST_PAD_ALWAYS, GST_STATIC_CAPS(MRASRC_CAPS));
static GstStaticPadTemplate asrc_src_tmpl =
    GST_STATIC_PAD_TEMPLATE("src", GST_PAD_SRC, GST_PAD_ALWAYS, GST_STATIC_CAPS(MRASRC_CAPS));

/* --- messages ------------------------------------------------------------------------- */

static void asrc_post(GstMrAsrc* self, GstStructure* s) {
    gst_element_post_message(GST_ELEMENT_CAST(self),
                             gst_message_new_element(GST_OBJECT_CAST(self), s));
}

/* Part 10's mrasrc-stats fields from the servo (a fresh one before any buffer); WI-P3-5's mode, the clocks
 * against house time (ppb, positive fast; 0 unmeasured) and B-148's rate-known; the device term's relocks, stalls
 * and render lateness (0 while unknown; B-166); the margin's refills, silence and guard (B-249). The device term
 * alone has no source lock: its state is its own. */
static GstStructure* asrc_stats_structure(const AsrcServo::Stats& s, AsrcDevice* d, bool device_only) {
    const gchar* state = d && device_only ? (d->locked.load() ? "locked" : "acquiring")
                                          : mrts::asrc_state_name(s.state);
    AsrcDrainStats ds;
    if (d) {
        std::lock_guard<std::mutex> g(d->mu);
        ds = d->dstats;
    }
    GstStructure* st = gst_structure_new(
        "mrasrc-stats", "state", G_TYPE_STRING, state, "ratio-ppb", G_TYPE_INT64,
        (gint64)s.ratio_ppb, "phase-err-ns", G_TYPE_INT64, (gint64)s.phase_err_ns, "relocks",
        G_TYPE_UINT64, (guint64)s.relocks, "in-frames", G_TYPE_UINT64, (guint64)s.in_frames,
        "out-frames", G_TYPE_UINT64, (guint64)s.out_frames, "discont-in", G_TYPE_UINT64,
        (guint64)s.discont_in, "dropped-frames", G_TYPE_UINT64, (guint64)s.dropped_frames, "gaps",
        G_TYPE_UINT64, (guint64)s.gaps, "lost-frames", G_TYPE_INT64, (gint64)s.lost_frames, "mode",
        G_TYPE_STRING, mrts::asrc_mode_name(s.mode), "source-ppb", G_TYPE_INT64,
        (gint64)s.source_ppb, "device-ppb", G_TYPE_INT64, (gint64)(d ? d->rate_ppb.load() : 0),
        "rate-known", G_TYPE_BOOLEAN, (gboolean)s.rate_known, "device-relocks", G_TYPE_UINT64,
        (guint64)(d ? d->relocks.load() : 0), "device-stalls", G_TYPE_UINT64,
        (guint64)(d ? d->stalls.load() : 0), "render-lateness-ns", G_TYPE_INT64,
        (gint64)(d ? d->lateness_ns.load() : 0), "margin-refills", G_TYPE_UINT64,
        (guint64)(d ? d->refills.load() : 0), "margin-silence-ns", G_TYPE_INT64,
        (gint64)(d ? d->refill_ns.load() : 0), "margin-guard-ns", G_TYPE_INT64, (gint64)(d ? d->guard_ns.load() : 0),
        NULL);
    /* B-179: the drain (device modes; 0 and "warm-up" otherwise). */
    gst_structure_set(st, "drain-ppm", G_TYPE_INT64, (gint64)((ds.ppb + (ds.ppb < 0 ? -500 : 500)) / 1000), "drain-excess-ns", G_TYPE_INT64,
                      (gint64)ds.excess, "drain-margin-ns", G_TYPE_INT64, (gint64)ds.margin, "drain-learned-ns",
                      G_TYPE_INT64, (gint64)ds.learned, "fill-trough-ns", G_TYPE_INT64, (gint64)ds.trough,
                      "drained-ns", G_TYPE_INT64, (gint64)ds.drained, "drain-raises", G_TYPE_UINT64,
                      (guint64)ds.raises, "underruns", G_TYPE_UINT64, (guint64)ds.underruns, "drain-outages",
                      G_TYPE_UINT64, (guint64)ds.outages, "drain-target-lateness-ns", G_TYPE_INT64,
                      (gint64)ds.target, "group-target-ns", G_TYPE_INT64, (gint64)ds.group, "drain-state",
                      G_TYPE_STRING, ds.state, "drain-capped", G_TYPE_BOOLEAN, (gboolean)ds.capped,
                      "drain-member", G_TYPE_BOOLEAN, (gboolean)ds.member, NULL);
    mrtshouse_set_underrun_reasons(st, ds.reasons);
    return st;
}

/* The message, then the snapshot: the message's fields plus the run's configuration. */
static void asrc_post_stats(GstMrAsrc* self) {
    const AsrcServo::Stats s = self->servo->stats();
    GstStructure* snap = asrc_stats_structure(s, self->dev, self->device_only);
    asrc_post(self, gst_structure_copy(snap));
    gst_structure_set(snap, "format", G_TYPE_STRING,
                      gst_audio_format_to_string(GST_AUDIO_INFO_FORMAT(&self->in_info)),
                      "channels", G_TYPE_INT, GST_AUDIO_INFO_CHANNELS(&self->in_info), "in-rate",
                      G_TYPE_INT, GST_AUDIO_INFO_RATE(&self->in_info), "out-rate", G_TYPE_INT,
                      GST_AUDIO_INFO_RATE(&self->out_info), "delay-frames", G_TYPE_UINT,
                      (guint)gst_audio_resampler_get_max_latency(self->resampler), "buffers",
                      G_TYPE_UINT64, self->buffers, "resampler-updates", G_TYPE_UINT64,
                      self->updates, "device-reads", G_TYPE_UINT64,
                      (guint64)(self->dev ? self->dev->reads.load() : 0), NULL);
    g_mutex_lock(&self->snap_lock);
    if (self->snapshot) gst_structure_free(self->snapshot);
    self->snapshot = snap;
    g_mutex_unlock(&self->snap_lock);
}

/* Stats every 2 s of output labels from the first output (of the input's, while passing), or
 * now (`force`). */
static void asrc_report(GstMrAsrc* self, gboolean force) {
    const gint64 now = self->servo->next_pts();
    if (!self->have_stats_at) {
        self->have_stats_at = TRUE;
        self->stats_at = now;
    }
    if (force || now - self->stats_at >= STATS_INTERVAL_NS || now < self->stats_at) {
        asrc_post_stats(self);
        self->stats_at = now;
    }
}

/* The servo's mrasrc-event at once: a relock (its T0, the PTS jump, the overlap dropped); a gap (its jump, the
 * frames lost); a stamp shift; a rate fit past the clamp; an engage (the source's rate, whether measured, the
 * phase). The device term's are posted where they happen (asrc_post_device). */
static void asrc_post_events(GstMrAsrc* self) {
    for (const AsrcEvent& e : self->servo->take_events()) {
        const gchar* kind = mrts::asrc_event_name(e.kind);
        GstStructure* s = gst_structure_new("mrasrc-event", "kind", G_TYPE_STRING, kind, "reason",
                                            G_TYPE_STRING, e.reason ? e.reason : "", "house-ns",
                                            G_TYPE_INT64, (gint64)e.house_ns, NULL);
        if (e.kind == AsrcEvent::Kind::relock) {
            gst_structure_set(s, "jump-ns", G_TYPE_INT64, (gint64)e.value, "dropped-ns",
                              G_TYPE_INT64, (gint64)e.dropped_ns, NULL);
            GST_INFO_OBJECT(self, "relock (%s): T0 %" G_GINT64_FORMAT ", jump %" G_GINT64_FORMAT
                            " ns, dropped %" G_GINT64_FORMAT " ns", e.reason,
                            (gint64)e.house_ns, (gint64)e.value, (gint64)e.dropped_ns);
        } else if (e.kind == AsrcEvent::Kind::engaged) {
            gst_structure_set(s, "source-ppb", G_TYPE_INT64, (gint64)e.value, "phase-ns",
                              G_TYPE_INT64, (gint64)e.phase_ns, "rate-known", G_TYPE_BOOLEAN,
                              (gboolean)e.rate_known, NULL);
            GST_INFO_OBJECT(self, "engaged (%s): source %+" G_GINT64_FORMAT " ppb%s, phase %+"
                            G_GINT64_FORMAT " ns", e.reason, (gint64)e.value,
                            e.rate_known ? "" : " (not measured yet)", (gint64)e.phase_ns);
        } else if (e.kind == AsrcEvent::Kind::gap) {
            gst_structure_set(s, "jump-ns", G_TYPE_INT64, (gint64)e.value, "dropped-ns",
                              G_TYPE_INT64, (gint64)e.dropped_ns, "lost-frames", G_TYPE_INT64,
                              (gint64)e.lost_frames, NULL);
            GST_INFO_OBJECT(self, "gap (%s): %" G_GINT64_FORMAT " frames, jump %" G_GINT64_FORMAT
                            " ns", e.reason, (gint64)e.lost_frames, (gint64)e.value);
        } else if (e.kind == AsrcEvent::Kind::shift) {
            gst_structure_set(s, "shift-ns", G_TYPE_INT64, (gint64)e.value, NULL);
            GST_INFO_OBJECT(self, "stamps shifted %" G_GINT64_FORMAT " ns (%s)", (gint64)e.value,
                            e.reason);
        } else {
            gst_structure_set(s, "fit-ppb", G_TYPE_INT64, (gint64)e.value, NULL);
            GST_WARNING_OBJECT(self, "device rate %" G_GINT64_FORMAT " ppb past the ratio clamp",
                               (gint64)e.value);
        }
        asrc_post(self, s);
    }
}

/* The device term's mrasrc-event: relock-device (restart, step or flush; the step), device-stalled (the frames that
 * waited), device-resumed (the frames the stall rule dropped so far); house-ns, the read's running time. */
static void asrc_post_device(GstMrAsrc* self, const std::vector<AsrcDeviceEvent>& events, gint64 house_ns) {
    for (const AsrcDeviceEvent& e : events) {
        const gchar* kind = mrts::asrc_device_event_name(e.kind);
        GstStructure* s = gst_structure_new("mrasrc-event", "kind", G_TYPE_STRING, kind, "reason",
                                            G_TYPE_STRING, e.reason, "house-ns", G_TYPE_INT64, house_ns, NULL);
        if (e.kind == AsrcDeviceEvent::Kind::relock_device) {
            gst_structure_set(s, "step-ns", G_TYPE_INT64, (gint64)e.value, NULL);
            GST_INFO_OBJECT(self, "device relock (%s): step %" G_GINT64_FORMAT " ns", e.reason, (gint64)e.value);
        } else if (e.kind == AsrcDeviceEvent::Kind::device_stalled) {
            gst_structure_set(s, "pending-frames", G_TYPE_INT64, (gint64)e.value, NULL);
            GST_WARNING_OBJECT(self, "device stalled: %" G_GINT64_FORMAT " frames waiting, flushed", (gint64)e.value);
        } else {
            gst_structure_set(s, "dropped-frames", G_TYPE_INT64, (gint64)e.value, NULL);
            GST_INFO_OBJECT(self, "device resumed: %" G_GINT64_FORMAT " frames dropped", (gint64)e.value);
        }
        asrc_post(self, s);
    }
}

/* --- the servo and the resampler ------------------------------------------------------ */

static void asrc_free_run(GstMrAsrc* self) {
    delete self->servo;
    self->servo = NULL;
    if (self->resampler) gst_audio_resampler_free(self->resampler);
    self->resampler = NULL;
}

/* A run from the negotiated caps: a fresh lock and resampler, the next output an epoch's first.
 * The resampler is made at the scaled nominal rates; the first command moves it before any
 * sample, which leaves it as if made at the command's rates. */
static gboolean asrc_build_run(GstMrAsrc* self) {
    GST_OBJECT_LOCK(self);
    const guint quality = (guint)self->quality;
    const int64_t bypass_ppb = std::llround(self->bypass_below_ppm * 1000.0);
    const bool cycle_input = self->cycle_input != FALSE;
    GST_OBJECT_UNLOCK(self);
    const gint in_hz = GST_AUDIO_INFO_RATE(&self->in_info);
    const gint out_hz = GST_AUDIO_INFO_RATE(&self->out_info);
    const gint64 old_delay = self->resampler ? (gint64)self->delay_ns.load() : -1;
    asrc_free_run(self);
    self->resampler = mrasrc_resampler_new(GST_AUDIO_INFO_FORMAT(&self->in_info),
                                           GST_AUDIO_INFO_CHANNELS(&self->in_info), quality,
                                           in_hz, out_hz);
    if (!self->resampler) return FALSE;
    const bool device = self->dev != NULL;
    mrts::AsrcServoConfig cfg = bypass_ppb > 0 ? mrts::asrc_decode_config(bypass_ppb, device)
                                               : mrts::AsrcServoConfig();
    cfg.device = device;
    cfg.cycle_input = cycle_input;
    self->device_only = device && bypass_ppb <= 0;
    self->servo = new AsrcServo(in_hz, out_hz, cfg);
    if (self->dev) self->dev->clear_pending.store(true);   // a flush or new caps: the drain's window again
    const gsize delay = gst_audio_resampler_get_max_latency(self->resampler);
    self->servo->set_delay((uint32_t)delay);
    self->cur_in_rate = in_hz * MRASRC_RATE_SCALE;
    self->cmd = AsrcServo::Command{self->cur_in_rate, out_hz * MRASRC_RATE_SCALE, false, 0};
    self->total = self->discard = 0;
    self->history->clear();
    self->started = FALSE;
    self->need_discont = TRUE;
    self->have_pts = FALSE;
    self->have_stats_at = FALSE;
    const guint64 delay_ns = gst_util_uint64_scale_int(delay, GST_SECOND, in_hz);
    self->delay_ns.store(delay_ns);
    if (old_delay >= 0 && (guint64)old_delay != delay_ns)
        gst_element_post_message(GST_ELEMENT_CAST(self),
                                 gst_message_new_latency(GST_OBJECT_CAST(self)));
    GST_INFO_OBJECT(self, "%s %d ch, %d -> %d Hz, quality %u, filter delay %u frames, mode %s",
                    gst_audio_format_to_string(GST_AUDIO_INFO_FORMAT(&self->in_info)),
                    GST_AUDIO_INFO_CHANNELS(&self->in_info), in_hz, out_hz, quality,
                    (guint)delay, mrts::asrc_mode_name(self->servo->mode()));
    return TRUE;
}

/* The capture time of the buffer's first frame. A buffer without one continues the previous
 * one at the nominal rate, which is where the lock would put it. */
static gint64 asrc_input_pts(GstMrAsrc* self, GstBuffer* buf, guint64 frames) {
    gint64 pts;
    if (GST_BUFFER_PTS_IS_VALID(buf)) {
        pts = (gint64)GST_BUFFER_PTS(buf);
    } else {
        if (!self->pts_warned) {
            self->pts_warned = TRUE;
            GST_WARNING_OBJECT(self, "buffer without a PTS: continuing the previous one");
        }
        pts = self->have_pts ? self->last_pts + (gint64)gst_util_uint64_scale_int(
                                                    self->last_frames, GST_SECOND,
                                                    GST_AUDIO_INFO_RATE(&self->in_info))
                             : 0;
    }
    self->have_pts = TRUE;
    self->last_pts = pts;
    self->last_frames = frames;
    return pts;
}

/* Device mode: an output handed downstream, counted for the stall rule and mapped by its offset to its content
 * time (running time; -1 outside the segment) for the sink's probe (B-166). Before the servo counts it. */
static void asrc_device_out(GstMrAsrc* self, gsize frames) {
    AsrcDevice* d = self->dev;
    if (!d || frames == 0) return;
    const int64_t before = d->pushed.fetch_add((int64_t)frames);
    const guint64 rt = gst_segment_to_running_time(&GST_BASE_TRANSFORM(self)->segment, GST_FORMAT_TIME,
                                                   (guint64)MAX(self->servo->next_content_pts(), (int64_t)0));
    GstClock* clock = gst_element_get_clock(GST_ELEMENT_CAST(self));
    const int64_t mono = clock ? (int64_t)gst_clock_get_time(clock) : -1;
    if (clock) gst_object_unref(clock);
    std::lock_guard<std::mutex> g(d->mu);
    if (d->contents.size() >= 4096) d->contents.pop_front();
    d->contents.push_back({self->servo->stats().out_frames, GST_CLOCK_TIME_IS_VALID(rt) ? (int64_t)rt : -1,
                           g_get_monotonic_time() * 1000, before});
    // The drain's trough: the fill just before each push (B-179); a tick reads them, at most a few hundred.
    if (mono >= 0 && d->pushes.size() < 4096) d->pushes.push_back({mono, before});
}

/* An epoch's end in decode and device modes: the filter's lookahead brings the held tail out on the
 * counter that ended, then the resampler starts afresh. At a GAP or a DISCONT the lookahead is zeros;
 * at a release (B-262, `ahead`) the content goes on in the buffer about to pass, so its head is the
 * lookahead and the tail's last frames carry no edge of zeros into the join. */
static void asrc_drain_tail(GstMrAsrc* self, GstBuffer* ahead = NULL) {
    const gsize delay = gst_audio_resampler_get_max_latency(self->resampler);
    const gsize k = gst_audio_resampler_get_out_frames(self->resampler, delay);
    GstBuffer* out = k ? gst_buffer_new_allocate(NULL, k * self->bpf, NULL) : NULL;
    GstMapInfo om, am = GST_MAP_INFO_INIT;
    const gboolean have_ahead = out && ahead && gst_buffer_get_size(ahead) >= delay * (gsize)self->bpf &&
                                gst_buffer_map(ahead, &am, GST_MAP_READ);
    if (out && gst_buffer_map(out, &om, GST_MAP_WRITE)) {
        gpointer op = om.data;
        gpointer ap = have_ahead ? (gpointer)am.data : NULL;
        gst_audio_resampler_resample(self->resampler, have_ahead ? &ap : NULL, delay, &op, k);
        gst_buffer_unmap(out, &om);
        const gint64 pts = self->servo->tail_pts_at(0), end = self->servo->tail_pts_at(k);
        const guint64 offset = self->servo->stats().out_frames;
        GST_BUFFER_PTS(out) = (GstClockTime)MAX(pts, 0);
        GST_BUFFER_DURATION(out) = (GstClockTime)(end - pts);
        GST_BUFFER_OFFSET(out) = offset;
        GST_BUFFER_OFFSET_END(out) = offset + k;
        if (self->need_discont) {   // an epoch shorter than the lookahead: its first output
            GST_BUFFER_FLAG_SET(out, GST_BUFFER_FLAG_DISCONT);
            self->need_discont = FALSE;
        }
        asrc_device_out(self, k);
        self->servo->tail_produced((uint32_t)k);
        const GstFlowReturn ret = gst_pad_push(GST_BASE_TRANSFORM_SRC_PAD(self), out);
        if (ret != GST_FLOW_OK)
            GST_DEBUG_OBJECT(self, "the drained tail was refused: %s", gst_flow_get_name(ret));
    } else if (out) {
        gst_buffer_unref(out);
    }
    if (have_ahead) gst_buffer_unmap(ahead, &am);
    gst_audio_resampler_reset(self->resampler);
    self->discard = 0;
}

/* An engage from passing: the resampler, reset, takes the passed history at the commanded rate
 * and drops as many outputs as frames it took, so its next output is the engaging buffer's first
 * frame (seamless: nothing dropped or repeated). */
static void asrc_prime(GstMrAsrc* self) {
    gst_audio_resampler_reset(self->resampler);
    gst_audio_resampler_update(self->resampler, self->cmd.in_rate, self->cmd.out_rate, NULL);
    self->cur_in_rate = self->cmd.in_rate;
    self->updates++;
    const gsize h = self->history->size() / self->bpf;
    const gsize k0 = gst_audio_resampler_get_out_frames(self->resampler, h);
    std::vector<guint8> scratch(MAX(k0, (gsize)1) * self->bpf);
    gpointer ip = self->history->data(), op = scratch.data();
    if (h > 0) gst_audio_resampler_resample(self->resampler, &ip, h, &op, k0);
    self->discard = h - k0;
    self->history->clear();
}

/* The last frames passed: at most HISTORY_FRAMES, the newest last. */
static void asrc_keep_history(GstMrAsrc* self, GstBuffer* buf, gboolean fresh) {
    std::vector<guint8>& h = *self->history;
    if (fresh) h.clear();
    GstMapInfo im;
    if (!gst_buffer_map(buf, &im, GST_MAP_READ)) return;
    const gsize keep = HISTORY_FRAMES * self->bpf, n = MIN(im.size, keep);
    h.insert(h.end(), im.data + im.size - n, im.data + im.size);
    if (h.size() > keep) h.erase(h.begin(), h.begin() + (h.size() - keep));
    gst_buffer_unmap(buf, &im);
}

/* --- the device term ------------------------------------------------------------------- */

/* The element downstream of this one named `name`, through each element's src pads; into a bin
 * by its ghost pad's target, out of one by the ghost pad. A new ref, or NULL. `delay_ns`: the
 * min-threshold-time of the queues on the way (a prefill's delay line, B-179). */
static GstElement* asrc_find_downstream(GstMrAsrc* self, const gchar* name, gint64* delay_ns) {
    std::vector<GstPad*> todo{GST_PAD(gst_object_ref(GST_BASE_TRANSFORM_SRC_PAD(self)))};
    std::vector<gint64> sums{0};   // per pad in todo: the delay lines before it
    std::set<GstElement*> seen;   // compared only: the pipeline keeps them alive
    GstElement* found = NULL;
    *delay_ns = 0;
    while (!todo.empty() && !found) {
        GstPad* pad = todo.back();
        todo.pop_back();
        gint64 sum = sums.back();
        sums.pop_back();
        GstPad* peer = gst_pad_get_peer(pad);
        gst_object_unref(pad);
        while (peer && GST_IS_GHOST_PAD(peer)) {
            GstPad* target = gst_ghost_pad_get_target(GST_GHOST_PAD(peer));
            gst_object_unref(peer);
            peer = target;
        }
        if (!peer) continue;
        GstObject* parent = gst_object_get_parent(GST_OBJECT(peer));
        if (parent && GST_IS_GHOST_PAD(parent)) {   // a ghost src pad's inside: on from the ghost pad
            todo.push_back(GST_PAD(parent));
            sums.push_back(sum);
            gst_object_unref(peer);
            continue;
        }
        gst_object_unref(peer);
        if (!parent || !GST_IS_ELEMENT(parent)) {
            if (parent) gst_object_unref(parent);
            continue;
        }
        GstElement* el = GST_ELEMENT(parent);
        if (!seen.insert(el).second) {
            gst_object_unref(el);
            continue;
        }
        if (!g_strcmp0(GST_OBJECT_NAME(el), name)) {
            found = el;
            *delay_ns = sum;
            break;
        }
        GParamSpec* ps = g_object_class_find_property(G_OBJECT_GET_CLASS(el), "min-threshold-time");
        if (ps && ps->value_type == G_TYPE_UINT64) {
            guint64 t = 0;
            g_object_get(el, "min-threshold-time", &t, NULL);
            sum += (gint64)MIN(t, (guint64)G_MAXINT64 / 4);
        }
        GstIterator* it = gst_element_iterate_src_pads(el);
        GValue v = G_VALUE_INIT;
        while (gst_iterator_next(it, &v) == GST_ITERATOR_OK) {
            todo.push_back(GST_PAD(gst_object_ref(g_value_get_object(&v))));
            sums.push_back(sum);
            g_value_reset(&v);
        }
        g_value_unset(&v);
        gst_iterator_free(it);
        gst_object_unref(el);
    }
    for (GstPad* p : todo) gst_object_unref(p);
    return found;
}

/* This thread's time on and waiting for a CPU, ns (schedstat's first two fields); -1 where unreadable. */
static int64_t asrc_thread_busy_ns() {
    char buf[96];
    const int fd = open("/proc/thread-self/schedstat", O_RDONLY | O_CLOEXEC);
    if (fd < 0) return -1;
    const ssize_t n = read(fd, buf, sizeof buf - 1);
    close(fd);
    if (n <= 0) return -1;
    buf[n] = 0;
    unsigned long long run = 0, wait = 0;
    return std::sscanf(buf, "%llu %llu", &run, &wait) == 2 ? (int64_t)(run + wait) : -1;
}

/* Once an element (c41b): a queue's push into a server's stream could not be read, this thread's schedstat being
 * unreadable (a kernel without CONFIG_SCHED_INFO), so every such write reads the clock (c40's rule). */
static void asrc_post_push_unread(GstMrAsrc* self, gint64 house_ns) {
    GST_WARNING_OBJECT(self, "/proc/thread-self/schedstat unreadable: a push into the sink is not read from the "
                       "writer's gaps, so the clock is read for every write");
    asrc_post(self, gst_structure_new("mrasrc-event", "kind", G_TYPE_STRING, "sink-push-unread", "reason",
                                      G_TYPE_STRING, "schedstat", "house-ns", G_TYPE_INT64, house_ns, NULL));
}

/* The device sink's own time (gst_audio_clock_get_time: no calibration, no offset; pulsesink's stream time, the
 * clock DEV-P4a recorded): the sample at the device, in the frame of the base sink's write positions. */
static int64_t asrc_device_time(GstAudioBaseSink* sink) {
    return (int64_t)gst_audio_clock_get_time(GST_AUDIO_CLOCK(sink->provided_clock));
}

static gint64 asrc_running(GstMrAsrc* self, GstClock* clock, gint64* mono) {
    *mono = (gint64)gst_clock_get_time(clock);
    return *mono - (gint64)gst_element_get_base_time(GST_ELEMENT_CAST(self));
}

/* The pipeline's running time now (0 without a clock). */
static gint64 asrc_now(GstMrAsrc* self) {
    GstClock* clock = gst_element_get_clock(GST_ELEMENT_CAST(self));
    if (!clock) return 0;
    gint64 mono = 0;
    const gint64 now = asrc_running(self, clock, &mono);
    gst_object_unref(clock);
    return now;
}

/* The sink's pad: each buffer counts as rendered and maps the write before it to its content time; the first after
 * a render starts the term (DEV-P4a), new caps stop it. A write the device cannot play, or the first, gets the
 * margin's silence first (B-249), PTS-less so the sink plays it as next. */
static GstPadProbeReturn asrc_sink_probe(GstPad* pad, GstPadProbeInfo* info, gpointer data) {
    GstMrAsrc* self = GST_MRASRC(data);
    AsrcDevice* d = self->dev;
    GstAudioBaseSink* sink = self->sink;
    if (!d || !sink) return GST_PAD_PROBE_OK;
    if (info->type & (GST_PAD_PROBE_TYPE_EVENT_DOWNSTREAM | GST_PAD_PROBE_TYPE_EVENT_FLUSH)) {
        GstEvent* e = GST_PAD_PROBE_INFO_EVENT(info);
        if (GST_EVENT_TYPE(e) == GST_EVENT_FLUSH_STOP) {
            // All that waited before the sink, until its next buffer says what a flush entering below mrasrc left.
            const gint64 now = asrc_now(self);
            std::vector<AsrcDeviceEvent> ev;
            {
                std::lock_guard<std::mutex> g(d->mu);
                d->flushed_was = d->flushed;
                d->flushed = d->pushed.load() - d->rendered.load();
                d->recount = true;
                d->foreign = !self->own_flush.load();
                d->have_prev = false;
                d->have_anchor = false;
                d->have_next = false;
                d->clear_pending.store(true);   // a flush, ours or not: the drain's window again (B-179)
                d->lateness.flush();   // the sink's write positions start again
                if (d->foreign) d->term.resync(now, &ev);   // its clock may step there (c40)
            }
            asrc_post_device(self, ev, now);
            return GST_PAD_PROBE_OK;
        }
        if (GST_EVENT_TYPE(e) != GST_EVENT_CAPS) return GST_PAD_PROBE_OK;
        GstCaps* caps = NULL;
        gst_event_parse_caps(e, &caps);
        GstAudioInfo ai;
        if (!caps || !gst_audio_info_from_caps(&ai, caps)) return GST_PAD_PROBE_OK;
        GstCaps* cur = gst_pad_get_current_caps(pad);
        const bool same = cur && gst_caps_is_equal(cur, caps);
        if (cur) gst_caps_unref(cur);
        std::lock_guard<std::mutex> g(d->mu);
        if (!same) d->term.stop(0);   // the sink releases its ring and acquires it anew
        d->have_prev = false;
        d->have_anchor = false;
        d->have_next = false;
        d->clear_pending.store(true);   // caps: the drain's window again (B-179)
        d->lateness.flush();
        d->bpf = GST_AUDIO_INFO_BPF(&ai);
        d->rate = GST_AUDIO_INFO_RATE(&ai);
        d->info = ai;
        d->margin = asrc_margin(d->margin_ms, d->rate);
        d->guard = mrts::AsrcSinkGuard(0, (int64_t)GUARD_MAX_MS * d->rate / 1000);
        if (GST_AUDIO_INFO_RATE(&ai) != d->term.config().rate_hz) {   // another rate: another device
            mrts::AsrcDeviceConfig c;
            c.rate_hz = GST_AUDIO_INFO_RATE(&ai);
            d->term = AsrcDeviceTerm(c);
            d->lateness = mrts::AsrcRenderLateness(c.rate_hz);
        }
        return GST_PAD_PROBE_OK;
    }
    GstClock* clock = gst_element_get_clock(GST_ELEMENT_CAST(self));
    const bool clocked = clock != NULL;
    gint64 mono = 0;
    const gint64 now = clocked ? asrc_running(self, clock, &mono) : 0;
    if (clock) gst_object_unref(clock);
    bool unread = false;   // a push this write could not read, said after the lock (c41b)
    // The silence before this write (null: none); the clock is read only once the sink renders (DEV-P4a), after a
    // flush too.
    auto refill = [&](guint64 off, bool rendering) -> GstBuffer* {
        GstAudioRingBuffer* rb = sink->ringbuffer;
        if (d->bpf <= 0 || d->rate <= 0 || !d->margin.margin() || !rb || rb->samples_per_seg <= 0) return NULL;
        const guint64 nu = sink->next_sample;
        const int64_t next = nu == (guint64)-1 ? -1 : (int64_t)nu;
        const int64_t segdone =
            (int64_t)(gst_audio_ring_buffer_get_segdone(rb) - gst_audio_ring_buffer_get_segbase(rb));
        const bool have_play = rendering;
        const int64_t dev = have_play ? asrc_device_time(sink) : -1;
        const int64_t play = dev > 0 ? (int64_t)gst_util_uint64_scale_int((guint64)dev, d->rate, GST_SECOND) : 0;
        int64_t guard = 0;
        bool full = false;
        if (!d->own_ring) {   // a server's stream: the guard, held while the stream may have run dry
            const int64_t sps = rb->samples_per_seg;
            d->guard.set_base(mrts::asrc_server_latency((int64_t)rb->spec.segtotal * sps, sps));
            // Not from a clock a stall or a step left behind the read index: learned, that lag stayed for good (c42).
            if (dev > 0 && d->term.clock_trusted(mono)) d->guard.segdone_seen(segdone, sps, play);
            guard = d->guard.frames();
            d->guard_ns.store((int64_t)gst_util_uint64_scale_int((guint64)guard, GST_SECOND, d->rate));
            int64_t residence = 0;
            for (const AsrcContent& c : d->contents) {
                if (c.offset < off) continue;
                if (c.offset == off) residence = g_get_monotonic_time() * 1000 - c.pushed;
                break;
            }
            // A queue's thread writing (the 302M's outq): the push before this write, read from its gaps (c41).
            const int64_t t = g_get_monotonic_time() * 1000, busy = asrc_thread_busy_ns();
            if (d->probe_thread.load() == g_thread_self()) {
                const int64_t gap = t - d->probe_ns.load();
                if (busy < 0 && gap > 0 && residence >= gap && !d->push_unread_said) unread = d->push_unread_said = true;
                int64_t push = 0, gone = 0;
                mrts::asrc_sink_queued_push(gap, residence,
                                            busy >= 0 && d->busy_ns >= 0 ? busy - d->busy_ns : -1, &push, &gone);
                if (push >= mrts::ASRC_SINK_BLOCKED_NS) {
                    d->block_ns.store(push);
                    d->block_end_ns.store(t - gone);
                }
            }
            d->busy_ns = busy;
            const int64_t seg_ns = (int64_t)gst_util_uint64_scale_int((guint64)sps, GST_SECOND, d->rate);
            const int64_t since = t - d->block_end_ns.load();
            if (next >= 0 && !mrts::asrc_sink_guard_applies(residence, d->block_ns.load(), since, seg_ns)) guard = 0;
            // Right after a push that blocked the server holds this write: segdone, not a clock that ran on (c41).
            full = next >= 0 && mrts::asrc_sink_stream_full(d->block_ns.load(), since, seg_ns);
        }
        const int64_t n =
            d->margin.silence(next, segdone, rb->samples_per_seg, have_play && dev > 0 && !full, play, guard);
        if (n <= 0) return NULL;
        // Capped (ASRC_SINK_REFILL_MAX_MS); a refill that cannot be allocated is none, and says so.
        GstBuffer* sil = gst_buffer_new_allocate(NULL, (gsize)n * (gsize)d->bpf, NULL);
        GstMapInfo m;
        if (!sil || !gst_buffer_map(sil, &m, GST_MAP_WRITE)) {
            GST_WARNING_OBJECT(self, "sink margin: no refill of %" G_GINT64_FORMAT " frames: %s failed", n,
                               sil ? "map" : "allocation");
            if (sil) gst_buffer_unref(sil);
            return NULL;
        }
        gst_audio_format_info_fill_silence(d->info.finfo, m.data, m.size);
        gst_buffer_unmap(sil, &m);
        d->refills.fetch_add(1);
        d->refill_ns.fetch_add((int64_t)gst_util_uint64_scale_int((guint64)n, GST_SECOND, d->rate));
        return sil;
    };
    auto one = [&](GstBuffer* buf, std::vector<AsrcDeviceEvent>* ev) {
        if (d->bpf <= 0) return;
        const int64_t frames = (int64_t)(gst_buffer_get_size(buf) / d->bpf);
        const guint64 next = sink->next_sample;
        if (!d->term.rendering() && next != (guint64)-1 && clocked) d->term.start(mono, ev);
        if (next != (guint64)-1) {   // the last buffer's write position past where the one before it ended
            const int64_t gap = (int64_t)next - d->last_frames - d->last_next;
            if (d->have_next && gap > d->term.config().rate_hz / 1000) d->skipped += gap;
            d->last_next = (int64_t)next;
            d->last_frames = frames;
            d->have_next = true;
        }
        if (d->have_prev && next != (guint64)-1) {
            d->lateness.rendered((int64_t)next - d->prev_frames, d->prev_frames, d->prev_pts);
            // The drain's anchor: this write position took the frames pushed after prev_pushed (B-179).
            d->anchor_pushed = d->prev_pushed;
            d->anchor_write = (int64_t)next - d->prev_frames;
            d->have_anchor = true;
        }
        const guint64 off = GST_BUFFER_OFFSET(buf);
        while (!d->contents.empty() && d->contents.front().offset < off) d->contents.pop_front();
        const bool met = !d->contents.empty() && d->contents.front().offset == off;
        if (d->recount) {   // the first after a flush: what was pushed before it and never reached the sink was taken
            d->recount = false;
            if (met) d->flushed = d->contents.front().before - d->rendered.load();
            if (d->foreign) d->term.discard(d->flushed - d->flushed_was);
        }
        d->have_prev = met && d->contents.front().rt >= 0;
        d->prev_frames = frames;
        d->prev_pts = d->have_prev ? d->contents.front().rt : 0;
        d->prev_pushed = d->have_prev ? d->contents.front().before : 0;
        d->rendered.fetch_add(frames);
    };
    std::vector<AsrcDeviceEvent> ev;
    {
        std::lock_guard<std::mutex> g(d->mu);
        if (info->type & GST_PAD_PROBE_TYPE_BUFFER) {
            GstBuffer* buf = GST_PAD_PROBE_INFO_BUFFER(info);
            const bool rendering = d->term.rendering();
            one(buf, &ev);
            GstBuffer* sil = refill(GST_BUFFER_OFFSET(buf), rendering);
            if (sil) {   // one buffer, the silence first: the probe's data stays a buffer
                const guint64 off = GST_BUFFER_OFFSET(buf);
                const bool disc = GST_BUFFER_IS_DISCONT(buf);
                GstBuffer* out = gst_buffer_append(sil, buf);
                GST_BUFFER_PTS(out) = GST_BUFFER_DURATION(out) = GST_CLOCK_TIME_NONE;
                GST_BUFFER_OFFSET(out) = off;
                if (disc) GST_BUFFER_FLAG_SET(out, GST_BUFFER_FLAG_DISCONT);
                GST_PAD_PROBE_INFO_DATA(info) = out;
            }
        } else if (info->type & GST_PAD_PROBE_TYPE_BUFFER_LIST) {
            GstBufferList* l = GST_PAD_PROBE_INFO_BUFFER_LIST(info);
            const bool rendering = d->term.rendering();
            for (guint i = 0; i < gst_buffer_list_length(l); i++) one(gst_buffer_list_get(l, i), &ev);
            GstBuffer* sil =
                gst_buffer_list_length(l) ? refill(GST_BUFFER_OFFSET(gst_buffer_list_get(l, 0)), rendering) : NULL;
            if (sil) {
                l = gst_buffer_list_make_writable(l);
                GST_BUFFER_PTS(sil) = GST_BUFFER_DURATION(sil) = GST_CLOCK_TIME_NONE;
                gst_buffer_list_insert(l, 0, sil);
                GST_PAD_PROBE_INFO_DATA(info) = l;
            }
        }
        if (d->term.take_recalibrated()) d->recalibrated.store(true);
        d->relocks.store(d->term.stats().relocks_restart + d->term.stats().relocks_step);
    }
    asrc_post_device(self, ev, now);
    if (unread) asrc_post_push_unread(self, now);
    if (info->type & (GST_PAD_PROBE_TYPE_BUFFER | GST_PAD_PROBE_TYPE_BUFFER_LIST)) {   // from here: the sink's time
        d->probe_thread.store(g_thread_self());
        d->probe_ns.store(g_get_monotonic_time() * 1000);
    }
    return GST_PAD_PROBE_OK;
}

/* The timer's flush (Q2: skip what the stopped device cannot play, resume live): FLUSH_START from the src pad
 * unblocks the sink; under the sink pad's stream lock FLUSH_STOP and the SEGMENT it dropped follow, while a push
 * it refused is a drop for upstream (asrc_chain). The map starts again with the sink's next write (the probe). */
static void asrc_device_flush(GstMrAsrc* self) {
    GstPad* src = GST_BASE_TRANSFORM_SRC_PAD(self);
    GstPad* sinkpad = GST_BASE_TRANSFORM_SINK_PAD(self);
    GstEvent* seg = gst_pad_get_sticky_event(src, GST_EVENT_SEGMENT, 0);
    const guint32 seqnum = gst_util_seqnum_next();
    GstEvent* start = gst_event_new_flush_start();
    GstEvent* stop = gst_event_new_flush_stop(FALSE);
    gst_event_set_seqnum(start, seqnum);
    gst_event_set_seqnum(stop, seqnum);
    self->own_flush.store(true);
    gst_pad_push_event(src, start);
    GST_PAD_STREAM_LOCK(sinkpad);
    gst_pad_push_event(src, stop);   // the sink probe's FLUSH_STOP starts the map again
    if (seg) gst_pad_push_event(src, seg);
    self->own_flush.store(false);
    GST_PAD_STREAM_UNLOCK(sinkpad);
}

/* The drain (B-179) at each tick, under mu, while the term is locked: the slack is the fill downstream (pushed less
 * played, interpolated between two reads) just before each push and now, less a threshold queue's delay (none on
 * outq), its trough less `lead_ns` (with a margin: what the device can no longer play past its clock); upstream-
 * queue's level is its second window (B-249). A starvation is the sink's own (it skipped ahead, or
 * the margin refilled a hole) or the slack well under 0 on two ticks, never tick noise around 0. */
static void asrc_drain_tick(AsrcDevice* d, int64_t dev_ns, int64_t mono, int64_t now, bool relocked, bool known,
                            int64_t upstream_ns, int64_t lead_ns) {
    mrts::DrainServo& s = d->drain;
    const bool locked = d->term.lock_state() == AsrcDeviceTerm::LockState::locked;
    if (relocked || d->clear_pending.exchange(false) || (locked && !d->was_locked)) s.clear(now);
    d->was_locked = locked;
    if (d->epoch_break.exchange(false)) s.epoch_break();
    const uint64_t seq = d->group_seq.load();
    if (seq != d->group_seen) {
        d->group_seen = seq;
        s.set_group(now, d->group_target.load());
    }
    const int64_t rate = d->term.config().rate_hz;
    const int64_t pos = (int64_t)((__int128)dev_ns * rate / GST_SECOND);
    bool have = false;
    int64_t lo = 0;
    if (d->have_anchor) {
        const auto fill = [&](int64_t before, int64_t p) { return before - (d->anchor_pushed + p - d->anchor_write); };
        for (const auto& x : d->pushes) {
            if (!d->have_tick || x.first <= d->tick_mono || mono <= d->tick_mono) continue;
            const int64_t p = d->tick_pos + (int64_t)((__int128)(pos - d->tick_pos) * (x.first - d->tick_mono) /
                                                      (mono - d->tick_mono));
            const int64_t f = fill(x.second, p);
            lo = have ? std::min(lo, f) : f;
            have = true;
        }
        const int64_t f = fill(d->pushed.load(), pos);
        lo = have ? std::min(lo, f) : f;
        have = true;
    }
    d->pushes.clear();
    d->tick_mono = mono;
    d->tick_pos = pos;
    d->have_tick = true;
    const bool stalled = d->term.stalled();
    const int64_t skipped_ns = (int64_t)((__int128)d->skipped * GST_SECOND / rate);
    d->skipped = 0;
    if (locked && have && !stalled) {
        const int64_t slack = (int64_t)((__int128)lo * GST_SECOND / rate) - d->prefill_ns;
        d->below_ticks = slack <= -ASRC_STARVE_NS ? d->below_ticks + 1 : 0;
        if (d->below_ticks == 1) d->below_at = now;
        // The two detectors are exclusive by order: a skip before the second low tick is its own
        // short episode (the anchor moves after it); one on a later tick folds into the running one.
        if (d->below_ticks >= 2) {
            s.starve(d->below_at, true);
        } else if (skipped_ns > 0 && !s.starving()) {   // too short for the fill to show it: its length skipped
            s.starve(now - skipped_ns, true);
            s.starve(now, false);
        } else if (d->below_ticks == 0) {
            s.starve(now, false);
        }
        GST_LOG("drain tick slack %" G_GINT64_FORMAT " us skipped %" G_GINT64_FORMAT " us",
                    slack / 1000, skipped_ns / 1000);
        // With a sink margin the trough is read past what the device can no longer play (B-249's frame), so the
        // margin the drain keeps is the sink's; the starvation tests above read the slack as it is.
        s.sample(now, slack - lead_ns);
        s.queue_level(now, upstream_ns);   // upstream-queue's backlog is held too: drained, never a starvation's
    } else {
        d->below_ticks = 0;
    }
    s.update(now, d->lateness_ns.load(), locked && have && known && !stalled);
    d->drain_ppb.store(locked && !stalled ? s.ppb() : 0);
    AsrcDrainStats& t = d->dstats;
    t.ppb = s.ppb();
    t.excess = s.excess();
    t.margin = s.margin();
    t.learned = s.has_learned() ? s.learned() : -1;
    t.trough = s.trough();
    t.drained = s.drained();
    t.target = s.target();
    t.group = s.group();
    t.raises = s.raises();
    t.underruns = s.underruns();
    t.outages = s.outages();
    for (int r = 0; r < mrts::UNDERRUN_REASONS; r++) t.reasons[r] = s.reason_count((mrts::UnderrunReason)r);
    t.state = mrts::drain_state_name(s.state());
    t.capped = s.capped();
    t.member = !stalled;
}

/* The drain's events as mrasrc-event (B-179): drain-start (the excess it drains), drain-done (drained so far),
 * underrun at a raise (B-240: its length, the margins, its start trough, how long it was steady); an underrun that
 * did not raise and an outage are the stats' (its reason counted there). */
static void asrc_post_drain(GstMrAsrc* self, const std::vector<mrts::DrainEvent>& events) {
    for (const mrts::DrainEvent& e : events) {
        using K = mrts::DrainEvent::Kind;
        if (e.kind == K::outage) continue;
        if (e.kind == K::underrun) {
            if (e.reason != mrts::UnderrunReason::raised)
                GST_DEBUG_OBJECT(self, "underrun of %" G_GINT64_FORMAT " ms, no raise: %s",
                                 (gint64)e.value / GST_MSECOND, mrts::underrun_reason_name(e.reason));
            continue;
        }
        GstStructure* s = gst_structure_new("mrasrc-event", "kind", G_TYPE_STRING, mrts::drain_event_name(e.kind),
                                            "reason", G_TYPE_STRING, "", "house-ns", G_TYPE_INT64, (gint64)e.at, NULL);
        if (e.kind == K::drain_start) {
            gst_structure_set(s, "excess-ns", G_TYPE_INT64, (gint64)e.value, NULL);
            GST_INFO_OBJECT(self, "draining %" G_GINT64_FORMAT " ms of built-up latency at up to 0.5 %%",
                            (gint64)e.value / GST_MSECOND);
        } else if (e.kind == K::drain_done) {
            gst_structure_set(s, "drained-ns", G_TYPE_INT64, (gint64)e.value, NULL);
            GST_INFO_OBJECT(self, "back at its latency target: drained %" G_GINT64_FORMAT " ms in all",
                            (gint64)e.value / GST_MSECOND);
        } else {
            gst_structure_set(s, "kind", G_TYPE_STRING, "underrun", "length-ns", G_TYPE_INT64, (gint64)e.length,
                              "margin-ns", G_TYPE_INT64, (gint64)e.value, "from-ns", G_TYPE_INT64, (gint64)e.from,
                              "trough-ns", G_TYPE_INT64, (gint64)e.trough, "steady-ns", G_TYPE_INT64, (gint64)e.steady,
                              NULL);
            GST_INFO_OBJECT(self,
                            "underrun of %" G_GINT64_FORMAT " ms at the margin (trough %" G_GINT64_FORMAT
                            " ms), steady for %" G_GINT64_FORMAT " s: the margin %" G_GINT64_FORMAT " -> %" G_GINT64_FORMAT
                            " ms",
                            (gint64)e.length / GST_MSECOND, (gint64)e.trough / GST_MSECOND, (gint64)e.steady / GST_SECOND,
                            (gint64)e.from / GST_MSECOND, (gint64)e.value / GST_MSECOND);
        }
        asrc_post(self, s);
    }
}

/* One timer tick: the device clock, then house time (a preemption between them only makes the pair late), with
 * the two counts; the render lateness at the device's position; a flush when the stall rule says so; the drain. */
static void asrc_device_tick(GstMrAsrc* self) {
    AsrcDevice* d = self->dev;
    std::vector<AsrcDeviceEvent> ev;
    std::vector<mrts::DrainEvent> dev_drain;
    bool flush = false;
    gint64 now = 0;
    guint64 level = 0;   // upstream-queue's, read before `mu`: with no queue before the sink, what waits (c40)
    if (self->upq) g_object_get(self->upq, "current-level-time", &level, NULL);
    {
        std::lock_guard<std::mutex> g(d->mu);
        if (!d->term.rendering()) return;
        const int64_t dev = asrc_device_time(self->sink);
        gint64 mono = 0;
        now = asrc_running(self, self->timer_clock, &mono);
        const int64_t up = d->rate > 0 ? (int64_t)gst_util_uint64_scale_int(level, d->rate, GST_SECOND) : 0;
        flush = d->term.sample(dev, mono, d->pushed.load(), d->rendered.load(), &ev, up);
        int64_t late = 0;
        const bool known = d->lateness.at(now, dev, &late);
        if (known) d->lateness_ns.store(late);
        bool relocked = false;
        for (const AsrcDeviceEvent& e : ev) relocked |= e.kind == AsrcDeviceEvent::Kind::relock_device;
        // B-249's point of no return past the device clock (the segment in flight, or the server's guard): the drain
        // keeps the sink's margin past it, not past the clock.
        int64_t lead_ns = 0;
        GstAudioRingBuffer* rb = self->sink->ringbuffer;
        if (d->margin.margin() && d->rate > 0 && dev > 0 && rb && rb->samples_per_seg > 0) {
            const int64_t play = (int64_t)gst_util_uint64_scale_int((guint64)dev, d->rate, GST_SECOND);
            const int64_t segdone =
                (int64_t)(gst_audio_ring_buffer_get_segdone(rb) - gst_audio_ring_buffer_get_segbase(rb));
            const int64_t past = mrts::asrc_sink_consumed(segdone, rb->samples_per_seg, true, play,
                                                          d->own_ring ? 0 : d->guard.frames()) - play;
            lead_ns = past > 0 ? (int64_t)gst_util_uint64_scale_int((guint64)past, GST_SECOND, d->rate) : 0;
        }
        asrc_drain_tick(d, dev, mono, now, relocked || flush, known, (int64_t)MIN(level, (guint64)G_MAXINT64),
                        lead_ns);
        dev_drain = d->drain.take_events();
        if (d->term.take_recalibrated()) d->recalibrated.store(true);
        const mrts::AsrcDeviceTerm::Stats st = d->term.stats();
        d->eps_ppb.store(d->term.device_ppb());
        d->rate_ppb.store(st.device_rate_ppb);
        d->locked.store(d->term.lock_state() == AsrcDeviceTerm::LockState::locked);
        d->relocks.store(st.relocks_restart + st.relocks_step);
        d->stalls.store(st.device_stalls);
        d->reads.fetch_add(1);
    }
    asrc_post_device(self, ev, now);
    asrc_post_drain(self, dev_drain);
    if (flush) asrc_device_flush(self);
}

static gpointer asrc_timer_loop(gpointer data) {
    GstMrAsrc* self = GST_MRASRC(data);
    while (!self->timer_stop.load()) {
        if (gst_clock_id_wait(self->timer_id, NULL) == GST_CLOCK_UNSCHEDULED || self->timer_stop.load()) break;
        asrc_device_tick(self);
    }
    return NULL;
}

/* PAUSED->PLAYING: the timer, every sample_ns of the pipeline clock (the runners' house time) on a thread. */
static void asrc_timer_start(GstMrAsrc* self) {
    if (!self->dev || self->timer) return;
    GstClock* clock = gst_element_get_clock(GST_ELEMENT_CAST(self));
    if (!clock) return;
    const GstClockTime period = (GstClockTime)mrts::AsrcDeviceConfig().sample_ns;
    self->timer_clock = clock;
    self->timer_id = gst_clock_new_periodic_id(clock, gst_clock_get_time(clock) + period, period);
    self->timer_stop.store(false);
    self->timer = g_thread_new("mrasrc-device", asrc_timer_loop, self);
}

/* PLAYING->PAUSED: no read until the next PLAYING (a bin pauses every element before it readies any, so this
 * comes before the sink releases its ring); the term stops, the next render starts it again (a restart). */
static void asrc_timer_stop(GstMrAsrc* self) {
    if (!self->timer) return;
    self->timer_stop.store(true);
    gst_clock_id_unschedule(self->timer_id);
    g_thread_join(self->timer);
    self->timer = NULL;
    gst_clock_id_unref(self->timer_id);
    self->timer_id = NULL;
    gst_object_unref(self->timer_clock);
    self->timer_clock = NULL;
    std::lock_guard<std::mutex> g(self->dev->mu);
    self->dev->term.stop(0);
    self->dev->have_prev = false;
    self->dev->have_anchor = self->dev->have_tick = false;
    self->dev->pushes.clear();
    self->dev->clear_pending.store(true);   // PAUSED: the drain's window again (B-179)
    self->dev->drain_ppb.store(0);
}

/* A push our own device flush refused is a drop: upstream carries on (a queue would pause its task). The sink's
 * time on it, when the probe ran in this thread (no queue between), is the sink guard's: a push that blocked there
 * found the stream full (asrc_sink_guard_applies ages it). */
static GstFlowReturn asrc_chain(GstPad* pad, GstObject* parent, GstBuffer* buf) {
    GstMrAsrc* self = GST_MRASRC(parent);
    const gint64 t0 = g_get_monotonic_time() * 1000;
    const GstFlowReturn ret = self->parent_chain(pad, parent, buf);
    AsrcDevice* d = self->dev;
    if (d && d->probe_thread.load() == g_thread_self()) {
        const gint64 t1 = g_get_monotonic_time() * 1000, p = d->probe_ns.load();
        if (p >= t0 && t1 - p >= mrts::ASRC_SINK_BLOCKED_NS) {
            d->block_ns.store(t1 - p);
            d->block_end_ns.store(t1);
        }
    }
    return ret == GST_FLOW_FLUSHING && self->own_flush.load() ? GST_FLOW_OK : ret;
}

/* READY->PAUSED: the named sink must be a GstAudioBaseSink downstream on its own audio clock (a builder bug
 * otherwise, posted as an error naming it); a probe on its pad. The term is kept while the sink stays the same. */
static gboolean asrc_install_device(GstMrAsrc* self) {
    GST_OBJECT_LOCK(self);
    gchar* name = g_strdup(self->device_sink);
    const guint margin_ms = self->margin_ms;
    gchar* upq = g_strdup(self->upstream_queue);
    GST_OBJECT_UNLOCK(self);
    if (!name || !*name) {
        g_free(name);
        g_free(upq);
        delete self->dev;
        self->dev = NULL;
        return TRUE;
    }
    gint64 prefill_ns = 0;
    GstElement* el = asrc_find_downstream(self, name, &prefill_ns);
    const bool base = el && GST_IS_AUDIO_BASE_SINK(el);
    if (!base || !GST_IS_AUDIO_CLOCK(GST_AUDIO_BASE_SINK(el)->provided_clock)) {
        const gchar* what = !el ? "no element of that name downstream"
                            : !base ? "not a GstAudioBaseSink" : "its clock is not a GstAudioClock";
        GST_ELEMENT_ERROR(self, CORE, FAILED, ("device-sink \"%s\": %s", name, what),
                          ("mrasrc follows that sink's clock, read on a timer (found: %s)",
                           el ? G_OBJECT_TYPE_NAME(el) : "none"));
        if (el) gst_object_unref(el);
        g_free(name);
        g_free(upq);
        return FALSE;
    }
    if (upq && *upq) {   // a builder bug too; by name: a decodebin before mrasrc links only once it plays
        GstObject* bin = gst_object_get_parent(GST_OBJECT(self));
        GstElement* q = bin && GST_IS_BIN(bin) ? gst_bin_get_by_name_recurse_up(GST_BIN(bin), upq) : NULL;
        if (bin) gst_object_unref(bin);
        if (!q || !g_object_class_find_property(G_OBJECT_GET_CLASS(q), "current-level-time")) {
            GST_ELEMENT_ERROR(self, CORE, FAILED, ("upstream-queue \"%s\": %s", upq,
                              q ? "no current-level-time" : "no element of that name in the pipeline"), (NULL));
            if (q) gst_object_unref(q);
            gst_object_unref(el);
            g_free(name);
            g_free(upq);
            return FALSE;
        }
        self->upq = q;
    }
    g_free(upq);
    if (self->dev && self->dev->sink_name != name) {
        delete self->dev;
        self->dev = NULL;
    }
    if (!self->dev) self->dev = new AsrcDevice(name);
    if (self->dev->margin_ms != margin_ms) {
        self->dev->margin_ms = margin_ms;
        self->dev->margin = asrc_margin(margin_ms, self->dev->rate);
        // The drain plays back down to the sink's margin, never into it (B-249's rule kept under B-179's drain).
        const int64_t m = std::max<int64_t>((int64_t)margin_ms * GST_MSECOND, mrts::DrainServo::AUDIO_FLOOR_NS);
        self->dev->drain = mrts::DrainServo(false, std::max<int64_t>(m, mrts::DrainServo::AUDIO_START_NS), m,
                                            mrts::DrainServo::AUDIO_WINDOW_NS);
    }
    {   // READY emptied what waited before the sink: the counts start again (B-249)
        std::lock_guard<std::mutex> g(self->dev->mu);
        self->dev->pushed.store(0);
        self->dev->rendered.store(0);
        self->dev->flushed = 0;
        self->dev->term.restart_counts();
        self->dev->have_anchor = self->dev->have_next = false;   // the drain's anchor counted those (B-179)
        self->dev->pushes.clear();
        self->dev->clear_pending.store(true);
    }
    self->dev->have_prev = false;
    self->dev->contents.clear();
    self->dev->prefill_ns = prefill_ns;
    self->dev->group_target.store(self->group_target_ns.load());
    self->dev->group_seq.fetch_add(1);
    self->dev->own_ring = GST_IS_AUDIO_SINK(el);
    self->sink = GST_AUDIO_BASE_SINK(el);
    GstPad* pad = GST_BASE_SINK_PAD(el);
    self->probe_id = gst_pad_add_probe(pad,
                                       (GstPadProbeType)(GST_PAD_PROBE_TYPE_BUFFER | GST_PAD_PROBE_TYPE_BUFFER_LIST |
                                                         GST_PAD_PROBE_TYPE_EVENT_DOWNSTREAM |
                                                         GST_PAD_PROBE_TYPE_EVENT_FLUSH),
                                       asrc_sink_probe, self, NULL);
    GST_INFO_OBJECT(self, "device-sink %s: following its clock on a timer (a %" G_GINT64_FORMAT " ms delay line before it)",
                    name, prefill_ns / GST_MSECOND);
    g_free(name);
    return TRUE;
}

/* PAUSED->READY: the probe and the sink go; the term stays for the next start (READY->NULL frees it). */
static void asrc_remove_device(GstMrAsrc* self) {
    if (self->upq) gst_object_unref(self->upq);
    self->upq = NULL;
    if (!self->sink) return;
    gst_pad_remove_probe(GST_BASE_SINK_PAD(self->sink), self->probe_id);
    self->probe_id = 0;
    gst_object_unref(self->sink);
    self->sink = NULL;
}

/* --- GstBaseTransform ----------------------------------------------------------------- */

/* Can `s` carry `rate`? (No rate field: any.) gst_value_can_intersect would only compare the
 * types; the intersection itself compares the values. */
static gboolean asrc_accepts_rate(const GstStructure* s, gint rate) {
    const GValue* r = gst_structure_get_value(s, "rate");
    if (!r) return TRUE;
    GValue v = G_VALUE_INIT;
    g_value_init(&v, G_TYPE_INT);
    g_value_set_int(&v, rate);
    const gboolean ok = gst_value_intersect(NULL, r, &v);
    g_value_unset(&v);
    return ok;
}

/* The rate is free on the input. On the output it is out-rate, or with 0 the input's first
 * (same as input) and any other rate downstream asks for second, as audioresample offers it. */
static GstCaps* asrc_transform_caps(GstBaseTransform* trans, GstPadDirection direction,
                                    GstCaps* caps, GstCaps* filter) {
    GstMrAsrc* self = GST_MRASRC(trans);
    GST_OBJECT_LOCK(self);
    const gint out_rate = self->out_rate;
    GST_OBJECT_UNLOCK(self);
    GstCaps* res = gst_caps_new_empty();
    const guint n = gst_caps_get_size(caps);
    for (guint i = 0; i < n; i++) {
        const GstStructure* s = gst_caps_get_structure(caps, i);
        if (direction == GST_PAD_SINK && out_rate > 0) {
            GstStructure* t = gst_structure_copy(s);
            gst_structure_set(t, "rate", G_TYPE_INT, out_rate, NULL);
            res = gst_caps_merge_structure(res, t);
            continue;
        }
        if (direction == GST_PAD_SRC && out_rate > 0 && !asrc_accepts_rate(s, out_rate)) continue;
        if (direction == GST_PAD_SINK) res = gst_caps_merge_structure(res, gst_structure_copy(s));
        GstStructure* t = gst_structure_copy(s);
        gst_structure_set(t, "rate", GST_TYPE_INT_RANGE, RATE_MIN, RATE_MAX, NULL);
        res = gst_caps_merge_structure(res, t);
    }
    if (filter) {
        GstCaps* both = gst_caps_intersect_full(filter, res, GST_CAPS_INTERSECT_FIRST);
        gst_caps_unref(res);
        res = both;
    }
    return res;
}

/* The output at out-rate, else at the rate nearest the other side's. */
static GstCaps* asrc_fixate_caps(GstBaseTransform* trans, GstPadDirection direction,
                                 GstCaps* caps, GstCaps* othercaps) {
    GstMrAsrc* self = GST_MRASRC(trans);
    GST_OBJECT_LOCK(self);
    const gint out_rate = self->out_rate;
    GST_OBJECT_UNLOCK(self);
    gint want = 0;
    if (direction == GST_PAD_SINK && out_rate > 0)
        want = out_rate;
    else if (!gst_structure_get_int(gst_caps_get_structure(caps, 0), "rate", &want))
        want = 0;
    othercaps = gst_caps_make_writable(gst_caps_truncate(othercaps));
    if (want > 0)
        gst_structure_fixate_field_nearest_int(gst_caps_get_structure(othercaps, 0), "rate",
                                               want);
    return gst_caps_fixate(othercaps);
}

static gboolean asrc_get_unit_size(GstBaseTransform*, GstCaps* caps, gsize* size) {
    GstAudioInfo info;
    if (!gst_audio_info_from_caps(&info, caps)) return FALSE;
    *size = GST_AUDIO_INFO_BPF(&info);
    return TRUE;
}

/* The format and the channels pass through; only the rate may differ. New caps that leave the
 * audio format as it was (a field GstAudioInfo ignores) keep the run: a rebuild restarts T0. */
static gboolean asrc_set_caps(GstBaseTransform* trans, GstCaps* incaps, GstCaps* outcaps) {
    GstMrAsrc* self = GST_MRASRC(trans);
    GstAudioInfo in, out;
    if (!gst_audio_info_from_caps(&in, incaps) || !gst_audio_info_from_caps(&out, outcaps)) {
        GST_ERROR_OBJECT(self, "caps not audio: %" GST_PTR_FORMAT " -> %" GST_PTR_FORMAT, incaps,
                         outcaps);
        return FALSE;
    }
    const GstAudioFormat f = GST_AUDIO_INFO_FORMAT(&in);
    if (f != GST_AUDIO_INFO_FORMAT(&out) || GST_AUDIO_INFO_CHANNELS(&in) !=
                                                GST_AUDIO_INFO_CHANNELS(&out) ||
        GST_AUDIO_INFO_LAYOUT(&in) != GST_AUDIO_LAYOUT_INTERLEAVED ||
        GST_AUDIO_INFO_LAYOUT(&out) != GST_AUDIO_LAYOUT_INTERLEAVED ||
        (f != GST_AUDIO_FORMAT_S16 && f != GST_AUDIO_FORMAT_S32 && f != GST_AUDIO_FORMAT_F32)) {
        GST_ERROR_OBJECT(self, "only the rate may change: %" GST_PTR_FORMAT " -> %" GST_PTR_FORMAT,
                         incaps, outcaps);
        return FALSE;
    }
    if (self->servo && gst_audio_info_is_equal(&in, &self->in_info) &&
        gst_audio_info_is_equal(&out, &self->out_info))
        return TRUE;
    self->in_info = in;
    self->out_info = out;
    self->bpf = GST_AUDIO_INFO_BPF(&in);
    if (!asrc_build_run(self)) {
        GST_ELEMENT_ERROR(self, CORE, NEGOTIATION, ("Cannot make the resampler"),
                          ("%" GST_PTR_FORMAT " -> %" GST_PTR_FORMAT, incaps, outcaps));
        return FALSE;
    }
    return TRUE;
}

/* SINK: what the buffer being prepared makes, its relock overlap skipped first and an engage's
 * remaining discard taken off; a passed buffer, its own size. */
static gboolean asrc_transform_size(GstBaseTransform* trans, GstPadDirection direction,
                                    GstCaps*, gsize size, GstCaps*, gsize* othersize) {
    GstMrAsrc* self = GST_MRASRC(trans);
    if (!self->resampler || self->bpf <= 0) return FALSE;
    const gsize frames = size / self->bpf;
    if (direction == GST_PAD_SINK) {
        if (self->cmd.pass) {
            *othersize = size;
            return TRUE;
        }
        const gsize skip = MIN((gsize)self->cmd.skip, frames);
        const gsize k = gst_audio_resampler_get_out_frames(self->resampler, frames - skip);
        *othersize = (k - MIN(self->discard, k)) * self->bpf;
    } else {
        *othersize = gst_audio_resampler_get_in_frames(self->resampler, frames) * self->bpf;
    }
    return TRUE;
}

/* The servo runs here, once per buffer the base class transforms, so every frame it counts
 * reaches the resampler; its command moves the ratio before the output size is known. A passed
 * buffer is its own output (zero copy). */
static GstFlowReturn asrc_prepare_output_buffer(GstBaseTransform* trans, GstBuffer* in,
                                                GstBuffer** out) {
    GstMrAsrc* self = GST_MRASRC(trans);
    if (!self->servo) return GST_FLOW_NOT_NEGOTIATED;
    const gsize size = gst_buffer_get_size(in);
    const guint64 frames = size / self->bpf;
    const gint64 pts = asrc_input_pts(self, in, frames);
    const gboolean discont = GST_BUFFER_IS_DISCONT(in);
    self->buffers++;
    // The device term relocked since the last push: the device offset restarts here (B-148's A1).
    if (self->dev && self->dev->recalibrated.exchange(false)) self->servo->device_recalibrated();
    // Decode and device modes: the epoch ends before a DISCONT buffer, the tail out first.
    if (discont && self->started && self->servo->end_epoch()) asrc_drain_tail(self);
    if (discont && self->started && self->dev) self->dev->epoch_break.store(true);   // the drain steps (B-179)
    self->started = TRUE;
    const int64_t dev = self->dev ? self->dev->eps_ppb.load() : 0;
    /* The duration as the source stamped it: pipewiresrc's is the cycle's size (B-180). */
    const gint64 dur = GST_BUFFER_DURATION_IS_VALID(in) ? (gint64)GST_BUFFER_DURATION(in) : -1;
    const int64_t drain = self->dev ? self->dev->drain_ppb.load() : 0;
    self->cmd = self->servo->push(pts, (uint32_t)frames, discont, dev, dur, drain);
    if (self->cmd.drain) asrc_drain_tail(self, self->cmd.ahead ? in : NULL);
    if (self->cmd.engage) asrc_prime(self);
    if (!self->cmd.pass && self->cmd.in_rate != self->cur_in_rate) {
        gst_audio_resampler_update(self->resampler, self->cmd.in_rate, self->cmd.out_rate, NULL);
        self->cur_in_rate = self->cmd.in_rate;
        self->updates++;
    }
    if (self->cmd.relock || self->cmd.gap) self->need_discont = TRUE;
    asrc_post_events(self);
    if (self->cmd.pass) {
        *out = in;   // the base class pushes it as it came: no copy, no new metadata
        return GST_FLOW_OK;
    }
    const gsize skip = MIN((gsize)self->cmd.skip, (gsize)frames);
    self->total = gst_audio_resampler_get_out_frames(self->resampler, frames - skip);
    gsize outsize = 0;
    asrc_transform_size(trans, GST_PAD_SINK, NULL, size, NULL, &outsize);
    GstAllocator* allocator = NULL;
    GstAllocationParams params;
    gst_base_transform_get_allocator(trans, &allocator, &params);
    *out = gst_buffer_new_allocate(allocator, outsize, &params);
    if (allocator) gst_object_unref(allocator);
    return *out ? GST_FLOW_OK : GST_FLOW_ERROR;
}

/* Labels from the servo's counter; DISCONT on an epoch's first output. */
static void asrc_label(GstMrAsrc* self, GstBuffer* out, gsize k) {
    const uint64_t m = self->servo->epoch_frames();
    const gint64 pts = self->servo->pts_at(m), end = self->servo->pts_at(m + k);
    const guint64 offset = self->servo->stats().out_frames;
    GST_BUFFER_PTS(out) = (GstClockTime)MAX(pts, 0);
    GST_BUFFER_DTS(out) = GST_CLOCK_TIME_NONE;
    GST_BUFFER_DURATION(out) = (GstClockTime)(end - pts);
    GST_BUFFER_OFFSET(out) = offset;
    GST_BUFFER_OFFSET_END(out) = offset + k;
    if (k > 0 && self->need_discont) {
        GST_BUFFER_FLAG_SET(out, GST_BUFFER_FLAG_DISCONT);
        self->need_discont = FALSE;
    }
    asrc_device_out(self, k);
    self->servo->produced((uint32_t)k);
}

static GstFlowReturn asrc_transform(GstBaseTransform* trans, GstBuffer* in, GstBuffer* out) {
    GstMrAsrc* self = GST_MRASRC(trans);
    const gsize bpf = (gsize)self->bpf;
    const gsize frames = gst_buffer_get_size(in) / bpf;
    if (out == in) {   // passed: what it held is the history an engage primes with
        asrc_keep_history(self, in, self->cmd.relock);
        self->need_discont = FALSE;   // an output: its epoch's DISCONT is the input's own
        self->servo->produced((uint32_t)frames);
        asrc_report(self, FALSE);
        return GST_FLOW_OK;
    }
    const gsize skip = MIN((gsize)self->cmd.skip, frames), fed = frames - skip;
    const gsize k = gst_buffer_get_size(out) / bpf;   // asrc_prepare_output_buffer's count
    if (fed > 0) {
        GstMapInfo im, om = GST_MAP_INFO_INIT;
        if (!gst_buffer_map(in, &im, GST_MAP_READ)) return GST_FLOW_ERROR;
        if (k > 0 && !gst_buffer_map(out, &om, GST_MAP_WRITE)) {
            gst_buffer_unmap(in, &im);
            return GST_FLOW_ERROR;
        }
        /* The overlap leaves unresampled, from the head (part 4.5). */
        gpointer ip = im.data + skip * bpf;
        if (self->total == k) {
            gpointer op = om.data;
            gst_audio_resampler_resample(self->resampler, &ip, fed, &op, k);
        } else {   // an engage's first outputs repeat what passed: dropped
            std::vector<guint8> all(MAX(self->total, (gsize)1) * bpf);
            gpointer op = all.data();
            gst_audio_resampler_resample(self->resampler, &ip, fed, &op, self->total);
            const gsize d = self->total - k;
            if (k > 0) std::memcpy(om.data, all.data() + d * bpf, k * bpf);
            self->discard -= MIN(self->discard, d);
        }
        if (k > 0) gst_buffer_unmap(out, &om);
        gst_buffer_unmap(in, &im);
    }
    asrc_label(self, out, k);
    asrc_report(self, FALSE);
    return GST_FLOW_OK;
}

/* A buffer that made no output (the filter filling, an overlap dropped whole) is not pushed,
 * and is no discontinuity: GST_BASE_TRANSFORM_FLOW_DROPPED would flag the next buffer DISCONT. */
static GstFlowReturn asrc_generate_output(GstBaseTransform* trans, GstBuffer** out) {
    const GstFlowReturn ret =
        GST_BASE_TRANSFORM_CLASS(gst_mrasrc_parent_class)->generate_output(trans, out);
    if (ret == GST_FLOW_OK && *out && gst_buffer_get_size(*out) == 0) {
        gst_buffer_unref(*out);
        *out = NULL;
    }
    return ret;
}

/* At EOS the filter's lookahead of zeros brings the last input out, on the same counter. */
static void asrc_drain(GstMrAsrc* self) {
    if (!self->servo || !self->started || self->servo->passing()) return;
    const gsize delay = gst_audio_resampler_get_max_latency(self->resampler);
    const gsize k = gst_audio_resampler_get_out_frames(self->resampler, delay);
    if (k == 0) return;
    GstBuffer* out = gst_buffer_new_allocate(NULL, k * self->bpf, NULL);
    GstMapInfo om;
    if (!out || !gst_buffer_map(out, &om, GST_MAP_WRITE)) {
        if (out) gst_buffer_unref(out);
        return;
    }
    gpointer op = om.data;
    gst_audio_resampler_resample(self->resampler, NULL, delay, &op, k);
    gst_buffer_unmap(out, &om);
    asrc_label(self, out, k);
    const GstFlowReturn ret = gst_pad_push(GST_BASE_TRANSFORM_SRC_PAD(self), out);
    if (ret != GST_FLOW_OK)
        GST_DEBUG_OBJECT(self, "the drained tail was refused: %s", gst_flow_get_name(ret));
}

static gboolean asrc_sink_event(GstBaseTransform* trans, GstEvent* event) {
    GstMrAsrc* self = GST_MRASRC(trans);
    switch (GST_EVENT_TYPE(event)) {
        case GST_EVENT_FLUSH_STOP:
            /* Nothing before the flush joins what follows: a fresh lock and filter; its offsets start again from 0,
             * so the map of what was pushed goes too (review 5's minor 1). */
            if (self->dev) {
                std::lock_guard<std::mutex> g(self->dev->mu);
                self->dev->contents.clear();
            }
            if (self->servo && !asrc_build_run(self))
                GST_ELEMENT_ERROR(self, CORE, FAILED, ("Cannot make the resampler"), (NULL));
            break;
        case GST_EVENT_GAP:
            /* Decode and device modes: the content breaks; the tail leaves before the GAP. */
            if (self->servo && self->started && self->servo->end_epoch()) asrc_drain_tail(self);
            if (self->dev) self->dev->epoch_break.store(true);
            break;
        case GST_EVENT_EOS:
            /* The last stats first: the drained tail moves the counter without input, which
             * would read as a phase error. */
            if (self->servo && self->started) asrc_report(self, TRUE);
            asrc_drain(self);
            break;
        default:
            break;
    }
    return GST_BASE_TRANSFORM_CLASS(gst_mrasrc_parent_class)->sink_event(trans, event);
}

/* Upstream's latency plus the filter's lookahead, as audioresample reports it; in decode mode
 * too while passing, since it may engage. */
static gboolean asrc_query(GstBaseTransform* trans, GstPadDirection direction, GstQuery* query) {
    GstMrAsrc* self = GST_MRASRC(trans);
    const gboolean res =
        GST_BASE_TRANSFORM_CLASS(gst_mrasrc_parent_class)->query(trans, direction, query);
    if (res && direction == GST_PAD_SRC && GST_QUERY_TYPE(query) == GST_QUERY_LATENCY) {
        gboolean live;
        GstClockTime min, max;
        gst_query_parse_latency(query, &live, &min, &max);
        const GstClockTime d = self->delay_ns.load();
        gst_query_set_latency(query, live, min + d, GST_CLOCK_TIME_IS_VALID(max) ? max + d : max);
    }
    return res;
}

/* Every start counts from 0. */
static gboolean asrc_start(GstBaseTransform* trans) {
    GstMrAsrc* self = GST_MRASRC(trans);
    self->buffers = self->updates = 0;
    self->pts_warned = FALSE;
    g_mutex_lock(&self->snap_lock);
    if (self->snapshot) gst_structure_free(self->snapshot);
    self->snapshot = NULL;
    g_mutex_unlock(&self->snap_lock);
    self->common.reset();
    return TRUE;
}

static gboolean asrc_stop(GstBaseTransform* trans) {
    GstMrAsrc* self = GST_MRASRC(trans);
    asrc_free_run(self);
    gst_audio_info_init(&self->in_info);
    gst_audio_info_init(&self->out_info);
    self->bpf = 0;
    self->delay_ns.store(0);
    return TRUE;
}

static GstStateChangeReturn asrc_change_state(GstElement* element, GstStateChange transition) {
    GstMrAsrc* self = GST_MRASRC(element);
    if (transition == GST_STATE_CHANGE_READY_TO_PAUSED && !asrc_install_device(self))
        return GST_STATE_CHANGE_FAILURE;
    if (transition == GST_STATE_CHANGE_PLAYING_TO_PAUSED) asrc_timer_stop(self);
    const GstStateChangeReturn ret =
        GST_ELEMENT_CLASS(gst_mrasrc_parent_class)->change_state(element, transition);
    if (transition == GST_STATE_CHANGE_PAUSED_TO_PLAYING && ret != GST_STATE_CHANGE_FAILURE) asrc_timer_start(self);
    if (transition == GST_STATE_CHANGE_PAUSED_TO_READY ||
        (transition == GST_STATE_CHANGE_READY_TO_PAUSED && ret == GST_STATE_CHANGE_FAILURE))
        asrc_remove_device(self);
    if (transition == GST_STATE_CHANGE_READY_TO_NULL) {
        delete self->dev;
        self->dev = NULL;
    }
    return ret;
}

/* --- GObject -------------------------------------------------------------------------- */

static void asrc_set_property(GObject* object, guint prop_id, const GValue* value,
                              GParamSpec* pspec) {
    GstMrAsrc* self = GST_MRASRC(object);
    switch (prop_id) {
        case PROP_OUT_RATE:
            GST_OBJECT_LOCK(self);
            self->out_rate = g_value_get_int(value);
            GST_OBJECT_UNLOCK(self);
            break;
        case PROP_QUALITY:
            GST_OBJECT_LOCK(self);
            self->quality = g_value_get_int(value);
            GST_OBJECT_UNLOCK(self);
            break;
        case PROP_CYCLE_INPUT:
            GST_OBJECT_LOCK(self);
            self->cycle_input = g_value_get_boolean(value);
            GST_OBJECT_UNLOCK(self);
            break;
        case PROP_BYPASS_BELOW_PPM:
            GST_OBJECT_LOCK(self);
            self->bypass_below_ppm = g_value_get_double(value);
            GST_OBJECT_UNLOCK(self);
            break;
        case PROP_DEVICE_SINK:
            GST_OBJECT_LOCK(self);
            g_free(self->device_sink);
            self->device_sink = g_value_dup_string(value);
            GST_OBJECT_UNLOCK(self);
            break;
        case PROP_GROUP_TARGET_NS:
            self->group_target_ns.store(g_value_get_int64(value));
            if (self->dev) {
                self->dev->group_target.store(g_value_get_int64(value));
                self->dev->group_seq.fetch_add(1);   // a refresh, even of the same value
            }
            break;
        case PROP_MARGIN_MS:
            GST_OBJECT_LOCK(self);
            self->margin_ms = g_value_get_uint(value);
            GST_OBJECT_UNLOCK(self);
            break;
        case PROP_UPSTREAM_QUEUE:
            GST_OBJECT_LOCK(self);
            g_free(self->upstream_queue);
            self->upstream_queue = g_value_dup_string(value);
            GST_OBJECT_UNLOCK(self);
            break;
        default:
            G_OBJECT_WARN_INVALID_PROPERTY_ID(object, prop_id, pspec);
            break;
    }
}

static void asrc_get_property(GObject* object, guint prop_id, GValue* value, GParamSpec* pspec) {
    GstMrAsrc* self = GST_MRASRC(object);
    if (self->common.get(prop_id, value)) return;
    switch (prop_id) {
        case PROP_OUT_RATE:
            GST_OBJECT_LOCK(self);
            g_value_set_int(value, self->out_rate);
            GST_OBJECT_UNLOCK(self);
            break;
        case PROP_QUALITY:
            GST_OBJECT_LOCK(self);
            g_value_set_int(value, self->quality);
            GST_OBJECT_UNLOCK(self);
            break;
        case PROP_CYCLE_INPUT:
            GST_OBJECT_LOCK(self);
            g_value_set_boolean(value, self->cycle_input);
            GST_OBJECT_UNLOCK(self);
            break;
        case PROP_BYPASS_BELOW_PPM:
            GST_OBJECT_LOCK(self);
            g_value_set_double(value, self->bypass_below_ppm);
            GST_OBJECT_UNLOCK(self);
            break;
        case PROP_DEVICE_SINK:
            GST_OBJECT_LOCK(self);
            g_value_set_string(value, self->device_sink ? self->device_sink : "");
            GST_OBJECT_UNLOCK(self);
            break;
        case PROP_GROUP_TARGET_NS:
            g_value_set_int64(value, self->group_target_ns.load());
            break;
        case PROP_MARGIN_MS:
            GST_OBJECT_LOCK(self);
            g_value_set_uint(value, self->margin_ms);
            GST_OBJECT_UNLOCK(self);
            break;
        case PROP_UPSTREAM_QUEUE:
            GST_OBJECT_LOCK(self);
            g_value_set_string(value, self->upstream_queue ? self->upstream_queue : "");
            GST_OBJECT_UNLOCK(self);
            break;
        case PROP_STATS: {
            g_mutex_lock(&self->snap_lock);
            GstStructure* s = self->snapshot ? gst_structure_copy(self->snapshot) : NULL;
            g_mutex_unlock(&self->snap_lock);
            g_value_take_boxed(value, s ? s : asrc_stats_structure(AsrcServo::Stats(), NULL, false));
            break;
        }
        default:
            G_OBJECT_WARN_INVALID_PROPERTY_ID(object, prop_id, pspec);
            break;
    }
}

static void asrc_finalize(GObject* object) {
    GstMrAsrc* self = GST_MRASRC(object);
    asrc_free_run(self);
    asrc_remove_device(self);
    delete self->dev;
    if (self->snapshot) gst_structure_free(self->snapshot);
    g_mutex_clear(&self->snap_lock);
    g_free(self->device_sink);
    g_free(self->upstream_queue);
    delete self->history;
    G_OBJECT_CLASS(gst_mrasrc_parent_class)->finalize(object);
}

static void gst_mrasrc_init(GstMrAsrc* self) {
    new (&self->common) MrtsHouseCommon();
    new (&self->delay_ns) std::atomic<guint64>(0);
    self->out_rate = 0;
    self->quality = DEFAULT_QUALITY;
    self->cycle_input = FALSE;
    self->bypass_below_ppm = 0.0;
    self->device_sink = NULL;
    self->margin_ms = 0;
    self->upstream_queue = NULL;
    self->upq = NULL;
    self->dev = NULL;
    self->sink = NULL;
    self->probe_id = 0;
    self->timer = NULL;
    self->timer_clock = NULL;
    self->timer_id = NULL;
    new (&self->timer_stop) std::atomic<bool>(false);
    new (&self->own_flush) std::atomic<bool>(false);
    new (&self->group_target_ns) std::atomic<gint64>(mrts::DrainServo::GROUP_ALONE_NS);
    self->parent_chain = GST_PAD_CHAINFUNC(GST_BASE_TRANSFORM_SINK_PAD(self));
    gst_pad_set_chain_function(GST_BASE_TRANSFORM_SINK_PAD(self), GST_DEBUG_FUNCPTR(asrc_chain));
    self->device_only = FALSE;
    gst_audio_info_init(&self->in_info);
    gst_audio_info_init(&self->out_info);
    self->bpf = 0;
    self->servo = NULL;
    self->resampler = NULL;
    self->cur_in_rate = 0;
    self->cmd = AsrcServo::Command{0, 0, false, 0};
    self->total = self->discard = 0;
    self->started = FALSE;
    self->need_discont = TRUE;
    self->have_pts = FALSE;
    self->last_pts = 0;
    self->last_frames = 0;
    self->pts_warned = FALSE;
    self->have_stats_at = FALSE;
    self->stats_at = 0;
    self->buffers = self->updates = 0;
    self->history = new std::vector<guint8>();
    g_mutex_init(&self->snap_lock);
    self->snapshot = NULL;
}

static void gst_mrasrc_class_init(GstMrAsrcClass* klass) {
    GObjectClass* gobject_class = G_OBJECT_CLASS(klass);
    GstElementClass* element_class = GST_ELEMENT_CLASS(klass);
    GstBaseTransformClass* trans_class = GST_BASE_TRANSFORM_CLASS(klass);

    gobject_class->set_property = asrc_set_property;
    gobject_class->get_property = asrc_get_property;
    gobject_class->finalize = asrc_finalize;

    const GParamFlags at_start =
        (GParamFlags)(G_PARAM_READWRITE | G_PARAM_STATIC_STRINGS | GST_PARAM_MUTABLE_READY);
    g_object_class_install_property(
        gobject_class, PROP_OUT_RATE,
        g_param_spec_int("out-rate", "Output rate",
                         "The house rate the output counts at, in Hz. 0: the input's rate, or "
                         "the rate downstream asks for. Applies at the next start or caps change.",
                         0, RATE_MAX, 0, at_start));
    g_object_class_install_property(
        gobject_class, PROP_QUALITY,
        g_param_spec_int("quality", "Quality",
                         "GstAudioResampler Kaiser quality, 0 (8 taps) to 10 (256 taps). "
                         "Applies at the next start or caps change.",
                         GST_AUDIO_RESAMPLER_QUALITY_MIN, GST_AUDIO_RESAMPLER_QUALITY_MAX,
                         DEFAULT_QUALITY, at_start));
    g_object_class_install_property(
        gobject_class, PROP_CYCLE_INPUT,
        g_param_spec_boolean("cycle-input", "Cycle input",
                             "The input is one buffer per graph cycle stamped with the cycle's "
                             "time (pipewiresrc): whole cycles missing at a steady size, or a rise "
                             "of the stamps past the lock's step (a driver restarted after a loss), "
                             "are a gap of their length, a cycle-size change moves the stamps only; "
                             "neither relocks. Capture mode only. Applies at the next start or caps "
                             "change.",
                             FALSE, at_start));
    g_object_class_install_property(
        gobject_class, PROP_STATS,
        g_param_spec_boxed("stats", "Stats",
                           "The last mrasrc-stats post (state, ratio-ppb, phase-err-ns, relocks, "
                           "in-frames, out-frames, discont-in, dropped-frames, gaps, lost-frames, "
                           "mode, source-ppb, device-ppb, rate-known, device-relocks, device-stalls, "
                           "render-lateness-ns, margin-refills, margin-silence-ns, margin-guard-ns; B-179's drain-ppm, "
                           "drain-excess-ns, drain-margin-ns, drain-learned-ns, fill-trough-ns, drained-ns, "
                           "drain-raises, underruns, drain-outages, drain-target-lateness-ns, group-target-ns, "
                           "drain-state, drain-capped, drain-member) with the run's format, channels, in-rate, out-rate, "
                           "delay-frames, buffers, resampler-updates and device-reads.",
                           GST_TYPE_STRUCTURE,
                           (GParamFlags)(G_PARAM_READABLE | G_PARAM_STATIC_STRINGS)));
    g_object_class_install_property(
        gobject_class, PROP_BYPASS_BELOW_PPM,
        g_param_spec_double("bypass-below-ppm", "Bypass below (ppm)",
                            "Decode mode when above 0: buffers pass unchanged while the source's "
                            "clock measures within this many ppm of house time and its phase "
                            "within 1 ms, resampled to house rate from the buffer that crosses "
                            "either until a DISCONT, a GAP or a step back of the PTS, or (at equal "
                            "rates, no device-sink, engaged 2 ppm or more off or before its rate was "
                            "measured) until it measures on house rate again for 60 s; "
                            "a PTS hole is lost time. 0: capture mode, or with device-sink the device term "
                            "alone. Applies at the next start or caps change.",
                            0.0, BYPASS_MAX_PPM, 0.0, at_start));
    g_object_class_install_property(
        gobject_class, PROP_DEVICE_SINK,
        g_param_spec_string("device-sink", "Device sink",
                            "The name of the GstAudioBaseSink downstream whose clock the output "
                            "follows, read every 100 ms (the sink runs sync=false); the ratio "
                            "carries that device term, a stopped device is flushed and skipped. "
                            "\"\": none. Found at READY to PAUSED.",
                            "", at_start));
    g_object_class_install_property(
        gobject_class, PROP_GROUP_TARGET_NS,
        g_param_spec_int64("group-target-ns", "Group target (ns)",
                           "The render lateness its A/V group drains to (the engine's, B-179), set every 2 s; a member "
                           "below it plays up to 0.5 % slower to reach it, at most 1 s above its own target; below 0 for "
                           "early outputs. The minimum (-1 h, the default): alone; not set again for 10 s: alone. "
                           "Device modes only.",
                           mrts::DrainServo::GROUP_ALONE_NS, G_MAXINT64, mrts::DrainServo::GROUP_ALONE_NS,
                           (GParamFlags)(G_PARAM_READWRITE | G_PARAM_STATIC_STRINGS | GST_PARAM_MUTABLE_PLAYING)));
    g_object_class_install_property(
        gobject_class, PROP_MARGIN_MS,
        g_param_spec_uint("margin-ms", "Sink margin (ms)",
                          "With device-sink: a write the device can no longer play (the ring ran dry: a "
                          "hole), or the first after a start or flush, gets silence first so it lands this "
                          "far ahead of the device; late audio then plays late, never cut. 0: none. "
                          "Applies at READY to PAUSED.",
                          0, MARGIN_MAX_MS, 0, at_start));
    g_object_class_install_property(
        gobject_class, PROP_UPSTREAM_QUEUE,
        g_param_spec_string("upstream-queue", "Upstream queue",
                            "With device-sink: the name of a queue upstream (found by name in the pipeline) whose level "
                            "counts as waiting for the device-stall rule and as held for the drain (one before a "
                            "decoder: its backlog after a late start or a device stall). \"\": none. Found at READY to "
                            "PAUSED.",
                            "", at_start));
    /* After our own: the common ids are clear of these (MrtsHouseCommon::PROP_BASE). */
    MrtsHouseCommon::install(gobject_class);

    gst_element_class_add_static_pad_template(element_class, &asrc_sink_tmpl);
    gst_element_class_add_static_pad_template(element_class, &asrc_src_tmpl);
    gst_element_class_set_static_metadata(
        element_class, "Media Router ASRC", "Filter/Converter/Audio",
        "Resamples audio to the house rate as a sample counter: a capture to its capture time, "
        "a decode to its content time once its source's clock is measured off house time, an "
        "output to its device's clock (mrts::AsrcServo driving GstAudioResampler)",
        "media-router");
    element_class->change_state = GST_DEBUG_FUNCPTR(asrc_change_state);

    trans_class->transform_caps = GST_DEBUG_FUNCPTR(asrc_transform_caps);
    trans_class->fixate_caps = GST_DEBUG_FUNCPTR(asrc_fixate_caps);
    trans_class->get_unit_size = GST_DEBUG_FUNCPTR(asrc_get_unit_size);
    trans_class->set_caps = GST_DEBUG_FUNCPTR(asrc_set_caps);
    trans_class->transform_size = GST_DEBUG_FUNCPTR(asrc_transform_size);
    trans_class->prepare_output_buffer = GST_DEBUG_FUNCPTR(asrc_prepare_output_buffer);
    trans_class->transform = GST_DEBUG_FUNCPTR(asrc_transform);
    trans_class->generate_output = GST_DEBUG_FUNCPTR(asrc_generate_output);
    trans_class->sink_event = GST_DEBUG_FUNCPTR(asrc_sink_event);
    trans_class->query = GST_DEBUG_FUNCPTR(asrc_query);
    trans_class->start = GST_DEBUG_FUNCPTR(asrc_start);
    trans_class->stop = GST_DEBUG_FUNCPTR(asrc_stop);
    /* Never the base class's pass-through, even at equal rates: decode mode passes buffers
     * itself, the other modes correct a clock there too. */
    trans_class->passthrough_on_same_caps = FALSE;
}
