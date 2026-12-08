# Media Router — Plugin Development Guide

Plugins extend Media Router with new media processing capabilities. Each plugin is a self-contained directory in `plugins/` with a manifest, engine module, and optional UI components.

## How Plugins Work — the Big Picture

The architecture behind everything in this guide is locked by the ADRs in
[`docs/adr/`](../docs/adr/README.md) — read those first when you plan to
change *how* plugins work rather than add one.

**Two kinds of plugin folder** (ADR-0001):

- **Module plugins** — `package.json` has a `mediaRouter` manifest → they
  appear in the Manager UI's Add Module panel and can be placed on the
  routing canvas (`srt-input`, `ts-splitter`, …).
- **Library plugins** — `package.json` has NO `mediaRouter` manifest → the
  loader skips them, the GUI never shows them, but their code (C++, python,
  shared assets) fully participates in build and runtime resolution. Named
  `<domain>-core`: `unixfdbus-core` (GstUnixFd bus transport), `mpegts-core`
  (MPEG-TS packet core + its python reference spec, and the TypeScript
  `descriptorsFromEsInfo`/`isoLanguage` reader for the PMT `esInfo` hex the
  runner reports), `rist-core` (librist
  bindings), `aes67-core` (SAP/SDP + the TAI clock), `audio-302m-core` (the
  shared SMPTE-302M TypeScript helpers).

Not every plugin lives in this repo: product-specific plugins may be owned by
the consuming product's repo (under its `media-router-plugin/` folder) and
injected into `plugins/` by the Yocto image build (ADR-0004). If a deployed
image shows a plugin you can't find here, check the owning product's repo.

**Discovery & lifecycle.** At engine startup `PluginLoader` scans every
`plugins/*/package.json`: validates the manifest, filters by architecture,
and dynamically imports the class named by `manifest.engine` (a
`GstPluginBase` subclass). Loaded manifests are sent to the manager, which
renders the Add Module panel from them. When a user adds a module, the
engine's `ModuleManager` instantiates the class; `buildPipeline(config)`
returns a GStreamer pipeline string executed by the python gst runner — or
`null` for modules that instead spawn their own native child or CLI tool.
Plugins depend on `@media-router/engine`; the engine never imports plugin
code (ADR-0002).

**What builds what:**

| Code | Where | Built by |
|---|---|---|
| TypeScript engine module | `<plugin>/engine/` | `pnpm build` (per-plugin `tsc`) |
| Vue UI components | `<plugin>/ui/` | manager-ui build |
| C++ tools | `<plugin>/native/<tool>/` | root `make native` (auto-discovered, zero registration) |
| Python sidecars/modules | `<plugin>/py/` | nothing — shipped as source |
| Cross-language tests | `<plugin>/tests/` | `pnpm test` (vitest) |

At runtime, native binaries and python scripts resolve scoped to the
requesting plugin, and installed images keep the same per-plugin namespacing
under `/usr/libexec/media-router/<plugin>/` (ADR-0003). Details in
"Native & Python code in plugins" below.

## Directory Structure

```
plugins/
└── my-plugin/
    ├── package.json          # Manifest + dependencies
    ├── tsconfig.json         # TypeScript config
    ├── engine/
    │   └── MyPluginModule.ts # Engine-side GStreamer pipeline logic
    ├── native/               # optional: C++ tools (see "Native & Python code in plugins")
    ├── py/                   # optional: python sidecars / runner-importable modules
    └── tests/                # optional: cross-language test suites
```

## Quick Start

### 1. Create the plugin directory

```bash
mkdir -p plugins/my-plugin/engine
```

### 2. Create `package.json` with manifest

```json
{
    "name": "@media-router/plugin-my-plugin",
    "version": "2.0.0",
    "private": true,
    "description": "Short description of what this plugin does",
    "mediaRouter": {
        "pluginId": "my-plugin",
        "displayName": "My Plugin",
        "description": "Longer description shown in the Add Module panel",
        "category": "protocol",
        "color": "#3b82f6",
        "icon": "radio",
        "architectures": ["arm64", "x86_64"],
        "ports": [],
        "configSchema": {},
        "engine": "./engine/MyPluginModule.ts"
    },
    "dependencies": {
        "@media-router/engine": "workspace:*"
    },
    "scripts": {
        "build": "tsc",
        "typecheck": "tsc --noEmit"
    }
}
```

### 3. Create `tsconfig.json`

```json
{
    "extends": "../tsconfig.plugin.json",
    "compilerOptions": {
        "outDir": "./dist",
        "rootDir": "./engine"
    },
    "include": ["engine"]
}
```

### 4. Create the engine module

```typescript
import { GstPluginBase, type PipelineDescription, type ModuleServices } from '@media-router/engine';

export class MyPluginModule extends GstPluginBase {
    async onInit(config: Record<string, unknown>, services?: ModuleServices): Promise<void> {
        await super.onInit(config, services);
    }

    buildPipeline(config: Record<string, unknown>): PipelineDescription | null {
        // Return null if the module should be idle (e.g. no connection yet)
        const pipeline = 'audiotestsrc ! fakesink';
        return { pipeline };
    }
}
```

### 5. Install and run

```bash
cd v2
pnpm install    # Creates workspace symlinks
pnpm build      # Compiles everything
```

The plugin will automatically appear in the Manager UI's "Add Module" panel.

---

## Picking a Starting Point

Don't start from a blank file — copy an existing plugin whose architecture matches what you're building, then change the parts you need. Each row below points to a plugin that's already wired to the right base patterns:

| Building... | Start from | Why |
|---|---|---|
| A GStreamer pipeline that consumes/produces audio | `audio-decoder` or `audio-encoder` | Simple `buildPipeline` + UDP I/O + stats polling |
| A network ingress/egress plugin | `srt-input` / `srt-output` | Bus-channel allocation, per-caller stats, badges |
| Plain MPEG-TS over IP (UDP/RTP) to/from a real NIC | `mpegts-ip-input` / `mpegts-ip-output` | `buildNetUdpSrc`/`buildNetUdpSink` (interface + TTL, full 224.–239. multicast), raw/RTP encapsulation, `tee` fan-out, `trackThroughput` bitrate |
| A plugin that owns a hardware device (audio source/sink, V4L2, DRM) | `audio-input` / `audio-output` | `static registerServices` for device provider, watchdog hooks |
| A CLI-tool wrapper (returns `null` from `buildPipeline`) | `rist-input` / `rist-output` | `ProcessManager` lifecycle, stderr parsing |
| A Node-library wrapper that emits MPEG-TS + auto-detects config from the source | `hls-player` | Spawns a Node child running an ESM library (hls-pipe) via dynamic `import()`, publishes paced MPEG-TS on the bus via the fan-out sidecar, probes the source and reports `fieldOptions` |
| A PipeWire-only plugin (no GStreamer) | `n1-mixer` | Per-port PipeWire nodes via `getPipeWireNodeForPort` |
| A multi-port plugin with variable port count | `ts-splitter` (1→N) / `mpegts-muxer` (N→1) / `n1-mixer` | `getDynamicPorts(config)` |
| A bus-native N→1 audio processing plugin (302M in/out, per-connection channel maps) | `audio-mixer` | `buildAudioMixInput` fan-in + `build302mEncodeBranch`, `probe302mSupport()` gating, shared `applyVolumeLiveUpdate` fader, `ThroughputPoller` badge |
| A DSP chain plugin (LADSPA stages, live parameter control, a sidechain input) | `audio-processing` | Optional stages assembled into one chain, `findLadspaElement` per enabled stage, live writes guarded by which stages actually exist, ducking in the plugin's own native element (`native/mrducker`) on content time |
| A plugin that probes hardware at load time to populate its manifest | `video-encoder` (HW encoders) / `audio-encoder` (codec capability) | `static initManifest(manifest)` |

The Quick Start example above is a minimal skeleton — for anything non-trivial, copying a real plugin will save more time than reading docs.

---

## Manifest Reference (`package.json` → `mediaRouter`)

| Field | Type | Required | Description |
|-------|------|----------|-------------|
| `pluginId` | `string` | Yes | Unique identifier (e.g. `"srt-input"`) |
| `displayName` | `string` | Yes | UI display name |
| `description` | `string` | Yes | Description for the Add Module panel |
| `category` | `string` | Yes | Palette group. Shipped today: `"input"`, `"output"`, `"protocol"`, `"codec"`, `"processing"`, `"utility"`, `"deprecated"`. See "Categories and palette order" |
| `color` | `string` | No | Hex color for module accent (left border + icon tint). E.g. `"#3b82f6"` |
| `icon` | `string` | No | Lucide icon name in kebab-case. E.g. `"mic"`, `"volume-2"`, `"radio"` |
| `architectures` | `string[]` | Yes | Supported platforms: `["arm64", "x86_64"]` |
| `ports` | `Port[]` | Yes | Input/output port declarations |
| `configSchema` | `object` | Yes | JSON Schema for module settings |
| `statusSections` | `Section[]` | No | Status data sections (stats popup) |
| `faceWidgets` | `FaceWidget[]` | No | Declarative widgets rendered on the module card (see "Module Face — Declarative Widgets") |
| `interlock` | `boolean` | No | Eligible for interlock (exclusive-mute) groups. Requires a live-updatable boolean `audioEnabled` in configSchema |
| `resizable` | `boolean \| ResizableBounds` | No | User can resize the module card on the routing view. See "Resizable Modules" |
| `lcpType` | `string` | No | Makes the module visible on the Local Control Panel. Any truthy value works — the presence is what matters, not the value. Only needed for plugins that want LCP visibility *without* shipping a `ui/LcpStrip.vue`; plugins with a strip component are auto-detected and don't need this field. See "Plugin UI Components → LCP visibility". |
| `engine` | `string` | Yes | Path to engine module `.ts` file |

### Categories and palette order

`category` is only a grouping key for the Add Module panel. `AddModulePanel.vue`
renders the known ones in a fixed order — **Input, Output, Protocol, Codec,
Processing, Utility** — and then sweeps up everything else into trailing groups
of its own, so a category the panel has never heard of appears at the bottom
rather than silently vanishing (that regression is why the sweep exists: see the
2026-07-18 entry in `docs/TodoNotes.md`, where `input`/`output` were missing from
the list and the 302M plugins were unreachable, search included).

`"deprecated"` is deliberately NOT in the ordered list — it rides the trailing
sweep, which is what puts the **Deprecated** group last, below everything an
operator should be reaching for. It has a label of its own so it doesn't render
as a bare id. Use it for a plugin that is superseded but still loadable for
existing profiles — today `audio-decoder`, `audio-dynamics`, `audio-encoder`,
`audio-input`, `audio-output`, `n1-mixer`.

An empty group is not rendered, so shipping no plugins in a category costs
nothing. `PluginManifest.category` in `packages/shared-types` carries the same
list as a union, but nothing narrows on it — the trailing sweep is what actually
keeps a new category safe, so the union going stale is a documentation gap
rather than a runtime failure. Update both when you add one.

### Color and Icon

Each module on the routing canvas shows a colored accent bar and icon in the header.

