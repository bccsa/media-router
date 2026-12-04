# Release notes

Operator-facing notes per release, newest first. What changed on the box,
what to expect, what to do. Engineering detail is in `docs/adr/`.

A `## v2.0.0.N` section that is in the tagged commit becomes the notes of the GitHub
pre-release created when tag v2.0.0.N is pushed (`.github/workflows/release-on-tag.yml`);
without one, GitHub's generated notes are used. Write the section before tagging: a later
edit does not update a release that exists. Keep those sections free of internal detail:
no box, site or host names, no addresses, no internal tracker ids.

## v2.0.0.105 — 2026-12-04

One RAUC bundle per machine (Raspberry Pi 4, Raspberry Pi 5, Intel x86, generic x86), plus the matching install images. These notes compare it with v2.0.0.104. To roll back, install v2.0.0.104 from the Device Manager.

### Features
- **Routing editor: pages and cross-reference tags (#873, for #871).**
  - A tab strip at the bottom of the routing editor. Pages can be added, renamed, reordered and deleted. A delete asks which page gets the modules.
  - "Move to `<page>`" and "Move to new page" in the module and selection menus. A move that would split a PipeWire (302M PCM) wire across pages is blocked, with a reason.
  - A wire between modules on different pages is drawn as a tag pair: an output tag at the source port and an input tag at the sink port. A tag shows a number, or a name if someone gives it one.
  - Tap a tag to jump to its other end, unlink it, or link to another page. The Delete key never removes tags.
  - New and cloned modules land on the current page. The Modules finder searches all pages.
  - The layout is stored in the profile under a new `editor` key. It is saved, exported, copied and versioned with the profile, and sent to engines, which store it and ignore it. Engines from v2.0.0.95 to v2.0.0.104 are safe with a v105 manager.
  - Hardening:
    - Only a rollback replaces the whole layout; browsers and engines make single edits.
    - An import keeps the layout's valid entries for the imported graph. A layout still over 256 KB gets the default single page, and the import shows a note; the graph is always imported.
    - Unusual module or port ids cannot make the layout loop.
  - Known behaviour: a rollback to a profile version saved before pages existed resets the layout to one page.
- **Follow Video (#874).**
  - A new per-output setting on the Audio Output (302M) and the Audio Decoder. It is on by default, so nothing changes until someone turns it off.
  - On: the output stays in its A/V group and keeps lip sync with the Video Player, as in v104. It may be held up to 1 s above its own latency target.
  - Off: the output leaves its group and runs at its own target. The Latency target row ends "its own target (Follow Video off)". No restart is needed.
  - The regroup is immediate, but an output that was held 1 s high plays down to its own target at 0.5 %, which takes about 4-5 minutes.
  - With two video links of one sender timeline, turning Follow Video off on one link's audio output stops the per-link split, so that link's Video Player may run up to 1 s later. A translation station with one ingest is not affected.
- **Video Player display status (#865, closes #866).**
  - The Display section shows three new rows: Screen mode, Video (coded size) and Scaling (for example "scaled to fit 1024x576, black bars top and bottom").
  - If the screen sends no EDID, the Screen mode row says so and says to check the cable. This is the usual sign of a damaged HDMI cable: a 4:3 fallback mode, and no HDMI audio.
  - The rows also appear when Display is unset. The EDID note shows only for a connected HDMI or DP screen, not for a DSI panel. A modeline in weston.ini is read correctly. The video size is cleared when the player stops.
- **ClarioCast and its listener app.**
  - New ClarioCast settings: a venue id (derived per box), the sync range, a starting sync delay per venue and per channel, and a volume boost limit. They reach the listener apps through config.json and apply live, with no stream restarted. Their defaults keep v104's listener behaviour.
  - Listener web app: playback continues when the phone's screen turns off; a privacy policy page at /privacy, never stored on the device; the slider knob no longer shows through the player's overlays; layout and focus fixes for phones on their side.
  - One pipeline per stream is kept: a dead, dark or non-Opus input does not stop the other streams.
  - The web app is dated by the commit it was built from, so phones never take an older build over a newer one.

### Fixes
- **Burn-in subtitles no longer hold video back by seconds.** A cue is sent once, then kept alive on the teletext stream's own time.
- **A source splice no longer adds latency to the outputs.** When a source looped or spliced, every muxer fed by a transcoder rose by about 190 ms for 3-4.5 minutes, and every such RIST output's latency budget ratcheted up. A short content gap is no longer treated as a stall, and a muxer waits on a missing language route only for its own gap.
- **Copied profiles show their modules as running after a profile switch** (manager). Before, the modules of a just-activated copied profile could stay shown as stopped.
- **Pi 4 Video Player: no green band.** waylandsink sends no interlace flags on progressive video and never wraps a padded buffer as wl_shm. This also stops the lateness from slowly growing.
- **The Video Player stays visible after a weston restart.** The kiosk background always stays below every app.
- **x86 boxes with a second disk boot from the right disk.**
  - GRUB, the initramfs and the mounts use only the disk GRUB booted from, even when another disk carries the same partition labels or is a dd clone.
  - The update bundle carries an install check that refuses an update whose target slot is on a different disk; this applies when updating from v98-v104 too.
  - Limit: a v98-v104 box with a second labelled disk cannot take v105 until that disk is removed or wiped.
- **Installer and partition resize:** an ISO install grows root_b and recreates the data partition; the resize script gets the partition number from lsblk.
- **Mixer inputs behind an Audio Transcoder or Audio Processing no longer resample twice (#876, #878, #879).**
  - Before, such a mixer input could stay at "Clock correction ... (source)" for good and resample audio already on house rate; on a loaded Pi 4 that costs about 1 % of a core per input.
  - The 302M leaf of the Audio Transcoder, and Audio Processing with one programme source and no key, now stamp by sample count.
  - As a backstop, an engaged decode ASRC returns to bypass once its source is back on house rate for 60 s ("source clock back on house rate: passing unchanged").
  - Known limit (#877): a source 100-200 ppm off can still leave a mixer input engaged at under 1 ppm.
- **MJPG capture on boxes that encode in software: full colour description (#868, part of #867).**
  - A Pi 4 Video Player refused H.264 streams from MJPG capture boxes that encode with x264 (a Pi 5, or an x86 box on x264): no picture, "Internal data stream error". Such a box now converts the picture to TV-range BT.709 (BT.601 at SD), 4:2:0 8-bit (I420), before encoding, and labels the stream fully.
  - The same rule covers the x265 and AV1 software encoders, which are not on the v105 images, so it is not tested there.
  - Cost: a software colour conversion on every frame, about +0.45 core at 1080p25 on a Pi 5 (measured on a development build, not on the v105 image).
  - Pi 4 capture boxes (hardware encoder) and the Intel VA encoder are unchanged from v104: no conversion and no extra CPU.
- **Raw 4:2:2 captures on boxes that encode in software play on a Pi 4 (#883).** A Video Encoder on x264 capturing a raw YUYV, NV16 or UYVY mode made High 4:4:4 streams, which a Pi 4 Video Player cannot play. Such captures are now converted to I420 before encoding. 4:2:0 captures, MJPG captures and the Pi 4 and VA encoders are unchanged.
- **Hardware decoder caps refusal is named (#869, part of #867).** When the Pi 4 hardware decoder refuses the stream format, the Video Player card says so ("Hardware decoder ... refused the stream format (not-negotiated)") instead of "Internal data stream error". The player still retries, and the picture comes back once the source is fixed.
- **A stop during a module's start no longer orphans it (#822, closes #821).** A Restart, Stop or Disable that landed while a module was still starting could leave a hidden copy running, holding its port. Start, stop and destroy now run one at a time per module.
- **Serial getty skipped on serial ports with no UART behind them.** A ttyS port that reports no UART (for example on a virtual machine) no longer restarts a getty every 10 s. Real serial consoles on the Pi 4, Pi 5 and x86 are unchanged.

### Deploy notes
- The update is the usual RAUC A/B update.
- The fix for modules shown as stopped after a profile switch is in the manager: it takes effect where the managing manager runs v105. An engine reconnect clears the display on an older manager.
- Follow Video is on by default. Turn it off only on outputs where headphone latency matters more than lip sync, such as a translation station's headphones.
- ClarioCast listeners (web app):
  - A listener offline or paused for 5 minutes goes back to the channel list; reopen the channel and press Play. v104 retried forever.
  - The app does not run inside Facebook, Instagram, Messenger, LinkedIn, LINE, WeChat, Snapchat or TikTok in-app browsers, or in Android in-app web views; open the link or QR code in Safari or Chrome.
  - A phone that used the v104 app keeps it until all its tabs are closed.

### Known limitations
- After a reboot, SRT and RIST inputs can show "Source clock off by 100 ppm" for up to about an hour while the box's clock is corrected gradually. It is harmless and clears by itself.
- x86: resize-rootfs.service shows as failed after every boot. It changes nothing.
- x86: a box running from slot A does not fall back to slot B by itself if it hangs at boot; choose "Slot B" in the 5-second GRUB menu.
- MJPG captures on a Pi 4 box (such as an ATEM) keep v104's levels: blacks crushed and whites clipped. The Pi 4 encoder driver does not pass the full-range colour description on, so players read the stream as TV range. The Intel VA encoder is expected to behave the same (not measured).
- Known engine follow-ups: a Stop in the stop half of a consumer bounce can leave the module running (a second Stop clears it); a Restart that runs just after a start ends can be dropped.

### Tested
- Raspberry Pi 4: install and boot; the video encoder paths and ClarioCast per stream on real capture devices.
- x86 (legacy BIOS) under a v2.0.0.101 manager: install and two boots; 30-minute soak with seven ClarioCast streams; the listener app's browser path end to end; CPU unchanged from v104.
- Raspberry Pi 5 and generic x86 bundles: built and verified (signature, version, adaptive updates), not boot-tested.


## Unreleased — house-clock timing, Phase 5 (v2.0.0.104)

Draft: Phase 5 is being built. Lines are added as its parts land.

**Mixer inputs behind an Audio Transcoder no longer resample twice**

- **An Audio Mixer input** fed by an Audio Transcoder's PCM (302M) output of a
  network feed on its own clock showed "Clock correction 0.0 ppm (source)" for
  good: it resampled audio the transcoder had already put on house rate, costing
  CPU on a busy box.
- **The transcoder's PCM output** now timestamps by sample count, as its Opus
  and AAC outputs do, so the mixer input no longer sees the feed's clock and
  stays on "none (house rate)". So does Audio Processing's output when one
  source feeds its Program input and nothing keys it.
- **As a backstop**, an input that starts resampling audio that is on house rate
  returns to "none (house rate)" after about a minute of measuring it, and the
  log says "Input …: source clock back on house rate: passing unchanged". At that
  switch the audio may skip by up to about one sample.
- **Unchanged:** an input whose source is off its rate stays resampled. Rarely,
  after an engine restart, an input behind a transcoder can still start
  resampling at under 1 ppm and keep it.

**Follow Video: an audio output can leave its Video Player's lip sync**

- **New setting, Follow Video** (on by default), on the Audio Output (302M) and
  the Audio Decoder. Since v104 an output that plays the same source as a
  Video Player on the box is held in step with it, up to 1 s above its own
  latency. Switched off, the output keeps its own, lowest latency instead:
  for simultaneous interpretation and other listening where latency matters
  more than lip sync with the screen. No restart: the regroup is at once;
  the output plays down to its own target at 0.5 % (minutes).
- **The Timing section** of such an output shows "its own target (Follow
  Video off)" on its Latency target row.
- **Known:** where one sender reaches the box over two links (SRT and RIST,
  say) with a Video Player on each, Follow Video off takes the output's link
  out of the per-link split of that sender's group, so the Video Player on
  that link may run up to 1 s later. A station with one ingest is not
  affected.

**SRT Output, RIST Output and MPEG-TS IP Output put house time on the wire**

- **The PTS these outputs send are now TAI** (international atomic time), the
  same on every synchronised box, and each stream gets a new PCR from the box's
  clock. A receiver of another make plays the stream as before.
- **Each change of the egress delay is one flagged PCR discontinuity** with a
  new PMT version. The delay rises only when content reaches the output late,
  and comes down only at a pause in the stream; receivers re-sync once at each
  change. Nothing is dropped.
- **The Timing section** of each of these outputs shows the egress delay, its
  changes over the last 10 minutes, the largest PCR interval, the PCR packets
  inserted per second, the network time it declares ("TAI, epoch 3, chrony,
  ≤ 2 ms") and the PMT descriptor ("MRHT v1"). An amber **Untraceable** badge
  shows while the box's time is not traceable to TAI.
- **Warnings**: "Egress delay unstable: n changes in 10 min", "Egress delay
  held at max; receivers get late content" and, on a box with no house time,
  "Network time unknown: the egress carries no house time". Each clears by
  itself.

**Trust on the network inputs**

- **SRT Input, RIST Input and MPEG-TS over IP Input gain Timing Mode.**
  Restamp, the default and what every input did before, lands the stream on
  this box's timeline when it arrives. Trust keeps the sender's timeline
  instead, after checking that the sender declares house time, that both
  clocks are synchronised and that the link's transit stays within the
  link's latency plus **Trust Tolerance** (200 ms by default, shown in Trust
  only). Both settings change live, without a restart. A stream that stops
  qualifying falls back to Restamp at once. Once it has qualified again for
  10 s it returns to Trust by itself, at the next pause in the stream or 30 s
  later, and slides onto the sender's timeline at 0.5 % (Converging): no
  content is dropped on the way.
- **Choose Trust** when streams of one programme reach this box by different
  routes (video over one link, its audio over another, or a processed return
  muxed back with its own video): their timing then lines up exactly.
  **Keep Restamp** for a remote feed combined live with local content, or
  when the two boxes' clocks are not synchronised.
- **In Trust, Ingest Offset and Per-PID Trim are greyed** and cannot be
  edited, with the reason under each heading; their values are kept and
  apply again when you switch back to Restamp.
  Smoothing Cooldown still applies whenever the input is restamping.
- **The input's new Trust section** shows the mode in effect (Deciding,
  Qualifying, Trust, Converging with the time left, Restamp — fallback,
  Returning), why a stream does not qualify, the transit against its bound
  with where the link's latency comes from (SRT negotiated, RIST buffer,
  RTP jitter buffer, UDP 0 ms), and what the sender declares. A badge reads
  Trust, Converging, Deciding or Qualifying, or Fallback; none in Restamp.
- **Warnings:** "Trust fallback: …; restamping" while a Trust input falls
  back; "Trust selected but stream does not qualify: …" after a minute
  without qualifying; and "Trust bound above the aligners' 4 s ceiling" when
  the link's latency plus tolerance passes 4 s, where every mixer, muxer or
  aligner fed by the input loses its alignment to the origin and plays it
  re-anchored, as late content does. Keep a Trust link's latency below
  about 3.8 s.

**Outputs fed by Trust inputs of one programme play in step**

- **A Video Player and an audio output fed by two Trust inputs of one
  programme** (its video over SRT, its audio over RIST, from one sender) now
  drain together and play the same content at the same moment, as outputs
  fed by one input already did. Two unrelated Trust programmes stay two
  groups. An input in Restamp, or falling back, plays on its own and rejoins
  its group at the next refresh (2 s) after it is back on Trust.
- **SRT Output, RIST Output and MPEG-TS IP Output name the programme's
  timeline** in their stream; an output relaying a Trust input passes on its
  sender's. A relay is in step with the sender's other receivers only once
  its input's Converging has ended.
- **Keep the Trust links of one programme within 1 s of each other.** Past
  that, the outputs follow each other within 1 s only, and their Latency
  target row says so: "in sync with Video Player within 1 s only: the links
  differ by 1.4 s". Where a link carries a whole programme of its own (its
  video and its audio), that link keeps its own lip sync first: each link
  plays in sync on its own, and the row says "each link on its own: the
  links differ by 1.3 s".
- **A Video Player starts at its group's latency**: at a start, and when its
  display shows it again, it holds its picture once to the group's target
  (up to 1 s), so its audio and video are in sync from the first seconds
  rather than after a minute and a half. A player whose display shows
  nothing (an output switched off, or a second player covered by another on
  the same display) says "Display not presenting (output off?)".
- **Send the components of one programme from the same sources on every
  link, or in one link**, for them to stay in step at the receiver: a muxed
  programme on one link and an audio-only output of part of it on another
  name two timelines, and the receiving box keeps them apart.

**v2.0.0.104 hotfix: burned-in subtitles no longer delay the video (MR-062)**

- **Teletext Subtitles sends each cue once**, and once a second a small
  keepalive that carries no text, so its output stays live between cues and
  goes absent when the teletext stops. It no longer repeats a held cue every
  2 s.
- **A Video Transcoder burning in these subtitles** no longer takes those
  repeats for late subtitles: its output stays at its normal delay instead of
  swinging by up to 4 s, and the muxers and SRT/RIST outputs behind it stop
  warning "Egress delay unstable".
- **A receiver that starts while a cue is up** shows the next cue, not the one
  already on screen. Update every box of a subtitle route together.

## v2.0.0.103 — house-clock timing, Phase 4

Phase 4 of the house-clock timing work: every output now plays what it
receives as soon as it arrives, and the playout offset, its automatic raises
and the backlog shedder are gone. It ships on its own, after v2.0.0.102
(Phase 3). One RAUC bundle carries the image and the app: Video Player needs
this image's waylandsink (below), so do not hot-deploy this app onto an
older image. **Rollback** is v2.0.0.102, installed from the Device Manager;
there is no in-app switch, and the stored values of the removed settings
(below) apply again after a rollback.

**Outputs now play as soon as content arrives**

- **Video Player, Audio Decoder and Audio Output (302M) no longer wait for a
  playout offset.** Most outputs are earlier than before: by the engine's
  60 ms default, by any Playout Offset set on an input or a TS Splitter, and
  by any automatic raise the engine had added. Every output's Timing section
  shows its lateness in ms, and that number is now when the picture is shown
  or the sound heard.
- **Nothing is dropped for being late.** After a network or processing stall
  an output plays what was held up late, then catches up by itself (below).
  Only a queue that reaches its capacity loses content, and it says so.
- **Interpreter or commentator microphones** (talent loops): if a
  microphone input's Ingest Offset was set from a monitor output's lateness,
  read that output's lateness again after installing and set the offset
  again at a pause in their speech: the monitor is now earlier.

**Subtitles on a Video Player play on arrival**

- **The picture never waits for its subtitles.** A subtitle that reaches a
  Video Player after its picture shows from when it arrives: its start is
  late, never lost (the playout offset used to hide small delays). Burn-in
  on Video Transcoder still waits for its subtitles, as in v2.0.0.102.

**When a display or a sound card stops**

- **A display that stops showing frames** (a monitor switched off or
  unplugged): Video Player shows "Display not presenting (output off?)", the
  frames the display could not show are skipped, and when it shows frames
  again the player is live, not late by the outage.
- **A sound card that stops taking sound** (HDMI audio suspended, a USB
  device removed): Audio Decoder and Audio Output (302M) show "Audio device
  stalled — nothing plays until it takes audio again" about a second after it stopped (counted in **Device stalls**). Audio
  Output (302M) skips what arrives meanwhile and plays live again within
  about a second of the card taking sound; Audio Decoder keeps what waited
  (up to about 5 s), plays it late and catches up by itself, as in
  v2.0.0.102.
- **"Plays nothing: every buffer reaches the sink … past its playout time"
  is gone** with the playout offset: no output is late at its sink any more.
  A stopped card shows "Audio device stalled" instead, and Audio Output
  (302M) still says "Plays nothing: its mixer delivers no audio" when its mix
  sends no sound for 5 s.

**Audio Output (302M) plays as soon as it can**

- **It plays what its sources send as it comes,** into the sound card's
  100 ms ring with 60 ms in hand there, as v2.0.0.102 keeps it, instead of
  waiting for a playout offset. A route's Playout Offset no longer moves it.
  It now starts with those 60 ms in hand too, where v2.0.0.102 started with
  120, so an Audio Decoder after a muxer is in lip sync with its Video Player
  from the first frame.
- **A start skips what its mix held back before it played.** When it mixes
  two or more sources and one is connected but sends nothing yet, the mix waits
  up to 2 s for it; the output now starts live after that wait instead of
  playing that much behind for good. The start's INFO line names it: "Caught up
  at the start: skipped 2.0 s of the mix, …".
- **No relaunch after a source's stale burst.** The one relaunch a source's
  return used to cause (v2.0.0.98's fix for a burst of stale packets) is gone:
  the output plays on. (MR-011)
- **A pause in its sources is a pause.** The card plays silence for it and
  what follows plays late by about the pause, with 60 ms in hand again, as in
  v2.0.0.102: nothing after it is lost.
- **After a stall in its sources it plays behind, then catches up to its
  latency target by itself** (up to 0.5 % faster); nothing is dropped. This
  is v2.0.0.102's catch-up done by the latency drain (below): its Timing row
  "Catch-up" gives way to **Latency target**, and it never plays faster than
  0.5 %.

**Audio Decoder plays as soon as it can**

- **It plays what its input sends as it comes,** into the card's 100 ms ring
  with 60 ms in hand, as Audio Output (302M) does, instead of waiting for a
  playout offset. A route's Playout Offset no longer moves it.
- **After a stall in its input it plays behind, then catches up to its
  latency target by itself** (up to 0.5 % faster). What the input sends late
  is kept (up to 5 s); nothing is dropped to catch up.
- **No relaunch after a source's stale burst.** The one relaunch a source's
  return used to cause (v2.0.0.98's fix for a burst of stale packets) is gone:
  the output plays on. (MR-011)
- **A gap in its input is a gap.** Packets lost on the way or missing from
  the stream: its sink plays silence for them and what follows plays late by
  about the gap, with 60 ms in hand again, as on Audio Output (302M).

**Video Player plays as soon as it can**

- **It shows each frame as it comes,** on the stream's own frame cadence,
  instead of waiting for a playout offset: its input's own delay plus the
  decoding. A route's Playout Offset no longer moves it.
- **Video Player shows every frame the source sends:** a frame is no longer
  replaced by the next when the display is a moment late.
- **A display slower than the stream drops frames evenly to keep up,**
  instead of falling behind: a 60 frames-a-second source on a 50 Hz display
  shows five frames in six.
- **After a stall in its input it plays behind, then catches up to its
  latency target by itself.** What the input sends late is kept (up to 5 s);
  on a display that runs at the video's own rate it skips at most one frame
  in 200 while it catches up, on a faster display none.
- **A pipeline that keeps failing is restarted less often:** after 1 s, then
  backing off to every 30 s, where it was every 5 s. Each restart opens the
  video decoder again, and in testing rapid reopening stopped a Pi 4's
  hardware H.264 decoder until a reboot.
- **Display "automatic" names a real screen.** With the compositor (Weston)
  stopped, the Display panel showed "Writeback-1", a virtual output nobody
  can see; it now names the screen the player would use, for example DSI-2.
  The player still waits for the compositor, as before, and plays as soon as
  it is back.

**Video Transcoder keeps every frame it decodes**

- **A rendition whose encoder cannot keep up no longer loses frames.** Its
  frames wait instead, and since all renditions share one decode, every
  rendition of that transcoder falls behind with it: its lateness grows by
  the wait. The input holds what arrives meanwhile, up to 5 s; only past that
  is content lost there, and the queue-full warning says so.
- **Buffer's help now reads** "Jitter and decode-ahead buffer. A slow encoder
  fills it before the input is held. Floored at 100 ms." The setting itself
  is unchanged.

**What the outputs show**

- **Render lateness is when the picture is shown or the sound is heard,** as
  the output measures it: Video Player from the frames its display presented,
  Audio Decoder and Audio Output (302M) from the position their sound card
  plays. **Device latency** is what the display or the card adds after the
  decode. The **Presentation delay** row is gone: no output waits for one.
- **Video Player's Timing section adds Rate match,** for example "50.00 fps →
  50.00 Hz measured, 0 drops/min": the stream's frame rate, the rate the
  display takes, and the frames dropped each minute to match it. **Late
  releases** counts frames a minute shown after their slot, and **Pace hold**
  how long a frame waits for its slot. On a Wayland display the row also
  shows the frames the display itself lost, for example "replaced 0/min
  (0 total), discarded 0/min (0 total)": **replaced** frames were dropped by
  Video Player's display before they reached the screen, **discarded** ones
  were sent but the compositor showed a newer frame in their place. Both
  should stay at 0; they are read every 10 s. A display driven directly
  (no Wayland) does not show them.
- **The audio outputs' Timing section adds Device relocks and Device
  stalls** under Device clock: how often the card's clock was taken afresh,
  and how often the card stopped taking sound.
- **Lateness trend, on every output that renders:** how fast its lateness
  grows over the last 3 minutes, for example "+12 ms/min — decode or device
  slower than real time", or "+40 ms/min — falling behind under load" when
  the output also ran short under load in that time. It reads "measuring" for
  3 minutes after a start, a restart, a display or audio device going off, or
  another source; a short hole in the stream, such as the join of a looped
  file, no longer starts it again, and the jump at the hole does not count as
  growth. It is a number to read, with no alarm and no setting.
- **New warnings, which only warn: nothing is dropped.** "Display not
  presenting (output off?)" while Video Player's display shows nothing (a
  monitor off or unplugged); "Audio device stalled — nothing plays until it
  takes audio again" while an audio output's card stops
  taking sound; and on any module whose queue fills, "Queue <input> full at
  <n> ms — content lost at capacity" or, for a queue that holds rather than
  drops, "<queue> holding <n> ms at capacity — nothing lost, the queues before
  it fill next",
  until 30 s after the queue drained.
- **A module whose pipeline stops answering shows a warning within about
  10 s:** "Pipeline not answering for <n> s (stalled or frozen)", where
  <n> counts from its last answer. Until now a frozen pipeline stayed "ok"
  with a blank Timing section, because the pipeline is what reports them.
  The warning goes by itself within a few seconds of the pipeline answering
  again; a start, a restart or a stop of the module never shows it.

**Outputs catch up by themselves**

- **An output that has fallen behind catches up by itself once the box can:**
  audio plays up to 0.5 % faster (under a tenth of a semitone), video
  skips at most one frame in 200 while it catches up on a display that runs
  at the video's own rate, until it is back at the smallest delay it has
  measured it can play cleanly. A video output and the audio outputs of the
  same programme on the box end at the same delay, after the start (below).
  Nothing to set.
- **While the box cannot keep up, the delay grows,** as before, but never past
  what the output's queues hold (about 6 s on Audio Output (302M) with one
  source, 10 to 11 s elsewhere); past that the input queue loses content and
  the queue-full warning says so. Once the box keeps up, the delay comes back
  down: 1 s of it in about 4 minutes, 2 s in about 7.
- **When everything feeding a muxer is held up for a moment** (up to 4 s: a
  busy box, a stalled source), the muxer passes what was held up late instead
  of skipping it, and does not hold its outputs back for minutes after: the
  outputs play about 2 s late after a 2 s stall, then catch up as above. One
  input that stops while the others carry on is still skipped, so it never
  stops the programme; a source stopped for longer than 4 s is skipped too.
  If the muxer itself stands still (the box frozen), what it held up is
  passed late however long the stop. A muxer with one input, or an audio
  mixer whose inputs all stop, now waits up to 4 s before it fills the gap
  with silence, where it waited a fraction of a second to 2 s.
- **After a source restarts, a muxer no longer keeps dropping its audio
  until it is restarted.** A source that sends its audio a third of a second
  or more at a time (a file or encoder sender's AAC) could make the muxer mark
  that audio missing between deliveries, about twice a second, and the Audio
  Decoder behind it drop out. The muxer now waits for the next delivery.
- **A muxer whose source loses its audio keeps sending the video.** When a
  source changed from video and audio to video only, or to another video
  codec, the muxer stopped sending anything (0 kbps) until it was restarted.
  It now carries the new stream within about a second, and audio that comes
  back later is muxed again, without a restart. On every module that lines
  up its inputs (Audio Mixer, N-1 mixer, Audio Processing, Audio Output 302M
  and the muxer), a missing input is shown on its row and in the warning, and
  "Waiting for" no longer names it, as the module does not wait for it.
- **It probes for the smallest delay that plays clean.** An audio dropout of
  up to a quarter of a second on a steady stream raises that output's margin,
  10 s after it; the margin comes back down over about 2 hours, so a source
  with a recurring short dip gives one dropout about every 2 hours, not one
  per dip.
- **An audio output no longer raises its buffer while it is catching up or
  while the box is overloaded,** so its latency no longer creeps up after a
  stall or a busy minute. The Buffer underruns row says why each one did not
  raise, for example "15, 1 raised the target, 12 while catching up, 2 under
  load".
- **A Video Player's latency no longer creeps up after late frames.** A frame
  shown late, while catching up, just after or on a steady stream, never
  raises its margin: the player stays at one frame of margin and catches the
  delay back up instead. Late frames are still counted in the Buffer
  underruns row with why, for example "12, 0 raised the target, 9 while
  catching up, 3 on a steady stream". On a looped test file expect about one
  late frame at each join of the loop.
- **The Timing section shows it:** **Latency target**, for example "95 ms
  (measured), now 2.41 s · draining at 0.50 % (about 8 min) · in sync with
  Video Player"; **Drained**, the delay taken off so far; **Buffer
  underruns**, for example "3, 3 raised the target"; the Rate match row adds
  the frames skipped to catch up ("… 15 drain drops/min"); and the Lateness
  trend reads "−300 ms/min — draining to its target" while it catches up, or
  "+40 ms/min — growing faster than it can drain (0.5 %)". Without a known
  display rate a Video Player shows "not measured (no display rate)" and does
  not catch up. The journal says "Draining 2.30 s of built-up latency at up to
  0.5 % (about 8 min)" and "Back at its latency target (95 ms): drained
  2.30 s".
- **A member of a programme waits for the slowest, at most 1 s:** an output
  of the programme that is ahead of the others plays up to 0.5 % slower until
  it is level with them, and goes at most 1 s above its own target for it.
  The Latency target says "in sync with Video Player" only while the two
  play within 45 ms of each other; otherwise it says how far apart and why,
  for example "4.50 s ahead of Video Player (held 1 s above its own
  target)", "rising to Video Player's latency at 0.20 %" or "2.10 s behind
  Audio Decoder". An audio output fed from two programmes' sources keeps
  its own delay ("in sync with neither (two programmes)"). Outputs on
  different boxes, and outputs whose path crosses PipeWire, are not
  matched. (#862)
- **Lip sync between a Video Player and an audio output fed straight from the
  same input** (no muxer between) is not there at the start: each plays on
  arrival, so the video can lead by up to the source's own lead (often 0.3 to
  1 s on a network input). After about 30 s of measuring (a minute when the
  earlier output is the audio one), the earlier output slows by up to 0.5 %
  until it is level, about 3.5 minutes per second of
  difference, at most 1 s. This holds for outputs that play early too (a
  network input with no Ingest Offset). For lip sync from the first frame,
  route both through a muxer. Two audio outputs with no Video Player in the
  programme keep their own delays.

**Removed settings, nothing migrated**

- **Lip-Sync Trim** on Audio Output (302M): with no playout offset there is
  nothing to trim. Stored values are ignored; a rollback restores them.
- **Sync Trim**, **Buffer**, **Sink Buffer** and **Low-Latency Sync** on Audio
  Decoder: with no playout offset there is nothing to trim, its input queue
  holds what a stall leaves (up to 5 s) and its sink's ring is fixed at
  100 ms; Sink Buffer and Low-Latency Sync were already ignored. Stored values
  are ignored; a rollback restores them.
- **Lip-Sync Trim**, **Sync** and **Buffer** on Video Player: with no playout
  offset there is nothing to trim, the picture is never timed by its sink, and
  its input queue holds what a stall leaves (up to 5 s). Stored values are
  ignored; a rollback restores them.
- **Playout Offset** on SRT Input, RIST Input, MPEG-TS IP Input, AES67 Input
  and TS Splitter: no output waits for a playout offset any more, so a route
  has none to set. Stored values are ignored; a rollback restores them. The
  engine also ignores `MR_PLAYOUT_OFFSET_MS` and `MR_PLAYOUT_REANCHOR` in its
  unit file.
- **The automatic playout raises are gone.** A late output no longer raises
  its route's playout offset or re-anchors itself: there is no **Playout
  re-anchor** section, badge or "Playout re-anchored" warning on a route's
  input or its outputs, and no "Backlog shed" lines in the journal. Nothing is
  dropped to catch up: an output that falls behind catches up by itself once
  the box can (above).

**Needs this image**

- Video Player on a box's display needs this image's waylandsink (its patch
  that presents every frame): on an older image its pipeline does not start
  ("no property present-every-frame").

## Unreleased — house-clock timing, Phases 1–3 (draft: v2.0.0.102, 2026-11-03)

Phases 1, 2 and 3 ship together as v2.0.0.102; Phase 4 ships after it on its
own, as v2.0.0.103 (above). This draft holds the Phase 1, Phase 2 and
Phase 3 items, true of v2.0.0.102. One RAUC bundle carries the image and the
app: the new timing elements ship in the image, so do not hot-deploy this
app onto an older image. On a box where they are missing, the GStreamer
modules' cards say "Native TS module not loaded": the inputs and captures
still run, on their source's own time (the audio captures at their device's
nominal rate, unlocked), and the modules under "Needs the image's native
elements" below do not start.

**Time is set once, where a stream enters the box**

- **Network inputs** (SRT Input, RIST Input, MPEG-TS IP Input) put every
  stream on the box's house clock using the source's own clock (its PCR),
  the way a decoder recovers it. All streams of a program move together, a
  source clock that runs fast or slow is followed, and content lands where
  the source scheduled it: its arrival plus the source's own buffering
  lead. A source restart or an outage becomes a gap of that length; the
  timeline never steps back. An SRT caller that queued while the input was
  away (an input or engine restart, a network loss) sends its queue at once
  when it reconnects: the input drops that stale backlog, so the stream
  shows the gap, at most the first 4 s of the backlog, then live content
  again within seconds, instead of running the backlog's length ahead. A
  backlog under 4 s plays, and up to about twice its length of live content
  is skipped once.
- **Captures** (Audio Input 302M, AES67 Input, Audio Encoder, Video Encoder)
  label their content with its capture time.
- **The three audio captures resample once**, locked to the device's
  clock, so the sample count and the timestamps on the bus always agree and
  a device clock that runs a little fast or slow no longer drifts the
  stream. The Audio Encoder now captures from PipeWire directly instead of
  through a PulseAudio ring, whose re-stamping caused occasional ~200 ms
  timing steps.
- **Sources with a sparse clock reference** (vMix's SRT output sends one
  every 2 s) now feed the modules behind the input smoothly. The input marks
  a break in the source's clock only where there is one (an outage, a
  re-lock, an offset change); earlier builds of this release marked nearly
  every one of these sparse references, and a player or transcoder on such
  an input stepped by up to 18 ms every 2 s.

**New settings**

- **Ingest Offset** (ms, default 0, −10,000 to +10,000) on SRT Input, RIST
  Input, MPEG-TS IP Input, Audio Input 302M, AES67 Input, Audio Encoder and
  Video Encoder. Positive lands the input later on the timeline, negative
  earlier. It applies live, when you press Enter or leave the box. A
  positive change leaves a short gap, a negative change drops the content
  it overlaps: on audio a short cut, and on Video Encoder the picture breaks
  up until the next keyframe. Change it at a quiet moment.
- **Per-PID Trim** (ms, −2,000 to +2,000 per stream, default 0, live) on the
  three network inputs: moves one stream of the program against the others,
  on top of Ingest Offset, to correct a source's fixed lip-sync error or to
  match an external path. The rows list the streams from the source's PMT
  with their type ("Waiting for the stream's PMT" until it arrives); a trim
  kept for a stream the source no longer carries shows greyed as "not in
  stream".
- **Smoothing Cooldown** (min, default 5, 0 to 60, live) on SRT Input, RIST
  Input and MPEG-TS IP Input. It adds latency only when the input's stream
  is bursty (packets arriving in bursts, as through some relays): the input
  then runs at its bursts' height and comes back down no sooner than this
  long after the last burst, instead of skipping and re-syncing after every
  burst. A steady stream gets no added latency. Set it longer than the time
  between bursts; 0 turns smoothing off. It applies live, when you press
  Enter or leave the box.
- **Audio Encoder, Capture Buffer** is now the capture quantum: 40–85 ms,
  default 60 (was 40–1000 ms, default 200). A stored value above 85 ms is
  reset to the default.

**Reading the lead, and when to set a negative offset**

- Each network input shows, per stream, **Lead min / median / max**: how far
  ahead of its own presentation time the source delivers that stream (the
  source encoder's buffering, typically 0.3–1 s). Content is presented
  that long after it arrives, and the input's lateness reads negative by it.
- To win that latency back, set Ingest Offset to minus the smallest **lead
  min** across the streams (for example −380 ms when the smallest lead min
  is 380 ms). Never go further: content would then arrive after its own
  time and play late.
- **Interpreter or commentator microphones** (talent loops): set the
  microphone input's Ingest Offset to minus the lateness of the output the
  talent monitors (shown on that output's timing display), at a pause in
  their speech. Their voice then lands one reaction time after the content
  it answers instead of a monitor delay later.

**Clock status on the cards**

- Network inputs carry a **clock** badge: Locked (green), Acquiring (grey),
  Degraded or No PCR (amber), and a **Clock** section: state, source rate
  (ppm), residual p99, re-locks and the last event, plus one section per
  stream (lead, trim, total shift, PES dropped in the last 10 min). The
  audio captures show the ASRC ratio (ppm), phase error and re-locks; every
  capture shows its Ingest Offset.
- Warnings, none of which drops content: **Degraded clock** (the source's
  PCR is unusable, as on some vMix feeds: timing then follows one stream's
  own timestamps against arrival); **Source lead above 4 s on PID … —
  clamped** (while degraded, a stream more than 4 s ahead of the stream the
  timing follows is timed by its own arrival instead); **Source clock unstable** (more than 3
  re-locks in 10 min); **Source clock off by n ppm** (past 100 ppm for a
  minute); **PCR comes irregularly: gaps up to n, normally every n** (one or
  two late clock references in a minute; three degrade); **Transport errors**
  (continuity errors or lost sync on the input); on audio captures **Device
  clock off by n ppm — check the device's sample rate** (past 200 ppm for a
  minute).

**Behaviour changes**

- **Capture latency becomes visible.** Captured content is stamped when it
  was captured, so it reaches an output later than before by its capture
  and encode latency, and the lateness displays show it.
- **Mixed versions.** A box on the previous release that receives a stream
  from a box on this release (through SRT, RIST or MPEG-TS IP Output)
  re-anchors it once and then holds.
- **A typed setting is checked and written when you press Enter or leave
  the box.** While you type into a setting (a number or text, one that
  applies live or one that needs a module restart) nothing is written and
  no error shows; when you press Enter or move to another field the value
  is checked and written once, and an unchanged value writes nothing. A
  value the setting cannot take (out of its range, not a number, not a
  whole number where one is needed, an empty number box) is not written
  and is no longer changed to the nearest limit: the box keeps what you
  typed and says why underneath, and the setting keeps its value. The same
  holds for the box beside a slider (also in a module's right-click menu),
  list items, Per-PID Trim (type 0 to remove a trim), a dashboard's number
  box, Settings → Engine Comms and the dashboard editor's number fields. A
  setting that needs a module restart is still written by Save. Escape
  closes the settings panel; what was typed is not written.
- **Device Manager: a typed setting is checked and kept when you press Enter
  or leave the box.** While you type in the Device Manager (log sizes, PTP,
  NTP servers, network addresses and the hostname, firewall rules, manager
  profiles, displays) nothing is checked and no error shows. When you press
  Enter or move to another field the value is checked: a value the setting
  cannot take stays in the box with the reason underneath, and the setting
  keeps its value. Save works in one click straight after typing: it saves,
  or tells you why not, and it waits while any box holds a value it cannot
  take. Spaces typed before or after an address, host name, port or server
  are dropped. A blank PTP Domain now means the profile's default, as the
  page says (it used to be saved as domain 0). The password pages say "At
  least 8 characters." or "Passwords don't match." once you leave the box,
  not while you type.
- **Rollback** is the previous release, installed from the Device Manager;
  there is no in-app switch.

**Mixers, Audio Processing and the MPEG-TS Muxer wait for every input
(Phase 2)**

- **Nothing is dropped for arriving late.** Audio Mixer, N-1 Audio Mixer
  (302M), Audio Processing, Audio Output (302M) with two or more sources and
  the MPEG-TS Muxer line their inputs up by their content time and wait for
  the slowest one. Before, a mixer gave up on a late input after its Mix
  Latency (20 ms by default, 200 ms on Audio Processing), filled the gap with
  silence and dropped what came later, and the muxer stopped waiting after
  2.4 s and muxed what came later out of order. Now the module adds the
  latency of its slowest input instead, and shows it.
- **The added latency comes down by itself.** Once every input has been
  steady under it for about three minutes, the module drops it in one step
  (at most a second at a time); nothing is lost or repeated. It also drops
  when the slow input is removed. The timing popup shows it as **Pace**, and
  **Waiting for** names the input it waits on.
- **A slower input that joins no longer stops the mix.** The module eases its
  latency up to the newcomer over about twice the difference; the newcomer is
  heard from then on (what it sent before is discarded and counted under
  **Discarded on rejoin**). A newcomer less than about 50 ms later is simply
  waited for.
- **An input that goes silent is left out, not waited for.** After its
  silence limit (three times the input's usual gap between arrivals, 100 ms
  to 2 s; 2 s at start) the module carries a warning, "Input <name> silent
  for <n> ms — continuing without it", and goes on without that input; the
  timing popup keeps listing it, State absent. When the input comes back it
  joins at the current position; what it sends from before that moment is
  discarded, and the popup counts it as **Discarded on rejoin**. A queue
  that fills (5 s) holds the input back and warns
  "Input <name> queue full — upstream held"; nothing is dropped.
- **Dropouts on a mixer input are faded, not cut.** When an input goes
  silent, comes back, ends, or has a hole in its stream, the mix fades its
  sound out over 5 ms and back in over 5 ms, so a loss is heard as a short
  dip rather than a click. The MPEG-TS Muxer's inputs are not touched.
- **The MPEG-TS Muxer no longer restarts on a dark input.** It continues
  with the other inputs and warns. An input that is connected but stuck is
  therefore no longer restarted automatically: the warning names it for the
  operator to restart.
- **Subtitles and KLV keep their own timing through the muxer.** Each cue
  leaves at its own time instead of being re-timed to the mux position. A
  cue that arrives after its time is played late, never dropped, and the
  muxer raises its latency by that much.
- **Audio Processing ducks on content time.** The ducker now runs inside
  the pipeline and follows the key's content time, so a key that arrives
  late (through a transcoder, say) no longer ducks late. Its settings and
  graph are unchanged. Keyed-gate mode's output now carries timestamps; it
  had none, which left its stream untimed on the bus. The limiter's
  lookahead shows as **Processing latency**. When its programme source
  ends, the module keeps running, with silence, while the key flows.
- **HLS Player's stream is on the house clock**, like every other input:
  its first content lands at the time playback starts, and an origin's
  timeline jump of more than a second moves it once, without a step back.
- **TS Splitter passes its streams through untouched**: every output
  carries the input's PES bytes and the program's clock unchanged.

**What each input's demux shows (Phase 3)**

- **Video Player never links its input's audio streams.** Its demux gives the
  input's audio and data streams no pad and never unpacks them. A source that
  lists its audio before its video, as the vMix SRT source tested does, now
  plays from the player's first start; before, that start, made before the
  player knew the codec, could take the audio stream and show nothing until
  the player rebuilt for the video codec. An input without video says so:
  "Input <name> carries no video stream".
- **The MPEG-TS Muxer unpacks its inputs with the same demux.** Each of its
  inputs shows the demux counters and warnings below in its timing section,
  and without the image's timing elements the muxer refuses to start with
  "Native TS module not loaded".
- **Each input shows its demux counters.** In a module's timing popup, each
  input that the module unpacks adds **Demux rate** (PES per second),
  **Demux gaps** (holes in its timeline), **Demux CC lost** (packets lost on
  the way, by the stream's continuity count) and **Demux unknown streams**.
  A program change on an input, such as a source switching codec, is a line
  in the engine log: "Input <name>: program changed (generation <n>)".
- **An input whose producer is not on house time, or that carries a stream
  type the demux does not know, says so on the module**: "Input <name> is
  <n> s off house time — its producer does not stamp house time", and
  "Input <name>: PID 0x0123: stream type 0x06 with no known descriptor is
  not demuxed". An input that carries none of the streams the module takes
  says so too ("Input <name> carries no 302M audio stream" on the 302M
  modules). None of these drops anything but a stale PES (below); each goes
  at the input's next program change or a restart, the house-time warning
  also once the input is back on house time, and the last once the stream
  is there. 302M inputs now give the house-time warning too.
- **An input back from an outage of any length plays at its own time.**
  Whatever an input sends on house time after an outage or a source
  restart lands on the box's timeline at its own time, with a gap over the
  outage, however long the input was away; an input away more than about 13
  hours (half the PTS range) can no longer come back 26 h 30 min off.
- **A stale packet far off house time is dropped.** One PES far off house
  time among an input's current ones, such as a copy from before an outage
  (the gate's 'vMix 720 -> 2001' input sent one on 2 November), is dropped
  instead of moving that input's timing 4 h 22 min ahead; the module says
  "Input <name>: a PES <n> s off house time was dropped as stale" for 10 s.
  A stream that moves off house time as a whole loses its first packet
  there (on video usually the key frame after its source restarted, so up
  to a group of pictures) and plays on, with the house-time warning.

**Audio follows its clocks (Phase 3)**

- **Audio outputs follow their device's clock: no samples are dropped or
  repeated for clock drift.** Audio Output (302M) measures how fast its
  sound card runs against the box's clock and resamples to it, once; before,
  the output absorbed the card's drift by moving its play position, which
  skipped or repeated samples. Its timing popup shows **Device clock**: how
  far the card runs from the box's clock, in ppm, positive when it runs fast.
- **A 302M input from a source with its own clock is resampled once, where
  it is decoded.** Audio Mixer, N-1 Audio Mixer (302M), Audio Processing,
  Audio Output (302M) and AES67 Output measure each 302M input against the
  box's clock. One on the box's clock (from a capture, mixer or encoder on
  this box) passes untouched; one that runs fast or slow (another box, a
  third-party encoder) is resampled to the box's clock from the moment it is
  measured, within about half a minute, without a drop or a repeat. The
  timing popup shows each input's **Clock correction**: "none (house rate)",
  or the source's rate while it is resampled.
- **Audio Decoder follows its source's clock and its output's.** A stream on
  the box's clock plays untouched; one from a source with its own clock is
  resampled to the box's clock once it is measured, as above. Its output
  follows the clock of the PipeWire sink it plays into, in the same
  resampler, so no samples are dropped or repeated for drift. Its timing
  popup shows **Clock correction** and **Device clock**.
- **A source with its own audio clock is resampled once at decode, so the
  transcoded audio keeps time.** Audio Transcoder passes a stream on the
  box's clock untouched and resamples one from a source with its own clock
  to the box's clock once it is measured, as above; every rendition is
  encoded from that one decode. The same resampler converts a source whose
  rate a rendition does not take, so an Opus rendition of a 44.1 kHz source
  now starts (it failed with a negotiation error before). Its timing popup
  shows **Clock correction**.
- **An output keeps its place against its sound card when its input
  breaks.** When the audio into Audio Output (302M) or Audio Decoder breaks
  (a capture's lost cycle, an outage, a source restart), what follows plays
  one gap later on the card's clock. Before, each break added the card's
  drift since the last one to the output's delay: about 40 ms per five
  minutes on a card running 136 ppm slow, more the longer it ran. A raised
  presentation offset no longer restarts the **Device clock** measurement.
- **A short hole in a stream on the box's clock is a hole, not a clock.**
  When a capture upstream loses a few milliseconds behind an Opus or AAC
  encode, the decoders after it play on past the hole and resample nothing;
  before, they read the hole as a slow source clock and resampled for
  minutes ("Source clock −65.0 ppm" on a stream from this box). The log
  says `mrasrc-event gap (lost-time)`.
- **"measuring", not "0.0 ppm".** A decode that starts resampling before its
  source's clock is measured shows **Clock correction** "measuring", and the
  log says "Source timeline 1.0 ms off its sample count: resampling (rate
  not measured yet)".
- **Fewer false source-clock warnings.** "Source clock … past the ASRC's
  1000 ppm" now waits until the measurement has stayed past it for 30 s, so
  a network input's re-measurement after a restart no longer raises it.

**Behaviour changes (Phase 3)**

- **An audio decoder fed an audio-video stream plays its first audio
  stream.** Audio Decoder takes the first audio stream its input's programme
  lists and never the video; before, an input that listed its video first
  made it fail on the video.
- **An audio transcoder fed an audio-video stream transcodes its first audio
  stream.** Audio Transcoder, likewise, decodes the first audio stream its
  input's programme lists; an input that listed its video first made it fail
  on the video before.
- **Video Transcoder, Video Player, Teletext Subtitles and the Subtitles In of
  the player and the transcoder take their input as the bus carries it.** The
  packet stage that sat before their demux is gone, and its CPU with it. It
  also kept an ingest's outage marks from the demux (its **Demux gaps** counted
  only the holes the demux found itself), and could lose a teletext subtitle
  as a source came back from an outage.

**Removed settings (Phase 2), nothing migrated**

- **Mix Latency** on Audio Mixer, N-1 Audio Mixer (302M), Audio Processing
  and Audio Output (302M).
- **Leaky Input Queues** and **Queue Depth** on the MPEG-TS Muxer.
- **Preserve Source Timeline** on Video Transcoder and Audio Transcoder.
- Stored values are ignored; a rollback restores them. The OCC gate's
  mixers ran Mix Latency 300 and a hot-patched alignment threshold; both are
  superseded, because the mixers have no latency budget any more and their
  inputs arrive on content time. Do not run the hot patch's revert script
  after installing this release: it would put back the old file.

**Removed settings (Phase 3), nothing migrated**

- **Sync Method** on Audio Decoder: its output now follows its sink's clock
  by resampling, so there is no method to choose. Stored values are ignored;
  a rollback restores them.
- **Subtitle Sync Delay** on Video Transcoder: burn-in now waits for each
  subtitle by the measured delay of the subtitle path, so the output's added
  latency follows the subtitles instead of a fixed setting. A subtitle that
  comes later than that wait (the first after a start or after a few minutes
  without subtitles, while the delay is measured) is drawn late, never
  dropped, and the wait rises to it. Stored
  values are ignored (the OCC gate's burn-in transcoders ran 1,400 ms); a
  rollback restores them.

**Needs the image's native elements (Phase 2)**

- Without the timing elements of this image, Audio Mixer, N-1 Audio Mixer
  (302M), Audio Processing and Audio Output (302M), whose 302M inputs now go
  through the image's new demux, refuse to start with "Native TS module not
  loaded", and the MPEG-TS Muxer does not start. Audio Processing's ducker and keyed-gate modes also need
  their own native plugin and otherwise show "Native plugin not loaded".
- From Phase 3, AES67 Output, Audio Decoder and Audio Transcoder too: their
  input goes through the same demux, so without the image's timing elements
  they refuse to start with "Native TS module not loaded".
- From Phase 3, Video Transcoder too: its input goes through the same demux,
  so without the image's timing elements it refuses to start with "Native TS
  module not loaded".
- From Phase 3, Video Player with an input connected, Teletext Subtitles and
  any module whose Subtitles In is connected too: every module that unpacks
  a stream from another module now does it with the same demux, so without
  the image's timing elements it refuses to start with "Native TS module not
  loaded". A Video Player with no input still shows its fallback card.

**Fixed**

- **A stop no longer ends with the engine failed.** Stopping, restarting,
  rebooting or updating a box whose engine has a wired TS Splitter output,
  or an HLS Player with a consumer, ended with the engine failed (exit
  code 1) and skipped the rest of its stop. Likewise, a TS Splitter or HLS
  Player helper that died while the engine was sending it a command took
  the whole engine down, every route on the box with it, until the engine
  restarted. Fixed: the stop completes, and such a helper is restarted by
  its module without the engine going down.
- **Output lateness of the Video Encoder, and of modules with nothing
  connected.** The Video Encoder's output lateness showed how long the box
  had been up when the encoder started (minutes, on a box up less than an
  hour) and nothing at all on a box up longer. A module whose output had no
  consumer showed a similar number, about how long the box had been up when
  the module started. Fixed: the Video Encoder shows its encode latency, and
  a module's output lateness appears a few seconds after a consumer is
  connected to it.
- **A dropped video frame is no longer reported as a gap.** Under load the
  Video Encoder drops capture frames by design (on a busy Pi 4, about one in
  five). Each one went out as a gap in its stream: a line in the engine log
  every time, thousands an hour, enough to push the rest of a Pi 4's log out
  within hours, and a resynchronisation at each one in every module that
  unpacks the stream (Video Player, the transcoders, the MPEG-TS Muxer).
  Fixed: on video only a hole of a second or more counts as a gap; a dropped
  frame leaves the previous picture up a moment longer, as before.
- **A network input on a bursty link no longer sticks on Degraded clock.**
  An SRT or RIST input whose sender delivers in bursts (a relay of the
  production gate, for one) showed "Degraded clock: lead out of range" a
  minute or two after every start and never left it. The check read the
  late bursts as a fault in the source's clock. Fixed: that check now reads
  the stream's own timestamps, so such an input stays on its clock; and an
  input degraded for a real reason returns once 30 s pass with no check
  failing, which a bursty link's small hiccups used to prevent for good.
  While an input is degraded, its "unstable" and "off by n ppm" warnings
  now name the PID its timing follows, not the source clock.
- **An input on a link that delivers in bursts no longer re-locks every 2.5
  minutes.** An SRT input on a relay of the production gate (TECH01), whose
  delivery runs up to half a second late for 12 s every 150 s and then a
  little early for a few seconds, re-locked its clock twice in each cycle: a
  short gap in picture and sound at each re-lock and about half a second
  dropped in between. Fixed: after the first late burst the input's delay
  settles at the bursts' full height, plus the one late packet that set it
  (0.3 to 0.6 s more on that input, out of the 4 s an input may run ahead;
  taller bursts hold more, and bursts that keep growing raise it to the
  tallest), and the clock re-steps every 12.5 to 22.5 minutes without dropping
  anything. How long the input holds that height after the last burst is the
  new Smoothing Cooldown setting of the three network inputs (5 minutes by
  default, live; see New settings): it adds latency only on such a bursty
  input, and 0 turns it off, which brings back the re-locks in pairs. On
  TECH01's relay every value tried from 1 to 60 minutes gives the same result;
  under a minute it can come down between bursts (at 30 s, one more cut of
  half a second and two more re-locks in 15 minutes). Taller bursts need a
  cooldown longer than the time between them. On such an input a source
  restart or a jump in the source's timeline, a clock fault (Degraded clock)
  or a change of the PCR PID drops that extra delay once (about 0.36 s at a
  restart or jump, about 0.26 s at a clock fault); it builds again at the next
  burst. A queue that drains afterwards is shed one Smoothing Cooldown later
  (5 minutes by default) when it is more than 0.5 s above the bursts' height;
  a smaller excess stays, held by the bursts. Limits:
  when one stream of the input is stamped so far ahead that the extra delay
  takes it near the 4 s limit (3.4 to 3.9 s ahead on TECH01), the whole
  input re-locks in pairs as before; and a source whose clock reference
  comes only every 1 to 2 s (vMix's cadence; TECH01's comes every 60 ms) and
  whose bursts rise or fall by more than 0.5 s between two references still
  re-locks in pairs. Why the relay delivers in bursts is investigated apart
  (#847; the 150 s cycle is already in NO-OCC-Gate01's output).
- **An input on a link that delivers in bursts now locks its clock 5 minutes
  after every start, keeps its clock rate across the re-locks that follow,
  and no longer trips "Degraded clock: PCR frozen" on the bursts.** On such a
  link (TECH01's relay of the production gate; the gate's own RIST output)
  the input locked only when its first second of delivery happened to land on
  the link's usual level: 3 minutes on a lucky start, 20 minutes or never on
  the others (on the test box, 1 start of 6), showing Acquiring meanwhile;
  and now and then (three times in the recorded hour) a stall in the delivery
  read as a frozen clock, a short glitch each time, which while the input was
  still acquiring held it on Degraded clock for hours. Fixed: on such a link
  the clock now waits the full 5 minutes of its rate window and reads the
  rate over the whole window (within 100 ppm of the link's trend over the
  hour on every replayed start, and no "Source clock off by n ppm" warning on
  any; before, a lucky start could read 100 to 300 ppm off, and a later
  re-lock could take the rate 100 to 200 ppm off for the rest of the run);
  and a clock reference counts as frozen only when its value stops
  advancing, not when the link delivers it slowly. Costs: the lock takes 5
  minutes on such links (clean links still lock in 35 s), and 5 minutes again
  after a reconnect or a fault inside those first 5 minutes. A known limit: a
  source whose clock is genuinely off reads as about zero on such a link and
  raises no warning; the input's delay then creeps (about 0.27 s an hour when
  the source runs 100 ppm fast, taken back with about 1 s cut every 100
  minutes; when it runs slow, a short re-step about every 30 minutes, nothing
  cut). The burst cycle itself is the gate's (#847).
- **Fewer glitches when an input's clock fails and when it recovers.** When
  an input's clock reference froze, went missing or failed a check, the
  input changed over to timing from its own streams ("Degraded clock") and
  changed back once the reference had been sound for 30 s. On a link that
  delivers unevenly (a relay of the production gate, for one) each change-over
  cut picture and sound dozens of times in the seconds after it, a few
  hundredths of a second each. Fixed: each change-over is one cut per stream
  (on TECH01's relay about 0.26 s at the change to Degraded clock, the extra
  delay the fix above holds, and under 0.1 s at the return). A real jump in
  the source's timeline is handled as before.
- **An input whose source sends its clock reference only every few seconds
  now locks on it.** Such an input (vMix's SRT output sends one per 2 s
  picture group) showed "Degraded clock" for good. It now shows a green
  Clock badge with the state "Locked (PCR every 2.0 s)", after a minute or
  so of "Acquiring". Amber stays for a reference that stops ("No PCR" after
  5 s, or as soon as an SRT input's link drops, then "Degraded clock: PCR
  missing", within 12 s on a 2 s reference and 1.5 s on a dense one), jumps,
  or comes irregularly ("PCR comes irregularly: gaps up to n, normally every
  n"). That warning replaces "PCR every n ms (spec ≤ 100 ms)", which a bursty
  link raised on sources whose clock was fine.
- **Audio captures no longer drop sound on a busy box.** On a box working
  near its limit (a Pi 4 showing video on HDMI while it encodes, for one),
  Audio Input (302M) and Audio Encoder could lose 50 to 200 ms of sound now
  and then, up to about a hundred times an hour: each a short gap in the
  stream, counted under Re-locks on the Clock card. The capture ran at
  ordinary priority, competing with everything else on the box. Fixed: it
  now runs at real-time priority, as PipeWire's own audio does.
- **Audio captures keep their timing on a heavily loaded box.** Even with the
  fix above, on a box busy nearly all the time (a Pi 4 showing video on HDMI
  while it encodes and takes two captures, for one), Audio Input (302M) lost a
  short piece of sound about 50 times an hour, each counted under Re-locks on
  the Clock card: the capture's own processing, from the device to the stream
  it sends, ran at ordinary priority and waited for the processor a quarter of
  the time. Fixed: that processing now runs at real-time priority too, just
  below PipeWire's own audio, in Audio Input (302M) and Audio Encoder alike.
  Should the box refuse it, the engine's log says so once and the capture runs
  as before. On an older system image, a box with more than four of these
  modules can run out of real-time grants, and its later captures then lose
  the fix above as well; this release's image has room for many more.
- **Audio captures keep their timing when the box is briefly too busy, and two
  captures of the same input line up exactly.** On a box busy nearly all the
  time, Audio Input (302M) still lost a 43 ms piece of sound a few times an
  hour, and each time its timing went wrong by that much: for 10 seconds, until
  a jump counted under Re-locks set it right, or for some four minutes while
  the Clock card said the device clock was off by about 230 ppm. Two captures
  of the same input also carried the same sound up to 12 ms apart, an amount
  set by how quickly each one started. Fixed: a lost piece is now a gap of
  exactly its length where it was lost, and the timing does not move; fewer
  pieces are lost, as the capture keeps more room for a moment's delay; and
  every capture of an input takes the input's own time, so two of them line
  up to the sample. Audio Encoder captures the same way.
- **An audio capture's timing no longer jumps by 2 s about a minute after it
  starts.** When the audio device behind Audio Input (302M) lost about 2
  seconds of sound and started over (seen on a Pi 4 under test while an engine
  restart brought up video on HDMI), the sound that followed was timed 2
  seconds early for about a minute, until a 2-second jump counted under
  Re-locks set it right (on a capture that was already running, 10 seconds).
  Fixed: the lost time is now a gap of its length where the sound was lost,
  and the timing does not move. Audio Encoder captures the same way. The lost
  sound itself cannot come back.
- **An SRT Input no longer drops pieces of a high-bitrate feed.** At about
  28 Mbit/s an SRT Input lost a small piece of the stream about twice a
  second, on every stream in it, while SRT itself reported no loss: about one
  video frame in ten arrived damaged, more on a busy box. The input's buffer
  held only about 75 ms at that rate, so it overflowed whenever the box was a
  moment late passing the stream on, and a pause by the sender could make it
  overflow at once. Fixed: the buffer holds 4 MB (800 ms at 40 Mbit/s), so the
  stream passes whole through such a delay; only a box that stops passing the
  stream on for longer than that drops data there, and each such stretch is
  logged as a warning in the engine log saying how much. RIST Input, which
  already had that room, now warns the same way.
- **An HLS Player plays a stream that has no master playlist.** Given a
  plain media playlist (one list of segments that carry both the video and
  the audio, as ffmpeg and many encoders write it), an HLS Player never
  played: its card showed "hls-pipe crashed — restarting (attempt …)" over
  and over, and the engine log "inlineAudioLanguages requires a master
  playlist with audio renditions". A master playlist whose video carries its own audio, with no
  separate audio tracks, did the same. Fixed: such a stream plays, its video
  and its audio passed on as they arrive. A master playlist with separate
  audio tracks plays as before, with the Audio Languages picked. On a stream
  without separate audio tracks, Audio Languages has no effect and Subtitle
  Languages are not added: adding subtitles there would drop the stream's
  audio.
- **An Audio Decoder or Audio Output (302M) recovers by itself after its
  source's timing jumps.** When a source came back from an outage with its
  timing moved (seen on a RIST feed from a production gate: a 3-second
  timeout, then a jump of about 11 seconds), an Audio Decoder went on
  dropping short pieces of its sound, 8 to 14 % of it, until the engine was
  restarted; an Audio Output (302M) with a single source could do the same.
  Fixed, as in v2.0.0.98 and v2.0.0.99: once its source has run for 10
  seconds without another sign of the jump, the output restarts its own
  pipeline, a break in its sound of up to half a second, and plays on time
  again; the engine log says "Source timeline settled after a … — relaunching
  this pipeline once". It does this at most once a minute, and also once
  after any outage of its source of 5 seconds or more, which costs that short
  break even where the sound would have come back without it. Sound lost
  while the source was away cannot come back.
- **After a remote sender restarts with a new clock, its audio and video come
  back at once instead of after the jump.** When an SRT, RIST or MPEG-TS IP
  input's source came back from an outage with its timing moved (a sender
  restarted on a new clock, or a stalled link came back with a burst of old
  data first, as a production gate's RIST feed did), the input placed what
  arrived before the source's new clock reference on the old timing, as far
  ahead as the jump. The track it belonged to, usually the audio, then stayed
  silent for as long as the jump, about 11 seconds in the field and 100
  seconds for a 100-second jump, and every module fed by the input saw the
  stream's timing that far in the future. Fixed: after an outage the input
  waits for the new clock reference, at most 0.3 seconds, before it places
  what came first, so every track is back within a moment of the outage's
  end. A source that sends its clock reference less often than that (vMix,
  every 2 seconds) can lose up to that interval of each track after such a
  jump of more than about 3.5 seconds, instead of the jump's length. After a
  smaller forward jump, from half a second to about 3.5 seconds, such a source
  still loses about the jump's length of each track, and every module fed by
  the input sees the stream's timing that far in the future for about as
  long, as before.
- **A Video Transcoder rendition set below its source's frame rate now sends
  that rate.** A rendition set to 25 fps of a 1080i or 50p source encoded
  every frame of it, 50 a second, while it told the receiver 25: about twice
  the CPU, about twice its bitrate on the network (2.4 Mbit/s for 1.2 Mbit/s
  set, in a test) and a keyframe twice as often as GOP Length sets. Fixed: it
  sends 25 frames a second at its bitrate, with a keyframe every GOP Length
  frames (50 frames is 2 seconds at 25 fps; set 25 for one a second). After
  an outage of its source, such a rendition sends every frame for about as
  long as the outage lasted, then its own rate again. A rendition at its
  source's rate (the default 50 with a 1080i or 50p source) now leaves out a
  single frame from time to time when the source's clock runs a little fast:
  about one every 8 minutes for a clock 40 millionths fast, in a test.
- **A Video Transcoder rendition or a Video Encoder whose source is slower
  than its Frame Rate now runs at the source's rate instead of failing and
  restarting.** A Video Transcoder at the default 50 with a 1080p25 or 720p25
  source, at 30 with a 29.97 source or at 60 with a 59.94 one stopped with an
  error and restarted over and over; so did a Video Encoder set faster than
  its camera or capture device delivers. Fixed: it sends every frame of the
  source, at the source's own rate (25, 29.97 or 59.94 frames a second).
  GOP Length still counts frames, so with a 25 fps source 50 frames is a
  keyframe every 2 seconds; set 25 for one a second. The card's Framerate
  still shows the rate you set. Running at its source's rate, it behaves as
  with Frame Rate set to that rate: it can leave out one frame as it starts
  and, when the source's clock runs a little fast, a single frame from time
  to time (about one every 8 minutes at 50 fps for a clock 40 millionths fast,
  in a test).
- **A Video Encoder on a raw YUYV or YU12 capture mode now starts.** Before,
  it stopped with a pipeline error ("can't handle caps") each time it started
  on such a mode, and sent nothing; MJPEG modes and the NV12, NV16, YV12 and
  UYVY raw modes worked. The mode it picks is unchanged: MJPEG first, then
  the raw formats in the encoder's order, so a YUYV or YU12 mode is used only
  when the device offers nothing it prefers at any size.
- **An input that comes back after more than 5 seconds away no longer warns
  that its queue is full.** When an input of an Audio Mixer, an N-1 Audio
  Mixer (302M), Audio Processing or an Audio Output (302M) with two or more
  sources came back after more than 5 seconds without its stream (an SRT or
  RIST link that dropped, say), the module could show "Input <name> queue
  full — upstream held" for about a second, though nothing was waiting: it
  counted the time the input was away as queued. Fixed: the input comes back
  without the warning. Its sound came back at once before too; nothing was
  lost.
- **A module whose source restarts several times in a few seconds no longer
  waits for it forever.** On v2.0.0.100, after a profile switch, an MPEG-TS
  Muxer could restart 3 or 4 times while its inputs came up, and an SRT
  Output it fed then showed "Waiting for upstream module(s)" and sent nothing
  until it was restarted by hand. Fixed: a restarted module takes over each of
  its connections as soon as its previous run lets go of it.
- **Restart applies a module's changed settings.** Up to v2.0.0.100, a device
  picked again for an Audio Input (302M), Audio Output (302M), Audio Input or
  Audio Output was stored and shown, but Restart, or Disable then Enable, did
  not fully apply it: the module still watched its old device for unplugging
  and plugging in, one waiting for its device went on showing "Audio device …
  not connected — waiting for hot-plug" with the old name, and an Audio Input
  or Audio Output stayed on the old device. Only stopping and starting the
  engine applied it. Fixed: Restart, and Disable then Enable, apply every
  setting changed since the module last started, on every module.
- **An Audio Output (302M) with several sources plays the ones that run.** Up
  to v2.0.0.100 it played only once every source wired to it ran: with one of
  four live it showed "Waiting for upstream module(s): …" and played nothing.
  Fixed: it plays the sources that run and names the others ("Input from …
  lost — continuing without it"); a source that starts later joins without
  interrupting the others, one that stops leaves them playing, and wiring a
  source in or out, with two or more staying, no longer restarts the output.
  An output with one source behaves as before.
- **A module no longer risks a crash while one of its connections is
  removed.** A module's runner could update its list of connections being
  removed from two threads at once, so a busy module losing a consumer could,
  rarely, crash or lose track of a connection. Not seen on a box; fixed.
- **A UDP input whose stream comes back as its silence check runs reports
  the silence once.** When the stream of an MPEG-TS IP Input or AES67 Input
  came back within about a millisecond of its 5-second silence check, the
  module could report the silence a second time and its return twice: a
  second "silent" warning and a second "receiving again" in its log. Fixed.
- **A connection waits for its source module instead of failing.** Up to
  v2.0.0.100, a connection from a module that was not sending yet (starting,
  waiting for its audio device, or a mixer with no input yet) failed three
  times with errors in the log, at every engine start, and was dropped; one
  from a mic that waited for its device stayed dropped when the mic was
  plugged in, until a module was restarted. Fixed: such a connection waits,
  quietly, and comes up when its source starts, however late. A source added
  to a running Audio Output (302M) joins once it sends, instead of being
  dropped at once and joined again a moment later, and status texts name the
  module waited for ("Waiting for upstream module(s): Chat IN", "Input from
  Chat IN not running — continuing without it"), never a socket path.
- **A connection still waiting for its source after 10 s is named in the
  log**, with both modules, and connected then if its source is already up.
  A source wired to an N-1 Audio Mixer (302M) input that had none restarts the
  mixer at once, without first trying to add it live, which failed with a
  warning.
- **An Audio Output (302M) restarted while one of its sources is silent plays
  the others.** On the 1 November test it started and played nothing, the
  sources that ran included, until it was restarted with every source up.
  Fixed: the others play within its normal start, and the silent source joins
  when it sends again. An output that plays nothing now shows
  "Plays nothing: …" within 8 seconds instead of ok, and the Audio Mixer and
  N-1 Audio Mixer (302M) also start with the sources that run.
- **An Audio Output (302M) plays each source on its own channels of a
  multichannel card.** Up to v2.0.0.101 an output of 3 to 8 channels from
  channel 1 (a desk's channels 1-4, say) played pure silence while it showed
  ok, and a mono output on channel 1 of a card with more than two channels
  also played on channel 2. Fixed: every range plays on exactly its channels,
  and each source where its channel map puts it. A source with no channel map
  plays where an unmapped source always played in the outputs that worked,
  which in an output wider than stereo is not channel for channel: a stereo
  source in a 4-channel output plays on channels 1 and 2, and at half level
  (-6 dB) on 3 and 4. The connection's Channel Map
  now shows that default, marked as such, with each line's level. Give every
  source of a multichannel output its own map (Input 1 to Output 1, say) to
  have it play on that one channel. A mono or stereo output on a device of two
  channels (an SSL 2) is unchanged.
- **Audio Output (302M) plays audio that arrives late, late, instead of
  cutting it (MR-057).** On v2.0.0.101, on a busy box, an Audio Output (302M)
  cut every sample that reached its device after its slot into silence:
  hundreds of short holes a minute behind a clean mix, or nothing at all while
  it showed ok. It now plays what it gets, late if it came late, and keeps
  60 ms in hand at its device beyond what the sound server may already have
  taken (40 ms on a PipeWire device): 60 to 100 ms ahead of what you hear
  after a gap, and 130 ms or more when it starts. Its feed may come up to
  60 ms later than before without a gap. If the feed falls further behind, or
  stops, or the box holds the output itself up for a moment (a hiccup under
  heavy load), you hear one gap; the output then plays on later by about that
  gap (a hiccup: its length, up to 0.06 s more), with 60 ms in hand again, and
  such gaps add up. When it holds more than it needs (after a spike in the
  feed's lateness, a start that came up late, or such gaps), it plays it out
  slightly fast until it is back to 60 ms in hand: at most 0.5 % fast, a pitch
  change of under 9 cents, nothing skipped. It waits a minute after the last
  gap first, so a feed whose lateness keeps going up and down keeps the room
  its worst moment in that minute needed, then gives back 5 ms a second: 0.8 s
  too much takes under 4 minutes (60 s, then 160 s). Six hiccups of about
  0.1 s in two and a half minutes left it about 0.75 s late at most, back 1.2
  to 2.5 minutes after the last (an Audio Decoder about 0.9 s, back 3 to
  5.5 minutes after the last). Hiccups that add more than 5 ms a second for
  minutes on end (a 0.1 s one more often than every 20 to 30 seconds) make it
  later and later until they stop: an Audio Output (302M) then holds up its
  mix once it is 1 s behind, and an Audio Decoder drops audio once it is
  about 5 s behind (more than its Buffer and its input queue hold). Its
  Timing shows "Catch-up: catching up" with what is left meanwhile. The Audio
  Decoder's output does the same. The output now plays behind a video player
  on the same route by that much less the route's playout offset (60 ms by
  default); raise the route's playout offset to bring the picture back in
  line. The Audio Output (302M)'s Lip-Sync Trim is gone from its settings: it
  no longer moved anything.
- **Audio inputs capture again by themselves after PipeWire restarts.** Up to
  v2.0.0.100, after the Device Manager restarted PipeWire (Apply with a new
  buffer setting, or Restart PipeWire), an Audio Input (302M) stayed "ok" and
  captured nothing until it was restarted by hand; an Audio Input or Audio
  Output (both deprecated) went to an error and stayed there. Fixed: the
  module shows "PipeWire restarted — rebuilding the stream once PipeWire and
  the device are back" and captures or plays again a few seconds after
  PipeWire is back. While PipeWire stays down it waits quietly ("PipeWire is
  not answering — …"), and an Audio Output (302M) no longer restarts every
  few seconds meanwhile. The Audio Input (302M) also stops and restarts about
  6 s faster.
- **A PTP box's clock help text shows PTP's own error.** It read "error
  ±16000.0 ms", the kernel's estimate, which PTP never sets; it now shows
  PTP's offset from its master ("error ±812 ns (PTP offset from master, path
  delay 41.2 µs)") or "error n/a (PTP)", as do the engine's epoch log lines.
  Chrony boxes are unchanged; the Device Manager's Time page still shows 16 s.
- **A PTP box that has lost its grandmaster says so in the manager.** With
  this release's image a box set to "Never become grandmaster" runs on
  internet time (NTP) after 2 minutes without a PTP master, and goes back to
  PTP once a grandmaster's lock has held for 30 s. The manager showed such a
  box as "source chrony", like any NTP box; its clock help text now reads
  "No PTP master: on internet time (NTP)", as the Device Manager's PTP page
  does. Every other box shows its source as before.
- **No stray PulseAudio takes the sound cards while PipeWire is down.** Up to
  v2.0.0.100 the engine could start a PulseAudio of its own while PipeWire was
  stopped; it took the sound cards (outputs played through it, a mic failed,
  the default sink and a source's name changed) and stayed after PipeWire came
  back, until killed by hand. Fixed: the engine talks only to PipeWire's
  PulseAudio service, and its modules wait for PipeWire. A PulseAudio command
  typed on the box can still start one until the system image turns that off.
- **A hung PipeWire no longer freezes the engine.** Up to v2.0.0.100, while
  PipeWire's PulseAudio service took requests and never answered, the engine
  stopped for up to 10 s every 2 s, its UI, API and modules with it. Fixed: the
  engine asks for the audio devices without waiting on the answer, no module
  takes a missing answer for an unplugged device, and all recovers when
  PipeWire answers again. Meanwhile, and while PipeWire is not running, the
  device pickers keep the devices PipeWire listed last, each marked "PipeWire
  not answering since …" (or "not running since …"), instead of going empty as
  if the box had none; before PipeWire's first answer the picker says "No
  answer: …". A module started meanwhile says "PipeWire is not answering —
  starting once PipeWire and the device are back" and starts by itself once
  PipeWire answers.
- **An Audio Transcoder with no source says so once.** Up to v2.0.0.100 it
  logged "No audio caps detected" every 10 s while its source sent nothing,
  pushing real errors out of the box's log within minutes. Fixed: it logs the
  wait once, naming the modules, then only a change (audio found or lost
  again), and its status shows "No source — waiting for audio from …".
- **A module stopped while it is still starting stops at once.** A module
  stopped or restarted before its stream had started playing could, rarely,
  wait until the engine ended it 8 seconds later. Not seen on a box; fixed.
  A decoder still finishes the frames it holds before the module stops.
- **A network input that comes back after hours away no longer freezes its
  timing.** Up to v2.0.0.100 its first video frame could keep the old time and
  freeze the input's timing hours ahead (the RIST gate's 'vMix 720 -> 2001'
  and FRA-Master01's 'SCC -> ENG (10)' on 2 Nov; the muxers after it held their
  queues until restarted). Fixed: that frame takes the new time; a stamp more
  than 10 s ahead of the box's clock or 1 h behind it is no longer used, with
  one warning in the module's log; and a module whose output is 10 s or more
  off shows "Output timing off the house clock by …" while it lasts.
- **One late input no longer holds a mixer or a muxer minutes behind.** Up to
  v2.0.0.100 FRA-Master01's N-1 mixers took the delay of SCC returns that came
  back 7 minutes late, kept it for hours, and its 'VV' muxer sent nothing for
  three hours (2 Nov). Fixed: a mixer or muxer delays its inputs by at most 4 s;
  an input steadily later or earlier than that is re-anchored: it plays late,
  with one warning, "Input … re-anchored by +2 min 37 s (late) — past the 4 s
  pace ceiling", shown as the module's warning while it lasts, and the others go
  on. Once it is back within 3 s of the house clock it rejoins on time. An
  input whose timing jumps, an Ingest Offset set or removed or a late input
  back on time at once, stays in its mixes: it goes quiet for about half a
  second while the mixer measures the jump, and the mixes it feeds never stall.
- **An Audio Output (302M) plays on time again right after a PipeWire
  restart.** On the 3 November test one of 12 PipeWire restarts left an
  Audio Output (302M) silent for about 16 s after its stream came back, with
  its health ok for most of it, and then playing about 1.6 s late until its
  route was reset, the warning "Arrived … past the playout budget …" coming
  back at every later restart; a 60 s PipeWire outage on 1 November did the
  same. Its mix took what the Audio Mixer sent all at once when its mics came
  back, the seconds it had missed, as its first sound, and stayed that far
  behind. Fixed: an output skips what its sources send from before it starts
  playing, says so once in its log ("Caught up at the start: skipped 7.6 s of
  Mixer …"), and plays at its own playout offset; a source that really is
  late still raises its route, as before. An output whose sound all reaches
  its device too late says "Plays nothing: every buffer reaches the sink …"
  within about a second, and once it plays on time a raise it asked for
  shows in its status instead of as a warning.
- **An Audio Mixer whose only input drops at a profile switch keeps its
  timing.** On the 3 November test an Audio Mixer fed only by an N-1 Audio
  Mixer (302M) restarted its output from zero, the box's boot time, after a
  profile switch and raced at about 49 times real time: silent, its timing
  hours off the box's clock, and twice more than a minute late. GStreamer's
  audio mixer, left for an instant with no input at all, starts again from
  zero, and the input's sender restarting at that moment was enough. Up to
  v2.0.0.100 the same could happen unseen: the mixer went silent with its
  health ok. Fixed: a mixer keeps its last input's connection while that
  input is away, and the input takes it again when it is back; a mixer with
  other inputs lets the lost one go as before.
- **A route's automatic playout raise comes back down, and one that cannot
  help is not repeated.** On FRA01 (2 and 3 November) the Audio Output (302M)
  played 2 s behind the box's clock for good: its sound reached its device
  late, and the engine raised the route's playout offset again every 15 s up
  to its 2 s limit, though each raise only moved the output later as well.
  Nothing ever took the raise back, and after a module or profile restart
  nothing showed it. Fixed: a raise that does not change how late an output
  plays is not repeated ("Plays … ms late at its device: a larger playout
  offset cannot help …"). Once the outputs that asked for a raise have
  received their sound on time for 60 s, the route goes back to its own
  Playout Offset in one step, skipping the held sound whose time has passed,
  with one line in the log. An output whose source is later than its route
  can be raised (a source seconds behind the box's clock) is re-anchored on its
  own: it plays late, out of lipsync with the route's other outputs, and says
  so, until its source is on time again. The route head and the output show a
  raise that stands, with the configured and raised offsets and since when,
  also after a restart. An edit of the head's Playout Offset still clears a
  raise at once.
- **A stream that pauses for more than 5 s no longer loses its first packet
  when it resumes.** When a stream between two modules went quiet for more
  than 5 seconds and then came back in a burst (a subtitle or data stream
  between cues, a module whose own input was out), the receiving module
  lost the first packet back about half the time and resynchronised on the
  next one: a missed subtitle cue, or a short glitch. Fixed in the
  GStreamer of this release's system image, so it needs the image that
  carries the patch; this app on an older image still loses that packet.
- **The engine starts when GStreamer has to rebuild its plugin list.**
  GStreamer keeps a list of its plugins in the box's home directory. When
  that list was missing or out of date (a freshly flashed or reset box, an
  update that changes most of GStreamer), the engine could fail to start
  and restart over and over with "GStreamer unixfdsrc not available" until
  someone rebuilt the list by hand: on a Pi 4 under test, 8 restarts and 77 s
  without the engine. Rebuilding the list takes 2 to 3 s on a busy Pi 4, and
  the engine gave up after 2 s, before the list was saved. Fixed: the engine
  waits up to 30 s, so its first start rebuilds the list and later starts are
  as quick as before. A check that still runs out of time, or is stopped by
  the system (when the box runs out of memory, for one), says so, instead of
  reporting GStreamer as missing; a check that crashes still reads as
  GStreamer missing, as before, and the engine's log names the crash. A
  module whose check of the encoders, decoders or 302M support on the box did
  not finish checks again when it starts, instead of going without them until
  the engine restarts.
- **Changes made on a box's own dashboard now show at once on the manager
  (#857).** From v2.0.0.93 to v2.0.0.100, after a short break in a box's link
  to the manager (about 5 to 8 s, or a break in the manager-to-box direction
  only, which the manager does not notice), every change made on the box
  itself stayed on the box: on its own dashboards and its Local Control
  Panel, Start and Stop, an interlock's mutes and what modules update by
  themselves. The manager's dashboards and routing editor kept the old
  values, a reload did not help, and it lasted until the box next reconnected
  for real, which could take hours; a Start sent from the manager could then
  undo a Stop made on the box. Fixed: after such a break these changes reach
  the manager within about a second, also those made during the break and in
  the seconds before the box noticed it, and the manager keeps them. Changes
  made on the manager reach the box as before. When you update: a box that is
  in that state now holds its changes only in memory, and the update
  restarts its engine with the manager's values. Before updating a box,
  compare its dashboards with the manager's and set again on the manager what
  differs, or restart the manager first: every box then reconnects and sends
  what it held.
- **A box's reconnect to the manager no longer shows a false "Restart
  pending", nor takes away the settings its modules run with.** A module
  runs each setting the manager never stored at its default (Ingest Offset,
  Per-PID Trim and Smoothing Cooldown on the inputs, among others). Each time
  a box reconnected to the manager after an outage, it dropped those
  settings again from its modules, its own dashboards and its Local Control
  Panel (about 20 on FRA-Master01 on 2 November), and a module with a list
  setting whose entries lacked a field (a RIST Input's links, a transcoder's
  renditions) could show "Restart pending" with nothing to apply. Streams ran
  on unchanged, but a restart for that badge was a needless interruption.
  Fixed: a reconnect applies only what was really changed, on the manager or
  on the box, during the outage; the modules keep their defaults, the box's
  dashboards keep showing them, and "Restart pending" means a change waits
  for a restart.
- **An audio volume above 150 % set with a wider Volume Range now survives an
  engine restart.** On Audio Input (302M) and Audio Output (302M), and on the
  deprecated Audio Input, Audio Output, Audio Encoder and Audio Decoder, a
  volume above 150 % (which a Volume Range of 200, 300 or 500 allows) went back
  to 100 % at every engine restart, while the manager kept showing the value
  set: on a test box an ATEM's audio input set to 500 % ran at 100 % after a
  restart. Fixed: the engine checks a volume against the module's Volume Range
  at a restart, as the manager does when it is set, so the module starts at
  the value set. Lowering Volume Range in a module's settings now brings a
  volume above it down to the new range, saved with it. A volume left above
  its range all the same (in a profile saved before this release, for one)
  starts at the top of the range, and a number setting stored past its
  minimum or maximum, and otherwise valid, starts at that limit instead of
  its default: an Audio Encoder bitrate above 320 kbps with AAC starts at
  320 kbps, as before. A number inside a list (an Audio Transcoder
  rendition's bitrate) is left to its module, as before.
- **A setting changed in the panel but not saved yet is no longer lost when
  another setting of the same module changes.** A setting that applies at
  the module's restart waits in a module's settings panel for Save (typed and
  confirmed, picked from a list or switched). It went back to its saved value,
  without a word, whenever another setting of the same module changed: a live
  setting moved in the same panel (a volume slider), in the module's
  right-click menu or on a dashboard, or a change by someone else. Fixed: what
  you changed stays until you save or close the panel, the other settings
  follow the changes made elsewhere, and Save writes what you changed. A
  setting changed by you and by someone else before you save keeps yours.
  Opening another module in the panel still drops unsaved changes, as before.
- **Device Manager: a change you have not saved yet is kept when the device
  sends its settings again.** The Device Manager page receives the device's
  settings again whenever the connection comes back, when another browser
  saves, and when the Device Manager service restarts. Each time, it used to
  throw away any change you had made but not saved yet. Now your change
  stays, and every setting you did not touch shows the device's value, so
  Save sends your change together with the others. Text you are still typing
  stays in its box, and a new manager profile you have not saved stays too.
  "Settings saved successfully" appears only in the browser that saved. The
  firewall dialog's Close no longer puts back rules that another browser has
  since saved, and one click closes it after a port it refused. On the Logs
  and PTP pages, a box no longer jumps when a message appears under it.
- **A change made on one module's settings is no longer written to another
  module when the panel switches quickly.** A slider in a module's settings
  panel writes as it moves, and some settings (an encoder's bitrate, Audio
  Processing's and Audio Dynamics' controls, a stream URL) wait until you
  stop: the last change went out up to 0.8 s later, to whichever module the
  panel showed by then. Opening another module in that moment wrote your
  change into that module's setting of the same name, or wrote its own value
  again and lost yours. The same could happen with a slider in a module's
  right-click menu, with a fader or slider on a dashboard when the dashboard
  changed under it mid-drag, and with an image still uploading when another
  module was opened. Fixed: a change goes to the module it was made on, at
  once when you move on. An image that finishes uploading after you moved on
  is set on neither module: upload it again on its own.
- **Lowering a Volume Range from a dashboard brings the volume down with
  it, and a setting the manager refuses is shown.** A Volume Range lowered
  under the volume from a dashboard (a dropdown, a button), a script or the
  router's own screen left the volume above the new range, and every Save in
  that module's settings then failed on it without a word: the slider jumped
  back and nothing said why. Fixed: whoever lowers a Volume Range, or picks a
  codec with a lower bitrate limit (AAC on Audio Encoder), the manager brings
  the setting down to the new limit in the same change, as the settings panel
  already did; Save sends only the settings you changed; and a change the
  manager still refuses says which setting and why, at the foot of the
  manager's screen, over a dashboard control, or under a dashboard button.
- **A context-menu or slider change is written once, not twice.** A value
  set in a module's right-click menu (Input Volume, by its slider or typed
  into its box) was sent to the router twice, the same value a tenth of a
  second apart. A slider in a module's settings panel, in its right-click
  menu or on a dashboard did the same when moved and moved back within that
  moment, and a slow drag of a dashboard fader or slider that moves in steps
  sent each value several times. Fixed: each change is sent once.
- **Stream secrets and passphrases no longer appear in the logs.** Each start
  of a RIST input or output wrote its passphrase into the box's log in plain
  text, and an SRT input's or output's passphrase went there the same way, so
  anyone who could read the log, download it from the Device Manager's Logs
  page or open a saved copy could read the stream's secret. Fixed: the box's
  log, the manager's log list and a module's error text show `<redacted>` in
  its place, and the stream still uses the real value. The same holds for a
  password in a URL (`user:password@`), a signed URL's token or signature, a
  stream key in an RTMP URL and an access token. Lines written before the
  update keep what they held until the log rotates. A module's settings still
  show its passphrase to whoever can open them, as before.
- **A listener in Engine Comms can be moved to one address without an
  'address in use' error.** Moving a listener's port from all interfaces to
  one address, or back, was refused with "Could not bind listeners: bind
  EADDRINUSE …" and nothing changed; so was swapping ports or addresses
  between two listeners. Fixed: such a change applies. As with any change
  there, every router reconnects to the manager within about a second:
  meanwhile the manager shows it offline and its modules stopped, though they
  keep running, and its log list in the manager starts afresh. A router that
  reached the manager on that port through another of the manager's
  addresses loses that path until the port moves back (one with another path
  stays connected through it). Applying the listeners unchanged changes
  nothing, and no router reconnects.
- **An SRT passphrase may contain any character.** SRT Input and SRT Output
  handed the passphrase and the Stream ID to the stream as typed, and some
  characters were lost on the way without a word: a `#` or an `&` cut the
  passphrase short (a `#` also lost the Key Length set after it), a `\` was
  dropped, a `%` followed by two of the digits 0-9 and letters A-F became
  another character, a `%` not followed by them left no passphrase at all, and
  a `"` followed by a space stopped the module from starting. Two routers given
  the same passphrase cut it alike and could still connect, while equipment of
  another make refused it as the wrong passphrase; a Stream ID was cut the same
  way. A RIST passphrase was cut at an `&` the same way, and a RIST link's CNAME
  with a space or a comma in it stopped the module from starting (one with an
  `&` was cut).
  Fixed: the passphrase, the Stream ID and the CNAME arrive exactly as typed,
  whatever characters they hold. When you update: a link between two routers
  whose SRT passphrase holds a `#`, an `&`, a `\` or a `%`, or whose RIST
  passphrase holds an `&`, ran on the shortened passphrase until now; update
  both routers together, or the link stops until the second one runs this
  release.
- **Each input keeps one row in the timing popup, and its number.** The
  MPEG-TS Muxer listed a row per stream as well as one per input ("Input 4
  timing: demux_0_video"), numbered afresh at every restart, and an input
  whose source had stopped stayed "present"; N-1 Audio Mixer (302M) and
  Audio Processing listed their internal stages as inputs; and an input
  whose source module was stopped while still connected vanished from a
  mixer's popup with no warning. Now every input has one row, numbered like
  its pin or its place and named by the module feeding it; an input whose
  source stops shows State absent, with the "silent" warning and under
  **Waiting for**; and an input connected while the module runs takes the
  next number, so no other input changes number.
- **The engine's local API answers only the box itself.** The engine's local
  API (port 3001), which the Device Manager's Manager Profile page uses, now
  listens on the box's own loopback addresses (127.0.0.1 and ::1) and nowhere
  else, and refuses any request that does not come from the box itself. It no
  longer sends CORS headers, as no web page calls it. The Device Manager works
  as before. A script that called the API from another computer must now run
  on the box, for example over SSH.
- **Teletext subtitles are on time from the first page.** After Teletext
  Subtitles started, its first pages were timed off its demuxer until the
  module had matched the stream's own timing (about a second late on the OCC
  feed), with the warning "content time unavailable yet — tsdemux time used".
  Now every subtitle starts at its page's time in the stream from the first
  page on, and that warning is gone.

## Unreleased — house-clock timing, Phase 0 (2026-10-13)

One RAUC bundle carrying the image and the app. The app's time-sync wait,
the lateness display and the Device Manager's clock status all depend on
this image: do not hot-deploy this app onto a box running an older image
(it would find no `mr-clockstate` and no chrony, start every module at once
and show no lateness).

**Time**

- **chrony is the only NTP daemon.** htpdate and systemd-timesyncd are
  removed from the image. chrony slews the clock continuously, at most
  100 ppm, so the house clock stays disciplined for as long as the box can
  reach an NTP server; it steps the clock only when it is more than 1 s off
  (at start-up, or back from a long time offline), and each such step makes
  the engine re-latch its epoch once. It also sets the kernel TAI−UTC offset
  (37 s) from the image's leap-second list; until now every box ran with
  that offset at 0.
- **A box that boots offline is not marked degraded.** The boot-time wait
  for NTP gives up after 30 s with one warning in the journal (`no NTP sync
  after 30 s - continuing unsynchronised; the clock will step when NTP is
  reachable`). When the uplink comes back, chrony retries its servers at
  once and steps the clock if it is more than 1 s off.
- **NTP servers are set on the Device Manager's Time page** (the PTP page,
  renamed; `/ptp` still gets you there). Default: `pool.ntp.org`. Up to 8
  host names or addresses; servers offered by the DHCP lease are used as
  well and listed read-only beneath. The Clock card shows which daemon owns
  the clock, whether it is synchronised, the estimated error, how far the
  system time is fast or slow of NTP time, the kernel TAI−UTC offset (red
  when 0), frequency and chrony's sources.
- **"Synchronised" on the Time page uses the engine's own test** (error
  bound under 1 s), so it no longer reads synchronised for a moment when
  PTP starts on an unset clock.
- **chrony and PTP never steer the clock together.** On a box set to "Never
  become grandmaster", enabling PTP stops chrony and disabling PTP starts
  it. A box that may become grandmaster keeps chrony while it is the
  grandmaster: chrony keeps its time from NTP, PTP serves that time to the
  others, and the box announces its time as traceable only while chrony is
  synchronised. The moment a better grandmaster appears, PTP steers the box;
  once that grandmaster has gone, chrony takes it back after a short hold.
  At boot such a box waits up to 30 s for NTP and steps its clock once
  before it serves PTP. Which box becomes grandmaster is still decided by
  its PTP Priority alone. The PTP setup now writes the kernel TAI offset
  before ptp4l starts.
- **The Time page shows who keeps a grandmaster's time.** On a grandmaster
  it names the owner "chrony (NTP), served over PTP", and the PTP card's new
  **Time source** row shows what the elected grandmaster announces, e.g.
  "NTP · traceable", or "Internal oscillator · not traceable" for a
  grandmaster without NTP. The PTP card now also reads boxes on ST 2059-2's
  domain 127, where port state and grandmaster showed "—".
- **The engine waits up to 30 s for time sync at start.** Modules start as
  soon as the clock is synchronised (the kernel's error bound under 1 s)
  and the TAI offset is set; on a box that boots offline they start after
  30 s with a warning in the log, and the engine is marked *untraceable*
  until sync arrives, at which point it re-latches its epoch by itself,
  once: a clock step at boot, the TAI offset and the sync that follow count
  as one move. The manager, the local API and the panel are reachable
  during the wait and show it. The engine card and header carry a clock
  indicator: green traceable, amber waiting (or synced with the TAI offset
  unset), red not synchronised; hover it for the source, error, TAI−UTC
  offset and epoch. On a PTP grandmaster the source reads chrony, with
  chrony's reference and error, because chrony disciplines the time the box
  serves; a clock step re-reads the source at once instead of at the next
  10 s poll.
- **A box that loses its NTP server turns untraceable after 16 to 33
  minutes**, when the kernel's error bound passes 1 s, and green again at
  the next sync. Its epoch is kept, so nothing restarts. A PTP grandmaster
  announces itself not traceable at the same moment.
- **AES67 output** takes its PTP epoch from the engine's clock and restarts
  once when the epoch moves (a clock step); it free-runs, and says why,
  while the clock is untraceable.

**Lateness on every module**

- Every module shows, in its stats popup, how late its output is against
  the house clock and how much latency it adds per input, in ms, each
  input named by the module feeding it. Outputs also show decode latency,
  presentation delay, device latency (one refresh of the display mode on
  video outputs, marked "60 Hz assumed" when the mode is unknown) and
  render lateness. A module with two or more outputs, such as the TS
  Splitter, also shows each output's lateness. Modules in the PipeWire
  graph (Audio Input, Audio Output, N-1 Audio Mixer, Audio Dynamics) show
  PipeWire's latency instead.
- The grey badge on the module face shows the render lateness on the
  outputs that render (Video Player, Audio Decoder, Audio Output (302M)),
  PipeWire's latency on PipeWire-graph modules and the output lateness on
  everything else, network outputs included.
- These are **labelled numbers with no alarm**: no threshold, no warning,
  no setting. Alarms come in a later release once the fleet's numbers are
  known.
- How to read them in this release: inputs read near 0 ms (stamps are
  still anchored at arrival) and outputs are dominated by the playout
  offset D. The numbers become source-natural in Phase 1 and D-free in
  Phase 4.
- Dashboards and the LCP get the same values with no change: the `timing`
  section, one `timing-in-<n>` per input, one `timing-out-<n>` per output
  on modules with two or more bus outputs, and the `lateness` badge. An
  input keeps its number while it is dark, so a widget bound to
  `timing-in-2` does not switch to another input; it shows *Missing* until
  its input reports again. Adding an input can renumber the inputs after
  it. Output numbers count only the outputs reporting and can shift.

**Logs**

- System log lines (chrony, phc2sys, sshd, `logger`) now reach the journal:
  BusyBox's syslog daemon is removed from the image, so read them with
  `journalctl`; `/var/log/messages` is no longer written.
- PTP logs one servo summary every 16 s instead of every second.
- The engine no longer logs the clock sidecar's once-a-second samples. At
  debug level they made up about two thirds of the engine's journal lines
  and pushed boot logs out of the 32 MB journal within about 2 hours. Every
  clock decision is still logged, and a sidecar line the engine cannot read
  is logged at most once a minute.

**Removed**

- The `MR_TIME_SYNC_CONTRACT` environment switch. Every pipeline runs on the
  house clock; a drop-in setting it has no effect.
- The Audio Decoder's `clockSync` setting. A stored value is ignored.
- The PTP "displaced time services" record on `/data`; it is deleted once
  on first start.

**Rollback** is a previous release installed from the Device Manager; there
is no in-app switch.