- **`color`**: Any CSS hex color. Used for the left border accent and icon tint.
- **`icon`**: Any icon name from [Lucide Icons](https://lucide.dev/icons/) in kebab-case.

Common icon examples:
| Icon name | Description |
|-----------|-------------|
| `mic` | Microphone (audio input) |
| `volume-2` | Speaker (audio output) |
| `upload` | Upload/encode |
| `download` | Download/decode |
| `radio` | Radio/broadcast |
| `wifi` | Wireless/streaming |
| `cast` | Cast/multicast |
| `tv` | TV/display |
| `film` | Video |
| `music` | Music/audio |
| `activity` | Waveform/monitoring |
| `gauge` | Meter/levels |
| `shuffle` | Mixer/routing |
| `git-merge` | Muxer |
| `git-branch` | Demuxer/splitter |

---

## Ports

Ports define what a module can connect to. Each port has a direction, stream type, and connection limits.

```json
"ports": [
    {
        "id": "audio-in",
        "direction": "input",
        "streamType": "audio/pcm",
        "label": "Audio In",
        "maxConnections": 1
    },
    {
        "id": "mpegts-out",
        "direction": "output",
        "streamType": "muxed/mpegts",
        "label": "MPEG-TS Out",
        "maxConnections": -1
    }
]
```

### Port Fields

| Field | Type | Required | Description |
|-------|------|----------|-------------|
| `id` | `string` | Yes | Unique within module (e.g. `"audio-in"`) |
| `direction` | `"input"` or `"output"` | Yes | Data flow direction |
| `streamType` | `string` | Yes | Stream type — determines valid connections |
| `label` | `string` | Yes | Display label on the module node |
| `maxConnections` | `number` | No | Max connections: `-1` = unlimited (default), `0` = disabled/hidden, `1+` = fixed limit |
| `userConfigurable` | `boolean` | No | If true, user can change `maxConnections` at runtime (e.g. N-1 mixer) |
| `acceptsAnyTs` | `boolean` | No | Display hint for inputs that meaningfully consume EITHER TS family (muxed TS or 302M — e.g. the audio-transcoder's decode input): the UI renders the dot half muxed-orange / half 302M-cyan. Don't set it on plain TS transport pins |
| `acceptsStreamTypes` | `string[]` | No | Exact-match accept list for an input — opts out of TS-family leniency where family-compatible wiring is a dead end (e.g. ts-splitter: `["muxed/mpegts"]` — a 302M stream is valid TS but has nothing to split). Enforced by the engine, mirrored with a toast reason in the UI. Don't set it on TS transport pins (SRT/RIST/IP outputs must keep accepting 302M) |

### Stream Types

| Type | Routing | Description |
|------|---------|-------------|
| `audio/pcm` | PipeWire loopback | Raw audio between PipeWire nodes |
| `audio/302m` | Bus (unixfd) | SMPTE-302M PCM-in-MPEG-TS — timeline-preserving audio (valid TS on the wire) |
| `audio/opus` | Reserved | Encoded Opus audio |
| `audio/aac` | Reserved | Encoded AAC audio |
| `muxed/mpegts` | Bus (unixfd) | MPEG-TS container (audio, video, subs) |
| `video/raw` | Reserved | Raw video frames |
| `video/h264` | Reserved | Encoded H.264 video |
| `video/h265` | Reserved | Encoded H.265/HEVC video |
| `text/subtitle` | Reserved | Subtitle streams |
| `data/generic` | Reserved | Generic data/metadata |

### Connection Rules

- Only `output` → `input` connections are allowed (but users can drag from either side)
- Stream types must match (`audio/pcm` ↔ `audio/pcm`, `muxed/mpegts` ↔ `muxed/mpegts`) —
  the shared rule is `streamTypesCompatible()` in `@media-router/shared-types`
- Exception — the **TS family**: `audio/302m` ↔ `muxed/mpegts` wire in both directions
  (302M is valid MPEG-TS, so it rides SRT/RIST/UDP transports). Ports that want
  stricter intake declare `acceptsStreamTypes` — the 302M mixing/output pins take only
  `audio/302m`-declared sources (route a muxed TS through an Audio Transcoder first)
- Cross-type connections are otherwise blocked (use encoder/decoder to bridge)
- `maxConnections` is enforced on both source and target ports — it is the PLUGIN's
  declaration of what its input can consume (`1` on every muxed/mpegts input: two TS
  streams on one pin are never meaningful; `-1` only where the pipeline actually sums
  its sources). The router core stays policy-free — declarations describe transport,
  not content (an SRT input's `muxed/mpegts` output may well carry 302M from a remote
  device), so only the plugin can know what's mixable
- Rejected connections surface a reason via toast in the routing editor
  (`validateConnection` in `useGraphSync`) — any new wiring rule must return a
  human-readable reason, not silently `false`
- An INPUT port with `maxConnections: -1` and `streamType: audio/302m` can receive N
  sources — consume them with `getModuleBusSources(id).filter(s => s.sinkPortId === ...)`
  and feed `buildAudioMixInput()` (see "Shared 302M audio helpers" — it ships in the
  `audio-302m-core` library plugin) for implicit timeline-true mixing
- Per-connection **channel maps** work on `audio/302m` edges like on `audio/pcm` ones
  (same `ChannelMapEntry[]`, same context menu): the map renders as an
  `audioconvert mix-matrix` on that connection's decode branch — mono→stereo,
  stereo→mono, channel picking, and per-channel gain (which pw-links never honoured).
  A map edit re-executes the edge (consumer restart)

### UI Indicators

| `maxConnections` | Handle | Indicator |
|------------------|--------|-----------|
| `0` | Hidden | Port not shown |
| `1` | Single dot | No indicator |
| `2+` | Single dot | Number shown |
| `-1` (unlimited) | Single dot | ∞ symbol |

---

## Config Schema

Uses JSON Schema to define user-configurable settings. The Manager UI auto-generates a settings form.

Each property renders as a heading plus a control. The heading is the JSON Schema `title` when given, otherwise the key split into words (`ingestOffsetMs` → "Ingest Offset Ms"); set `title` whenever the key reads badly (units, acronyms). `description` is **not** shown inline — it appears in a "?" popover next to the heading, so keep it to one short sentence: what the setting does, plus at most one hint (when to raise or lower it). A manifest test caps descriptions at 120 characters and titles at 40. Longer background belongs in the plugin's README.

```json
"configSchema": {
    "type": "object",
    "properties": {
        "device": {
            "type": "string",
            "default": "",
            "title": "Audio source",
            "description": "Device to capture from",
            "x-deviceType": "source"
        },
        "codec": {
            "type": "string",
            "enum": ["opus", "aac"],
            "default": "opus",
            "description": "Audio codec"
        },
        "bitrate": {
            "type": "number",
            "minimum": 6,
            "maximum": 510,
            "default": 128,
            "description": "Any bitrate in kbps (Opus 6-510, AAC 32-320); 48-64 is enough for speech.",
            "x-liveUpdatable": true,
            "x-debounceMs": 300,
            "x-maxBy": { "field": "codec", "map": { "opus": 510, "aac": 320 } }
        },
        "frameSize": {
            "type": "number",
            "enum": [2.5, 5, 10, 20, 40, 60],
            "default": 20,
            "description": "Opus frame size in ms",
            "x-showWhen": "codec=opus"
        },
        "volumeMax": {
            "type": "number",
            "enum": [100, 150, 200, 300, 500],
            "default": 150,
            "description": "Maximum volume slider range (%)"
        },
        "volume": {
            "type": "number",
            "minimum": 0,
            "maximum": 150,
            "default": 100,
            "description": "Volume (%)",
            "x-widget": "slider",
            "x-step": 1,
            "x-live": true,
            "x-maxFrom": "volumeMax"
        }
    }
}
```

**A secret is marked by its name.** A setting that holds a secret (a passphrase, a password, a token, a key) is named so: its key, case, `-`, `_`, `.` and spaces aside, ends in a word such as `secret`, `passphrase`, `password`, `token`, `apiKey`, `secretKey`, `streamKey`, `privateKey`, `encryptionKey`, `signature` or `credential` (the full list, with the few short names it also takes such as `psk` and `user-pw`: `isSecretKey` in shared-types' `redact.ts`). Every log line, launch string and runner message the engine and the manager write passes one redaction step (B-109) that shows such a value as `<redacted>`, as it does an element property or URI parameter of such a name (`secret="…"`, `?passphrase=…`), a URI's `user:password@` and an RTMP stream key; the pipeline gets the real value. `manifestHelpText.test.ts` lists the settings so marked: add a new one there.

### Custom Schema Extensions

| Extension | Type | Description |
|-----------|------|-------------|
| `title` | `string` | (standard JSON Schema) Field heading. Defaults to the humanized key. Also used as the label of `x-contextMenu` entries and array-item fields. |
| `description` | `string` | (standard JSON Schema) Help text in the field's "?" popover. One short sentence, ≤ 120 characters. |
| `x-deviceType` | `string` | Device type to populate dropdown from (e.g. `"audio-source"`, `"audio-sink"`, `"video"`, `"drm-connector"`). Plugin must register a matching `DeviceProvider` via `registerServices`. |
| `x-optionsFrom` | `string` | Renders the field as a **multi-select** whose options come from the module's pushed `fieldOptions[<key>]` (set at runtime via `this.setFieldOptions(key, options)`). Use for options discovered from the configured source rather than a fixed enum — e.g. `hls-player` probes the playlist and reports detected audio / subtitle languages. The stored value is a string array. |
| `x-widget` | `"slider"` \| `"imageUpload"` \| `"graph"` | `"slider"` renders a range slider instead of a number input. `"imageUpload"` (string-valued field) renders a file picker that uploads via the `plugin:upload` RPC and stores the resulting absolute path; preview thumbnail loaded back through `plugin:upload-get`. `"graph"` renders plot data the module publishes — see [Graph status fields](#graph-status-fields-x-widget-graph). |
| `x-graph` | `{ section, key, height? }` | **(`x-widget: "graph"` only)** Which status field carries the plot — `statusData[section][key]`, published with `setStatusGraph()`. `height` is the plot height in SVG units (default 150). |
| `x-step` | `number` | Step value for slider |
| `x-live` | `boolean` | Send value changes immediately (no Apply button needed) |
| `x-liveUpdatable` | `boolean` | Mark as live-updatable (same as `x-live`) |
| `x-debounceMs` | `number` | Live-update strategy for slow underlying APIs: only fire after the value has been idle for N ms (default is a 50 ms throttle that fires the first change immediately). Use for sliders where each change is expensive — e.g. `"x-debounceMs": 300` on video bitrate so the encoder isn't reconfigured on every pixel of slider drag. |
| `x-maxFrom` | `string` | Key of another setting whose value (when it holds a number) is this field's maximum, ahead of `x-maxBy` and `maximum`. One rule, shared-types' `settingMaximum` (exported by its browser entry too), called by the manager's write check and its value descriptors (so dashboards), a router's own tree, the engine's check at a module's start (a stored value past a bound starts at that bound, B-103) and, in the manager UI, the settings form (its slider and typed box), the module's right-click menu and array items. The local panel's mixer strip reads `volumeMax` itself (150 when unset): the LCP is sent no schema. A write of the source, from any writer (the settings form, a dashboard, a script, a router's own screen), brings a stored value of this field above the new maximum down to it in the same write (the manager's patch router, shared-types' `dependentsOverMaximum`, B-107); the settings form does so at once in its copy, which Save writes with the source |
| `x-enumBy` | `{ field, map }` | Field-dependent dropdown options (e.g. `{ "field": "codec", "map": { "opus": [...], "aac": [...] } }`) |
| `x-maxBy` | `{ field, map }` | Field-dependent max for number inputs (e.g. `{ "field": "codec", "map": { "opus": 8, "aac": 6 } }`), read by the same rule as `x-maxFrom` in the same places; a write of `field` brings this field down likewise, from any writer |
| `x-showWhen` | `string` | Only show field when condition matches (e.g. `"codec=opus"`; `"key=a,b"` matches either). Keep it to **one clause**: older manager UIs split it on `=` only, so a `&`-joined rule never matches there and the field stays hidden. Put further conditions in `x-requires` |
| `x-requires` | `string` | Further conditions, all of which must match as well as `x-showWhen`: `x-showWhen`'s form, clauses joined by `&` (e.g. `"encoderImpl=va,software,auto&codec=h264,h265"`), and alternatives joined by `|`, any of which may match (e.g. `"encoderImpl=software,auto&codec=h264,h265|encoderImpl=va&codec=h264"`). Read only by manager UIs that know it; older ones ignore it and show the field by `x-showWhen` alone, so use it for "only where the encoder honours it" conditions that are safe to drop. List `auto` in an `encoderImpl` clause: it only stays `auto` when the host's resolution is unknown (engine not probed yet), and the field should show then |
| `x-autoBy` | `{ field, map }` | What this field's `auto` value resolves to, by another field's value (e.g. `{ "field": "codec", "map": { "h264": "software", "h265": "va" } }`). Before matching `x-showWhen` / `x-requires`, the UI reads `auto` as `map[<field's value>]` (`auto` kept when unmapped), and so does a value the property's `x-enumBy` doesn't offer for that field's value (the engine replaces an impl the host lacks). Written at runtime by `ProbedEncoders.applyToManifest` on `encoderImpl` (top level and `renditions` items), not by hand |
| `x-advanced` | `boolean` | **(array-item fields only)** Collapse this property into a per-item **Advanced** section in `MrArrayField`. When the module declares a same-named top-level setting, the field is also an optional _override_: it is NOT seeded with a default on Add, an absent value means "inherit", and the control offers an explicit way back to inherit ("Inherit (global)" for enums, a ↺ reset button or a cleared box for numbers) — the transcoder's per-rendition encoder overrides. Without one it is an ordinary item field tucked into Advanced: Add seeds its `default`, and an item without a value shows it — the audio-transcoder's per-rendition Opus knobs and the transcoder's per-rendition VBR tuning. |
| `x-contextMenu` | `boolean` | Show this setting in the module's right-click context menu |
| `x-unit` | `string` | Unit label displayed next to the value (e.g. `"%"`, `"kbps"`, `"ms"`) |
| `x-readOnly` | `boolean` | Display as read-only (greyed out, not editable); on dashboards the value is read-only (`access: 'read'`) |
| `x-enumLabels` | `{ [value]: string }` | Labels for an `enum`'s values, shown by dropdowns here and on dashboards (e.g. `{ "aac": "AAC" }`) |

**Typed values (B-104).** A number, `integer` or text setting is typed into a box that writes nothing and shows no error while typed: at Enter, on leaving the box or at a spinner step the entry is read against the field's rules (its type, `minimum`, the effective maximum, `pattern`, `minLength`/`maxLength`) and written once, live or into the panel's copy that Save writes. An entry outside them is refused with its reason under the box, never clamped; an empty number box is refused too. So `minimum`/`maximum` are the real bounds of a typed value, and an `x-live` text field is written once per entry, not per keystroke. The same holds for a slider's typed box and for array-item fields.

**Array-of-object fields** (`{ "type": "array", "items": { "type": "object", "properties": {...} } }`) render through `MrArrayField`. Inside item schemas, `x-enumLabels`, `x-advanced`, `minimum`/`maximum`, and item-relative `x-showWhen` / `x-requires` / `x-maxFrom` / `x-maxBy` are honoured — they are evaluated against the item's own value, falling back to the module-global config when that field is inherited on the item (an `auto` reads through the item property's `x-autoBy`); a controller change (e.g. codec) pulls a dependent number down to its new cap (e.g. show a per-rendition `h264Profile` only when the rendition's codec — its override or the inherited global — is `h264`).

Item fields also take three sibling-uniqueness hints (scope: that one array, never across modules):

| Extension | Type | Description |
|-----------|------|-------------|
| `x-unique` | `true` | No two items may hold the same value. A duplicate edit is shown with an error and never written to the config. |
| `x-reserved` | `number[]` | Values no item may take (same error path). |
| `x-autoAssign` | `{ start, step }` | "+ Add" seeds the lowest free `start + k·step` (≤ `maximum`, not reserved); an unassigned value (blank, 0, outside `minimum`/`maximum`) is shown filled the same way, in list order. The mpegts-muxer input `pid` uses `{ "start": 256, "step": 8 }`, matching its engine seed. |

#### Graph status fields (`x-widget: "graph"`)

**The rule: `packages/` contains only generic systems.** A widget in
manager-ui may encode generic presentation (a slider knows min/max/step, the
graph widget knows axes and series) but never a specific module's config keys,
value mappings, or element semantics — those stay in the plugin. **Plugins
compute, the UI renders** (ADR-0007).

So a plugin that wants a curve computes the curve and publishes it as data:

```ts
// engine-side, on config apply and on every live update
this.setStatusGraph('graphs', 'dynamics', {
    axes: {
        x: { label: 'Input', unit: 'dB', min: -60, max: 0, gridStep: 10, labels: [-60, -40, -20, 0] },
        y: { label: 'Output', unit: 'dB', min: -60, max: 0, gridStep: 10, labels: [-60, -40, -20, 0] },
    },
    series: [
        { id: 'unity', points: [[-60, -60], [0, 0]], role: 'muted', stroke: 'dotted' },
        { id: 'transfer', points: curve, role: 'primary' },
    ],
    markers: [{ axis: 'x', value: -20, label: 'Thr -20 dB', role: 'warning', stroke: 'dashed' }],
    live: { x: -12.4, y: -18.1, span: [-18.1, -14.6] },
    notes: ['4:1', 'Attack 5 ms', 'Release 200 ms'],
});
```

```json
"transferCurve": {
    "type": "string",
    "description": "Static transfer curve for the stage below.",
    "x-widget": "graph",
    "x-graph": { "section": "graphs", "key": "dynamics", "height": 150 },
    "x-showWhen": "mode=compressor,gate,expander"
}
```

**The `StatusGraph` contract** (typed in `@media-router/shared-types`, re-exported
from `@media-router/engine`):

| Field | Shape | Notes |
|---|---|---|
| `axes.x` / `axes.y` | `{ label?, unit?, min, max, scale?, gridStep?, labels? }` | `scale: "log"` spaces decades evenly and grids 1-2-5 per decade; `gridStep` grids a linear axis; `labels` are the values that get a printed tick (defaults to the gridlines). The UI never interprets `unit` — it only prints it. |
| `series[]` | `{ id, points: [x, y][], role?, stroke? }` | Points are in axis units, ordered by x, and clamped to the axis when out of range. Draw order is array order. |
| `markers[]` | `{ axis, value, label?, role?, stroke? }` | Reference line across the plot (a threshold, a ceiling, a corner frequency). |
| `live` | `{ x, y, span?, role? }` | Current operating point. `span: [from, to]` shades a band at the same x (e.g. gain reduction). Omit it when there is no telemetry — the dot disappears rather than freezing. |
| `notes[]` | `string[]` | Short annotations under the plot: timings, ratios, "bypassed". Anything the curve deliberately can't show. |
| `role` | `primary` \| `secondary` \| `warning` \| `error` \| `muted` | Theme slot. A publisher names intent, never a colour. |
| `stroke` | `solid` \| `dashed` \| `dotted` | |

Rules of the road:

- **Give graphs their own status section.** `setStatusData` REPLACES a section
  wholesale, so a graph sharing a section with meter fields is wiped on the next
  poll. `setStatusGraph` merges, so several graphs can share one section.
- **Don't declare that section in `statusSections`** unless you want it in the
  stats popup — a graph field is skipped there, and an undeclared section is
  simply not rendered.
- **Republish on every change that moves the curve**: config apply, live
  updates, and (if the graph has a `live` point) the stat poll that produces it.
  Publishing from `onInit` too means a stopped module still draws its curve.
- **Keep it small.** The graph rides the module's runtime state, which is
  rebroadcast on every status change. Sample 60–80 points and round the
  coordinates (`Number(v.toFixed(2))`); nothing plotted at 230 px wide needs
  more.
- **The prop carries no value.** It exists for placement (`x-showWhen` works as
  usual) and never reaches saved settings or the engine config, so give it no
  `default`.

Worked example: `plugins/audio-processing` — `dynamicsCurve.ts` /
`dynamicsGraph.ts` (transfer curve), `eqBiquad.ts` / `eqGraph.ts` (RBJ
magnitude response), `duckEnvelopeGraph.ts` (the ducker's time-domain gain
envelope, on a deliberately non-linear x axis), published through
`graphPublisher.ts`. `duckLive.ts` shows the other half of a live graph: a
telemetry source that ticks far faster than status wants, throttled down to
on-change-only at 4 Hz and silent while there is nothing to say.

#### Context Menu Settings

Add `"x-contextMenu": true` to any numeric/slider setting to display it directly in the module's right-click context menu. This is useful for frequently adjusted settings like volume — users can change them without opening the full settings panel.

```json
"volume": {
    "type": "number",
    "minimum": 0,
    "maximum": 150,
    "default": 100,
    "description": "Volume (%)",
    "x-widget": "slider",
    "x-step": 1,
    "x-live": true,
    "x-maxFrom": "volumeMax",
    "x-contextMenu": true,
    "x-unit": "%"
}
```

The slider appears at the top of the context menu with a live value display. Changes are sent immediately via throttled `module:config` events (50ms throttle) — same as the settings panel's live update mechanism.

#### Array Fields (Dynamic Lists)

Use `type: "array"` with an `items` schema for settings that need add/remove lists (e.g. RIST bonding links, mixer inputs):

```json
"links": {
    "type": "array",
    "items": {
        "type": "object",
        "properties": {
            "address": { "type": "string", "default": "0.0.0.0", "description": "Host / IP" },
            "port": { "type": "number", "default": 5004, "description": "Port" },
            "weight": { "type": "number", "default": 50, "description": "Weight (0-100)" },
            "cname": { "type": "string", "default": "", "description": "CNAME" }
        }
    },
    "default": [{ "address": "0.0.0.0", "port": 5004, "weight": 50, "cname": "link1" }],
    "description": "Connection links"
}
```

The settings panel renders an add/remove list with nested form fields per item. Each item shows all properties defined in `items.properties`.

---

## Status Badges (Module Face)

Plugins can show small icon+text indicators on the module card face using `setBadge()`:

```typescript
// Show a badge (updates live, appears on the module card)
this.setBadge('callers', { icon: 'users', text: '2', color: '#10b981' });
this.setBadge('encrypted', { icon: 'lock', text: 'AES', color: '#8b5cf6' });

// Remove a badge
this.clearBadge('callers');
```

Parameters:
- `id` — unique badge identifier (replaces if same ID)
- `icon` — Lucide icon name in kebab-case (e.g. `'users'`, `'lock'`, `'radio'`, `'wifi'`)
- `text` — short text (1-4 chars works best)
- `color` — CSS color string (defaults to `var(--text-muted)`)

Badges auto-clear when the module stops. Use them for:
- Connection status (SRT caller count, RIST link status)
- Encryption indicators
- Stream health warnings
- Any quick-glance module state

The id `lateness` is the engine's: every module with a `timing` display gets
a grey lateness badge — render lateness on outputs, PipeWire latency on
PipeWire-graph modules, output lateness otherwise (see "Lateness on every
module" in the time-sync contract chapter). Pick any other id for yours.

---

## Module Face — Declarative Widgets (`faceWidgets`)

For simple cases where you don't need a full Vue component, declare one or more widgets in the manifest:

```json
"mediaRouter": {
    "faceWidgets": [
        { "id": "stream-info", "type": "status-line", "section": "stream", "template": "{bitrate} kbps · {fps} fps" },
        { "id": "buffer", "type": "meter", "section": "stats", "key": "bufferFill", "color": "#10b981" },
        { "id": "note-text", "type": "setting-text", "setting": "note", "placeholder": "(empty)" }
    ]
}
```

Widgets render inside the module card, between the header and the port labels. Three types are supported:

| Type | Reads from | Fields | Notes |
|---|---|---|---|
| `status-line` | `statusData` | `section`, `template`, `color?` | `{key}` placeholders in `template` are replaced with values from `statusData[section]`. Truncates with ellipsis if too long. |
| `meter` | `statusData` | `section`, `key`, `color?` | Horizontal progress bar. Value from `statusData[section][key]` clamped to 0–100. |
| `setting-text` | `settings` | `setting`, `placeholder?` | Reads a string setting and renders it multi-line, wrapping. Useful for annotations and labels that the user edits directly. |

Declarative widgets are the first choice — they're portable, have no build-time dependencies, and work without touching the manager-ui or local-panel code.

---

## Resizable Modules (`resizable`)

By default every module card on the routing view is a fixed 200px wide and auto-heights to fit its ports. A plugin can opt into user-resizing by adding `resizable` to its manifest:

```json
"mediaRouter": {
    "resizable": true
}
```

Or with explicit bounds (pixels):

```json
"mediaRouter": {
    "resizable": {
        "minWidth": 160,
        "minHeight": 100,
        "maxWidth": 600,
        "maxHeight": 600
    }
}
```

When enabled, a small grip appears in the bottom-right corner of the card. Users drag it to resize; the per-instance size is persisted at `config.modules.<instanceId>.size = { width, height }` and broadcast to every connected browser via the N-1 patch router — so resizes from any tab sync everywhere.

The face component (declarative widgets or `ui/NodeFace.vue`) is given the new container size automatically — use `width: 100%` and let flex/grid handle internal layout. For text-heavy content, consider pairing with a ResizeObserver-based fit (see `plugins/note/ui/useAutoFitText.ts` for a reusable example).

Non-resizable plugins stay fixed — no grip, no size in config, no behaviour change from before.

---

## Plugin UI Components (Vue)

When a declarative widget isn't enough, a plugin can ship its own Vue components. Drop them under the plugin's `ui/` directory:

```
plugins/my-plugin/
├── ui/
│   ├── NodeFace.vue       # Rendered inside the module card on the routing view
│   └── LcpStrip.vue       # Rendered instead of MixerStrip on the LCP
├── engine/
└── package.json
```

Both `manager-ui` and `local-panel` scan `plugins/*/ui/*.vue` at build time via `import.meta.glob`. No manifest entry needed — the directory name is the plugin id; the file name picks the slot.

### `NodeFace.vue`

Rendered inside the node card on the routing view, between the header and port labels. Prop:

```typescript
defineProps<{ module: ModuleState }>(); // from '@/stores/engines'
```

Fits within a ~200px-wide card. Use for custom meters, mini-graphs, annotations — anything that needs real Vue reactivity rather than the declarative widget set above.

### `LcpStrip.vue`

Renders instead of the default `MixerStrip` on the LCP when a plugin provides one. Prop:

```typescript
defineProps<{ module: LcpModuleState }>(); // from '@/stores/modules'
```

Layout target is a ~120px-wide mixer-row cell. `volume` / `mute` emits from `MixerStrip` are optional — the dispatcher wires them up but plugins can ignore them if they don't apply.

### LCP visibility

A module shows up on the LCP when **either** is true:

- the plugin ships a `ui/LcpStrip.vue` (preferred — the strip component itself is the opt-in signal), **or**
- the manifest has an `lcpType` field (any truthy string — the classic path for plugins that use the default `MixerStrip`).

The user can still hide an individual instance at runtime by setting `lcpVisible: false` in its settings. Sort order on the LCP is controlled by the `lcpSortOrder` setting (lower = further left).

### When to use which

- **Declarative widget (`faceWidgets`)** — static text, progress bars, status lines. No plugin UI code to maintain.
- **`NodeFace.vue` / `LcpStrip.vue`** — when you need reactive behaviour, custom layout, input handlers, or dynamic styling that isn't expressible in the JSON widget spec.

Both mechanisms can coexist on the same plugin; widgets render alongside the custom component.

---

## Status Sections (Stats Popup)

Declare sections that appear in a stats popup on the module node. The stats icon only appears when sections are declared AND the engine sends data.

```json
"statusSections": [
    {
        "id": "srt",
        "label": "SRT Connection",
        "fields": [
            { "key": "bitrate", "label": "Bitrate", "unit": "kbps", "type": "number" },
            { "key": "rtt", "label": "RTT", "unit": "ms", "type": "number" },
            { "key": "clients", "label": "Clients", "type": "number" },
            { "key": "loss", "label": "Packet Loss", "unit": "%", "type": "number" }
        ]
    },
    {
        "id": "rist",
        "label": "RIST Output",
        "fields": [
            { "key": "bitrate", "label": "Bitrate", "unit": "kbps", "type": "number" },
            { "key": "quality", "label": "Quality", "type": "string" }
        ]
    }
]
```

Every field declares its `type` (`number`, `string` or `boolean`): what the
plugin puts in `statusData`. Dashboards (ADR-0026) pick widgets by it, so it
must be known with the router offline; a manifest test fails on a field
without one. A `number` field may be sent as plain number text (`"2.01"`,
`toFixed` output) and as `"—"` while idle: widgets read the text and show the
dash as no value. Formatted text (`"957.6 MB"`, `"105 kbps"`, `"0.00%"`) is a
`string`: readouts only.

### Status keys and schema flags are dashboard API

Every module value is reachable in the subscribable tree
(`/engines/<id>/modules/<mid>/…` on the manager, `/modules/<mid>/…` on a
router's `:8081/tree` — ADR-0024). Dashboards bind to status section ids,
status keys and settings keys by name, and read `x-readOnly` / `x-live` (via
the value descriptor) to decide whether a control is writable and applies at
once or on restart (`/meta` + the value's path, e.g.
`/meta/engines/<id>/modules/<mid>/settings/volume`). Renaming any of these
breaks dashboards; treat them like a public interface. `emitConfigUpdate` values reach the manager with guaranteed
delivery, and are journaled while the router is offline (ADR-0025).

Dashboard widgets (ADR-0026) are generic and pick values by their descriptor,
so describe yours well: a `title`, `x-unit`, `minimum`/`maximum` (or
`x-maxFrom`/`x-maxBy`) for anything a fader, slider or gauge should drive,
`enum` + `x-enumLabels` for choices, `x-live` for what applies at once, and
units on status section fields. A setting without a range is offered to number
boxes and readouts only. Plugins cannot add dashboard widgets; a display no
existing widget can do becomes a new generic widget in
`packages/manager-ui/src/dashboard/widgets/`.

How a manifest becomes a value descriptor is listed in
[tree-api §8](../docs/tree-api.md#8-descriptors-meta). What the widgets take:

| Widget | Takes |
|---|---|
| Fader, slider, bar gauge | a number with `minimum` and `maximum` |
| Number box, trend | any number (trend: levels too) |
| Toggle, toggle button | a boolean |
| Dropdown | a value with an `enum` |
| Status light | a boolean, or `health` (`ok`/`warning`/`error`/`stopped`) |
| VU meter | a module's levels |
| Readout | anything but an object |

Controls (fader, slider, number box, toggles, dropdown) need a writable value:
`x-readOnly` makes it read-only, so only readouts and lights take it. `x-step`
is the step of a fader, slider and number box. `x-debounceMs` holds a dashboard
fader's writes until the drag rests that long (and the final value on release)
instead of one write per 100 ms — set it on anything costly to change.

Status fields need a `type` in the manifest (`"number"`, `"string"`,
`"boolean"`) so a dashboard can be built with the router offline.
Dynamic status sections (`setDynamicSections()`, e.g. one per SRT caller)
can be bound while the module reports them; a widget on one shows *Missing*
when that section goes away, so put whole-module totals in a declared
section (SRT listener mode fills `stats` for that).

The engine adds dynamic sections of its own to every module: `timing`, one
`timing-in-<n>` per input and, on a module with two or more bus outputs, one
`timing-out-<n>` per output (lateness and added latency in ms, house-clock
design §9.5 — "Lateness on every module" below; on a module with aligners
also the pace, what it waits for, and each input's state, silence limit,
absences and discarded time). An input's `n` is its fixed place among the
module's inputs, so a widget bound to `timing-in-2` never switches input and
a dark input's section goes, leaving a gap (an aligner input's stays, its
state absent); an output's `n` counts only the outputs reporting, so it
shifts when an earlier one goes dark. They are merged into `getState()`
beside yours, so `setDynamicSections()` never clears them; dashboards bind
to them like any other section. Do not reuse the ids.

---

## Engine Module

Your module class extends `GstPluginBase` which handles GStreamer child process management, VU metering, and lifecycle.

### Lifecycle

```
onInit(config, services) → onStart() → [running] → onStop() → onDestroy()
```

The engine never overlaps these for one instance. A stop or destroy that arrives while `onStart` is still running waits for it, then calls `onStop`, so whatever `onStart` brought up (processes, timers, a bound port) is always released. Keep every wait inside `onStart` bounded: a stop has to wait for it.

When a setting that needs a restart has changed, the next start (Restart, or Disable then Enable)
runs `onInit` again with the current config before `onStart` (B-191), so a value copied in `onInit`
(a device name) follows the edit. Allocate nothing in `onInit` that a second call would leak:
processes, timers and listeners belong in `onStart`/`onStop`.

### Plugin Architecture Variants

Not every plugin runs a GStreamer pipeline. `GstPluginBase` supports three architectural patterns. Pick the one that fits, then copy the matching starter (see "Picking a Starting Point" above).

| Variant | `buildPipeline` returns | Process model | Examples |
|---|---|---|---|
| **GStreamer pipeline** | a `PipelineDescription` | Python `gst-pipeline-runner.py` child process spawned by `GstChildProcess` | `audio-decoder`, `audio-encoder`, `srt-input`, `srt-output`, `ts-splitter`, `mpegts-muxer`, `video-encoder`, `video-player`, `audio-input`, `audio-output` |
| **External CLI tool** | `null` | A long-running CLI managed by `services.processManager` (auto-killed on stop) | (none in-tree today; `rist-input`/`rist-output` used to wrap `ristreceiver`/`ristsender` before moving to native GStreamer elements, ADR-0013) |
| **PipeWire-only** | `null` | No subprocess — pure PipeWire null-sinks/loopbacks via `services.pipeWire` | `n1-mixer` |

For the two "no-pipeline" variants:

- `super.onStart()` is still safe to call — it skips the child-process setup and returns. You still get health/badge/status-data plumbing and (if the subclass implements `getWatchedDeviceName`) the device watchdog.
- `setElementProperty` / `getElementProperty` / `getElementStats` are no-ops — there's no GStreamer pipeline to read from. Use `processManager` events or PipeWire queries instead.
- `vuData` won't be populated by the base. If you want VU, drive it yourself by reading PipeWire monitor levels.

### Required: `buildPipeline(config)`

Returns a GStreamer pipeline string, or `null` if the module should be idle (e.g. decoder with no encoder connected, or a no-pipeline plugin per the variants table above).

```typescript
buildPipeline(config: Record<string, unknown>): PipelineDescription | null {
    const pipeline = 'pulsesrc ! audioconvert ! opusenc ! mpegtsmux ! udpsink host=239.255.0.1 port=5000';
    return { pipeline };
}
```

### PipelineDescription

```typescript
interface PipelineDescription {
    /** GStreamer pipeline string (gst-launch format). */
    pipeline: string;
    /** When true, stdin/stdout carry binary data (MPEG-TS), not bus messages. */
    useStdioForData?: boolean;
    /**
     * Which child hosts the pipeline (ADR-0019): `'native'` asks for the C++
     * `mr-gst-runner`, `'python'` pins `gst-pipeline-runner.py`. Unset, every
     * ELIGIBLE description runs native by default and the rest stay on
     * python, silently (`MR_GST_RUNNER_NATIVE=0` rolls a whole engine back). Not
     * eligible: a description naming `rist`, `readKlvNames`,
     * `useStdioForData`, or a runner hook with no native form (ADR-0020). Ask
     * `nativeRunnerIneligibility()` (`child-process/nativeRunner.ts`) before
     * pinning `'native'`; a pinned request that cannot be honoured is logged.
     */
    runner?: 'python' | 'native';
    /** Auto-restart on bus error / EOS. */
    restartOnError?: boolean;
    /**
     * GstRunner restart backoff window. Defaults to 1s → 5s, which
     * pegs CPU when the failure is durable (e.g. SRT caller against an
     * unreachable remote re-spawns Python every few seconds). Tune for the
     * failure mode — SRT plugins ship 5s → 10s.
     */
    restartBackoffMs?: { baseMs?: number; maxMs?: number };
    /**
     * Time-sync contract WITHOUT the base-time pinning (ADR-0005, Stage 3e):
     * for a pipeline whose head is a real live capture feeding an aggregator
     * mux (`v4l2src ! … ! mpegtsmux`). Pinned base-time makes mpegtsmux
     * mis-schedule and burst whole GOPs. Producer-only, measured-need-only —
     * bus-fed producers must NOT set it.
     */
    liveCaptureClock?: boolean;
    /** Dynamic-pad linking rules (tsdemux, decodebin, …). See below. */
    linkOnPadAdded?: PadLinkRule[];
    /** In-runner librist (RIST without the CLI relay) — see rist-input/-output. */
    rist?: RistRunnerConfig;
    /**
     * Report-only TS video-info probe (ts_video_info.py): the runner watches
     * the named appsink (tap the module's egress tee through a LEAKY queue —
     * `busout_<port>. ! queue leaky=downstream max-size-buffers=64 ! appsink
     * name=tsprobe`), discovers the first video ES of the first program and
     * emits `tsprobe:videoinfo` plugin events `{pid, codec, width, height,
     * interlaced, fps, scrambled, display}` — `display` pre-formatted
     * ("1920×1080i50"), geometry null until the SPS parses (H.264/H.265;
     * MPEG-1/2 report codec only). Full scan until the first SPS, then 1-in-64
     * buffer sampling. Any TS-carrying module can adopt it — see
     * `mpegts-ip-input` (input) and `video-player` (which keys its decoder
     * selection off the reported codec). (The ts-splitter gets the same info
     * per routed video PID on `tssplit:videoinfo`, no extra config.)
     * Every PMT change also emits `tsprobe:pmt` `{programNumber, pcrPid,
     * streams: [{pid, streamType, esInfo}]}` with each ES's raw descriptor
     * loop as hex — for descriptor-only facts a plugin wants to read itself
     * (teletext-subtitles turns the 0x56 teletext descriptor into its
     * detected-page pick list). A tap with NO video ES still gets this event.
     */
    tsProbe?: TsProbeRunnerConfig;
    /**
     * Report-only render keep-up watch (render_lag.py): the runner reads the
     * named sink's GstBaseSink `stats` (rendered/dropped counters) per 2 s
     * window and compares the PRESENTED rate against the framerate the
     * negotiated caps declare. Judging pad arrivals instead is a proven blind
     * spot — a sink can receive the full source rate and still discard a
     * third of it internally (waylandsink under a compositor that misses
     * vblanks; observed on Pi 4, 2026-08-01). Pad arrivals gate the
     * judgement (no arrivals = stall watchdog's condition, not lag), and
     * sinks without `stats` fall back to arrival counting. When the chain
     * demonstrably can't sustain the source rate it emits `renderwatch:lag`
     * `{achievedFps, expectedFps, droppedFps}`; on sustained recovery,
     * `renderwatch:recovered`. Hysteresis runner-side (0.85 trip / 0.95
     * recover, 3 consecutive windows). The sink must be NAMED in the
     * pipeline string — see `video-player` (warns the operator to lower the
     * stream or display resolution).
     */
    renderWatch?: RenderWatchRunnerConfig;
}
```

The listing is a selection; `PluginModule.ts` has every field. House-clock
Phase 2 deleted `preserveSourceTimeline` (identity egress keeps a source's
time on the bus by construction) and `inputStallWatch` (an aggregator input
that goes dark is gapped by its `mralignwatch` and rejoins; see "Aligners"
below). `buildBusSrc({ stallTimeoutMs })`, the `watchdog` element a
video-player uses, stays.

Return `null` to run the module without a GStreamer pipeline (idle state). The module's null-sink stays active but no audio processing runs. Useful for decoders waiting for an encoder connection.

#### Dynamic pad linking (`linkOnPadAdded`)

`gst_parse_launch` does not link sometimes-pads from elements like `mrtsdemux` or `decodebin` when there is more than one downstream branch per media type. To fan out N outputs, return a `linkOnPadAdded` rule per media type. Each rule lists one parse_launch fragment per matched pad, in pad-added order:

```typescript
return {
    pipeline: buildBusDemux({ port, socketPath, name: 'demux' }),
    linkOnPadAdded: [
        {
            from: 'demux',
            media: 'video',
            branches: [
                'queue ! mpegtsmux ! udpsink port=41001',
                'queue ! mpegtsmux ! udpsink port=41002',
            ],
        },
        {
            from: 'demux',
            media: 'audio',
            branches: ['queue ! mpegtsmux ! udpsink port=41003'],
        },
    ],
};
```

Each branch's first element's sink pad is auto-ghosted, so the rule only needs the downstream elements. Pads beyond the supplied list are ignored.

**Skipping the injected parser (`parser: 'none'`).** The runner prepends a codec parser to every branch it links (`h264parse config-interval=-1`, `aacparse`, …) so mixed-codec sources work without per-pad config and parameter sets are re-emitted before every IDR. On a video branch that parser costs one frame of latency: it can only close an access unit when it sees the start of the next one (41 ms at 25 fps, measured into the mpegts-muxer 2026-09-04). A rule may set `parser: 'none'` to skip it; for H.264/H.265 pads the runner then declares `alignment=au` with a `capssetter` instead (truthful on this bus — the demux, `mrtsdemux`, hands out one whole PES per buffer, and one PES is one access unit, ADR-0011), so `mpegtsmux`/`avdec_*` negotiate. Audio and unknown codecs ignore the flag. It is opt-in per module (mpegts-muxer `videoParserBypass`) and must stay off for sources whose PES framing is sloppy or that do not repeat SPS/PPS in-band.

**Matching pads by PID (`matchPids`).** The default contract is positional — the Nth matching pad links to `branches[N]`, which is fragile when the source can reorder streams or carries extra unrouted PIDs. For MPEG-TS demuxing where each branch belongs to a known PID, set `matchPids: [pid0, pid1, …]` (parsed from the demux pad name `<media>_<prog>_<pidhex>`): `branches[N]` then links to the pad whose PID equals `matchPids[N]`, regardless of pad-added order, and a pad whose PID isn't listed is ignored rather than misrouted. A PID may appear more than once (e.g. a stable PID-based port plus a legacy positional port that maps to the same stream) — the runner fans that pad out through a `tee`, feeding every branch for that PID. `matchPids` and `linkTo` are mutually exclusive (the demuxer branches are self-contained `queue ! mpegtsmux ! udpsink`). This was the (retired) mpegts-demuxer's PID-based port routing (plan Phase 3); without it the positional contract is unchanged (the mpegts-muxer now routes through the media-agnostic contract below).

**Pinning an outer muxer's request-pad name (`requestedPadNames`).** With `linkTo`, the runner asks the target for an implicit `sink_%d` pad by default. Pass `requestedPadNames: ['sink_256', …]` to request an exact pad per branch index — the mpegts-muxer uses `sink_<pid>` to pin each stream's PID (plan D3). Indices past the list end fall back to `sink_%d`.

**Bridging branches into an outer named muxer (`linkTo`).** When several dynamic branches need to fan into one shared muxer at the top of the pipeline, the branch can't reference that outer element by name (parse_bin scope is local to the branch). Add `linkTo: '<outer element name>'` and the runner will request a fresh sink pad on that element and link the branch's auto-ghosted src pad to it:

```typescript
const demux = (i: number) => buildBusDemux({ port: ports[i], name: `demux_${i}` });
return {
    pipeline: `mpegtsmux name=mux ! udpsink ... ${demux(0)} ${demux(1)}`,
    linkOnPadAdded: [
        { from: 'demux_0', media: 'video', branches: ['queue ! h264parse config-interval=1'], linkTo: 'mux' },
        { from: 'demux_0', media: 'audio', branches: ['queue'], linkTo: 'mux' },
        { from: 'demux_1', media: 'video', branches: ['queue ! h264parse config-interval=1'], linkTo: 'mux' },
        { from: 'demux_1', media: 'audio', branches: ['queue'], linkTo: 'mux' },
    ],
};
```

**Routing every stream of a source (the mpegts-muxer).** The two contracts above filter pads by kind and leave everything else unlinked — fine while one demuxer feeds one branch, fatal when a source carries only streams the rule does not match: a demuxer (`tsdemux`, `mrtsdemux` alike) combines its pads' flow returns, so a TS whose ONLY pad is unlinked returns NOT_LINKED and the source errors out in a restart loop (a KLV-only subtitle TS on an audio rule, 2026-09-15). A plugin that needs more than the positional contract does NOT extend the runner: it ships the pad-added logic as a **runner hook** (next section). The mpegts-muxer is the reference — `plugins/mpegts-muxer/py/mux_routing.py` classifies every pad its demux exposes (`mrtsdemux` since house-clock Phase 3, with tsdemux's pad names and caps: video / audio / klv / subtitle / data), routes the first pad of each class to its `sink_<pid>` request pad on the mux with the right codec parser injected (a new program's pad of that class, after a codec or stream change, takes the route over: B-245), sinks the rest into a `fakesink` and pins `prog-map`'s `PCR_1` on the first video pad it links; each route's `mralignwatch` (`sparse=true` on a cue route) gaps it at the mux's pace, so the aggregator never waits on it. Its TypeScript side (`engine/muxPids.ts`) only describes the routes; `py/mux_routing_test.py` runs a real TS through tsdemux → hook → mpegtsmux. Nothing of this lives in the engine (ADR-0017).

#### In-band metadata carousel (`appsrc` + `setKlvPayload` / `readKlvNames`) — no current consumer

**Status (2026-09-16):** the MPEG-TS muxer's name carousel that used this was retired (ADR-0017) and the mpegts-demuxer that read it is gone, so the seam below has NO consumer in the tree today. It stays documented because the runner still implements it; a plugin that needs a low-rate in-band payload can pick it up as-is.

Generic runner mechanism for riding a low-rate metadata buffer alongside a TS,
built for the MPEG-TS muxer/demuxer in-band name channel but not tied to it.
Two halves, both fire-and-forget and report-only — neither can affect routing
or pipeline health:

- **Sender.** Put an `appsrc` (e.g. `appsrc name=klvsrc caps=meta/x-klv,parsed=true format=time is-live=true do-timestamp=true`)
  in the pipeline and call `this.setKlvPayload('klvsrc', payloadString)`. The
  runner stores the payload and re-pushes it onto that appsrc on a ~1 s
  carousel, so late-joining receivers and live edits both converge. Re-call to
  swap the payload (a live config edit), or with an empty string to stop.
  `do-timestamp=true` lets the muxer schedule the packets without you computing
  PTS; never push a zero-length buffer (it aborts). Push once from a
  `stateChange → playing` handler so the first payload appears immediately.
- **Reader.** Set `readKlvNames: true` on the `PipelineDescription`. The runner
  attaches a `queue ! appsink` (the queue is mandatory — an appsink straight on
  the demux's pad stalls the whole TS) to every `meta/x-klv` pad and reports the
  raw payload string plus a `malformed` hint on the `stream:names` plugin-event
  channel — handle it in `onPluginEvent` (the demuxer also receives every
  discovered pad on `stream:discovered`). Parsing must be total — a malformed
  payload can never throw out of the handler (warn once, ignore).

The MPEG-TS muxer (`setKlvPayload`) and demuxer (`readKlvNames`) WERE the
reference consumers (both retired); the payload format itself is plugin-defined.

**PCR warning (hard requirement).** A live `do-timestamp` appsrc feeding an
`mpegtsmux` WILL be picked as the mux's PCR stream unless you pin PCR to a
media pad — the receiver's clock then rides your carousel timer instead of the
media and audio drops sporadically (this is what got the muxer's carousel
retired for a while). Always pair the appsrc with a `prog-map` that pins
`PCR_1` to a media `sink_<pid>` (works inline in the launch string:
`mpegtsmux prog-map="program_map,sink_256=(int)1,sink_496=(int)1,PCR_1=sink_256"`),
and always keep a payload pushed once the pipeline is PLAYING — a silent live
pad makes the aggregator wait out its full latency budget.

**Layering rule for in-band stream metadata.** MPEG-TS natively signals codecs
(stream_type + AAC/AC-3/Opus registration/302M-BSSD descriptors) and language
(ISO 639 descriptor, fed by a `taginject tags=language-code=<code>` upstream of
the mux pad — mpegtsmux converts to 639-2B). Put into the KLV channel ONLY what
the standard cannot express: freeform names, and codec identity for private
payloads with no TS mapping (e.g. WebVTT). Use `capsStreamInfo(caps)` from the
engine to classify — its `nativeTs` flag says whether the codec is already on
the wire. (The muxer's name carousel that applied this rule was retired 2026-09-16, ADR-0017 — identity now travels as ISO 639 descriptors only; the rule stands for any future in-band payload.)

### Health Status

Plugins can set their health status at any time using `setHealth()`:

```typescript
// Set warning (e.g. no source connected)
this.setHealth('warning', 'No encoder connected');

// Set error
this.setHealth('error', 'Pipeline failed to start');

// Clear (set back to ok)
this.setHealth('ok');
```

Health values: `'ok'` (green dot), `'warning'` (amber dot), `'error'` (red dot), `'stopped'` (grey dot).

The pipeline automatically sets health to `'ok'` when playing and `'stopped'` when null. Plugins override this for custom status (e.g. decoder with no connection → warning).

### Clean Self-Stop (`requestSelfStop`)

A module whose media ran to a **natural end** (e.g. hls-player finishing a VOD
window) should stop cleanly rather than sit in a warning state or respawn-loop
the asset:

```typescript
this.requestSelfStop('Stream ended (playlist complete)');
```

The engine routes this through the same path as a user disable: pipeline down,
connections removed, `enabled=false` — persisted to the manager (patch channel)
so the stop survives config re-pushes and shows in the UI. The stop runs
asynchronously after the current tick, so it is safe to call from process-exit
callbacks. Do **not** use it for faults — crashes should exit non-zero and let
the restart policy handle recovery.

### Static Hooks (Class-Level, Not Instance-Level)

Two optional **static** methods on the module class run **once per plugin class** during engine startup — before any module instances exist (an `initManifest` whose probe timed out runs again, below). They let a plugin probe the host for capabilities and contribute engine-wide services.

#### `static initManifest(manifest)` — Probe host capabilities

Use when the manifest depends on what the host machine actually supports. The method is called once after the manifest is parsed; mutate `manifest` in place to surface detected capabilities (codec lists, encoder enums, hardware presence flags).

The narrowed `configSchema` you produce here is **per-engine**: the engine advertises it to the manager on connect, so the settings panel shows *that* engine's real capabilities even when the manager runs on different hardware (e.g. an Intel engine's HW encoders appear under an ARM manager). The manager only falls back to its own host probe for engines that don't report (older engine versions). You don't need to do anything to opt in — just narrow the manifest as usual.

A probe that gets no answer (`probeGstElement` and the other `gstInspect` helpers reject with `GstInspectTimeoutError` after 30 s, a GStreamer registry scan that hung, or when SIGKILL or SIGTERM ends the run: an OOM kill, a stop) is not "not installed": let the error through. A run that crashes (any other signal) reads as not installed, as a failed run does. The engine runs `initManifest` again before the plugin's next module start until it runs through, so write it to be safe to run twice (assign the statics, narrow the manifest in place).

```typescript
import { GstPluginBase, probeGstElement, type PluginManifest } from '@media-router/engine';

export class VideoEncoderModule extends GstPluginBase {
    static async initManifest(manifest: PluginManifest): Promise<void> {
        const encoders: string[] = [];
        if (await probeGstElement('v4l2h264enc')) encoders.push('v4l2h264enc');
        if (await probeGstElement('x264enc')) encoders.push('x264enc');
        // Reflect detected encoders into the manifest's configSchema so the
        // settings panel shows only the ones available on this host.
        const schema = manifest.configSchema as { properties?: Record<string, unknown> };
        if (schema.properties?.encoder) {
            (schema.properties.encoder as { enum?: string[] }).enum = encoders;
        }
    }

    // ...rest of the class
}
```

Real examples: [`video-encoder`](video-encoder/engine/VideoEncoderModule.ts) (HW encoder probing), [`audio-encoder`](audio-encoder/engine/AudioEncoderModule.ts) (codec capability), [`video-player`](video-player/engine/VideoPlayerModule.ts) (sink probing).

##### LADSPA-wrapped elements

`findLadspaElement(suffix)` (from `@media-router/engine`) resolves a GStreamer `ladspa` wrapper element by name suffix — e.g. `findLadspaElement('sc-compressor-stereo')`. LADSPA element names embed the plugin's .so filename *including its version* (`ladspa-lsp-plugins-ladspa-1-2-5-so-…`), so never hardcode them; resolve at start and fail with a clear error when null (plugin library not installed). Real example: [`audio-processing`](audio-processing/engine/AudioProcessingModule.ts) (its predecessor [`audio-dynamics`](audio-dynamics/engine/AudioDynamicsModule.ts) is deprecated). Note the wrapper exposes a multi-audio-input plugin as **one interleaved sink pad** (all audio ports in declaration order) — merge streams with `deinterleave`/`interleave` and force `channel-mask=(bitmask)0x0` on the merged caps. Prefer the SELF-keyed LSP variant of a processor (`compressor-stereo`, not `sc-compressor-stereo`) whenever the DSP doesn't need an external key: it takes plain stereo, so the whole interleave dance disappears.

Three more LADSPA facts that cost time to rediscover: control ports carry **no enum nicks and no units**, so anything enum-like (LSP's `filter-type-N`, `filter-mode-N`, `filter-slope-N`) arrives as a bare `gint` and the label↔index map has to live in the plugin (re-check it on any library version bump), and `(G)`-suffixed ports are **linear gain factors, not dB** — convert in the plugin and clamp to the port range from `gst-inspect-1.0` (an out-of-range write is a GObject warning per keystroke), and LSP Autogain's `*-gain-{grow,fall}-amount` ports are an **index into a fixed dB list** (0.1, 0.5, 1, 3, 6, 9, 10, 12, 15, 18, 20, 21, 24), not a dB value, with element defaults far too slow for speech. See `audio-processing/engine/lspProcessing.ts` and `agcStage.ts`.

##### Shared video-encoder helpers

Codec plugins that emit H.264/H.265/AV1 (video-encoder, transcoder) share the encoder-element knowledge from `@media-router/engine` rather than forking it — don't copy an encoder branch builder into a new plugin, reuse these:

- `ENCODER_ELEMENTS` — the `{codec × impl}` → GStreamer element-name table (`impl` is `v4l2` \| `va` \| `software`).
- `ProbedEncoders` — what the host can encode with. `await ProbedEncoders.probe(ENCODER_ELEMENTS, { probeHwScalers? })` from `initManifest` (gst-inspect results are cached per process); `.applyToManifest(manifest)` narrows the `codec` enum to installed codecs, writes the `encoderImpl` `x-enumBy` map and `x-autoBy` (top level and `renditions` items), and fixes `auto` in top-level `encoderImpl=` clauses of `x-showWhen` for older UIs; `.resolve(codec, choice)` turns the operator's `auto`/explicit choice into an installed impl (`auto` prefers `v4l2`, then `software`) or `null`; `.hwScalers` says whether `vapostproc`/`v4l2convert` exist; `.vaQvbr[codec]` / `.vaIcq[codec]` whether that codec's VA element lists `qvbr` / `icq` in its per-driver `rate-control` enum (probed with `gstElementEnumHasValue`) — pass them to `buildEncoderBranch` as `vaQvbr` / `vaIcq`. Start a module's static field from `ProbedEncoders.unprobed()` (no encoder at all — a build before probing fails cleanly). `forTest(availability, hwScalers?, vaQvbr?, vaIcq?)` is the test double (no VA QVBR or ICQ unless named).
- `buildEncodeLeaf(opts)` — the shared `queue ! [scale] ! encode ! h26xparse ! mpegtsmux ! sink` tail used by both plugins: `{ encoder: EncoderBranchOptions, inputQueue: 'decoder-pool' | 'none', muxName, sink, scaleStage? }`.
- `buildEncoderBranch(opts)` — one encoder fragment ending at the parsed elementary stream (per-impl strings in `encoderBranchVa.ts`, `encoderBranchSoftware.ts`, `encoderBranchV4l2.ts`). Options: `{ codec, impl, bitrateKbps, kif, name, rateControl?, speedPreset?, h264Profile?, sceneCut?, cpbSeconds?, interlacedOutput?, quality?, vaQvbr?, vaIcq?, tuning? }` (defaults: CBR for software/VA, `ultrafast`, `auto` profile, scenecut 40, quality 25, vaQvbr and vaIcq true, no tuning). `rateControl`:
  - `cbr` — peak = bitrate; VA-API and x265 (`strict-cbr`) pad to hold the rate.
  - `vbr` — bitrate = average, peak 1.5x (VA-API, x265).
  - **x264 exception (follow-up):** on GStreamer ≥ 1.26 x264enc assigns its own `nal-hrd` property after the option-string, so the option-string `nal-hrd=cbr` is dead, and its `pass` switch overwrites the option-string VBV (vbv-maxrate = bitrate, vbv-bufsize = 600 ms). x264 CBR and VBR are one config today: no padding, peak 1.0x, 600 ms buffer, `cpbSeconds` ignored.
  - `qvbr` — the bitrate is a **ceiling**: the encoder aims at `quality` (1–51, lower = better) and spends less on easy content; buffer = bitrate x `cpbSeconds`. VA-API: `rate-control=qvbr target-percentage=100 qpi=<quality>` (GStreamer 1.28 derives the max rate as bitrate x 100 / target-percentage, so 100 makes the bitrate the peak). The VA quality factor is a **driver hint**: on iHD (Meteor Lake) the cap always held, but how far `qpi` moves the rate depends on the content (a clean gradient on one test source, almost none on another). Where the driver lacks QVBR (`vaQvbr: false`), and always on `vaav1enc` (whose quality is a 0–255 qindex), it runs `rate-control=vbr target-percentage=100` (peak = bitrate, quality ignored) and the modules raise a standing warning. VA cpb-size is floored at max/2 in these modes: GStreamer replaces a smaller one with 2 s of max. x264: `pass=qual quantizer=<quality> vbv-buf-capacity=<ms>` (the cap comes from `bitrate`); its VBV starts 90 % full, so the worst 1 s window is about bitrate x (1 + 0.9 x cpbSeconds) — measured 4.3–4.6 Mbps in the first second at a 2.5 Mbps ceiling and 1 s buffer, then at or under the ceiling. x265: `crf=` plus `vbv-maxrate`/`vbv-bufsize`. svtav1: SVT capped CRF, `crf=<quality>` (SVT's 1–63 scale) with `parameters-string="mbr=<bitrate>:mbr-overshoot-pct=0"`. V4L2: VBR as always. Intel's QVBR treats the bitrate as a target as much as a cap: with the cap far above what the quality needs, it still climbs toward it (see the recipe), and `target-percentage` changes nothing in this mode.
  - `cq` — constant quality, **no cap**: the encoder spends what `quality` needs, so hard scenes can run far above the bitrate, which then only sets Auto's quality. For paths that take unbounded peaks (recording, VOD upload), not a rate-limited link. VA-API: `rate-control=icq qpi=<quality>`, no bitrate and no CPB; where the driver lacks ICQ (`vaIcq: false`) it runs QVBR at the bitrate, or capped VBR without either. x264: `pass=qual quantizer=<quality>` at `bitrate=50000` — `pass=qual` always sets vbv-maxrate = bitrate, and its 2 Gbps maximum would make x264 signal the top H.264 level (50000 gives 4.2 at 1080p50, 4.1 below). x265: `crf=` without a VBV. AV1 keeps the cap and runs as QVBR on every impl (capped CRF in SVT, capped VBR on `vaav1enc`): Auto has no AV1 model and would run every rung at the same CRF. V4L2: VBR. A `cq` rendition held to the bitrate after all raises a standing warning. The Video Encoder (a link encoder) does not offer it.
  - `effectiveRateControl(opts)` names what actually runs (`cbr`, `vbr`, `qvbr`, `cq` or `capped-vbr`) — use it for status text; `isQualityMode(rc)` is true for `qvbr` and `cq`. Validate config with `RATE_CONTROLS`, `readQvbrQuality` and `readClampedNumber`; show a quality field with `"x-showWhen": "rateControl=qvbr,cq"` plus `"x-requires": "encoderImpl=software,va,auto"`.
  - **Auto quality** (`encoderQuality.ts`): a quality setting of 0 (`QUALITY_AUTO`) means "work it out per rendition". Read the setting with `readQualitySetting` (keeps 0; `readQvbrQuality` would clamp it to 1) and resolve it with `resolveQuality(setting, codec, kbps, width, height, fps)`. H.264 uses the VOD workflow's bits-per-pixel rule, `round(23 − 3·log2(bpp / 0.1))` limited to 16–34 (1080p50 at 4841 kbps → 26); H.265 is 3 lower; AV1 stays 25. `fps` is the module framerate, a ceiling: a 25p source at a 50 fps setting gets a target 3 too high.
  - **VBR tuning** (`tuning`, `encoderTuning.ts`): B-frames 0–3, reference frames (0 = encoder default), trellis (default/off/on), min/max QP (0 / 51 = no limit), lookahead 0/10/20/40/60 frames, psy tuning (none/film/animation/grain). Read untrusted config with `readVbrTuning` (a max QP of 0 or below reads as no limit: 0 would cap every frame at QP 0, several times the rate); `encoderAsRun` gives the rate control, tuning and quality that run — the builder and status text both use it — and the builder emits only values off `UNTUNED` (what ran before these settings), so CBR and any caller without tuning keep their strings byte-identical. The transcoder fills a rendition's blanks from `VBR_TUNING_DEFAULTS` (B-frames 2, reference frames 3, trellis on: the VOD recipe below), which are also its manifest defaults. It applies only to effective `vbr` / `qvbr` / `cq` / `capped-vbr` on VA-API or software, H.264 / H.265; elsewhere stored values are ignored. `tune=zerolatency` stays on x264/x265, and the explicit settings override what it disables.

    | Setting | VA-API (vah264enc / vah265enc) | x264enc | x265enc (option-string) |
    |---|---|---|---|
    | B-frames | `b-frames=N` | `bframes=N` | `bframes=N:open-gop=0:rc-lookahead=max(L,N+1)` |
    | Reference frames | `ref-frames=N` (1 turns B-frames off; the driver may lower it, see below) | `ref=N` | `ref=N` |
    | Trellis | `trellis=true/false`, H.264 only (vah265enc drops it, so VA H.265 hides it) | option-string `trellis=2/0` (the property is a boolean = 1) | `rdoq-level=2/0` |
    | Min / max QP | `min-qp` / `max-qp` (they also bound QVBR `qpi`) | `qp-min` / `qp-max` | `qpmin` / `qpmax` |
    | Lookahead | — | `rc-lookahead=N mb-tree=true` | `rc-lookahead=N:cutree=1` |
    | Psy tuning | — | `psy-tune=X` | — |

    H.264 baseline forces B-frames off. x265 refuses to start with B-frames at or past its lookahead depth (0 under zerolatency), so B-frames raise the applied lookahead to at least B-frames + 1; `open-gop=0` keeps every keyframe an IDR (untuned x265 keeps its default open GOP: later keyframes are CRA). VA clamps the QVBR quality into min/max QP, and x264's `quantizer` stops at 50. VA also lowers reference frames to its driver's limit without telling the status (Intel i915: H.264 3 without B-frames / 4 with, H.265 2 / 3). x264 itself limits lookahead to max(GOP frames, CPB seconds × fps): at GOP 50 and a 1 s CPB, 60 runs as 50, though the status says `la60`. Build status tags with `encoderAsRun` + `tuningTags`, not from the config. **Constant GOPs:** VA closes every GOP with an IDR at `key-int-max`; x264/x265 also need `sceneCut` 0 (keyframes line up within one transcoder, not across transcoders or restarts).

    **VOD recipe (VA-API, measured 2026-12 on an Intel Meteor Lake iGPU, i915 iHD driver).** Two 1080p50 clips: a hard one (a night-time choir, dark and grainy, moving camera; 665 frames) and an easy one (a speaker at a lectern, soft background; 1422 frames). Every encode was fed the same decoded frames and scored against the source with VMAF v0.6.1 (mean, and the worst 5 % of frames). Hard clip:

    | 1080p rendition, 4841k cap | Video rate | VMAF | Worst 5 % | GPU time vs VBR |
    |---|---|---|---|---|
    | `vbr` (today) | 4829k | 85.5 | 76.5 | — |
    | `cbr` | 4829k (same bitstream as `vbr`) | 85.5 | 76.5 | −9 % |
    | `qvbr`, Auto quality (q26) | 4725k | 85.1 | 76.3 | +9 % |
    | `qvbr` Auto + B-frames 2, reference frames 3, trellis on | 4811k | 86.0 | 79.0 | +16 % |
    | the same at speed preset `slow` (`target-usage=1`) | 4787k | 86.2 | 79.5 | +109 % |
    | the same tuning at an 8068k cap (Auto q24) | 7948k | 92.9 | 88.4 | +39 % |
    | `cq` q28 + the VBR defaults (no cap) | 8780k | 94.0 | 88.9 | — |
    | `cq` q26 + the VBR defaults (no cap) | 11255k | 96.1 | 91.6 | — |

    Easy clip, all but `cbr` with the VBR defaults:

    | 1080p rendition | Video rate | Busiest 1 s | VMAF | Worst 5 % |
    |---|---|---|---|---|
    | `cbr` 4841k | 4825k | 5151k | 92.6 | 91.0 |
    | `qvbr` 4841k cap, Auto (q26) | 4693k | 7844k | 93.2 | 91.1 |
    | `qvbr` 4841k cap, q30 | 3925k | 7375k | 91.9 | 90.4 |
    | `cq` q30 | 2745k | 4241k | 91.5 | 89.7 |
    | `cq` q28 | 4231k | 6445k | 93.1 | 91.5 |
    | `cq` q26 | 6421k | 9344k | 94.3 | 92.9 |
    | `qvbr` 8068k cap, Auto (q24) | 7613k | 12096k | 94.5 | 92.7 |
    | `qvbr` 12000k cap, q28 | 8717k | 12133k | 94.2 | 92.8 |

    - On this driver VA `vbr` gives exactly the `cbr` bitstream at the same bitrate and CPB, so it is no VOD mode. Use capped quality (`qvbr`) with Auto quality.
    - B-frames 2, reference frames 3 and trellis on are the VBR renditions' defaults. They lift the worst frames most, and on a live 6-rung 1080p50 ladder they added no measurable GPU time (33 % of one video engine, against 36 % untuned) and about 4 ms of latency.
    - Keep speed preset `fast`: `slow` doubles the GPU time for +0.2 VMAF.
    - The rung bitrate matters far more than any setting. The same tuning at 8068k scored 92.9 against 86.0. On a dedicated VOD ladder, raise the rungs before anything else.
    - Capped quality holds the cap on average, but with a 1 s CPB single seconds ran up to about 60 % over it (a CPB of N seconds allows the cap × (1 + N) in any one second).
    - To lift the cap on VA, use `cq`, not a higher cap: Intel's QVBR climbs toward a high cap (q28 under 12000k averaged 8717k, where `cq` q28 took 4231k) for no better score than `cq` q26 at 6421k. `target-percentage` 50, 67 and 100 gave the same QVBR bitstream.
    - What `cq` costs depends on the content: Auto's q26 took 1.3× the 4841k rung on the easy clip and 2.3× (busiest second 3×) on the hard one. Set its quality explicitly; q28 is a good start.
    - **On this driver `cq` quality 23–26 encode alike.** Both clips gave the same rate at 1080p, 360p and 144p for every value from 23 to 26, while each step outside that band moved it 15–20 %. Auto lands in the band on a typical ladder, so it runs like q23. To save bits, step to 27 or above; to spend more, go to 22 or below. Under `qvbr` the quality hardly moves the rate below about q27: the cap rules.

    The whole easy-clip ladder, run in real time through the transcoder's own launch strings (one decode, six VA renditions; lower rungs scored after a bicubic upscale to 1080p, so compare along a row only). Rates are % of the rung:

    | Rung | `cbr` | `qvbr` Auto | `cq` Auto | `cq` set per rung |
    |---|---|---|---|---|
    | 1080p 4841k | 100 %, 92.6 | 97 %, 93.2 | q26: 133 %, 94.3 | q27: 107 %, 93.7 |
    | 720p 2641k | 99 %, 84.5 | 93 %, 84.4 | q25: 86 %, 84.8 | q24: 86 %, 84.8 |
    | 480p 1232k | 99 %, 73.2 | 97 %, 74.7 | q25: 116 %, 76.0 | q26: 116 %, 76.0 |
    | 360p 704k | 101 %, 56.0 | 100 %, 58.3 | q25: 184 %, 61.8 | q28: 130 %, 60.2 |
    | 240p 352k | 102 %, 34.1 | 102 %, 36.6 | q25: 175 %, 40.0 | q28: 129 %, 38.3 |
    | 144p 176k | 102 %, 7.0 | 102 %, 8.3 | q23: 174 %, 10.7 | q26: 174 %, 10.5 |

    - Capped quality beat CBR on every rung but 720p, which tied on 7 % fewer bits.
    - Auto under `cq` overspends the small rungs: on the easy clip 360p and below ran at 1.75–1.84× their rung, because a small picture needs more bits per pixel for the same quality. A rung that exceeds its bitrate defeats its purpose for viewers on slow links. On a mixed ladder keep 480p and below on `qvbr`, or set their quality to 28–30.
    - The mode did not change the GPU cost: the six-rung ladder took 7.3–8.1 s of video-engine time per 30 s in all three modes. All three put an IDR every `gopFrames` on the same PTS on all six renditions, with ordered DTS and the same H.264 levels.
    - Live, for 17 minutes beside a CBR ladder fed by the same source, `cq` Auto gave the same rung shape: 1080p 122 % of the CBR rung, 720p 75 %, 480p 92 %, 360p and below 134–137 %, the whole ladder 8 % above CBR. On the same frames 1080p scored 90.9 against CBR's 89.8 and 360p 65.2 against 60.2. GPU time, added latency and health did not change. **Uncapped means bursts:** 1080p peaked at 14.6 Mb/s, 3× its rung, so size whatever carries a `cq` ladder for its peaks, not its rung bitrates.
    - For HLS, set `sceneCut` 0 and one `gopFrames`. Every rendition's keyframes were IDRs on the same PTS, and the DTS stayed ordered through a downstream MPEG-TS muxer.
    - For reference, x264 `veryfast` capped CRF at the same 4841k cap scored 78.8 (4869k). VMAF and PSNR under-rate x264's psychovisual tuning, so treat that gap as indicative only.

  **The `v4l2` (Pi bcm2835) branch ignores `rateControl` and pins VBR** — its CBR mode throttles live encoding to ~10 fps (measured 2026-09-02; see `buildV4l2ExtraControls`). Hide CBR/VBR-only fields on that impl with `"x-showWhen": "encoderImpl=software,va,auto"`, as the video-encoder manifest does. The v4l2 H.264 branch declares level 4.2 (kernel 6.12 validates level vs resolution × fps at STREAMON; 4 rejects 1080p50).
- `buildScaleStage({ width, height, impl, hwScalers, threads? })` — the scale/convert fragment: `vapostproc` (VA memory, must touch the encoder) or `v4l2convert` (Pi 4 ISP) when the impl's own scaler is installed, else software `videoscale ! caps ! videoconvert` (threaded when `threads` is given). Both the transcoder leaf and the video-encoder capture tail use it; probe scalers with `ProbedEncoders.probe(…, { probeHwScalers: true })`.
- `buildV4l2ExtraControls(codec, bitrateBps, kif)` — the `extra-controls` struct for `v4l2h26xenc`, also what a live bitrate update must re-send in full (the driver keeps only the last write). Always `video_bitrate_mode=0` plus `repeat_sequence_header=1` and both GOP controls.
- `parseResolution('1280x720')` — the `resolution` config field parser (defaults to 1080p on garbage). Shared so no plugin re-implements it.

```typescript
static probed: ProbedEncoders = ProbedEncoders.unprobed();

static async initManifest(manifest: Record<string, any>): Promise<void> {
    MyModule.probed = await ProbedEncoders.probe(ENCODER_ELEMENTS);
    MyModule.probed.applyToManifest(manifest);
}
```

Latency-sensitive knobs (SRT `latency`, the video-encoder's `cpbSeconds`) are deliberately per-instance settings, not code defaults: SRT latency is a per-link number (10 ms on this LAN, 500–2000 ms on WAN links) and a code default of one of them would be wrong for the other.

##### Rendering to the box's compositor

`ensureWaylandEnv()` (from `@media-router/engine`) seeds `XDG_RUNTIME_DIR` / `WAYLAND_DISPLAY` from the live compositor socket when the engine was launched without a session env (systemd-user). Call it before building any `waylandsink` pipeline; every rendering plugin shares it — never copy the function into a plugin.

##### Shared 302M audio helpers

SMPTE-302M (PCM-in-MPEG-TS) is the timeline-preserving audio transport between modules
— use these instead of hand-rolling pipelines. They live in the **`audio-302m-core`
library plugin**, not in the engine (shared media-domain code belongs to a
`<domain>-core` plugin per [ADR-0001](../docs/adr/0001-plugin-owned-native-and-python-code.md)),
so import them from `@media-router/plugin-audio-302m-core` and declare the dependency:

```json
"dependencies": {
    "@media-router/engine": "workspace:*",
    "@media-router/plugin-audio-302m-core": "workspace:*"
}
```

- `buildAudioMixInput({ sources, channels?, mixerName?, branchQueueMs?, liveInputs?, branchAsrc? })` —
  N × 302M inputs into one aligned `audiomixer`, or a direct branch with no aggregator
  when there is exactly one source (not in live-input mode; ADR-0008's bypass). Every
  branch decodes on content time: `mrtsdemux select=audio/x-smpte-302m` is the formula
  demux (running time = PES PTS − 1 h), so each branch is on its producer's house time
  with nothing to align. Each branch's decode `mrasrc`
  (`<mixerName>_asrc<i>`, `liveAsrcName` in live-input mode; house-clock Phase 3) passes a
  source on house time untouched and resamples one on a clock of its own to house rate
  once it measures it, the path's one resample. `branchAsrc: false` leaves the direct
  branch's to the caller's own `mrasrc` after the continuation, which then carries both
  terms (audio-output-302m, OQ-23); a mixer-arm branch always keeps its own, so each
  source is matched before the mix. In the mixer arm each branch ends
  in its `mralignwatch` (`aligner=<mixerName>`, `input` = the connection id,
  `hold-on-eos=true`, `seed-lateness` from the source's `seedLatenessMs` when the router
  gives one), so the mixer waits for data or a gap on every pad, goes on without an input
  silent past its limit W (that input is gapped), and drops nothing that comes late. Returns
  `{ fragment, continuationName }`; continue the chain from `${continuationName}. ! …`, the
  terminal capsfilter `<mixerName>_out` in every arm. Feed it `getModuleBusSources(id)`
  entries filtered by your input port. PTS-preserving by contract — never add
  `pulsesrc`, `do-timestamp`, or `tsparse set-timestamps` around it. `mixerName` is a
  name PREFIX for the fan-in's elements (the mixer arm also names the `audiomixer`
  `<mixerName>`); give it a distinct value per input pin when a module builds more than
  one fan-in. `branchQueueMs` sizes the single-source arm's queue only. The mixer arm is
  non-live, so a `sync=true` sink after it would add no ring latency of its own;
  audio-output-302m's sink runs `sync=false` and plays the mix as it comes (B-167), with
  nothing between the continuation and its render tap. Every module built on it
  returns `eosDrain: false`: the aligners hold each input's EOS, so the drain would wait
  out its 6 s timeout.
- `alignedMixer({ name, caps, outName })` — `audiomixer name=<name> latency=0
  start-time-selection=first ! capsfilter name=<outName> caps=…`, every 302M
  aggregation point (the fan-ins and n1-mixer-302m's output mixers). Non-live, so it
  never times out and nothing free-runs after EOS; `start-time-selection=first`, because
  under `base_time=0` the default `zero` would emit the box's uptime as silence first.
  Feed every pad through `mralignwatch`: one live pad turns the aggregator live, and it
  then drops what comes late (see "Aligners" below). The fan-in rules that stand —
  chaining only from `continuationName`, and the single-source bypass — are locked in
  [ADR-0008](../docs/adr/0008-302m-fan-in-contract.md), whose force-live pacing ADR-0029
  (Phase 2) superseded.
- `build302mMixBranch(source, { channels?, mixerName, demuxName, asrcName })`,
  `liveMixInputBranch(mixerName, source, opts?)`, `liveInputBranchFor(mixerName,
  connectionId, source?, opts?)` — one source's branch into a mixer you build yourself,
  ending in its `mralignwatch` (the unlinked src pad a live add ghosts), and the
  `getLiveInputBranch` answer for an edge; `mixInputBranchName`, `liveDemuxName` and
  `liveAsrcName` give the bin, demux and ASRC names a later live remove finds.
- `build302mEncodeBranch({ format?, channels?, asrc?, restamp? })` — PCM → 302M-in-TS encode tail
  (`S32LE`/48 kHz, `avenc_s302m strict=experimental` — ffmpeg gates the encoder; the
  bitstream is standard). A PCM capture passes `asrc: true` (`mrasrc` in place of
  `audioresample`, the path's one resample, locked to the capture clock) and
  `restamp: buildRestamp({ mode: 'fixed', … })`, appended after the mux (see "Ingest
  timing"); without either the string is the one the mixers have always built.
  Stereo by default; `channels` is snapped onto the 2/4/6/8 set
  a 302M stream can carry — that is the FORMAT's ceiling, so a wide desk is several
  producer modules, never one wide stream ([ADR-0014](../docs/adr/0014-302m-stream-width.md)).
  A producer that emits anything but stereo must also declare it via
  `getBusStreamChannels(portId)` (see below) so consumers size their channel-map
  matrices correctly. Caller appends `buildBusSink(...)`.
- `normalize302mChannels(n)` — the snap used above (1→2, 3→4, 5→6, 7→8, ≥9→8). Use it
  wherever a raw `channels` setting has to become a 302M wire width.
- `probe302mSupport()` — the one-call runtime gate for 302M features: probes
  `avenc_s302m` AND `mpegtsmux` accepting `audio/x-smpte-302m` (**gst ≥ 1.26**). Call it
  once from `static initManifest` and cache the flag (real examples:
  [`audio-transcoder`](audio-transcoder/engine/AudioTranscoderModule.ts),
  [`audio-mixer`](audio-mixer/engine/AudioMixerModule.ts)). The underlying
  `gstElementSupportsCaps(element, mediaType)` stays in `@media-router/engine` and is
  available for other caps probes.
- `mixMatrixClause(channelMap, srcChannels, dstChannels)` — a `ChannelMapEntry[]`
  rendered as an `audioconvert mix-matrix` (mono→stereo fan-out, downmix, channel
  picking, per-channel gain). `buildAudioMixInput` applies it per branch; single-source
  modules like `audio-transcoder` inline it on the trunk.
- `positionedChannelsClause(channels)` — `audioconvert <identity mix-matrix> !
  audio/x-raw,channels=N,channel-mask=<GStreamer default layout>`. Gives an
  unpositioned N-wide stream (whole-device `pipewiresrc` capture, a decoded wide 302M
  mix) the layout `avenc_s302m` insists on; `audio-input-302m` and `n1-mixer-302m`
  both encode through it. `POSITIONED_302M_MASK` is the mask table.
- `channelRange(first, last)` — `"5"` for one channel, `"5–12"` for a range: the device-channel
  span in a 302M module's health messages (input capture, output placement).
- `applyVolumeLiveUpdate(changes)` (protected on `GstPluginBase`) — the shared
  `volume`/`audioEnabled` live-update for any pipeline with the standard
  `volume name=vol` fader: merges config + drives the element (gst only, no pactl).
  Call it from `onLiveConfigUpdate`; handle extra live params after it.
- `capsStreamInfo(capsString)` — codec id + `nativeTs` flag + channels/rate/language from
  a serialized caps string (e.g. the `caps` field of `stream:discovered` events).
  `nativeTs` drives the in-band metadata layering rule (see the carousel section above):
  natively-signalled codecs never go into KLV. Real example:
  [`mpegts-muxer`](mpegts-muxer/engine/MpegTsMuxerModule.ts).

Burst warning: decoders release audio in ~150 ms PES-batch bursts (source muxers batch
audio PES). A small **leaky** queue downstream of a decoder sheds most of every burst —
severe stutter (measured). Encode-path queues on decoded audio must be NON-leaky; only
real-time capture paths (pulsesrc trickle) tolerate small leaky queues. Real examples:
[`audio-transcoder`](audio-transcoder/engine/audioTranscoderPipeline.ts),
[`audio-output-302m`](audio-output-302m/engine/AudioOutput302mModule.ts),
[`audio-input-302m`](audio-input-302m/engine/AudioInput302mModule.ts),
[`n1-mixer-302m`](n1-mixer-302m/engine/n1Mixer302mPipeline.ts) (N-1 mix-minus matrix
built from these helpers — decode each input once, `tee`, one aligned output mixer per
pair, each matrix link through its own `mralignwatch`).

#### `static registerServices(services)` — Contribute engine-wide services

Use when the plugin **owns** a device type that the manager-UI dropdown should populate from. The method is called once with the full `EngineServices` bundle; register a `DeviceProvider` so any other plugin can target devices of that type via `x-deviceType` in its config schema.

For PipeWire source/sink devices the engine ships a one-line helper:

```typescript
import {
    GstPluginBase,
    registerPipeWireDeviceProvider,
    type EngineServices,
} from '@media-router/engine';

export class AudioInputModule extends GstPluginBase {
    static registerServices(services: EngineServices): void {
        registerPipeWireDeviceProvider(services, { type: 'audio-source', direction: 'source' });
    }
}
```

A `direction: 'sink'` provider also drives **hardware sink volume normalisation**: on
every poll the engine resets any non-`MR_PW_*` sink that isn't at unity gain back to
100% on all channels. Gain staging is a software concern — attenuate on your own
`MR_PW_*` node or in GStreamer, never by turning a hardware sink down, or your
attenuation will stack on top of whatever WirePlumber restored (commonly 40%). See
[ADR-0006](../docs/adr/0006-hardware-sinks-held-at-unity-gain.md).

### Linking a stream to specific device channels

WirePlumber links a stream to a device by channel POSITION, so a ≤ 8-channel
stream on a multichannel (AUX-named) card only ever reaches its first two
ports. When a module must land on channels N..M, create the stream exactly that
wide and unpositioned (`audio/x-raw,channels=N,channel-mask=(bitmask)0x0`), give
it `node.name=<this.pwNodeName>` and `node.autoconnect=false` through
`pipewireStreamProps({...})`, and let the engine link it. Every `pipewiresrc`
and `pipewiresink` takes that helper: WirePlumber's pins (no fallback, linger;
#736), and the stream's node on the runner's real-time data loop (B-88;
otherwise PipeWire runs it on an ordinary thread that loses cycles on a busy
box). The runner also runs the capture's own GStreamer tasks, each one from the
`pipewiresrc` down to its first muxer, at real-time priority just below
PipeWire's (B-111): nothing to set, and whatever a module puts on that stretch
runs at that priority too. A `pulsesrc` or `pulsesink` takes
`pulsePinnedStreamProps({...})`: its node runs inside pipewire-pulse, on that
daemon's real-time loop. The engine names pipewire-pulse's socket in
`PULSE_SERVER` for every PulseAudio client it starts (pactl, the runners), so
none of them starts a PulseAudio daemon of its own while PipeWire is down
(B-199): spawn a tool with a copy of `process.env`, as `runnerEnv()` does, and
leave a pulse element's `server` unset.

In the module:

```ts
import { StreamPortLinker, type StreamLinkSpec } from '@media-router/engine';

private linkPlan: StreamLinkSpec | null = null;   // set in buildPipeline
private readonly linker = new StreamPortLinker({
    getPlan: () => this.linkPlan,
    onResult: (r, plan) => { /* status / health */ },
    onError: (err) => this.log.warn({ err }, 'link failed'),
});
// after super.onStart() and in onPipelinePlaying():
void this.linker.ensure();
```

`linkStreamPorts` reads `pw-dump` (the only place `port.id`, the channel index,
is exposed), waits for the stream node's ports, and links stream port k to
device port `firstIndex + k` by object id. It is idempotent, so calling it on
every PLAYING (a runner-internal restart re-creates the node) is the intended
pattern. Real examples: `audio-input-302m` (capture, dual-mono) and
`audio-output-302m` (placement). Background: ADR-0014, 2026-09-15 amendment.

For non-PipeWire devices (V4L2, DRM, custom hardware), register a raw provider:

```typescript
static registerServices(services: EngineServices): void {
    services.deviceProviders.register({
        type: 'drm-connector',
        pollMs: 0, // disable polling — DRM connectors don't hot-plug
        list: () => listDrmConnectors(),
    });
}
```

If enumerating the devices is **expensive**, make it demand-driven rather than
paying for it on every poll. V4L2 is the worked example: `v4l2-ctl` runs once for
the listing plus twice per `/dev/video*` node, which on a Pi (a dozen-plus ISP and
codec sub-devices) measured 12.4% of a core burnt continuously — on hosts with no
video module at all. `registerV4l2DeviceProvider` therefore serves a cached list
while nothing needs it, refreshing once per `V4L2_IDLE_ENUMERATE_MS` so hot-plug
still lands, and returns to the full 2 s cadence while at least one instance holds
a claim:

```typescript
export class VideoEncoderModule extends GstPluginBase {
    static registerServices(services: EngineServices): void {
        registerV4l2DeviceProvider(services);
    }

    constructor() {
        super();
        acquireV4l2Demand(); // instantiated, not started: a stopped module still shows a picker
    }

    async onDestroy(): Promise<void> {
        releaseV4l2Demand();
        await super.onDestroy();
    }
}
```

A module that is about to START a V4L2 capture pipeline calls `suspendV4l2Enumeration(ms)` first (from `onStart`, only when a device is configured — see the video-encoder): opening ANY `/dev/video*` node while a pipeline that uses the bcm2835 codec blocks is setting up wedges it or fails `v4l2src`'s buffer allocation, and every `v4l2-ctl` the provider spawns opens every node. The blackout is a window (10 s covers probe + spawn + reach-PLAYING), not a lock, and the cached list is served meanwhile. Don't call it from `buildPipeline`: that also runs for unconfigured modules (it would freeze the picker the operator is browsing) and from `refreshPipelineDescription`, which never re-enters V4L2 setup.

Gate inside `list()`, not on the poll timer: the registry's timer is not the only
caller — the manager heartbeat re-sends every device snapshot through
`getDevices()`, which calls `list()` directly.

Any plugin's config schema can then point at the registered type:

```json
"configSchema": {
    "properties": {
        "display": { "type": "string", "x-deviceType": "drm-connector" }
    }
}
```

Real examples: [`audio-input`](audio-input/engine/AudioInputModule.ts) / [`audio-output`](audio-output/engine/AudioOutputModule.ts) (audio-source/sink), [`video-encoder`](video-encoder/engine/VideoEncoderModule.ts) (V4L2), [`video-player`](video-player/engine/VideoPlayerModule.ts) (DRM connectors).

### Dynamic Ports (`getDynamicPorts`)

When a plugin's port count depends on its config (e.g. an N→M mixer where the user controls N and M), override `getDynamicPorts()` on the instance. The engine calls it every time the module's ports are queried — leave the manifest's `ports` field empty, and `getDynamicPorts` becomes the source of truth.

```typescript
getDynamicPorts(): Array<{
    id: string;
    direction: 'input' | 'output';
    streamType: string;
    label: string;
    maxConnections?: number;
}> {
    const pairCount = (this.config.pairCount as number) ?? 4;
    const ports: ReturnType<typeof this.getDynamicPorts> = [];
    for (let i = 0; i < pairCount; i++) {
        ports.push({ id: `in-${i}`, direction: 'input', streamType: 'audio/pcm', label: `In ${i + 1}` });
        ports.push({ id: `out-${i}`, direction: 'output', streamType: 'audio/pcm', label: `Out ${i + 1}` });
    }
    return ports;
}
```

Triggering regeneration: changing a config field that affects port count (e.g. `pairCount`) is enough — the `patchRules` cascade re-emits the dynamic ports and prunes any connections to ports that no longer exist.

**Plugin-driven port changes (`emitConfigUpdate` → live refresh).** A plugin can write its own config to persist runtime discoveries (ts-splitter writing the streams it discovers into a `discoveredStreams` array) via `this.emitConfigUpdate({ key: value })` — this persists to SQLite and broadcasts to the UI. When the changed key affects the port set, the engine re-resolves `getDynamicPorts` off the back of that update and pushes a `/modules/<id>/ports` patch, so the new ports appear on the open Vue Flow node **without a reload**. Debounce these writes (only `emitConfigUpdate` when the discovered set actually changed) so a steady detection loop doesn't spam SQLite. Retiring a discovered port (ADR-0021): only when the source is demonstrably live with a different set (a discovery event that omits the PID — a dark source sends none), and only if nothing references the port — ask `this.services.mediaRouter.hasStoredConnection(instanceId, portId)`, which answers from the PERSISTED graph; the live `getConnections()` map drops a consumer's edges while that consumer is disabled or restarting, so it would prune a port whose stored connection then dangles. A referenced-but-absent entry stays, flagged `stale` (a `DynamicPort` display hint + label suffix), so the downstream connection survives.

**Dynamic ports that vanish take their connections with them.** When a re-resolution drops port ids the module had before (an operator removed a muxer input, a teletext page…), the engine retires every stored connection on those ports — live teardown plus a `remove /connections/<id>` patch to the manager — so nothing dangles (`ModuleLifecycle.onDynamicPortsRemoved`). Consequence for plugin authors: **never derive a port id from an array index** when entries can be removed — the ports after the gap would be renamed and their connections would slide onto the wrong input (the muxer keys each input with a persisted `key` for exactly this reason). If a port must survive its stream going away, keep it in the list (the ts-splitter's stale rule above).

For plugins where each port maps to a distinct PipeWire node (rather than one shared null-sink for the whole module), also implement `getPipeWireNodeForPort(portId)`:

```typescript
getPipeWireNodeForPort(portId: string): { source?: string; sink?: string } {
    // e.g. each output port has its own remap-sink named MR_PW_<instanceId>_<portId>
    return { sink: `${this.pwNodeName}_${portId}` };
}
```

Real examples: [`n1-mixer`](n1-mixer/engine/N1MixerModule.ts) (per-port PipeWire nodes), [`ts-splitter`](ts-splitter/engine/TsSplitterModule.ts) and [`mpegts-muxer`](mpegts-muxer/engine/MpegTsMuxerModule.ts) (dynamic outputs/inputs based on stream counts).

### Bus stream width (`getBusStreamChannels`)

A producer whose bus stream width is a runtime choice implements
`getBusStreamChannels(portId): number | undefined` on its module. `MediaRouter.getModuleBusSources`
hands the value to every consumer of that port as `sourceChannels`, and the 302M fan-in
(`buildAudioMixInput`) sizes each branch's channel-map matrix from it. It describes the
WIRE, never a config field: `audio-input-302m` returns its normalised `channels` setting (Mono → 2, dual-mono);
`aes67-input`, whose `channels` setting is the received stream while the wire stays
stereo, declares nothing. Consumers default to stereo when nothing is declared.

The playback counterpart is
[`audio-output-302m/engine/outputPlacement.ts`](audio-output-302m/engine/outputPlacement.ts):
`buildOutputPlacement({ device, channels, firstChannel, deviceChannels })` spreads an
N-channel mix onto device channels `firstChannel..` as an unpositioned stream as wide as
its last channel, 2 at least (`mix-matrix` + `channel-mask=0x0`). Since B-214 (ADR-0014's
amendment of 2026-11-06) it returns `fragment: null`, the legacy pipeline string
byte-identical, only for the default range (mono or stereo from channel 1) on a device of
2 channels or fewer or of unknown width, and a placed mix of 2 channels or more must reach
it pinned to GStreamer's default layout for its width (`pinnedLayout` on the 302M fan-in),
which the fragment relabels unpositioned with `capssetter`. Reuse it for any other
`pulsesink` presentation leg that needs to land on specific outputs of a multichannel card.

### Live Input Branches (`getLiveInputBranch`)

The multi-input counterpart of the swap below, for an AGGREGATOR sink
(audio-mixer, n1-mixer-302m, audio-output-302m from two sources): an edge
added to, removed from or re-mapped on one of its input ports becomes ONE
branch bin added to or taken off the
RUNNING pipeline — tracked runner verbs `bus_input_add` / `bus_input_remove`
(native and python) — instead of a module stop/start. The module's producer
sockets stay up, so nothing downstream restarts (#787: every wiring edit on
a 302M mixer used to ripple a stop/start through every consumer hop, and a
remove stalled 8 s on the EOS drain).

```typescript
getLiveInputBranch(sinkPortId: string, connectionId: string): LiveInputBranch | null {
    if (sinkPortId !== INPUT_PORT_ID) return null;
    const source = router.getModuleBusSources(instanceId).find(s => s.connectionId === connectionId);
    // { element: 'mixin', name: 'mixin_in_<hash>', description?: '<branch gst-launch text>' }
    return liveMixInputBranch('mixin', source, { channels });   // audio-302m-core
}
```

- `element` is the aggregator the branch links into (a `sink_%u` request
  pad); `name` the bin's name, stable per connection and IDENTICAL to the
  name `buildPipeline` gives that branch — so a branch built at start is
  found by a later live remove. `buildAudioMixInput({ liveInputs: true })`
  renders every start-time branch as `( name=<bin> … ) ! <mixer>.sink_<i>`
  through the same `liveMixInputBranch`, and always builds the mixer arm
  (the lone-source bypass of ADR-0008 rule 3 is given up: a hot add needs
  the aggregator to exist — so a lone input pays the aligned mixer's
  output block, about 10 ms, the cost that bypass avoided).
- A branch ends in its `mralignwatch`: an edge added to a RUNNING mixer is
  gapped at the mixer's pace from its first tick while it starts, so the
  mix never waits for it, and joins at the current position (its content
  from before that is discarded as stale). It carries no seed: its pace comes
  with its data, so one that delivers nothing holds no other input back
  (B-197; `liveInputBranchFor`). Without the watchdog a live pad would
  turn the non-live mixer live.
- `description` is the branch text ending in the element whose src pad
  links to the aggregator; it is absent on a remove (the connection record
  is already gone — only `element` + `name` are needed).
- The engine waits for the producer's edge socket, sends the add, then
  refreshes the stored description so a crash-replay rebuilds with the
  branch. A producer not up yet (gated, starting) gets no add: the module
  runs without the branch, "Input from X not running", until the socket
  accepts, and then it joins (B-194). The LAST edge of a port keeps the classic teardown (the module
  must idle); a channel-map edit is a remove + add of that one branch.
  Return null for an edge the running pipeline cannot take as one branch:
  one whose arrival changes more than one branch, or one into an aggregator
  the pipeline does not have (n1-mixer-302m's FIRST source on an input: it
  answers only for inputs with an `inmix<i>` in the pipeline its runner
  runs). Null means the classic restart at once. A refusal on the spot falls
  back to it too, but an add sent later (its producer not up yet) only
  warns, so a branch the hook promises must be one the runner can take
  (B-196).
- Pair it with `eosDrain: false` on the description: an audio-only bus
  producer has no decoder to drain, and its aligners hold every input's
  EOS, so the drain would stall its full 6 s (EOS to every consumer first).
- A live remove of a branch built at START works too: both runners find a
  bin's src pad whatever its name (a start-time bin's ghost pad is
  `ghost<N>`, not `src`) and release the aggregator's request pad, which a
  non-live mixer would otherwise wait on for ever.
- **A dead producer costs its own input, not the mix.** GstPluginBase fills
  `desc.liveInputBranches` (the bin names) from the hook, and the runner
  contains an error inside any of them — a producer idled or crashed under
  the branch's `unixfdsrc` — by dropping that branch and reporting
  `input_branch_lost` instead of failing the pipeline (the mixer goes on
  without that input; the module warns "Input from X lost — continuing
  without it"). When that producer reaches PLAYING again, the BusFanoutCoordinator
  re-links just that branch (`MpegTsBusExecutor.relinkLiveInput`: drop if
  still there, wait for the new edge socket, add, clear the warning) instead
  of ADR-0010 rule 4's whole-pipeline relaunch — so an upstream flap never
  restarts a live-input aggregator or anything below it.
- **Inputs apart: start with the sources that run (B-192).** A module may
  hand its branches over apart from `pipeline`, as
  `PipelineDescription.liveInputs` (`buildLiveMixInput` in audio-302m-core).
  The runner host then launches as soon as one of them is there, with every
  one that is (ADR-0010 rule 5), names the others not running, and the engine adds
  each when its producer plays — also when it plays before the module does,
  or launched before it. Name them in `getLiveInputBranch` too: the live
  verbs and the error containment go by it. audio-output-302m does this from
  two sources on, and answers the hook only while its built pipeline is the
  mixer (a second source on the direct one restarts it); audio-mixer and
  n1-mixer-302m do it for every source (B-197: a relaunch with a producer down
  waited for it). The runner appends the branches to `pipeline`: end it on an
  element, never on a `name.` link.

### Live Input Swap (`getLiveInputSwap`)

By default, adding or removing a `muxed/mpegts` connection **restarts the sink
module** (its `buildPipeline` must re-run). For a SINGLE-INPUT module whose
pipeline shape does not depend on which source feeds it, that restart is pure
damage: the module's own producer sockets close and every downstream consumer
restarts too (the head-end switch cascade). Opt out by declaring the input
`unixfdsrc` swappable:

```typescript
getLiveInputSwap(sinkPortId: string): { element: string } | null {
    return sinkPortId === INPUT_PORT_ID ? { element: INPUT_SRC_NAME } : null;
}
```

The engine then handles a source re-wire make-before-break: the removed edge
stays attached for a 15 s window (module health shows a warning); a matching
add re-points the input at the new edge socket via a tracked `bus_reinput`
RPC — outputs and downstream consumers never notice. Window expiry (a plain
disconnect) runs the classic teardown. Only declare this for ports where a
source swap changes NOTHING in the module's shape besides the input socket;
modules whose branch set depends on the source (mpegts-muxer) must keep the
restart.

The RPC target defaults to the gst child process (the runner re-points the
named `unixfdsrc`). A NATIVE sink (no GStreamer pipeline) overrides
`getLiveSwapTarget()` with a `NativeSinkController` — the engine then sends
its child a `{"cmd":"reinput","socket":…}` stdin verb and awaits
`reinput_done`. Real example: [`ts-splitter`](ts-splitter/engine/TsSplitterModule.ts),
whose data path is the native `mr-tssplit` child (the plugin's own
`native/mr-tssplit/`, resolved at runtime with
`resolveNativeBinary('mr-tssplit', 'ts-splitter')` — see "Native & Python
code in plugins" for the resolution order).

`NativeSinkController` also exposes `addOutput(pid, tee)` for a producer whose
output set is fixed at spawn: a port discovered mid-run is declared on the
RUNNING child (`{"cmd":"add_output",…}` → `output_added`) instead of forcing
the `materializeProducerPort` restart. The module allocates the bus channel at
discovery time, so the engine finds the port already assigned and never has to
bounce the producer. A rejected/timed-out verb simply leaves the port
undeclared — the restart path still materialises it.

### Device Watchdog (Hardware Hot-Plug)

Plugins bound to a specific hardware device (USB mic, HDMI display, V4L2 camera) can opt into a hot-plug watchdog that polls PipeWire every 2 s and calls subclass hooks on disconnect/reconnect. Override `getWatchedDeviceName()` to enable; the base class handles the polling.

```typescript
export class AudioInputModule extends GstPluginBase {
    private deviceName = '';

    async onInit(config: Record<string, unknown>, services?: ModuleServices): Promise<void> {
        await super.onInit(config, services);
        this.deviceName = (config.device as string) ?? '';
    }

    // Return the PipeWire device name to watch (or null to disable).
    protected getWatchedDeviceName(): string | null {
        return this.deviceName || null;
    }

    // Called when the device disappears — teardown PipeWire nodes etc.
    protected async onDeviceDisconnected(): Promise<void> {
        if (this.remapModuleId !== null) {
            await this.services!.pipeWire.unloadModule(this.remapModuleId, this.pwNodeName);
            this.remapModuleId = null;
        }
    }

    // Called when the device reappears — rebuild whatever onDeviceDisconnected tore down.
    protected async onDeviceReconnected(): Promise<void> {
        this.remapModuleId = await this.services!.pipeWire.loadRemapSource(/* ... */);
    }

    async onStart(): Promise<void> {
        await super.onStart();
        this.startDeviceWatchdog(/* initiallyConnected */ true);
    }

    async onStop(): Promise<void> {
        await this.stopDeviceWatchdog();
        await super.onStop();
    }
}
```

The base class flips `health` to `'error'` on disconnect and back to `'ok'` once `onDeviceReconnected` resolves. If reconnection throws (e.g. the device returned but format probing failed), the watchdog stays in "disconnected" mode so the next tick retries.

**A lost PipeWire stream takes the same path (B-195).** A PipeWire restart (the Device Manager's Apply or Restart PipeWire) is not safe on its own: a `pipewiresrc` posts no error when its daemon goes away (its task just stops), and a restart is over before a 2 s presence poll could see the device missing. So the watchdog also tears the module down, with a warning naming the cause, and rebuilds it through `onDeviceDisconnected`/`onDeviceReconnected` once the device is listed again, when:
- PipeWire's daemon changed under the module (`pactl info`'s cookie, compared at each poll with the one its streams started on);
- an element named in the description's `pipeWireElements` fails: the runner host marks the error `pipewire_lost` and does not restart that runner (a restart loop while PipeWire is down), e.g. `{ pipeline, pipeWireElements: ['capture'] }` with `pipewiresrc name=capture …`;
- a capture's meter stops while PLAYING: set `protected readonly captureStallMs = PIPEWIRE_CAPTURE_STALL_MS` when the pipeline's `level` reads the capture (a silent input still sends readings, so silence is never a loss); or the module calls `losePipeWireStream(cause)` itself.

Losses in a run back off (0, 2, 4 … 60 s before the rebuild), a device list nobody answers is "unknown", not an unplug, and nothing is rebuilt or logged while PipeWire stays down. Unload a PA module you loaded by passing its node name, `unloadModule(id, this.pwNodeName)`: after a pipewire-pulse restart the old ID can be another module's.

The device list is asked without blocking (B-200): `hasDevice`, `getDeviceInfo` and `deviceListing` return promises, answered within the pactl timeout (5 s) even when PipeWire hangs. Await them in `onInit`, `onStart` and the device hooks; what `buildPipeline` needs from them (a device's width) is read before `super.onStart()`, since the build cannot wait, as the 302M modules do.

While PipeWire gives no answer (a hang: pactl times out) or does not run (pactl fails at once), `deviceListing()` is its last answer marked `stale` with the reason and since when (`devices` null if it never answered), and `hasDevice` is `null`: unknown, never gone (B-207). The watchdog then neither tears a running module down nor rebuilds a waiting one. At start, call `startWaitsForDevice(name)`: it returns true, with the module waiting on its watchdog, both when the device is not listed ("not connected — waiting for hot-plug") and when PipeWire gives no answer ("PipeWire is not answering — starting once PipeWire and the device are back"). The device pickers keep the last list, each device's label and `meta.stale` saying why; a list with no device to mark is one nameless entry saying so ("No answer: PipeWire not answering since …"), which the picker shows as its header, not as a choice.

Real examples: [`audio-input`](audio-input/engine/AudioInputModule.ts), [`audio-output`](audio-output/engine/AudioOutputModule.ts), [`video-encoder`](video-encoder/engine/VideoEncoderModule.ts).

### Live-Updatable Settings: `liveUpdatableParams` vs `x-liveUpdatable`

Two paths exist for marking a setting as live-updatable (changeable without restarting the pipeline). Use **both** for clarity, or prefer the manifest flag.

- **Manifest flag** — `"x-liveUpdatable": true` (or `"x-live": true`) on the field in `configSchema`. This is the declarative default; the manager-UI uses it to skip the Apply button and the engine uses it to route the change to `onLiveConfigUpdate` rather than restarting.
- **Code property** — `protected liveUpdatableParams: string[] = ['volume', 'bitrate']` on the module class. This is the runtime override path. `GstPluginBase.getLiveUpdatableParams()` returns this array; subclasses can override the method to compute it dynamically (e.g. `video-encoder` only marks `bitrate` live when the current codec supports it).

When the two disagree, the runtime `getLiveUpdatableParams()` result wins for behaviour, but the manifest flag still controls UI affordances. Keep them aligned unless you have a runtime reason to diverge.

### Outputs play on arrival (house-clock Phase 4)

An output plays content as it arrives: every presentation sink runs
`sync=false` and `qos=false` (the audio outputs' `pulsesink` by the runners'
hook), with no `ts-offset` and no `max-lateness`, and
nothing on its path drops a buffer for being late (ADR-0029 Phase 4). There
is no playout offset to read and no trim to add, so a presentation plugin
writes no timing arithmetic of its own:

- **Video** goes through `mrvideopace` before its sink: each frame on its
  content's cadence, never before it arrives, a display slower than the
  content matched by dropping frames evenly (Video Player, below).
- **Audio** goes through `mrasrc` with `deviceSink` (its card's clock read on
  a timer, `margin-ms` its sink margin, B-249) and ends in a `sync=false` sink at
  `buffer-time=OUTPUT_RING_US`, the Audio Output (302M) behind `buildOutputQueue()`
  (`outq`), the Audio Decoder with no queue before it
  (`packages/engine/src/plugins/outputSink.ts`).
- **Lateness is shown, not budgeted**: the output's Render lateness is when
  its frame is presented or its sample heard, read from those elements, and
  what a stall holds up shows as latency that the device elements drain back
  at most 0.5 % faster (see "The time-sync contract" below).

Removed in Phase 4, nothing migrated, stored values ignored (OQ-33): the
playout offset D and its settings Playout Offset (`playoutOffsetMs`, on the
inputs and the TS Splitter), Lip-Sync Trim (`lipSyncMs`) and Sync Trim
(`syncOffsetMs`), `EngineServices.playoutOffsetMs` and `.playoutReanchor`,
the `onRoutePlayout*` hooks, `MR_PLAYOUT_OFFSET_MS` and `MR_PLAYOUT_REANCHOR`,
the playout re-anchor (raises and rebases) and the backlog shedder
(`PipelineDescription.backlogShed`). `removedTimingSettings.test.ts` fails a
manifest that declares any of them again.

### Interacting with the GStreamer Pipeline

Media Router uses a **Python GStreamer runner** (`gst-pipeline-runner.py`) instead of `gst-launch`. This gives plugins programmatic access to the running pipeline via `GstPluginBase` methods.

#### Architecture

```
Plugin (TypeScript)
    │ this.setElementProperty('enc', 'bitrate', 256000)
    ▼
GstChildProcess ──► InProcessRunnerHost ──► GstRunner      (all in the engine process)
    │ JSON command → python stdin
    ▼
gst-pipeline-runner.py (Python child, one per module)
    │ pipeline.get_by_name('enc').set_property('bitrate', 256000)
    ▼
GStreamer C library (live property change on running pipeline)
```

The runner orchestration lives in the engine process (ADR-0012); only the
python runner is a child, so a GStreamer crash still takes down one module
and nothing else. `MR_GST_RUNNER_FORK=1` puts the runner back behind a forked
`gst-runner.js` shim per module (the pre-ADR-0012 shape) as a rollback.

#### Element Naming

GStreamer auto-names elements as `elementtype0`, `elementtype1`, etc. To target a specific element, use the `name=` property in your pipeline string:

```typescript
// In buildPipeline():
const pipeline = 'pulsesrc ! opusenc name=enc bitrate=128000 ! mpegtsmux ! udpsink name=usink ...';
```

Now you can reference `enc` and `usink` by name.

#### Set Element Property (Live, No Restart)

Change a GStreamer element property on a running pipeline:

```typescript
// Change encoder bitrate without restarting
await this.setElementProperty('enc', 'bitrate', 256000);

// Change volume on a GStreamer volume element
await this.setElementProperty('vol', 'volume', 0.5);
```

Live values are **sticky across restarts**: the engine records the last value
set per element property and replays them on every PLAYING transition. A
crash-restart rebuilds the pipeline from the original string (start-time values
only), so without the replay live changes would silently revert. Calling
`setElementProperty` while the pipeline is down or mid-restart is also safe —
the value is recorded and applied on the next PLAYING. If your module drives an
element from its own control loop and assumes a fresh element state after a
restart (e.g. the audio-dynamics ducker's `volume`), re-seed explicitly in
`onPipelinePlaying()` — the replayed value wins otherwise.

#### Get Element Property

Read a property value from a running element:

```typescript
const bitrate = await this.getElementProperty('enc', 'bitrate');
// Returns: 256000

const bytesServed = await this.getElementProperty('usink', 'bytes-served');
// Returns: 1234567 (for udpsink)
```

#### Getting data back from the pipeline (generic `pluginEvent` channel)

When a plugin needs the runner to stream data *back* — not just answer a one-shot `getElementProperty` — use the generic pipeline→plugin data channel instead of adding a bespoke event type through every layer. The runner emits `{channel, payload}`; the base class forwards it verbatim to your `onPluginEvent(channel, payload)` hook. A new kind of data needs an emitter in the runner and a `case` in your handler — **no changes to GstRunner / GstChildProcess / GstPluginBase**.

The built-in producer is **bus-message subscriptions**: for each `{element, structure}` in `PipelineDescription.busReports`, the runner forwards that element's matching ELEMENT bus messages on channel `<structure>:<element>` (payload = the GstStructure as an object). This is fully generic — `level`, `spectrum`, QoS, element stats messages all work with no runner change; a subscribed `level` element is forwarded instead of folding into the aggregate VU meter. Build any control loop on top — metering, gating, AGC, or ducking:

```typescript
buildPipeline() {
    return {
        pipeline: `pulsesrc device=${sc}.monitor ! audioconvert ! ` +
            `level name=sclevel post-messages=true interval=15000000 ! fakesink sync=false ...`,
        busReports: [{ element: 'sclevel', structure: 'level' }],   // stream this element's level back
    };
}

protected onPluginEvent(channel: string, payload: unknown): void {
    if (channel !== 'level:sclevel') return;
    const keyDb = Math.max(...(payload as { rms: number[] }).rms);
    // …drive your own envelope / control loop, e.g. this.setElementProperty('vol','volume', g)
}
```

Real example: [`audio-dynamics`](audio-dynamics/engine/AudioDynamicsModule.ts) (ducker mode) keys its gain envelope off `level:sclevel` and rides a `volume` element — an exact-floor sidechain ducker built from stock `level`/`volume`, no LADSPA. If your control loop must survive a runner crash-restart (which rebuilds the pipeline from the original string), re-seed it in `onPipelinePlaying()` — it fires on every PLAYING transition, including restarts.

#### Get Element Stats (GstStructure)

Some GStreamer elements expose a `stats` property as a GstStructure (e.g. `srtsrc`, `pulsesink`). This method reads it and converts to a JavaScript object:

```typescript
const stats = await this.getElementStats('srtsrc0');
// Returns: { 'packets-sent': 1234, 'rtt-ms': 5.2, 'pkt-loss-total': 0, ... }

const sinkStats = await this.getElementStats('pulsesink0');
// Returns: { 'rendered': 5000, 'dropped': 0, 'average-rate': -1.0 }
```

#### Live Config Updates

Override `onLiveConfigUpdate` to handle settings changes without pipeline restart. Declare which params are live-updatable:

```typescript
protected liveUpdatableParams = ['volume', 'bitrate'];

async onLiveConfigUpdate(changes: Record<string, unknown>): Promise<void> {
    // Volume: set on PipeWire null-sink (not GStreamer)
    if ('volume' in changes && this.services?.pipeWire) {
        await this.services.pipeWire.setSinkVolume(this.pwNodeName, changes.volume as number);
    }
    // Bitrate: set directly on the GStreamer encoder element
    if ('bitrate' in changes) {
        await this.setElementProperty('enc', 'bitrate', (changes.bitrate as number) * 1000);
    }
    Object.assign(this.config, changes);
}
```

#### Status Data (Stats Popup)

Plugins can send live data to the stats popup on the module node. First, declare `statusSections` in the manifest (see above). Then call `setStatusData()` to push values:

```typescript
// Set static config info
this.setStatusData('encoder', {
    codec: 'opus',
    bitrate: 128,
    sampleRate: 48000,
});

// Set UDP endpoint info
this.setStatusData('udp', {
    host: '239.255.0.1',
    port: 40000,
});
```

Sections that come and go at runtime (per peer, per caller, per PID) are
**dynamic sections**. Never assign `dynamicStatusSections` directly — go through
the base helpers so the status data of a departed subject is dropped with its
section (ids like a librist peer counter or a caller index never come back, and
the store leaked one entry per departed peer before):

```typescript
// Replace the whole list; data for sections no longer listed is deleted.
this.setDynamicSections(peers.map((p) => ({ id: `peer-${p.id}`, label: `Peer ${p.id}`, fields })));
// Add one section if absent.
this.upsertStatusSection({ id: 'caller-0', label: 'Caller 1', fields });
// Drop one section and its data.
this.clearStatusSection('peer-42');
```

Values are coerced to primitives. For structured PLOT data — a transfer curve,
a frequency response — use `setStatusGraph(section, key, graph)` instead: same
channel and same store, but the value keeps its shape so a `x-widget: "graph"`
settings prop can render it. See
[Graph status fields](#graph-status-fields-x-widget-graph). Note that
`setStatusData` replaces a section wholesale while `setStatusGraph` merges into
one, so graphs want a section of their own.

#### Polling Live Stats — `ThroughputPoller`

For output-bitrate stats, use the shared `ThroughputPoller` (from `@media-router/engine`) instead of hand-rolling a `setInterval` + `lastBytes`/`lastPollTime` bookkeeping. Construct it with a `getBytes` reader and a `publish` callback, then `start()` in `onStart` and `stop()` in `onStop`:

```typescript
import { GstPluginBase, ThroughputPoller, type ThroughputSample } from '@media-router/engine';

export class MyEncoderModule extends GstPluginBase {
    private readonly throughput = new ThroughputPoller({
        // Return the cumulative byte counter, or undefined when idle/unavailable.
        getBytes: async () => {
            const served = await this.getElementProperty('usink', 'bytes-served');
            return typeof served === 'number' ? served : undefined;
        },
        publish: (s: ThroughputSample) =>
            this.setStatusData('throughput', {
                'Output Bitrate': `${s.bitrateKbps} kbps`,
                'Total Bytes': `${(s.totalBytes / 1024 / 1024).toFixed(1)} MB`,
            }),
        // intervalMs defaults to 2000
    });

    async onStart(): Promise<void> { await super.onStart(); this.throughput.start(); }
    async onStop(): Promise<void> { this.throughput.stop(); await super.onStop(); }
}
```

The poller owns the timing so every plugin gets the same correct behaviour:

- **Idle skip** — when `getBytes` returns `undefined` (pipeline not playing yet), the tick is skipped and nothing is published, so an idle module stops emitting spurious "0 kbps" updates.
- **Where the bytes are counted.** For a producer's `busout_*` tee under the time-sync contract, the runner reads the native `mrtsstamp` element's `bytes-total` property (it is spliced at the head of every egress — directly on the producer's src, ahead of the caps pair and the tee — and counts in C, armed or in passthrough). Everything else — including a producer on a box without the `mrtsstamp` plugin (no element spliced) — falls back to a pad probe that is buffer-LIST aware, which does not help on that tee: the lists are already dismantled there, so the per-buffer cost returns there. Never add a per-buffer python probe on an egress path: `capssetter`/`capsfilter` dismantle the mux's buffer lists into ~1170 single buffers/s at 12 Mbps, and the old BUFFER-only probe there cost 0.5–0.7 of a core PER PRODUCER (a Pi 4 at 60 % busy fell to 26 % without it, 2026-09-02).
- **Counter-reset guard** — if a byte counter drops below its previous sample (the child was re-spawned via `restartOnError` and `udpsink` reset `bytes-served` to 0), that counter's delta clamps to 0 instead of reporting a negative rate. Guarded per counter.
- **Multiple counters** — `getBytes` may return a `Record<name, bytes>` instead of one number (one entry per sink); `publish` then receives `(total, counters)` with a per-counter `ThroughputSample` breakdown alongside the aggregate. Read the counters with `Promise.all` and return `undefined` if *any* is unavailable (a partial read would misreport rates). Real example: the transcoder publishes one bitrate row per rendition plus a Total from a single poller.

**Important:** The `key` in `setStatusData` must match the `key` field in the manifest's `statusSections.fields[]`. Mismatched keys will show "—" in the UI.

#### SRT Stats Example (Future)

When building an SRT plugin, the `srtsrc`/`srtsink` elements expose rich stats:

```typescript
// Poll SRT stats every 1s
this.statsTimer = setInterval(async () => {
    const stats = await this.getElementStats('srtsrc0');
    this.setStatusData('srt', {
        'RTT': `${stats['rtt-ms'] ?? 0} ms`,
        'Packet Loss': stats['pkt-loss-total'] ?? 0,
        'Bandwidth': `${((stats['mbps-bandwidth'] as number) ?? 0).toFixed(1)} Mbps`,
        'Clients': stats['callers-count'] ?? 0,
    });
}, 1000);
```

### Stream Probing

For modules that receive external streams (e.g. SRT input), probe the stream to detect the codec before building the pipeline:

```typescript
import { probeMpegTsStream, type ProbeResult } from '@media-router/engine';

private probeResult: ProbeResult | null = null;

async onStart(): Promise<void> {
    // Probe the stream
    this.probeResult = await probeMpegTsStream('239.255.0.1', 40000, 3000);
    // probeResult = { codec: 'opus' | 'aac' | 'mp2' | 'ac3' | 'unknown', sampleRate, channels, rawCaps }

    // Use the result in buildPipeline
    await super.onStart();
}

buildPipeline(config: Record<string, unknown>): PipelineDescription | null {
    let decoder: string;
    switch (this.probeResult?.codec) {
        case 'opus': decoder = 'opusdec'; break;
        case 'aac': decoder = 'avdec_aac'; break;
        case 'mp2': decoder = 'mpegaudioparse ! mpg123audiodec'; break;
        default: decoder = 'decodebin'; break;
    }
    // ...
}
```

Always probe the stream — this detects both codec and channel count regardless of source (local encoder, SRT, RIST, external):

```typescript
const udpSource = this.services?.mediaRouter?.getModuleBusSource(instanceId);
if (udpSource) {
    this.probeResult = await probeMpegTsStream(udpSource.host, udpSource.port, 3000);
    // probeResult.codec: 'opus' | 'aac' | 'mp2' | 'ac3' | 'unknown'
    // probeResult.channels: number | undefined (opus includes it, AAC doesn't)
    // probeResult.sampleRate: number | undefined
}
// For channels not in probe caps (e.g. AAC), fall back to encoder config:
const channels = probeResult?.channels ?? udpSource?.channels ?? this.config.channels ?? 2;
```

---

## PipeWire Integration (Audio Modules)

Audio modules create a named PipeWire null-sink for routing:

```typescript
export class MyAudioPlugin extends GstPluginBase {
    async onStart(): Promise<void> {
        if (this.services?.pipeWire) {
            this.paModuleId = await this.services.pipeWire.loadNullSink(
                this.services.instanceId, 2, 48000  // name, channels, rate
            );
        }
        await super.onStart();
    }

    async onStop(): Promise<void> {
        await super.onStop();
        if (this.paModuleId !== null && this.services?.pipeWire) {
            await this.services.pipeWire.unloadModule(this.paModuleId);
            this.paModuleId = null;
        }
    }

    getPipeWireNodes(): { source?: string; sink?: string } {
        return { source: `${this.pwNodeName}.monitor` };
    }
}
```

### PipeWire Node Naming

- Null-sink name: `MR_PW_{instanceId}` (e.g. `MR_PW_audio-input-abc123`)
- Monitor source: `MR_PW_{instanceId}.monitor`
- Access via `this.pwNodeName` (computed from `this.services.instanceId`)

### Volume Control

Set volume on PipeWire devices or null-sinks:

```typescript
// Set source volume (e.g. microphone)
await this.services.pipeWire.setSourceVolume('alsa_input.usb-...', 120);

// Set sink volume (e.g. null-sink for encoder/decoder)
await this.services.pipeWire.setSinkVolume(this.pwNodeName, 100);
```

Volume is in percentage (0-500+).

---

## The Inter-Module Bus (Generic Plugin Infrastructure)

String-valued pipeline properties (URLs, passphrases) go through `quoteGstString(value)` from `@media-router/engine`, which double-quotes and backslash-escapes for `Gst.parse_launch`. Free text inside a URI (an SRT passphrase or stream ID, a RIST link's CNAME) is percent-encoded first, with `encodeURIComponent` (B-112): srtsrc and srtsink decode each query value, and `mrristsrc` / `mrristsink` decode the CNAME, as librist decodes nothing and splits a URL's query at every `&`; so a RIST passphrase goes in as the element's `secret` property, never into a URL.

Inter-module routing of `muxed/mpegts` (and `audio/302m`) streams uses GStreamer unixfd IPC: a producer ends in a fan-out `tee` (`buildBusSink`), the engine attaches one `queue leaky=2 ! unixfdsink` branch per consumer edge at runtime (500 ms, byte-capped — every leaky queue on the bus carries a `max-size-bytes` next to its time bound, because a time-only bound goes unbounded once the stream's timestamps stall; see `packages/engine/src/plugins/queueBounds.ts`), and each consumer reads its own edge socket (`buildBusSrc`). `MediaRouter` allocates a **bus channel** (a port number that keys every socket path and the tee name — it never binds a socket) from a generic pool used by **any** plugin that produces or consumes a bus stream — encoders, demuxers, muxers, SRT in/out, RIST in/out. The API is plugin-agnostic; nothing about it is encoder-specific.

**Bus buffer contract (ADR-0011).** A bus buffer is one access unit of whole
188-byte TS packets — a gst producer's egress element coalesces the mux's
per-AU buffer list into one buffer; relay producers (srt-input, rist-input,
mpegts-ip-input) forward 1316-byte datagrams; native ingest chunks at 24 KB.
Two rules for every consumer: (1) **never assume a buffer size** — whole-packet
alignment is the only guarantee, a buffer may be 188 B or a 400 KB keyframe;
(2) **a wire-facing output must know whether its sink slices** — srtsink
slices to its payload size itself, `mrristsink` re-slices to 1316 bytes
itself, udpsink does not slice so use `buildTsRechunk(7)` (a pure re-chunk,
`set-timestamps=false`, never a re-timing). Forgetting (2) ships oversized
datagrams that fragment at the IP layer.

| Method on `services.mediaRouter` | Purpose |
|---|---|
| `assignBusChannel(instanceId, portId?)` | Acquire a channel for this module (or a specific output port for multi-port plugins). Returns `{ port }` or `null` if the pool is exhausted. |
| `getBusChannel(instanceId, portId?)` | Re-read a previously-assigned channel (e.g. when the same plugin builds the pipeline a second time). |
| `releaseBusChannel(instanceId, portId?)` | Release one specific slot. |
| `releaseAllBusChannelsFor(instanceId)` | Release the bare slot **and** every per-port sub-slot. Called automatically on module stop. |
| `getModuleBusSource(sinkModuleId, sinkPortId?)` | From the *consumer* side: find the upstream producer's channel + this consumer's edge `socketPath` for a given input port. Returns `undefined` if no connection. |

### Producer pattern (encoder, muxer, SRT-in re-broadcasting…)

```typescript
import { buildBusSink } from '@media-router/engine';

buildPipeline(config: Record<string, unknown>): PipelineDescription {
    const instanceId = this.services?.instanceId ?? '';
    const endpoint = this.services?.mediaRouter?.assignBusChannel(instanceId);
    const busSink = endpoint ? buildBusSink(endpoint.port) : 'fakesink sync=false';

    // alignment=0: a sparse stream (a cue, a data PID) must not wait for 7 packets
    // to fill a buffer; the egress coalesces per-packet buffers anyway (ADR-0011).
    return { pipeline: `... ! mpegtsmux latency=0 alignment=0 ! ${busSink}` };
}
```

For per-output-port allocation (e.g. MPEG-TS demuxer with N outputs), pass a `portId`:

```typescript
const ep = router.assignBusChannel(instanceId, 'audio-0');
```

### Producer pattern from Node (no GStreamer): paced sink + the unixfd fan-out sidecar

When the MPEG-TS bytes originate in Node (not in a GStreamer pipeline — e.g. hls-player's hls-pipe runner), the module publishes through the fan-out sidecar's ingest socket. **The data path** is `PacedUnixStreamTsSink` from `@media-router/engine` (`PacedTsSink` pacing core: ~60 s read-ahead with back-pressuring `write`, 2 s pre-fill, stall re-anchor — so whole-segment bursts never overrun the sidecar's per-consumer queues):

```typescript
import { PacedUnixStreamTsSink, busIngestSocketPath } from '@media-router/engine';

const sink = new PacedUnixStreamTsSink(busIngestSocketPath(endpoint.port));
await sink.write(tsBytes, segmentDurationSec); // blocks only when the read-ahead buffer is full
await sink.end(); // flush whole packets at media rate, then close
```

Use the `port` from `assignBusChannel` / `getBusChannel` — never hardcode socket paths. Chunks are queued zero-copy: hand over ownership and don't mutate the buffer after `write`.

**The unixfd fan-out** stands in for the gst producer's `tee ! queue leaky=2 ! unixfdsink` branches: it ingests the paced TS stream and serves each consumer edge socket with the GstUnixFd protocol (memfd + SCM_RIGHTS, CAPS-first, per-client 500 ms leaky queues). It is the native `mr-bus-fanout`, shipped by the `unixfdbus-core` library plugin (`unixfdbus-core/native/`); the python fan-out it replaced is deleted (house-clock Phase 2), so resolve the binary with `resolveNativeBinary('mr-bus-fanout', '<your-plugin-id>')` and report a module error when it is missing. It also puts the stream on house time: it rebases the TS onto house time at the first timing PES (playout start, media offset 0), re-anchors only on a source jump of more than 1 s, and stamps each buffer by identity (ADR-0029, Phase 2), so the module passes nothing but the ingest socket and the caps. The module wires it up with `UnixFdFanoutController` and hands the controller to the engine via `getBusAttachTarget()` — the `BusFanoutCoordinator` then drives `bus_attach`/`bus_detach` exactly as it does for gst producers:

```typescript
getBusAttachTarget(): BusAttachTarget | null {
    return this.fanoutController;
}

// onStart: spawn the sidecar and bridge its stdio to the controller
const fanout = resolveNativeBinary('mr-bus-fanout', 'hls-player'); // null: setHealth('error', …)
this.fanoutController = new UnixFdFanoutController(
    () => this.fanout,
    () => this.services?.mediaRouter?.onProducerPlaying(this.services.instanceId), // reattach on every sidecar ready
);
this.fanout = this.spawnRunnerProcess({
    label: 'mr-bus-fanout',
    command: fanout,
    args: ['--ingest', busIngestSocketPath(port), '--caps', BUS_TS_CAPS],
    autoRestart: true,
    stdin: true, // controller sends bus_attach/bus_detach as JSON lines
    onStdout: (line) => this.fanoutController?.handleLine(line),
});
```

The controller keeps the desired edge set and replays it on every sidecar `ready`, so sidecar crashes/restarts heal without engine involvement. Because the sidecar (not the data child) owns the edge sockets, consumers survive data-child relaunches (e.g. hls URL changes) with only a stream gap. See `plugins/hls-player/engine/HlsPlayerModule.ts` for the full reference implementation.

### Consumer pattern (decoder, muxer input, SRT-out…)

Consumers return `null` from `buildPipeline` when no upstream is connected. The router restarts them when a connection is made.

A consumer that demuxes builds its bus input with `buildBusDemux` from `@media-router/engine` (`packages/engine/src/plugins/busHelpers.ts`), the one helper every consumer uses (B-145): `buildBusSrc`, then the back-pressuring jitter queue of `buildTsUdpInput` when `jitterMs` is set, a `tee` for a report-only tap when asked (the module links the tap off `<tee>.`), and `mrtsdemux name=…`, in select mode with `select` or on the pad classes of `media` (every class when neither is set). The module appends only its own branch after the demux: decode, render, mux, ASRC placement. A pass-through output (SRT, RIST, MPEG-TS IP) has no demux and reads `buildBusSrc` alone.

```typescript
buildPipeline(config: Record<string, unknown>): PipelineDescription | null {
    const source = this.services?.mediaRouter?.getModuleBusSource(instanceId);
    if (!source) {
        this.setHealth('warning', 'No encoder connected');
        return null;
    }
    const demux = buildBusDemux({
        port: source.port,
        socketPath: source.socketPath,
        name: 'demux',
        media: 'audio',
    });
    return { pipeline: `${demux} ! opusdec ! ...` };
}
```

Demux the bus with `mrtsdemux`, never `tsdemux` (house-clock Phase 3,
ADR-0029): it is the formula demux, so each access unit leaves it at its PES
PTS − 1 h on a segment from 0 and its running time is its content's house
time, with nothing to align or retime. Without `select` it gives tsdemux
1.28.2's pads, names, caps and events for every stream of `media` (`video`,
`audio`, `private`, `subpicture`; all four by default, and the streams of
the others are never reassembled); `select=audio/x-smpte-302m` is the one
302M stream on an ALWAYS `src` pad. It turns a bus gap marker into a GAP
event, re-frames a buffer that is not whole packets, and reports through
`mrtsdemux:<name>` (see "Demuxes and consumer ASRCs report themselves"
below). It has no stand-in: a module whose start description names it does
not start on a box without `libgstmrtshouse.so`. A PCM decode that may come
from a source on another clock ends in `buildAsrc({ bypassBelowPpm:
DECODE_BYPASS_PPM })` (through `audioconvert` from a planar decoder such as
`avdec_aac`), and an audio output's sink, run `sync=false`, takes the device
term (`deviceSink`, its clock read on a timer, B-166); "The restamp and ASRC
elements" below has the rules.

### The time-sync contract (identity-stamped bus timing)

Everything on the bus rides the engine-wide time-sync contract: every process
shares one monotonic house clock, pipelines pin `base_time=0` so running-time
≡ house-clock time, and **a stream's PES carry house time + 1 h from where it
entered the engine**: written once by an ingest's or a capture's restamp
("Ingest timing" below), or by a transform producer's own mux running on
house-stamped input. Every bus egress then stamps each buffer by identity,
wire PTS = `PES − 1 h`, so every consumer inherits identical timing by
construction. Outputs play as content arrives, with no playout offset (see
"Outputs play on arrival" above). Full
design: [`docs/adr/0029`](../docs/adr/0029-house-clock-timing.md) and the
house-clock design it records; the history:
[`docs/adr/0005`](../docs/adr/0005-time-sync-backend.md).

**Always on; no switch.** Both runners put every pipeline on the house clock
and there is no flag, per engine or per module — timing is a system property,
and one legacy channel would put a producer back on a per-start base-time for
every consumer downstream of it.

**What a gst producer gets for free.** If your `buildPipeline` ends in
`buildBusSink(...)`, stamping needs zero plugin work: the runner splices the
native `mrtsstamp` element (`mpegts-core/native/mrtsstamp`, on
`mrts::IdentityStamp`) at the head of each `busout_*` egress — directly on the
producer's src, ahead of the `capssetter ! capsfilter` pair, where it also
coalesces the mux's per-AU buffer lists (ADR-0011). A buffer is stamped
`PES − 1 h` of its first timing PES (video or audio, or any PES on the
stream's first PCR carrier), base-aware; a buffer of private PES alone is
stamped at arrival, a PES-less one repeats the last stamp, and stamps never
fall. Gap markers pass with their PTS and flags and no DTS. There is no
description field and no fallback: on a box without `libgstmrtsstamp.so` the
egress runs unstamped and the module carries the "Native TS module not
loaded" alarm, in both runners, which load the plugin only for a pipeline
with a `busout_*` tee. Arming is **lazy**: an egress starts stamping on its
first consumer edge and stops on its last, so an enabled-but-unrouted output
costs nothing (and while debugging, expect no stamper activity until a
consumer attaches; each arm logs one identity line). Rules for plugin
authors:

- **Don't re-stamp.** No `tsparse set-timestamps=true`, no
  `do-timestamp=true`, no arrival-based re-timing between your mux and the
  bus sink — the contract's whole point is that the producer's stamp survives
  to the consumer (its lateness taps read it; since house-clock Phase 3 its
  demux reads the time from the PES itself, so the PES must be right). The
  sanctioned rewrites are the engine's own `mrtsrestamp` at an ingest or a
  capture, built by `buildRestamp` (see "Ingest timing" below), and
  `mr-bus-fanout`'s rebase for a producer in Node.
- **Your PES must already carry house time + 1 h** when they reach the bus
  sink. A bus-fed producer whose mux runs on its house-stamped input
  (transcoder, muxer, the mixers) gets that for free; anything that brings
  content in restamps. Nothing downstream maps a PES on another timeline.

**Sidecar producers stamp by identity too.** A module that publishes through
its own child instead of a gst pipeline gets the same stamp with no flag:
`mr-tssplit` and `mr-bus-fanout` stamp every output buffer with
`mrts::IdentityStamp` (`--stamp-timeline` is now an argv error). `mr-tssplit`
passes PES and the program PCR through untouched, one identity stream per
output PID, and forwards a gap marker alone on its PID's output with its PTS
and flags. `mr-bus-fanout` first rebases a Node producer's TS onto house time
("Producer pattern from Node" above).

**Lateness on every module (`mrlateness` → the `timing` section).** Because
every pipeline runs on the house clock with `base_time=0`, `now − PTS` on a
bus buffer is how late that content is against house time, and the engine
measures it at every edge for you (house-clock design §9.5,
[`docs/adr/0029`](../docs/adr/0029-house-clock-timing.md)). The native
pass-through `mrlateness` (`mpegts-core/native/mrlateness`, a plain
`GstElement` with a `chain_list`, so the mux's buffer lists stay intact —
ADR-0011) is named in the `buildBusSrc` string ahead of the ingress queue
(`lat_busin…`, arrival) and in `buildBusSink` after the caps pair, before the
`busout_*` tee (`lat_busout_<port>`, the stamp every consumer receives once one has armed it).
The ingress tap is `reference=house` (raw PTS against `CLOCK_MONOTONIC`); the
egress tap is `reference=running-time`, because the stamper writes running
time there (stamp − base time), so a natural base such as video-encoder's
`liveCaptureClock` cancels. An egress tap's window leaves the runner only
while a consumer has the stamper armed: before that its PTS are the mux's own
(ADR-0029 Phase 0, B-26). Each
tap posts one `mrlateness` element message per 2 s window (count, untimed,
min/mean/max/last ns); both runners forward it as the plugin event `mrlateness:<tap name>` with no `busReports` subscription,
so dynamic inputs report too, and `GstPluginBase` consumes those events (and
an aligner's `mralignwatch:<name>`, below) before `dispatchPluginEvent`
reaches your module. What it publishes, every row with its label and unit
and re-sent only when a value moves by ≥ 1 ms: a `timing` section (Output
lateness mean and min–max; Added latency = output mean − the slowest input's
mean; Slowest input, with two or more inputs; and for outputs Decode,
Device latency, Render lateness and Lateness trend, below); one `timing-in-<n>`
section per input (Lateness, Added), labelled `<source module> (<sink port>)`
and numbered by the input's fixed place — the bus inputs a run starts with by
sink port, numeric-aware, then connection id, one wired later after them — so a
dark input leaves a gap and no input renumbers within a run; on a module with
two or more bus outputs, one `timing-out-<n>` section per output tee
(Lateness, min–max; the `timing` section keeps their count-weighted merge);
and a grey `lateness` face badge: render lateness on outputs, PipeWire
latency on PipeWire-graph modules, the output lateness mean otherwise. A
module with aligners also shows Pace and Waiting for (which replaces Slowest
input when shown) and, per input, State, Silence limit, Absences and
Discarded on rejoin, a dark input keeping its section (so does one whose
producer stopped while still wired, and an input whose tap has gone quiet
under watches that report on, such as a muxer pin whose producer stopped,
shows absent: B-93), and a pace that falls by itself logs "Pace fell by <ms>
ms: every input steady for <fall-after>" (B-82); audio-processing adds
Processing latency (its LSP chain's reported lookahead, OQ-22). Lateness is
display only: no threshold and no warning on it (OQ-8, deferred until the
fleet has numbers), and its trend is a row with no alarm and no setting (OQ-34);
the aligners' `input-absent` and `aligner-full` warnings
(below) are about an input, not lateness. What a plugin author does:

- **Output modules** wrap their final sink in
  `withLatenessTap('lat_render' | 'lat_egress', sink)`
  (`packages/engine/src/plugins/latenessTap.ts`; `lat_render` for something
  seen or heard, `lat_egress` for the wire). That tap is
  `reference=running-time`, because a sink renders on its pipeline clock. An
  audio output whose `mrasrc` follows its device's clock (`deviceSink`: Audio
  Output (302M), Audio Decoder) puts `buildLatenessTap('lat_render')` before
  that ASRC instead, where PTS is still content time: after the device term
  they are device-time labels (house-clock Phase 3); its Render lateness
  then leaves out the ASRC's filter delay, 0.667 ms at 48 kHz. Audio Output
  (302M) ends in `buildOutputQueue()` (`queue name=outq`, non-leaky, no
  min-threshold: B-249) and the Audio Decoder with no queue, each `sync=false` sink at
  `buffer-time=OUTPUT_RING_US` (100 ms; `packages/engine/src/plugins/outputSink.ts`,
  OQ-31, B-167, B-168, B-249). Set
  `timingSink: { element, kind: 'audio' | 'video', refreshHz? }` on the
  description too: at each PLAYING the engine reads an audio base sink's
  `buffer-time` through `get_property`, and a video sink's device latency is
  one refresh at `refreshHz`, the rate of the mode the output is driven at
  (video-player resolves it in `engine/helpers/outputRefresh.ts` from
  weston.ini or the EDID; left out when unknown, the row reads `Device
  latency (60 Hz assumed)`). That is a stand-in, used only until the
  presentation reports its own render lateness (next bullet): then Render
  lateness is that reading and Device latency = Render lateness −
  λ(`lat_render`); without one, Render lateness = λ + the stand-in. No sink
  waits for a playout offset any more, so nothing reads `ts-offset` (B-171,
  B-172).
- **Outputs report their presentation** (house-clock WI-P4-12, B-172), with
  no code of yours beyond naming the elements: both runners forward
  `mrvideopace` and `mrasrc-stats`/`mrasrc-event` unsubscribed (and on to
  your `onPluginEvent`). From the video pace: Render lateness =
  `present-lateness-ns` (the presented frame, by 0008's feedback, else the
  kept one plus a period), `Rate match` (`50.00 fps → 50.00 Hz measured, 0
  drops/min`: the content's rate, the display's as the pace sees it,
  `achieved`, else the mode's `measured` or `nominal` refresh, and its rate
  drops, those made as the display fell behind included, per minute over the last minute;
  on waylandsink also `; replaced 0/min (0 total), discarded 0/min (0 total)`,
  0008's `display-stats` counters read every 10 s over `get_property` where the
  plan's `timingSink` says `displayStats`, B-242),
  `Late releases` (/min) and `Pace hold` (its mean hold, ms). From an ASRC
  with a device term: Render lateness = `render-lateness-ns` once known (0:
  not yet), and `Device relocks` and `Device stalls` beside Device clock (no
  second clock row). `Lateness trend` on every output that renders: the
  least-squares slope of Render lateness over the last 3 min, `+12 ms/min —
  decode or device slower than real time` when it rises (`— falling behind
  under load` when its drain counted a `load` underrun in the window),
  `measuring` until 3 min ran since a reset. The watches' `gapMark` has two
  parts (B-241): a reset (a reading missing for 6 s, a device relock or
  stall, a display outage, a new element or a change of where the reading
  comes from) empties the window; a step (a gap the pace collapsed, a source
  relock or gap) starts a segment, and the slope is one line through the
  segments of two or more readings, each at its own level, so a step is no
  growth. Three warnings join
  the module's timing warnings (one health text it owns, ADR-0010 rule 2);
  they warn, nothing drops: `display-not-presenting` (`Display not
  presenting (output off?)`, while the pace reads `display-presenting`
  false: 0008's `not-presented` or `present-timeouts` rising),
  `device-stalled` (`Audio device stalled — nothing plays until it takes
  audio again`, from `device-stalled` to
  `device-resumed`), and `queue-full` for every module, from the runners'
  `queue_overrun` (B-170): a leaky queue `Queue <input> full at <ms> ms —
  content lost at capacity` (the bus input it serves by its label, else the
  queue's name), a non-leaky one `<name> holding <ms> ms at capacity —
  nothing lost, the queues before it fill next`, standing while its episode
  is open and 30 s after it closed (dropped if its pipeline stops or fails);
  each episode is also one WARN line with that text and its counts. A
  non-leaky queue met full once and below its bounds by the episode's end is
  no episode: a label jump after an outage (B-177). The Video Player's
  probe tap queue, `vp_probeq`, is never watched: a report-only tap drops by
  design and loses no content (`PROBE_QUEUE_NAMES`, B-248).
- **Outputs drain their built-up latency** (house-clock WI-P4-18, B-179,
  issue #862), in the device elements, with no code of yours beyond naming
  them: `drainElementNames()` on your `GstPluginBase` subclass returns the
  `mrasrc` (device term) or `mrvideopace` names that drain (Audio Decoder
  `asrc`, Audio Output (302M) `outasrc`, Video Player `vp_pace`, which also
  answers `isLatencyGroupAnchor()` true), and a Video Player's pace takes
  `backlog-queue=<its ES queue>`, an Audio Decoder's asrc `upstream-queue=ad_esq`
  (B-249). Each plays what it holds up to 0.5 % faster
  (`mrts::DrainServo`: the 30 s minimum of what was ready early, less a
  measured margin, for audio never under the sink's `margin-ms`) until it is
  back at its target; it is the only rate controller (M6). An audio output's margin
  rises only at a short starvation on a steady stream with its buffer at the
  margin, judged 10 s after it; one while catching up, under load, while
  settling or after an input break raises nothing and is counted by reason
  (B-240); a Video Player's late frame never raises it, and is counted the
  same way (B-256). The engine groups the
  running outputs of one bus origin (`plugins/drainGroups.ts`: Video Players
  anchor, audio outputs join, one touching two programmes joins neither, one
  whose Follow Video is off, `followsVideo()` false, joins none and keeps its
  own target, B-261) and
  every 2 s calls `applyLatencyGroupTarget(ns)`, which sets `group-target-ns`
  on those elements: P = the largest published target (below 0 too: an
  output fed from a network input plays early), a member below it playing up
  to 0.5 % slower to reach it, at most 1 s above its own; `DRAIN_GROUP_ALONE_NS`
  (−1 h, the property's minimum and default) says alone (B-177). Rows:
  `Latency target` (`95 ms (measured), now 2.41 s · draining at 0.50 %
  (about 8 min) · in sync with Video Player`, the last part only while its
  Render lateness is within 45 ms of each member's, which the engine hands
  over as `withRenderMs`; otherwise `4.50 s ahead of Video Player (held 1 s
  above its own target)`, `rising to Video Player's latency at 0.20 %` or
  `2.10 s behind Audio Decoder`, and `grouped with …` while one is unknown,
  B-241; `not measured (no display rate)` without one), `Drained`,
  `Buffer underruns` (`15, 1 raised the target, 12 while catching up, 2
  under load`), Rate match's `… N drain drops/min`, and the trend's
  `— draining to its target` and `— growing faster than it can drain
  (0.5 %)`. No
  setting declares any of it (`removedTimingSettings.test.ts` holds that).
- **Inputs whose taps are named per branch** (a source given its own name in
  `buildBusSrc({ name })` gets a tap named after it — `lat_busin_<i>` in
  mpegts-muxer — which the router's edge list cannot map to a source) are
  declared on the description as `timingInputs: [{ tap, n, label }]`
  (engine-side, read at module start): `n` the input's fixed number,
  `label` from the engine's `busInputLabel(source)` so it reads like
  everyone else's. mpegts-muxer does, with `n` its pin number, and its
  `alignerInputOf` puts each route's watch under its branch's tap, so a pin
  is one row whatever it carries.
- **Sidecar producers** keep one `mrts::LatenessWindow` per output at their
  stamping point and add `"lateness": {count, untimed, min, mean, max}` (ms,
  `mrts::lateness_json_ms`) to their 2 s stats line — `mr-bus-fanout` and
  `mr-tssplit` do — and the module hands each window to
  `this.timing.addSidecarWindow(tap, window)` under the egress tap name it
  stands for: `latOutName(port)` in hls-player, `lat_<tee>` per output tee in
  ts-splitter.
- **PipeWire-graph modules** carry no PTS: call
  `this.timing.watchPipeWire([nodeName, …])` after start and the section shows
  the worst `PipeWire latency` of those nodes (one cycle of the node's driver
  group plus the node's own `Latency` param, from `pw-dump`, polled every
  10 s) — audio-input, audio-output, n1-mixer and audio-dynamics do.
- **Demuxes and consumer ASRCs report themselves** (house-clock Phase 3,
  B-126): both runners forward `mrtsdemux` and `mrasrc-stats`/`mrasrc-event`
  unsubscribed as `<structure>:<element>`, and `GstPluginBase` reads them
  (an `mrasrc-*` event still reaches your `onPluginEvent`: an ingest's card
  reads its capture ASRC's, which the display leaves alone). A demux adds
  Demux rate (PES/s over the last 10 s), Demux gaps, Demux CC lost (packets)
  and Demux unknown streams (the current program's) to its input's section,
  and each new program after the first is a log line, `Input <n>: program
  changed (generation g)`. A decode ASRC adds Clock correction: `none (house
  rate)` while its buffers pass, `+23.4 ppm (source)` once it resamples
  (positive when the source runs fast), `measuring` while it resamples before
  that rate is measured (B-148), on its input's section where each
  input has its own (the 302M fan-ins) and on the `timing` section otherwise;
  an ASRC with a device term adds Device clock (`−12.1 ppm`) to the `timing`
  section, and an engage is logged as `source clock +x ppm: resampling`. The
  terms are read off the description at start (`bypass-below-ppm`,
  `device-sink`), since `mode` reads `device` for a decode + device ASRC
  whose source still passes; so is a demux's `media`. Which input an element
  serves: one named for a bus connection (`…_<shortHash(connectionId)>`, as
  the live fan-in branches are) serves that edge; else a demux serves the
  module's one input and an ASRC the module. A module that names them
  otherwise answers `demuxInputOf(element)` with `{ tap }`, `{ connection }`,
  `{ port }` (the one connection on that sink port), a `{ label }` of its
  own or `null`: mpegts-muxer maps `demux_<i>` to its pin, audio-processing
  and audio-output-302m their fan-ins' `<mixer>_demux<i>` and `_asrc<i>` by connection
  (`mixInputDemuxes`), and the subtitle renderers `subdemux` to Subtitles In
  (`renderDemuxInput`). Their warnings join the aligners' in one health text
  the module owns, taken only over ok or its own (ADR-0010 rule 2):
  `demux-unknown-stream` (`Input <n>: PID 0x0123: stream type 0x06 with no
  known descriptor is not demuxed`), `input-not-house-time` (`Input <n> is
  <x> s off house time — its producer does not stamp house time`; for a PES
  the demux dropped as stale, `Input <n>: a PES <x> s off house time was
  dropped as stale`) and `input-no-stream` (`Input <n> carries no audio
  stream`, the kind from the demux's `select` or `media`), each gone at the
  demux's next program, a start or a respawn; `not-house-time` also once
  the demux's report no longer lists its PID off house time (a stale drop's
  after 10 s, or it takes the producer's words while the report lists its
  PID: the stream left house time; p3-21), `no-stream` once a report finds
  the stream; and
  `asrc-out-of-bounds` (a consumer ASRC's `ratio-out-of-bounds`) until its
  locked source is back below 900 ppm, the element's own hysteresis.

Reading the numbers: a network ingest reads negative, early by its source's
PTS − PCR lead (its content lands source-natural, Phase 1); a capture reads
its capture and encode latency; an aligner module reads its pace above its
fastest input; an output reads its input's lateness plus its decode and device. A
box without `libgstmrlateness.so` gets no
taps — the fragments omit the element, so nothing fails to parse — and the
module's `timing` section reads `lateness instrument missing`. Pipeline-string
tests pin the instrument present (`vitest.setup.ts`,
`setLatenessTapAvailable`), so they do not depend on `make native` having run.

**A consumer on a dark bus waits, it does not restart.** `unixfdsrc` is not a
live source, so a consumer whose producer is connected but silent (interlocked
off, peer down) never prerolls. The runner arms its 10 s "reached PLAYING"
watchdog on the FIRST BUFFER for unixfdsrc-headed pipelines (ADR-0010 rule 3):
the pipeline parks in PAUSED, after 10 s the module's health reads "Waiting for
upstream module(s): X" via the same `busGate` path as the socket gate, and the
first buffer clears it and starts the deadline. Nothing to do in a plugin —
but do not build a bus consumer whose head is something other than the
`buildBusSrc` unixfdsrc and expect the same grace; every other head is live.

**UDP silence is a state (`udpSilenceRestartMs`).** `udpsrc` is not live: a
quiet sender parks the pipeline in PAUSED and used to trip the PLAYING
watchdog and the 5 s udpsrc timeout into a rebuild every ~15 s. Now the runner
data-gates the watchdog for udpsrc heads (as for unixfdsrc), reports the first
silent timeout after start or after data as `input_silent` (the module gets
`inputSilent` → health warning; mpegts-ip-input also flips its badge to
Waiting) and the first packet back as `input_resumed` (`inputResumed` →
warning cleared). Declare `udpSilenceRestartMs` on the description only when a
rebuild genuinely helps — mpegts-ip-input and aes67-input do for MULTICAST
(60 s) to re-join a dropped group; leave it 0 for unicast. The runner side of
all this is `gst_source_gate.py`.

**A launch's catch-up (B-206, native runner).**
`PipelineDescription.catchUp: { prefix }` makes the runner probe the sink pad
of every element whose name starts with `prefix` (the launch's and any added
live) and drop the buffers and GAPs that end before the launch's first buffer
there, until one does not: what an input sends at once after an outage
(what its producer queued) was due before the module played. Content that
arrives about as fast as it plays (at most 1.5× over 1 s) is a stream behind
the house clock, not a queue, and passes after that second.
`catchUp.render` names one more element, the output's render tap: its
sink pad drops, once, what ends before its own first buffer less the most an input's
first kept buffer lagged and 200 ms (`RENDER_SLACK_NS`), so what a mix queued before
it first played (a non-live mixer waiting out a connected input that sends nothing,
for that input's silence limit) is skipped, not played that late for good (B-167).
One `catch_up` plugin event per launch, `{ inputs: [{ element,
skippedMs, buffers }], skippedMs }` (`readCatchUp`, `catchUpText`): the launch's
inputs together once all delivered or 3 s after its first buffer, a later or
live one alone. Audio Output (302M) sets the catch-up,
on its inputs' ingress taps (`LAT_IN_PREFIX`; `busSrcTapName` names one), so
the stale TS goes in the thread that reads the socket, undecoded, and on its
render tap `lat_render` (named "the mix" in its INFO line); its sink runs
`sync=false` (B-166, B-167). The python runner ignores it.

**Where stamper lines come from (debugging).** Each armed egress logs two
lines from the runner's stamping subsystem (`stamper.cpp` in the native
runner; `gst_bus_stamper.py` with `gst_stamp_native.py` and
`gst_stamp_events.py` in the python one), the same words in both:
`busStamp: identity egress armed on <tee> (PES - 1 h, native mrtsstamp)`, then
`busStamp <tee>: identity egress: first PES pid=0x<hex> stamp=<ns> pts=<90 kHz>`.
A segment or a buffer that cannot be mapped raises a `warning` event once per
armed egress. The sidecars put `lateness` in their 2 s stats line,
and `mr-bus-fanout` its `rebase` block (the shift, re-anchors, kept PIDs,
dropped packets). There are no anchor, settled, re-anchor, conditioned or
drift events any more. If wire timing looks wrong, read those lines before
suspecting your own pipeline.

### Ingest timing: house time written into the bytes (house-clock Phase 1)

A producer that brings content into the engine writes house time into the
TS it publishes, once, where the stream enters: its PES then carry
`house + 1 h`, its egress stamps them by identity, as every egress does,
and every consumer reads the same time from the bytes. The engine's
`mrtsrestamp` element does the writing; a plugin only places it. Seven
modules do (design §5, [`docs/adr/0029`](../docs/adr/0029-house-clock-timing.md)
Phase 1):

| Module | Restamp | ASRC | Settings injected |
|---|---|---|---|
| srt-input, rist-input, mpegts-ip-input | `clock-mode=stc`, directly after the transport element (`srtsrc`, `mrristsrc`, `udpsrc`, or `rtpjitterbuffer ! rtpmp2tdepay` for RTP) and before the module's queue | — | Ingest Offset, Per-PID Trim, Smoothing Cooldown |
| audio-input-302m, aes67-input | `clock-mode=fixed`, after the 302M encode branch's `mpegtsmux` | `mrasrc` in place of `audioresample` in that branch | Ingest Offset |
| audio-encoder | `clock-mode=fixed`, after its `mpegtsmux` | `mrasrc out-rate=<sampleRate>` after the `pipewiresrc` capture | Ingest Offset |
| video-encoder | `clock-mode=fixed add-base-time=true`, after its `mpegtsmux` (the `liveCaptureClock` base time added back) | — | Ingest Offset |

Wiring one (helpers in `packages/engine/src/plugins/ingestTiming.ts`,
exported from `@media-router/engine`; srt-input is the reference):

1. **Manifest.** Declare `"timing": { "role": "ingest", "pidTrims": true,
   "pcrLock": true }` under `mediaRouter` for a network ingest
   (`"pidTrims": false` and no `pcrLock` for a capture: one PID, where O does
   the same job, and no clock lock). The engine's `PluginLoader` and the
   manager's `PluginRegistry` then inject `ingestOffsetMs` (Ingest Offset,
   ±10,000 ms, live), with `pidTrims` `pidTrimsMs` (Per-PID Trim, ±2,000 ms
   per PID, live, the `pidTrim` widget fed from the `pids` field options) and
   with `pcrLock` `smoothingCooldownMin` (Smoothing Cooldown, 0–60 min,
   default 5, live: how long a clock line a burst raised holds before it may
   come down, plan chapter 15.4 B-95; 0 off) through
   `withIngestTimingSettings` (shared-types). Do not declare them in your
   `configSchema`.
2. **Pipeline.** `buildRestamp({ mode, addBaseTime, offsetMs, pidTrimsMs,
   smoothingCooldownMin })` returns `mrtsrestamp name=restamp clock-mode=…
   [smoothing-cooldown-ns=…] offset-ns=… [pid-trims="…"]` (the cooldown in
   `stc` mode only, clamped to 0–60 min, the default 5 min for anything but
   a number).
   A network ingest places it right after the transport element, before any
   queue, because it reads arrival itself (the clock at chain entry, after
   the transport's recovery buffer; `srtsrc`'s own buffer PTS is the
   sender's send time). A capture places it right after its mux. A PCM
   capture uses `buildAsrc()` where it had `audioresample`
   (`build302mEncodeBranch({ asrc: true, restamp })` does both for 302M):
   one resample per path, which also converts the device's nominal rate.
3. **Description.** Add `restampBusReports()` (and `asrcBusReports()` for
   an ASRC) to `busReports`, so the element messages reach the module as
   plugin events
   `mrtsrestamp-stats:restamp`, `mrtsrestamp-pid:restamp`,
   `mrtsrestamp-event:restamp`, `mrasrc-stats:asrc`, `mrasrc-event:asrc`.
4. **Card.** Feed those events to an `IngestTimingReporter` (mode `stc` or
   `fixed`) from `onPluginEvent`, `start()` it in `onStart` and `stop()` it
   in `onStop` before `super.onStop()` (the card goes at once, while the
   runner still stops: B-117), call `down()` when the runner goes down with
   its transport, as SRT Input does (No PCR at once, B-118), and
   `reassert()` its warning from `onPipelinePlaying` and on
   any return to health `ok` (every PLAYING sets ok). Its host binds your
   dynamic sections (replace only the reporter's ids, those
   `isIngestTimingSection` matches, and keep your own and the base's), the
   `clock` badge (`clearBadge` to `GstPluginBase.clearBadge`), the `pids`
   field options and your health warning. It shows, for a network ingest, the `clock` badge (Locked,
   Acquiring, Degraded, No PCR), a Clock section (state, source rate,
   residual p99, re-locks, last event) and one section per PID (lead
   min / median / max, trim, shift O + trim, PES dropped in 10 min); for a
   capture, a Clock section with the ASRC ratio, phase error and re-locks
   where there is an ASRC, and the ingest offset. Its warnings: degraded
   clock, a lead clamp (a PID past 4 s ahead under the degraded mapping,
   held while the element keeps posting `lead-clamp`), more than 3 re-locks
   in 10 min, a source rate past 100 ppm or an ASRC ratio past 200 ppm for a
   minute, a PCR that comes irregularly (a steady sparse one locks, its State
   row saying "PCR every 2.0 s"), transport errors.
5. **Live edits.** List `ingestOffsetMs` (and `pidTrimsMs`,
   `smoothingCooldownMin`) in `liveUpdatableParams` and call
   `applyIngestTimingLiveUpdate({ setElementProperty: (e, p, v) =>
   this.setElementProperty(e, p, v) }, changes)` from `onLiveConfigUpdate`;
   it sets `offset-ns`, `pid-trims` or `smoothing-cooldown-ns` on the element
   named `restamp`, clamped, with no restart. Each PID takes the new shift
   at its next PES: a positive change leaves a gap (a marker), a negative
   change drops the overlap (§5.5); each clock takes the cooldown at its next
   1 s close. The settings form writes all three on Enter, blur or a spinner
   step only, never per keystroke.

What the consumers see: a network ingest's content lands where its source
scheduled it (arrival plus the source's PTS − PCR lead, "source-natural"),
so its lateness reads negative by that lead; a capture's PES carry capture
time, so its lateness is its capture and encode latency. The PCR is
rewritten onto house time too, keeping the source's lead, with
`discontinuity_indicator` on the first PCR after a gap of 1 s or more and
on any PCR that steps back, so a reader that times off the PCR keeps
working (since house-clock Phase 3 no bus consumer runs `tsdemux`, the
engine's codec probe aside; `mrtsdemux` reads the PCR only for a sparse
pad's program time). Rules:

- **No second rewrite.** Nothing re-stamps between the restamp and the bus
  sink, and a bus-fed producer (transcoder, muxer) does not restamp at all:
  its PES already carry house time.
- **No queue before a network restamp**, or arrival is read after the queue.
- **One resample per audio path**: `mrasrc` replaces `audioresample`, it
  never sits beside one.

### The restamp and ASRC elements (`libgstmrtshouse.so`)

Both live in mpegts-core's one house-clock plugin, which both runners load
by path before any pipeline is parsed, with an ABI check (ADR-0029, "The
shared TS module"). When a runner cannot use it (missing, or its ABI below
the runner's), it puts `identity` where `mrtsrestamp` was and
`audioresample` where `mrasrc` was, each with its `name=`, answers
`set_property` on them with a warning, and the module carries "Native TS
module not loaded: this stream carries no house time on the bus; consumers
will mis-time it until the deploy is fixed." until a start loads the
plugin; the stream then runs on source time (a capture at its device's
nominal rate, unlocked).

**`mrtsrestamp`** is `mrts::RestampCore` as a plain `GstElement` with `chain`
and `chain_list`; a buffer list leaves as one list. It rewrites PES PTS/DTS
and the PCR in place and keeps each buffer's own timestamps, so a
time-bounded queue after it still measures arrival. It removes the packets
of a PES it drops as overlap (renumbering that PID's CC), packets on a PID
no PMT lists, and PES that arrive before their program has a mapping. A
caller that queued while its listener was away (SRT) sends that backlog at
once on its return: the PES its lock would put more than 4 s ahead of
their arrival by the backlog's doing are stale and dropped as overlap
(reason `backlog`) until the lock has found the floor, so a reconnect plays
at most 4 s of the backlog, then the live content; a shorter backlog plays,
and up to about twice as much of the live content goes once, every hole it
leaves behind a gap marker (ADR-0029 Phase 1).

| Property | Meaning |
|---|---|
| `clock-mode` | `stc`: one virtual STC per program, locked to the PCR (network ingests). `fixed`: `PES − 1 h` as the local mux wrote it, moved by a constant (captures). Read at start |
| `arrival` | `clock` (default): the pipeline clock minus base time at chain entry. `buffer-pts`: the buffer's PTS, for appsrc-driven tests and replays. Read at start |
| `add-base-time` | `fixed` only: add the pipeline's base time, taken at the first buffer of a start (video-encoder). Read at start |
| `offset-ns` | The ingest offset O, ±10 s. Live |
| `pid-trims` | `"<pid>=<ns>;…"`, PIDs decimal or `0x`, each trim clamped to ±2 s. Live |
| `stats-interval-ms` | Stats cadence, default 2000 |
| `trace-location` | Record an `.stct` arrival trace there; empty is off. Live |
| `stats` | Read-only: the last stats post, with the core's counters |
| `abi` and the counters | Read-only, every element of the plugin: `desync-bytes`, `cc-lost`, `pes-oversize`, `pes-dropped-cc`, `header-spans`, `psi-unsupported-sections`, `pes-no-pts`, `dts-discarded`, running totals since the element started |

Element messages, posted from the streaming thread: `mrtsrestamp-stats` per
program per interval (`program`, `state` acquiring / locked / degraded /
lost, `reason`, `ppb`, `offset-drift-ns`, `residual-min/p50/p99/max-ns`,
`residual-count`, `pcr-interval-max-ns`, `cadence-warning`, `rate-warning`,
`pcr-cadence-ns` (the PCR's own cadence, 0 while unknown), `pcr-gap-max-ns`
(the longest late PCR interval of the last minute), `relocks`, `epoch`, `gaps`,
`gap-ns-total`, `dropped-pes`, `dropped-ns-total`, and the element-wide
`cc-lost` and `desync-bytes`);
`mrtsrestamp-pid` per PID per interval (`program`, `pid`, `stream-type`,
`lead-count`, `lead-min/median/max-ns` once the PID has a lead, `trim-ns`,
`shift-ns`, `dropped-pes`); `mrtsrestamp-event` on occurrence (`kind`
relock / degraded / recovered / envelope-step / gap / overlap / psi-change /
lead-clamp, `program`, `pid`, `reason`, `gap-ns`, `dropped-ns`, `house-ns`,
`epoch`, `value-ns`; a `lead-clamp` names the clamped PID and its lead in
`value-ns`, again every 30 s while the clamp holds; a gap's reason is
`epoch`, `edit`, `outage`, `jump` or `backlog`, an overlap's empty or
`backlog`). Counters are running totals since the element started. In
`fixed` mode the clock fields stay at their idle values.

**Gap markers.** The bus cannot carry a GAP event, so a gap is a buffer
flagged `GAP | DISCONT` holding one adaptation-only packet per PID the gap is
on, the gap's length in ns in its transport private data
(`mrts::read_gap_length`), its PTS the gap's end on the bus convention, no
duration. Its DTS is on the restamp's input timeline, so the queue after it
never moves; an identity egress clears the DTS, so the bus carries none. A
marker is pushed just before the PES that shows its gap, the rest of that
input buffer around it in one buffer list; during an outage the element's
own task pushes one at 1 s without packets and every 250 ms after. A reader
keys on the GAP flag and the private data, never on a duration or a DTS.
Since Phase 2 `mr-tssplit` forwards each marker alone on its PID's output,
with its PTS and flags, and `mrtsdemux` turns one into a GAP event over its
hole, trimmed to what it already emitted; `mr-bus-fanout`'s raw-TS ingest
carries no flags, so there is nothing for it to forward.

**`mrasrc`** is the ASRC at a PCM capture: a `GstBaseTransform` that locks
the input frame count to the buffer PTS (the capture time on the house
clock, which `pipewiresrc` and the RTP jitterbuffer deliver) and steers a
`GstAudioResampler` by its ratio, so the output is a house-rate sample
counter labelled `T0 + m / out_rate`. It never drops or inserts samples to
steer; a relock onto a lower capture-latency floor drops the overlap with
what already left (at most 1 s), and a rise leaves a forward PTS jump that
the restamp downstream turns into a gap marker. `out-rate` is the rate it
counts at (0: the input's rate, or what the caps downstream ask for);
`quality` is the Kaiser quality, 0–10, default 4; both apply at start or on
a caps change. Formats S16LE, S32LE, F32LE interleaved; above two channels
the caps need a channel mask. Keep the base transform's `qos` off (its
default): a dropped input buffer would read as an xrun. With `cycle-input`
(a `pipewiresrc` capture, one buffer per graph cycle stamped with the
cycle's time; B-180, B-181) whole cycles missing at a steady size, or a
rise of the stamps past the lock's step (50 ms: a driver restarted after a
loss), are a gap of their length, the output jumping those frames, and a
cycle-size change moves only the stamps; neither relocks. Messages:
`mrasrc-stats` every 2 s of output (`state`, `ratio-ppb`, `phase-err-ns`,
`relocks`, `in-frames`, `out-frames`, `discont-in`, `dropped-frames`,
`gaps`, `lost-frames`) and `mrasrc-event` (`relock` with `reason` discont /
envelope-step, `house-ns`, `jump-ns`, `dropped-ns`; `gap` with `reason`
lost-cycle / lost-time / reverted and `lost-frames`; `shift` with `reason`
cycle-size; `ratio-out-of-bounds` with `fit-ppb`).

**`mrasrc`'s decode and device modes** (house-clock Phase 3, WI-P3-5). With
`bypass-below-ppm` above 0 it sits after a decoder, through `audioconvert`
where the decoder's output is planar (`avdec_aac`; `avdec_s302m`'s
interleaved S16LE/S32LE meets its caps as it is). It locks the
frame count to the buffer PTS, content time from the formula demux, on a
lock whose first fit takes 10 buckets, and passes each buffer as it came
(the same memory) while the source measures within that bound of house time
and the phase within 1 ms. Past the bound for 10 s, or past the phase, it
engages from that buffer: a house-rate counter from its PTS, the resampler
primed with what passed, so nothing is dropped or repeated (`mrasrc-event`
`engaged`). A DISCONT or GAP ends it: the resampler's tail leaves first, and
what follows is measured afresh. So does its source back on house rate where
it could pass (equal rates, no `device-sink`; B-262) after an engage 2 ppm or
more off, or one before the rate was measured (as at a start): its PTS less its
input position within half the bound plus a 90 kHz
tick over the last 60 s of input, and the seam within 0.1 ms, release it
(`relock` `house-rate`), as a decode ASRC behind another is once the upstream
one takes the rate. An unflagged PTS hole past 1 ms (or 2000 ppm
of the last buffer's span) is lost time, the output jumping it (`gap`
`lost-time`), and a step back past it a break (`relock` `jump`), each judged
after a buffer that continued its own (B-148). With `device-sink=<name>` the named
`GstAudioBaseSink` downstream (else an error naming it at READY to PAUSED),
run `sync=false`, is followed on its own clock: a timer reads it every 100 ms
from the first buffer the sink renders, never while it starts, and the ratio
carries that device term, times the decode term when both are set (one
resampler); the sink is never asked to skew. A device that stops taking
samples (1 s with more than 100 ms waiting between `mrasrc` and the sink, or
in `upstream-queue` where named: the Audio Decoder has no queue before its
sink) is flushed and skipped, and plays live again once it takes
(`device-stalled`, `device-resumed`; the owner's Q2); where no more than
100 ms waited between `mrasrc` and the sink when it was declared (the
backlog waits in `upstream-queue`: the Audio Decoder), it is told and
nothing is flushed: the backlog plays late and the drain gives it back
(c42). A flush that is not
`mrasrc`'s own is counted for what it took (read off the first buffer after
it) and restarts the clock reads, keeping the rate (`relock-device` `flush`):
the sink's clock steps there. The output counter runs on from the first PTS on the device timeline: a
break's new epoch starts at the last label end plus the gap at the device
ratio, the offset restarting at each `relock-device` (B-148, B-166).
`bypass-below-ppm=0` with `device-sink` is the device term alone; an
unflagged PTS hole is lost time and a step back a break there too (c40).
`margin-ms` (B-249; the outputs' `OUTPUT_MARGIN_MS` 60) keeps that much in
the sink's ring: a write the device can no longer play (a hole), or the first,
gets silence first so it lands the margin past the first frame the device can
still play. On a sink that is not a `GstAudioSink` (pulsesink: a sound
server's stream, which reads ahead of the clock and drops a write behind its
read index) that frame is the clock plus a guard: the server's configured
latency (tlength less two minreq, 40 ms at buffer-time 100 ms), plus the
sink's latency learned from the segment count where it moves (only while the
device term trusts its clock: not in a device stall, nor 15 s after its
resume or a clock step, c42); held only while
the stream may have run dry (its buffer did not wait a segment in a queue
before the sink, and no push into the sink blocked 2 ms less than a segment
before). A write within two segments of such a push (the stream was full,
and a full stream holds tlength, two minreq past that latency) is held to the
segment count alone: a clock that ran on while the server took nothing does
not read it as behind (c41). A push from `mrasrc`'s own chain is timed there;
one from a queue's thread (the 302M's `outq`) is the time that thread slept
while the write's buffer waited for it (`/proc/thread-self/schedstat`: its
time on and waiting for a CPU taken off). A refill is at most 3 s; a longer
gap is crossed by the writes after it. `mrasrc-stats` adds `margin-refills`,
`margin-silence-ns` and `margin-guard-ns`. What is held past the margin is
played back down by the drain (B-179, below), the only rate controller: its
margin never under `margin-ms`, and `upstream-queue`'s level (the Audio
Decoder's `ad_esq`, before its decoder, where a late start's or a device
stall's backlog sits) a second window of its fill, never read as a
starvation. A refill after a hole counts as the device's starvation, so the
drain's raise rules (B-240) judge it. A backlog past `ad_esq` waits in the
Audio Decoder's 5 s leaky ingress queue (`buildBusSrc`) and is shed only
once that output is far behind (M6 carried B-249 into Phase 4: its catch-up
and `catch-up-ppm` went, the drain is the one controller at 0.5 %).
`mrasrc-stats` gains `mode` (`capture`, `bypass`, `decode`, `device`,
`decode+device`), `source-ppb` and `device-ppb` (each clock against house
time, positive when fast), `rate-known`, `device-relocks`, `device-stalls`
and `render-lateness-ns` (house time less the content time of the sample at
the device, 0 while unknown); `mrasrc-event` gains `engaged` (`reason` ratio
or phase, `source-ppb`, `phase-ns`, `rate-known`), `relock-device` (`reason`
restart, step or flush, `step-ns`), `device-stalled` (`pending-frames`) and
`device-resumed` (`dropped-frames`; B-166), and once an element
`sink-push-unread` (`reason` schedstat: the kernel has no
`/proc/thread-self/schedstat`, as the x86 kernels before the Yocto tree's
`sched-info.cfg` (MR-061), so a queue's push into a server's stream is
not read and every write reads the clock; c41b). A decode +
device element whose source still passes reports
mode `device`, so read its decode term from `bypass-below-ppm`, not from
`mode`. The element answers LATENCY with its filter's lookahead, 32 frames
(0.667 ms at 48 kHz) at the default quality, passing or not. Its stand-in
(`audioresample`) drops `bypass-below-ppm` and `device-sink`, so the sink
behind it would follow no device; the consumers that use these modes all
name `mrtsdemux`, which has no stand-in, so they never run that way.

**Debugging.** Record a trace on a running ingest with `trace-location`
(≤ 2 MB is about 15 min) and replay it off the box with
`plugins/mpegts-core/native/mrts/mrts_cli restamp-replay <trace.stct>`,
which runs the same core and prints the element's message lines;
`mrts_cli trace2jsonl` dumps the records.

### Aligners: every input waited for, nothing dropped late (house-clock Phase 2)

An aggregation point on the bus (an `audiomixer`, an `audiointerleave`, an
`mpegtsmux`) waits for data or a gap on every input and never drops a late
one (house-clock design §6 item 4, ADR-0029 Phase 2). The engine's piece is
`mralignwatch`, in mpegts-core's `libgstmrtshouse.so` beside the restamp:
put one in front of every pad of the aggregator, in place of the queue.

```
<input> ! mralignwatch name=<agg>_aw_<x> aligner=<agg> input=<label> [hold-on-eos=true] [sparse=true] [seed-lateness=<ns>] ! <agg>.sink_<i>
audiomixer name=<agg> latency=0 start-time-selection=first ! …     (or audiointerleave; mpegtsmux latency=0)
```

It answers LATENCY as non-live, so the aggregator never times out. The
watchdogs with one `aligner` (per pipeline) share a pace and release data at
its running time plus the pace, so all inputs reach the aggregator at the
same lateness. The pace follows the most lateness any of them showed over the
last `fall-after` (180 s; an input's lateness is the median over its last
second): a rise from an input the aggregator waits on steps, one from an
input behind the gaps (a joiner, a rejoin) eases up at half a millisecond a
millisecond, so the output slows and never stops (B-80); once every input has
stayed 10 ms or more under it for `fall-after` it falls, at most 1 s at a time
(B-82), and it falls when an input leaves (its pad released). An input silent
for W (3 × the p95 of its gaps between deliveries, 100 ms to 2 s) is absent: it
is gapped at the pace and the aggregator goes on without it; when it comes
back, what it sends that ends before the gaps' horizon is discarded as stale
and counted, and it rejoins at the current position. An input added to a
running aggregator catches up the same way: gapped until its data reaches the
gaps, it loses its first 2Δ + 0.5 s when Δ later than the pace, and one within
50 ms of it is waited for. Toward an audio aggregator an input's PCM edges
fade over 5 ms (B-83). The queue holds 5 s (`max-size-time`, counted from the
gaps' horizon, so a GAP over a longer hole is no queued time: B-134, B-187),
blocks upstream when full and never drops. Rules:

- **Every pad, live-added ones included.** One input that answers LATENCY
  live turns the whole aggregator live, and it then times out and drops late
  data. The 302M helpers do this for you (`buildAudioMixInput`,
  `alignedMixer`, `build302mMixBranch`; "Shared 302M audio helpers" above).
- **Feed it content time.** The aggregator aligns by running time, so each
  input's running time must be its content time: `mrtsdemux
  select=audio/x-smpte-302m` for 302M, `mrtsdemux` in demux mode for the
  muxer's inputs (house-clock WI-P3-14): running time = PES PTS − 1 h, and a
  bus gap marker becomes a GAP event.
- **The aggregator:** `latency=0` and nothing force-live; an audio one with
  `start-time-selection=first`. `mpegtsmux` has no `force-live`; it is
  non-live because its inputs answer so.
- **`hold-on-eos=true`** on an audio fan-in's inputs: an EOS becomes an
  absence and the mix goes on (the module then returns `eosDrain: false`).
  Without it the EOS is forwarded, as on the muxer's routes.
- **`sparse=true`** for a cue pad into `mpegtsmux` (KLV, subtitles): never
  absent, gapped between cues at the pace (the mux writes only while every
  pad holds an item), and a cue that comes after its time raises the pace
  and is forwarded at its own PTS, never dropped.
- **`silence-floor`** (ns) when the input comes from another aligned stage:
  an aligned mixer's output stops while it waits for one of its own inputs or
  raises its pace, which is not silence. n1-mixer-302m's matrix links and
  audio-processing's channels fed by a mix use 500 ms.
- **`seed-lateness`** (ns): the source's `seedLatenessMs` from
  `getModuleBusSources`, the producer's output lateness while it runs, so the
  pace starts at what that input needs and a joiner later than the pace keeps
  its first content.
- **Pin the caps in front of it** when the aggregator insists on a subset of
  its first pad's caps (`audiointerleave`): an input that never delivered is
  gapped under caps primed from the caps query, so give it exact ones.
- **Label it.** The engine reads the `mralignwatch:<name>` messages (forwarded
  with no `busReports` subscription) into the timing section and two
  warnings. Label an input with its bus connection id, as the 302M helpers do,
  and it joins that edge's row; for any other label answer
  `alignerInputOf(watch)` on your module: `{ tap }` to join an input's row
  (mpegts-muxer's routes their pin's), `null` for an internal stage whose pace
  counts and which names nothing (n1-mixer-302m's matrix links,
  audio-processing's interleave).
- **Without the plugin**, a start description naming `mrtsdemux` is refused
  with the "Native TS module not loaded" alarm (no stand-in), and
  `mralignwatch` gets an `identity` stand-in in a start description only: a
  hook-built or live-added branch naming it fails to parse (the muxer then
  does not start).

What the operator sees: `timing` gains Pace (the aligner's added latency over
its fastest input) and Waiting for (the slowest present input; an absent
input is shown on its row and warning, B-245);
each `timing-in-<n>` gains State, Silence limit, Absences and Discarded on
rejoin; the module warns `Input <label> silent for <W> ms — continuing
without it` and `Input <label> queue full — upstream held`. The element's
properties, messages and constants are in ADR-0029, Phase 2.

---

## Native & Python code in plugins

Plugins can ship compiled C++ tools and python sidecars/modules inside their
own folder — no registration anywhere. Architecture decisions behind this:
`docs/adr/0001` (plugin-owned code + library plugins), `docs/adr/0003`
(scoped resolution + namespaced install).

**Timing code: the C++ runs, the python is the reference** (ADR-0029, the
shared TS module). Everything that reads or writes timing in a transport
stream — packet walk, PSI, PES, PCR, the PES header rewrite, the 33-bit
unwrap, the 1 h formula — is implemented once, in `mpegts-core/native/mrts`,
and every native element and sidecar that needs it links `libmrts.a`; do not
write a second parser. New timing code is prototyped and tested in python
first, then ported to C++ once it is right; the python stays beside it as
the reference and keeps its tests, but no runner loads it and no native
element gets a python fallback. A python harness that drives a native
element over appsrc/appsink is a test, not a twin. (The frozen pre-house-clock
paths that imported `py/ts_timeline.py` stopped in Phases 2 and 3.)

### Add C++ to your plugin

1. Create a tool folder and drop your sources in:

   ```bash
   mkdir -p plugins/my-plugin/native/my-tool
   # add my-tool.cpp (any number of .cpp files)
   ```

2. Copy this template `Makefile` into the tool folder — all `.cpp` files are
   compiled into one binary named after the folder:

   ```make
   CXX        ?= c++
   CXXFLAGS   ?= -O2
   CXXFLAGS   += -std=c++17 -Wall -Wextra
   PREFIX     ?= /usr/local
   LIBEXECDIR ?= $(PREFIX)/libexec
   MR_PLUGIN  ?= my-plugin

   TOOL := $(notdir $(CURDIR))

   all: $(TOOL)

   $(TOOL): $(wildcard *.cpp) $(wildcard *.h)
   	$(CXX) $(CXXFLAGS) $(CPPFLAGS) $(wildcard *.cpp) -o $@

   test:
   	@# add test commands, or leave as no-op

   clean:
   	rm -f $(TOOL)

   install: $(TOOL)
   	install -D -m 755 $(TOOL) $(DESTDIR)$(LIBEXECDIR)/media-router/$(MR_PLUGIN)/$(TOOL)

   .PHONY: all test clean install
   ```

   Rules: C++17, libc/libstdc++ by default; a GStreamer element may also use
   the GStreamer/GLib dev packages and, for `mrrist`, librist — anything else
   must be added to the recipe's `DEPENDS` (the Yocto build has no network
   access) and the Makefile must FAIL, not skip, when pkg-config cannot find
   it (see `rist-core/native/mrrist/Makefile`). Linux-only tools should self-guard
   with `ifeq ($(shell uname -s),Linux)` (see `unixfdbus-core/native/*/Makefile`).
   Add a `native/.gitignore` for the build outputs.

3. Build. The repo-root Makefile auto-discovers every
   `plugins/*/native/*/Makefile` at invocation time — it never needs editing:

   ```bash
   make native            # build everything, host arch
   make native-test       # + run C++ test suites
   make CXX=aarch64-linux-gnu-g++ native    # cross-compile (what Yocto does)
   ./build-native-dev.sh arm64              # cross via Docker, no toolchain needed
   ```

   The Yocto recipe runs the same targets; `make native-install` places
   binaries at `/usr/libexec/media-router/<plugin>/<tool>` on the image.
   `make native-test` builds each tool's test target only, so on a clean tree
   run `make native` first: the Python element and protocol suites load the
   plugins and runners it builds, and skip without them.

4. Run it from your engine module:

   ```typescript
   import { resolveNativeBinary } from '@media-router/engine';

   const binary = resolveNativeBinary('my-tool', 'my-plugin');
   if (!binary) { this.setHealth('error', 'my-tool not found — run `make native`'); return; }
   this.proc = this.spawnRunnerProcess({ label: 'my-tool', command: binary, args: [...] });
   ```

   Resolution order: `MR_NATIVE_BIN_DIR` (authoritative dev override) → your
   plugin's own `native/<tool>/<tool>` / installed
   `/usr/libexec/media-router/<plugin>/<tool>` → cross-plugin scan. Because
   your own folder wins, another plugin shipping a tool with the same name
   never conflicts; an ambiguous cross-plugin lookup fails loud (error log +
   `null`). Worked examples: `ts-splitter` (spawns its own `mr-tssplit`),
   `hls-player` (resolves `mr-bus-fanout` from the `unixfdbus-core` library plugin).

### Link against a library plugin's C++

Static archives from library plugins are linked via `MR_PLUGINS_DIR`
(defaults to `../../..` from a tool folder) — declare them as prerequisites
so `make` builds them first, and add their parent to the include path:

```make
MR_PLUGINS_DIR ?= ../../..
MRBUS = $(MR_PLUGINS_DIR)/unixfdbus-core/native/libmrbus
CPPFLAGS += -I$(MR_PLUGINS_DIR)/unixfdbus-core/native

$(MRBUS)/libmrbus.a:
	$(MAKE) -C $(MRBUS)

my-tool: $(wildcard *.cpp) $(MRBUS)/libmrbus.a
	$(CXX) $(CXXFLAGS) $(CPPFLAGS) $(wildcard *.cpp) $(MRBUS)/libmrbus.a -o $@
```

Sources then `#include "libmrbus/busproto.h"` (relative to the `-I` path).
Full example: `ts-splitter/native/mr-tssplit/Makefile`.

### Python in plugins

Put python in `plugins/<plugin>/py/`. Two ways it gets used:

- **Spawn a sidecar**: `resolvePythonScript('my-sidecar.py', 'my-plugin')`
  (same scoping rules as binaries), then spawn `python3 <path>`. Example:
  `hls-player`'s fan-out fallback.
- **Import from pipeline code**: every `plugins/*/py` dir is automatically on
  the gst pipeline runner's `PYTHONPATH`, so runner-loaded code can plainly
  `import my_module`. Examples: `librist` (rist-core), `ts_psi`
  (mpegts-core). Module FILENAMES must be unique across all plugins (python
  has one flat import namespace) — the engine logs an error at startup if two
  plugins ship the same module name.

The image copies the plugins tree into `/opt/media-router` as it is in the
repository, so the same paths work on dev checkouts and installed systems —
except every `tests/` directory, which stays in the repository with its
fixtures (house-clock plan WI-S0-13): runtime code must never read from one.
`.py` files are outside the plugin `tsc` rootDir — they ship as source,
nothing to build.

### Library plugins (shared base code, no GUI)

A folder under `plugins/` whose `package.json` has **no `mediaRouter` field**
is a *library plugin*: `PluginLoader` skips it, so it never appears in the
Add Module panel, but its `native/`, `py/` and `engine/` fully participate in
build and resolution. Convention: name them `<domain>-core` (`unixfdbus-core`,
`mpegts-core`, `rist-core`, `aes67-core`, `audio-302m-core`) — one folder per
domain, not a generic "shared" junk drawer. Single-plugin code stays in that
plugin's folder; promote to a library plugin when a domain's code serves
several plugins.

Dependents declare library plugins in `dependencies` — for a native/python
core that is visibility plus an existence guarantee (no runtime effect); for a
**TypeScript** core it is the real import edge, and pnpm uses it to build the
core before its consumers:

```json
"dependencies": {
    "@media-router/engine": "workspace:*",
    "@media-router/plugin-unixfdbus-core": "workspace:*"
}
```

A TypeScript library plugin (`audio-302m-core` is the reference) keeps sources
in `engine/`, builds with the same `tsconfig.json` as a module plugin
(`extends ../tsconfig.plugin.json`, `rootDir: ./engine`, `outDir: ./dist`), and
adds `main` / `types` / `exports` pointing at `dist/index.js` so consumers
import the package name, never a deep path. Its `*.test.ts` sit beside the
sources and are picked up by vitest's `plugins/*/engine/**/*.test.ts`. The
dependency direction is one-way (ADR-0002): a core plugin may import
`@media-router/engine`; `packages/engine` never imports a plugin.

Cross-language test suites live in the owning plugin's `tests/` dir, which
never ships (vitest picks up `plugins/*/tests/**/*.test.ts`): the bus protocol
conformance suite in `unixfdbus-core/tests/`, the mrts golden-parity suite in
`mpegts-core/tests/`, the mr-tssplit end-to-end suite in
`ts-splitter/tests/`.

`pnpm test` needs `python3` on PATH: these suites run the real python
sidecars, and without it they `skipIf` themselves out — a green run that
proved nothing about the cross-language contract.

## Subtitles (`subtitle-core` + the runner's subtitle bridge)

Subtitles ride the bus as their own `muxed/mpegts` stream: one WebVTT cue per
PES, wrapped in a KLV triplet (`meta/x-klv`), cue times in house-clock media
time (ADR-0016). `plugins/subtitle-core` is the library plugin every subtitle
producer and consumer imports; its `py/subtitle_bridge.py` does the per-cue
work INSIDE the pipeline runner — shipped by the plugin, installed through the
generic `PipelineDescription.runnerHooks` seam (see below), so the engine
learns nothing about subtitles and plugins only describe elements.

**Producing a subtitle stream** (reference: `teletext-subtitles`): end each
subtitle branch in an `appsink` that receives one `text/x-raw` buffer per cue
(empty = clear), add `buildSubtitlePayTail({appsrcName, port})` for its bus
egress (a `video/mpegts` appsrc — the bridge packs each cue's TS itself, no
mpegtsmux), and put the pairs on the description as `runnerHooks:
[subtitleRunnerHook({ pay: [{appsink, appsrc, pid: subtitleStreamPid(i),
holdMs, label}] })]` plus `runner: 'python'` (the bridge is a
python-only hook by decision). The
bridge starts each cue at its CONTENT time — the text buffer's PTS, which is
its source PES's time when the text comes off `mrtsdemux` (the formula, PES −
1 h; `teletextdec` stamps a page with the PTS of the PES that completed it,
house-clock WI-P3-8); house-now when that PTS is missing or > 10 s off — and
puts every send (first + a re-send every 2 s for late joiners) on PES PTS =
cue start, the source PES's to the tick, with a `0 --> hold` block, so the
identity egress stamp IS the content
time (ADR-0016 amendment 2026-10-09). It reports each cue on the
`subtitle:cue` plugin-event channel (`{label, text, startMs, lateMs, count}`)
for status. Give the output port `streamInfo: { media: 'subtitle', codec: 'webvtt',
language }`.

**Rendering subtitles** (reference: `video-player`, `transcoder`): copy
`SUBTITLE_INPUT_PORT` into your ports (a `subtitles-in` bus input), copy
`SUBTITLE_OVERLAY_SCHEMA` verbatim into `configSchema.properties` and list
`SUBTITLE_OVERLAY_LIVE_KEYS` in `liveUpdatableParams` (pin both with a test —
see `video-player/engine/subtitleManifest.test.ts`). In `buildPipeline`, when
`getModuleBusSource(instanceId, SUBTITLE_INPUT_PORT_ID)` returns a source,
take `subtitleRenderPlan(source, config)`: splice its `overlayElement` into
your video path AFTER `videoconvert`, append its `inputFragment` as a separate
fragment, and put its `runnerHooks` and `runner` (`'python'` — the bridge is
python-only by decision, ADR-0016) on the description. To hold the video for
late cues (the transcoder's burn-in, house-clock WI-P3-13), pass `{ aligner }`
as its third argument and put `mralignwatch name=… aligner=<that name>
input=video max-size-bytes=…` on your compressed video before the decoder: the
bridge then reads each cue pad through `mralignwatch aligner=<that name>
input=cues sparse=true` in place of a queue, so the video leaves at its time
plus the cue path's measured lateness and each cue reaches the bridge ahead of
its frame by the decode latency; answer `alignerInputOf` for the two labels
(the transcoder's). Live look
changes: `subtitleOverlayLiveUpdates(changes, config)`
→ `setElementProperty(overlayName, property, value)`. Do NOT link the
textoverlay text pad — the bridge sets the element's `text` property from a
probe on its video sink pad, frame-accurate against the stamped timeline (the
text pad's window semantics flash or block; see the ADR). A cue anchors on its
PES time, the PTS `mrtsdemux media=private` gives it on the formula (PES − 1 h),
or on its arrival when that PTS is over 10 s from house now (house-clock
WI-P3-7); journal lines `[subtitle_bridge] show '…' cueLate=… cueLag=…
frameLag=… margin=… t0src=pts|now` (margin: how long the cue waited in the
bridge for its frame). `MR_SUBTITLE_EGRESS_TRACE=1` in the engine's
environment adds an `egress <label> start= src=+ms tee=+ms` line per produced
cue (wall-clock probes on the pay appsrc and the bus tee; off by default).

Always look up your VIDEO input with an explicit port id
(`getModuleBusSource(instanceId, 'mpegts-in')`) once you have two bus inputs —
without it the subtitle edge can be mistaken for the video.

### Runner hooks (`PipelineDescription.runnerHooks`) — plugin python inside the runner

A plugin that needs work the pipeline STRING cannot express — an appsink
callback, a dynamic-pad link, a per-buffer probe — ships that python in its
own `py/` dir and names it on the description:
`runnerHooks: [{ module: 'my_hook', config: {...} }]`. Before PLAYING the
runner imports the module (every `plugins/*/py` dir is on its PYTHONPATH) and
calls `install(pipeline, config, ctx)`; on stop it calls `clear()`. `ctx` is
`{ emit_event(dict), emit_plugin_event(channel, payload) }` — engine events
and the module's plugin-event channel, the two things the hook cannot own. A
hook that fails to import or install is reported as a warning and skipped;
it must never take the media pipeline down. Module names must be unique
across plugins (one flat python namespace). References: `subtitle-core/py/
subtitle_bridge.py` (split into `subtitle_pay` / `subtitle_overlay` over pure
modules, with four GStreamer-free suites beside it, and in the runner the
protocol cases `subtitle-overlay-formula`, `ttx-formula` and `burnin-formula`) and
`mpegts-muxer/py/mux_routing.py` — a hook that owns dynamic-pad linking end
to end (classify → parse → request pad → PCR pin → sparse keepalive), the
shape to copy when a plugin's demuxer needs more than the positional rules.

**Native form (ADR-0020).** The native pipeline runner (`mr-gst-runner`,
ADR-0019) cannot import python, so a hook that must run there ships a second
form: `native/<tool>/libmrhook_<module>.so` exporting `mr_hook_abi`,
`mr_hook_install(pipeline, config_json, ctx)` and `mr_hook_clear()` from
`packages/engine/native/mr-gst-runner/mr_hook.h` — the same config (as JSON
text), the same `ctx` (`emit_event`, `emit_plugin_event`, `log`), the same
events and log lines. Built by the plugin's own `Makefile` (see
`mpegts-muxer/native/mux-routing/`), installed with every native tool. The
python module remains the reference and keeps its suite; the native one is
pinned through the runner protocol suite. A pipeline whose hooks all have a
native form is eligible for the native runner; one that names a python-only
hook is hosted on the python runner, automatically. `subtitle_bridge` is
python-only by design (ADR-0016 2026-10-09): its descriptions pin
`runner: 'python'` to say so explicitly.

## Available Services (`this.services`)

| Property | Type | Description |
|----------|------|-------------|
| `pipeWire` | `PipeWireManager` | Create null-sinks, set volume, load loopbacks, list source/sink devices (promises: no pactl call ever blocks the engine, B-200; without PipeWire's answer its last list, marked stale, and a device unknown, B-207) |
| `mediaRouter` | `MediaRouter` | Assign/release bus channels (`assignBusChannel` / `releaseBusChannel`), look up upstream bus sources (`getModuleBusSource`) |
| `processManager` | `ProcessManager` | Spawn and manage external CLI tools (auto-killed on module stop — see below) |
| `deviceProviders` | `DeviceProviderRegistry` | Register custom device types via `services.deviceProviders.register(...)`; prefer `registerPipeWireDeviceProvider` for PipeWire source/sink helpers |
| `houseClock` | `HouseClock` | The engine's one house epoch E = TAI − MONOTONIC (house-clock design §4.2): `epoch()` (`HouseEpoch`, bigint `eNs`, `traceable`), `ready()`, events `epoch` (each latch and re-latch: a step, a divergence, or sync after an untraceable start) and `state`. Apply E only at a network egress; `aes67-output` is the reader |
| `instanceId` | `string` | Unique module instance ID |

### ProcessManager — Spawning External Processes

Plugins can spawn arbitrary external processes (CLI tools like `ristreceiver`, `srt-live-transmit`, `ffmpeg`, etc.) via the `ProcessManager` service. Processes are automatically killed when the module stops — no manual cleanup needed.

**Preferred: `this.spawnRunnerProcess(opts)`** (on `GstPluginBase`). Wraps `processManager.spawn` with the standardized health wiring every process-backed producer needs — written once so plugins can't forget the failure modes:

- spawn failure or restart attempts exhausted → health `error`
- crash-backoff restart pending or unexpected clean exit → health `warning`
- `clearBadges: [...]` — badge IDs removed whenever the process goes down, so a stale stats badge never shows green on a dead stream

The plugin restores `ok` itself once the runner proves live — on the process `started` event (CLI tools where spawn ≈ live), or on the next parsed stats line (runners that can crash-loop after spawning, like hls-player).

```typescript
export class RistReceiverModule extends GstPluginBase {
    private receiver?: ManagedProcess;

    async onStart(): Promise<void> {
        this.receiver = this.spawnRunnerProcess({
            label: 'ristreceiver',
            command: 'ristreceiver',
            args: ['-p', '2088:2089', '-o', 'udp://127.0.0.1:5000'],
            autoRestart: true,    // auto-restart on crash
            clearBadges: ['quality', 'connections'],
            onStdout: (line) => this.log.info(line),
            onStderr: (line) => this.parseRistStats(line),
        });
        this.receiver.on('started', () => this.setHealth('ok'));

        await super.onStart();
    }

    // No need to override onStop() — ProcessManager auto-kills on module stop
}
```

For processes that aren't the module's health-defining producer (auxiliary tools), `this.services.processManager.spawn(instanceId, opts)` is still available directly — same options, no health wiring.

**ManagedProcessOptions:**

| Option | Type | Default | Description |
|--------|------|---------|-------------|
| `label` | `string` | required | Name for logs (e.g. `'ristreceiver'`) |
| `command` | `string` | required | Executable path or command |
| `args` | `string[]` | `[]` | Arguments |
| `env` | `Record<string, string>` | inherited | Extra environment variables |
| `cwd` | `string` | inherited | Working directory |
| `autoRestart` | `boolean` | `true` | Restart on non-zero exit |
| `onStdout` | `(line: string) => void` | — | Called per stdout line |
| `onStderr` | `(line: string) => void` | — | Called per stderr line |

**ManagedProcess handle:**

| Property/Method | Type | Description |
|-----------------|------|-------------|
| `pid` | `number \| undefined` | OS process ID |
| `isRunning` | `boolean` | Whether process is alive |
| `uptime` | `number` | Milliseconds since start |
| `exitCode` | `number \| null` | Last exit code |
| `stop()` | `Promise<void>` | Graceful SIGTERM → SIGKILL |
| `destroy()` | `Promise<void>` | Stop + prevent restarts |

**Events:** `'started'`, `'stopped'`, `'error'`, `'restarting'`

**Cleanup:** All processes are automatically killed when:
- The module stops (disable, delete, engine stop)
- The engine shuts down
- No plugin code needed for cleanup

## Base Class Properties and Methods

| Property/Method | Type | Description |
|-----------------|------|-------------|
| `this.config` | `Record<string, unknown>` | Current module configuration |
| `this.services` | `ModuleServices \| null` | Injected engine services |
| `this.childProcess` | `GstChildProcess \| null` | Running GStreamer child process |
| `this.childProcess.pipelineLaunchedAt` | `number \| undefined` | Epoch ms of the current pipeline launch (undefined while down or re-gating); the engine compares producer vs consumer on a producer's PLAYING (ADR-0010 rule 4) |
| `this.childProcess.restartPipeline(reason)` | method | Relaunch the current pipeline in place (fresh runner, same description) — a pipeline relaunch, not a module stop/start |
| `this.paModuleId` | `number \| null` | PulseAudio module ID for null-sink cleanup |
| `this.pwNodeName` | `string` | PipeWire node name (`MR_PW_{instanceId}`) |
| `this.running` | `boolean` | Whether the pipeline is running |
| `this.health` | `ModuleHealth` | Current health status |
| `setHealth(health, error?)` | method | Set module health + optional error message |
| `spawnRunnerProcess(opts)` | method | Spawn an external runner with standardized health wiring (see ProcessManager section) |
| `setElementProperty(el, prop, val)` | method | Set GStreamer element property (live) |
| `getElementProperty(el, prop)` | method | Get GStreamer element property |
| `getElementStats(el)` | method | Read element `stats` GstStructure as dict |
| `setKlvPayload(el, payload)` | method | Push a metadata payload to a named `appsrc`; runner carousels it (~1 s). Fire-and-forget, report-only (see In-band metadata carousel) |

---

## Network Ports Reference

| Port | Service |
|------|---------|
| 3000 | dgram-comms (engine ↔ manager UDP) |
| 3001 | Engine Local API (Fastify), the box itself only: 127.0.0.1 and ::1 (B-114) |
| 8080 | Manager HTTP + Socket.IO |
| 8081 | Local Control Panel (Socket.IO); dashboards at `/d/`; router tree (Socket.IO path `/tree`) |
| 8082 | Profile Manager |
| 40000-50000 | Bus channel ids (name unixfd socket paths — no sockets bound) |

---

## Example Plugins

Complete working plugins to copy from. Each one demonstrates a distinct subset of the contract:

| Plugin | Path | Patterns demonstrated |
|--------|------|----------------------|
| Audio Input | `plugins/audio-input/` | Device picker, `registerPipeWireDeviceProvider`, device watchdog, native `module-remap-source`, VU process |
| Audio Output | `plugins/audio-output/` | Symmetric to audio-input but for sinks; `registerPipeWireDeviceProvider` with `direction: 'sink'` |
| Audio Encoder | `plugins/audio-encoder/` | `static initManifest` for codec capability probing, live bitrate via `setElementProperty`, UDP-port allocation |
| Audio Decoder | `plugins/audio-decoder/` | Stream probing (`probeMpegTsStream`), idle when no upstream connected (`null` from `buildPipeline`). **Requires `ts-splitter` to be installed** — that plugin's `static registerServices` provides the opus/aac/mp2/ac3 codec classifiers `probeMpegTsStream` consults. Without it, `probeResult.codec` always reports `'unknown'` and the decoder silently falls back to `decodebin`. |
| SRT Input / Output | `plugins/srt-input/`, `plugins/srt-output/` | Per-caller stat polling, dynamic `statusSections` for multi-peer state, badges, `restartBackoffMs` tuning |
| RIST Input / Output | `plugins/rist-input/`, `plugins/rist-output/` | Native `mrristsrc` / `mrristsink` elements (`rist-core/native/mrrist`, librist in C, ADR-0013); stats via `busReports` on `mrrist-stats` bus messages, receiver peer names on `mrrist-peer`; `quoteGstString` for URL/passphrase properties |
| MPEG-TS Demuxer | `plugins/mpegts-demuxer/` | `getDynamicPorts(config)`, per-output `assignBusChannel(instanceId, portId)`, `linkOnPadAdded` rules |
| MPEG-TS Muxer | `plugins/mpegts-muxer/` | Symmetric to demuxer — dynamic *inputs*, fanning into one muxed/mpegts output |
| N-1 Mixer | `plugins/n1-mixer/` | **PipeWire-only** (no GStreamer), `getPipeWireNodeForPort` for per-port routing, dynamic port pairs |
| N-1 Mixer (302M) | `plugins/n1-mixer-302m/` | Mix-minus on the 302M bus — decode-once + `tee` per input, one aligned `audiomixer` per output, each i ≠ o matrix link through its own `mralignwatch` (500 ms silence floor), `buildAudioMixInput`/`build302mEncodeBranch`, per-output `assignBusChannel` only for outputs with contributors |
| Audio Processing | `plugins/audio-processing/` | HPF → AGC → EQ → dynamics → limiter → ducker on the 302M bus (supersedes the PipeWire `audio-dynamics`). Program + sidechain are both `buildAudioMixInput` fan-ins; LSP LADSPA stages resolved per enabled stage; dB→linear + range clamping isolated in `lspProcessing.ts`; the auto gain (LSP Autogain: kick-in level, target, max gain, speed presets) in `agcStage.ts`; a mode keyed off the sidechain joins programme and key by PTS in one 4-channel `audiointerleave` (an `mralignwatch` per channel) into the native `mrducker` or the LSP `sc-gate-stereo`, whose LADSPA output gets its PTS back from `mrptskeep` (`native/mrducker`, WI-P2-10) |
| Video Encoder | `plugins/video-encoder/` | `static initManifest` for HW encoder probing (V4L2 vs software), per-codec `getLiveUpdatableParams` override, DRM/V4L2 device providers |
| Video Player | `plugins/video-player/` | Multi-sink selection (Wayland → KMS direct → KMS auto → fallback), text-overlay live updates, **codec-aware decoder selection** (see below) |
| Transcoder | `plugins/transcoder/` | Config-driven dynamic *outputs* (one per rendition); one static pipeline that decodes once → `tee` → N scale/encode/mux branches, per-output `assignBusChannel(instanceId, portId)`; own `encoderBranch.ts` (CBR element selection, sibling to Video Encoder's) |
| AES67 In / Out | `plugins/aes67-input/`, `plugins/aes67-output/` | Network audio in both directions off the 302M bus; a python sidecar per module for SAP discovery/announce, a device provider fed by what that sidecar sees, and PTP-epoch RTP stamping that refuses to fake itself (see below) |

### AES67 — SAP discovery and PTP-epoch RTP stamping

Two plugins plus the `aes67-core` library plugin (SAP/SDP and the TAI clock
arithmetic, in python, one definition shared by both ends). ADR-0005 decision 7
and its "Stage AES67" implementation notes carry the full design; the parts
worth copying:

- **A picker fed by a sidecar.** `aes67-input` spawns `mr-sap.py --listen`
  (`spawnRunnerProcess`, so it dies with the module) and publishes each
  SNAPSHOT it emits into a module-level table; a `x-deviceType: "aes67-stream"`
  device provider lists that table, so the operator picks "Studio A" instead of
  typing a group, port, encoding, channel count and payload type. Snapshots —
  not add/remove deltas — mean a sidecar restart re-syncs the GUI instead of
  leaving a phantom entry. Discovery is owned by the RUNNING modules, so a box
  with no AES67 input joins no multicast group and runs no extra process.
- **A producer like any other.** `aes67-input` restamps its capture onto the
  house clock after its 302M mux ("Ingest timing" above) and ends in
  `buildBusSink`, whose egress stamps it by identity with no plugin work.
- **The epoch is one integer: the engine's E.** GStreamer's
  payloader computes `rtptime = timestamp-offset + running_time x rate / 1e9`
  from ABSOLUTE running time (pinned against real elements in
  `aes67-core/tests/aes67Gst.test.ts`), and under the time-sync contract
  running time IS CLOCK_MONOTONIC — so setting `timestamp-offset` to
  `(CLOCK_TAI - CLOCK_MONOTONIC) x rate / 1e9 mod 2^32` makes the wire
  timestamps PTP-epoch media time. No TAI pipeline clock, no change to the
  contract. That difference is the engine's house epoch E
  (`services.houseClock`, house-clock design §4.2); the module restarts on its
  `epoch` event, and REFUSES while E is untraceable (no sync, or the kernel TAI
  offset unset): the payloader then keeps its random
  RFC 3550 offset and the SDP carries no `ts-refclk`/`mediaclk`, because
  announcing a PTP media clock you do not have is undetectable at the receiver.
  The `clock` status section names the reason, kept current as the clock
  changes.
- **Pacing is not a playout delay.** The AES67 egress sink syncs against the
  house clock with a small `senderLatencyMs` (default 20 ms) so 1 ms packets
  leave evenly instead of in decode-sized bursts; RTP timestamps carry the
  alignment. It is the one sink with an explicit `sync=true`, the no-late-drop
  lint's one exception (`max-lateness=-1`, C-9).

### Video Player — codec-aware decoder selection

The live pipeline starts on `decodebin3` and upgrades itself once it knows the codec. Worth copying if your plugin decodes an unknown-codec stream.

- **Detection.** The live pipeline tees its ingress into `appsink name=tsprobe` and sets `tsProbe: { appsink: 'tsprobe' }`, so the runner's report-only probe emits `tsprobe:videoinfo` to `onPluginEvent`. The tap is the last thing before `mrtsdemux` (the probe wants the *muxed* TS — it does its own PSI discovery) and therefore downstream of the stall watchdog, so it can't disturb `bus_stall`. It needs 188-aligned buffers — `ts_psi.iter_packets` strides a fixed 188 and never resyncs on `0x47` — and gets them from the bus itself: `unixfd` carries producer buffer boundaries across the socket untouched and every bus producer emits whole-packet buffers (ADR-0011). No `tsparse` sits in the chain on either sink (WI-P3-18); the demux re-frames any other split itself. The tap's leaky queue is `queue name=vp_probeq`, which the runners' queue watch leaves out: a probe that falls behind drops there and loses no content (B-248).
- **Ladder** (`engine/helpers/decoderSelection.ts`, pure — availability and demotions are passed in, no I/O): h265 → `h265parse ! v4l2slh265dec` → `h265parse ! avdec_h265` → `decodebin3`; h264 → `h264parse ! v4l2h264dec` → `h264parse ! avdec_h264` → `decodebin3`; any other codec (mpeg2, unknown, none detected yet) stays on `decodebin3`. Element availability is probed once per engine process in `initManifest` via `probeGstElement`. `cpuDecodeThreading` (`'auto'`, the default, or `'single'`) inlines `thread-type=frame max-threads=3` on the `avdec_*` rungs — a bare `avdec_*` decodes on one core however idle the box is, which lagged a 1080p50 H.264 feed on a Pi 5 (no H.264 hardware decoder) at 62% idle. `'single'` is the opt-out back to one core. Hardware rungs stay bare (those are ffmpeg properties). The same value maps onto the runner's `decoderThreadType` for the `decodebin3` rung, where GStreamer plugs the decoder itself — note the vocabularies differ: the setting's `'auto'` means multi-core, the runner's means "don't force a thread-type", so `resolveDecoderThreadType` maps everything but `'single'` to `'frame'`.
- **Video only (Q18).** The demux is `mrtsdemux name=vpdemux media=video` on every rung, `decodebin3` included: an audio or data PID gets no pad and is never reassembled, so the ES queue's ANY sink pad can never take one, and an input without video says so ("Input <name> carries no video stream"). Its `mrtsdemux:vpdemux` reports land on the video input's row (`demuxInputOf`). No branch alignment: each frame is at its PES PTS − 1 h.
- **Plays as soon as it can (B-169).** After the demux a non-leaky `queue name=vp_esq` holds up to 5 s (byte-capped), then the decoder, the convert stage, the subtitle overlay when wired, `mrvideopace name=vp_pace` (each frame on the content's cadence, never before it arrives; a display slower than the content drops frames to keep up, B-162, B-175; `refresh-mhz` from `resolveOutputRefreshHz` only its prior), the render lateness tap and a sink that never waits: `sync=false qos=false`, waylandsink `present-every-frame=true` (Yocto 0008, B-163). No setting times it (Sync, Buffer and Lip-Sync Trim are gone, OQ-29). `renderWatch: { sink: 'sink', pace: 'vp_pace' }`: the pace's rate drops count as kept up. A failing pipeline is rebuilt at 1 s backing off to 30 s (`restartBackoffMs`); on KMS a DRM driver kmssink's own pick never opens (the Pi 5 box's `drm-rp1-dsi`) is named (`helpers/kmsDriver.ts`).
- **Rebuild, never replug.** An explicit chain adds `capsfilter caps="video/x-h26x"` *directly* on the demux pad, where the delayed link is made: the rung's codec guard, so a pad of another codec stays unlinked until the rebuild. A codec change rebuilds the whole pipeline — `decodebin3`'s in-place decoder switch is what wedged an h265→h264 feed on hardware. Debounced: no rebuild unless the codec differs from the one the running pipeline was built for and resolves to a different rung.
- **Keyframe gate on the explicit chains.** Every explicit rung names its decoder (`v4l2slh265dec name=vpdec` — the name is stable across rungs and codecs) and sets `keyframeGate: { decoder: 'vpdec' }`, which makes the runner probe that element's sink pad and DROP every buffer flagged `GST_BUFFER_FLAG_DELTA_UNIT` until the first one without it; that keyframe passes and the probe removes itself, so steady state costs nothing. Why: a live RIST/TS join always lands mid-GOP, and handing those leading delta units to a stateless V4L2 decoder (`v4l2slh265dec`/rpivid on Pi 4, `hevc_dec` on Pi 5, kernel 6.12.87) leaves the driver holding a decode request that never completes — the next teardown then blocks forever in the kernel (`hevc_d_h265_stop` in D state with the videodev mutex held), V4L2 is dead box-wide and only a reboot clears it. The EOS drain fixes teardown *ordering* and cannot save a decoder that is already stuck. The `decodebin3` rung **cannot** be gated — the bin plugs its own decoder, so there is no element to name. That rung auto-plugs by rank (hardware included) and only carries the stream until the TS probe names the codec and the rebuild moves to a gated explicit rung; a decoder that does fail there is handled by demotion, below. Scope: once per pipeline *start* — `restartOnError` replays the start and re-gates; a flush within one running pipeline does not. Knock-on: naming the element changes what the bus reports as an error's source, so the demotion attribution below matches `vpdec` as well as the factory-name prefix.
- **Runtime demotion.** A pipeline error on an explicit rung strikes that decoder off (for as long as the demotion lasts — see the age-out below) and rebuilds one rung down, with a health warning (`Hardware decoder v4l2slh265dec failed — using software decode (avdec_h265)`) re-applied on every later build so it doesn't flash once. There is exactly **one** rule that demotes: the error must be *attributed* to the active decoder element — the bus message's `element` is the chain's `vpdec`, or starts with the decoder's factory name. Everything else rebuilds the same pipeline and the decoder keeps its rung: an error naming another element (sink, parser, demux, queue), an error naming nothing at all, and the runner's synthesised errors (`playing_timeout`, `spawn_failed`, `runner_exit`, `max_restarts`, none of which name an element). A count-based escape hatch for the element-less case — two failures within 60 s — was tried and removed: it demoted on pattern rather than proof, and a compositor flap or a bus rewire mid engine-restart could still strand a verifiably healthy hardware decoder on software decode for the rest of the session. Errors on the `decodebin3` rung keep the default behaviour, and an error raised while an internal restart already owns the pipeline never demotes. When the ladder has fallen through to `decodebin3` with decoders already demoted, exactly those decoders — and nothing else — go into that rung's `GST_PLUGIN_FEATURE_RANK` mask so the bin can't auto-plug a struck-off decoder straight back; that error would be on the `decodebin3` rung, where nothing demotes: an endless replug loop. With no demotions on the books the var is absent entirely and the bin picks by rank.
- **Demotion age-out (TTL).** A demotion expires after `VP_DECODER_DEMOTION_TTL_MS` (default 5 min; `0` opts out and restores session-long demotions) and the hardware rung becomes eligible again — `engine/helpers/decoderDemotions.ts` holds the per-decoder timestamp, and every read of the demotion set goes through it. Why: one corrupt slice in a live feed was enough to strike hardware off, and the box then burned 80%+ CPU on software decode for hours until someone restarted the engine — for a stream that was healthy again seconds later. A hardware failure is now cheap to take (the driver abandons a wedged decode in ~2 s and resets the block instead of hanging V4L2 box-wide), so putting hardware back on trial periodically is the better trade. Eligibility on the next rebuild is **not** enough — a pipeline playing fine on software has no other reason to rebuild — so every live build that lands *below* a demoted rung arms a `setTimeout` for that demotion's deadline, and when it fires and the plan really has changed it goes through the same `restartPipeline` a codec change uses. Armed from the *build*, not from the failure: each rebuild re-arms it against the demotion's original timestamp (no drift, and a restart loop can't starve the retry), an instance that never saw the failure still arms one, and `onStop` plus the fallback card drop it so it can't fire into a torn-down pipeline. A decoder that fails its retry is re-demoted with a fresh timestamp, so a permanently broken decoder costs exactly one failed rebuild per TTL.
