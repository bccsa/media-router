import { describe, it, expect } from 'vitest';
import {
    buildBusSrc,
    buildRestamp,
    liveInputLaunchText,
    quoteGstString,
    shortHash,
} from '@media-router/engine';
import {
    alignedMixer,
    buildAudioMixInput,
    buildLiveMixInput,
    build302mEncodeBranch,
    build302mMixBranch,
    liveAsrcName,
    liveDemuxName,
    liveInputBranchFor,
    liveMixInputBranch,
    mixInputBranchName,
    mixInputDemuxes,
    normalize302mChannels,
    type AudioMixSource,
} from './audio302mHelpers.js';
import { DEFAULT_LAYOUT_MASK, positionedChannelsClause } from './channelLayout.js';
import { mixMatrixClause } from './channelMapMatrix.js';
import { default302mChannelMap } from './defaultChannelMap.js';
import * as core from './index.js';

const SRC = { port: 40001, connectionId: 'c1' };
const SRC2 = { port: 40002, connectionId: 'c2' };
const CAPS2 = 'audio/x-raw,rate=48000,channels=2';

/** The decode ASRC every branch carries (house-clock part 4.4): passed at house rate. */
const asrcOf = (name: string): string => `mrasrc name=${name} bypass-below-ppm=0.5 out-rate=48000`;
/** A branch up to its decode; the bus source itself is the engine's (`buildBusSrc`). */
const decoded = (port: number, demux: string, asrc: string | null): string =>
    `${buildBusSrc({ port })} ! mrtsdemux name=${demux} select=audio/x-smpte-302m` +
    ` ! avdec_s302m${asrc ? ` ! ${asrcOf(asrc)}` : ''} ! audioconvert`;
/** The watchdog every mixer-arm branch ends in. */
const watch = (mixer: string, connectionId: string): string =>
    `mralignwatch name=${mixer}_aw_${shortHash(connectionId)} aligner=${mixer}` +
    ` input="${connectionId}" hold-on-eos=true`;

describe('alignedMixer', () => {
    it('is a non-live audiomixer with no budget, anchored at its first input, caps pinned on the continuation', () => {
        expect(alignedMixer({ name: 'omix0', caps: CAPS2, outName: 'omix0_out' })).toBe(
            'audiomixer name=omix0 latency=0 start-time-selection=first' +
                ` ! capsfilter name=omix0_out caps="${CAPS2}"`,
        );
    });
});

describe('buildAudioMixInput — the three arms, snapshot', () => {
    it('one source: the direct branch, mrtsdemux, its ASRC and the branch queue, no aggregator or watchdog', () => {
        const { fragment, continuationName } = buildAudioMixInput({ sources: [SRC] });
        expect(fragment).toBe(
            `${decoded(40001, 'mixin_demux0', 'mixin_asrc0')}` +
                ' ! queue leaky=0 max-size-time=100000000 max-size-buffers=0 max-size-bytes=0' +
                ` ! capsfilter name=mixin_out caps="${CAPS2}"`,
        );
        expect(continuationName).toBe('mixin_out');
    });

    it('many sources: the aligned mixer, every branch through its mralignwatch', () => {
        const { fragment, continuationName } = buildAudioMixInput({ sources: [SRC, SRC2] });
        expect(fragment).toBe(
            'audiomixer name=mixin latency=0 start-time-selection=first' +
                ` ! capsfilter name=mixin_out caps="${CAPS2}"` +
                ` ${decoded(40001, 'mixin_demux0', 'mixin_asrc0')} ! ${CAPS2} ! ${watch('mixin', 'c1')}` +
                ' ! mixin.' +
                ` ${decoded(40002, 'mixin_demux1', 'mixin_asrc1')} ! ${CAPS2} ! ${watch('mixin', 'c2')}` +
                ' ! mixin.',
        );
        expect(continuationName).toBe('mixin_out');
    });

    it('live inputs: the aligned mixer, each branch a named bin on an explicit pad', () => {
        const { fragment, continuationName } = buildAudioMixInput({
            sources: [SRC, SRC2],
            liveInputs: true,
        });
        const bin = (s: typeof SRC, i: number): string =>
            ` ( name=${mixInputBranchName('mixin', s.connectionId)}` +
            ` ${decoded(s.port, liveDemuxName('mixin', s.connectionId), liveAsrcName('mixin', s.connectionId))}` +
            ` ! ${CAPS2} ! ${watch('mixin', s.connectionId)} ) ! mixin.sink_${i}`;
        expect(fragment).toBe(
            'audiomixer name=mixin latency=0 start-time-selection=first' +
                ` ! capsfilter name=mixin_out caps="${CAPS2}"` +
                bin(SRC, 0) +
                bin(SRC2, 1),
        );
        expect(continuationName).toBe('mixin_out');
    });

    it('live inputs apart (B-192): the mixer alone, one branch per source; rendered, the live arm', () => {
        for (const sources of [
            [SRC],
            [SRC, SRC2],
            [SRC, SRC2, { port: 40003, connectionId: 'c3' }],
        ]) {
            for (const channels of [2, 8]) {
                const { fragment, continuationName, inputs } = buildLiveMixInput({
                    sources,
                    channels,
                });
                const caps = `audio/x-raw,rate=48000,channels=${channels}`;
                expect(fragment).toBe(alignedMixer({ name: 'mixin', caps, outName: 'mixin_out' }));
                expect(continuationName).toBe('mixin_out');
                expect(inputs).toEqual(
                    sources.map((s) => liveMixInputBranch('mixin', s, { channels })),
                );
                expect(
                    [fragment, ...inputs.map((b, i) => liveInputLaunchText(b, i))].join(' '),
                ).toBe(buildAudioMixInput({ sources, channels, liveInputs: true }).fragment);
            }
        }
    });

    it('no sources: the aligned mixer alone', () => {
        const { fragment, continuationName } = buildAudioMixInput({ sources: [] });
        expect(fragment).toBe(alignedMixer({ name: 'mixin', caps: CAPS2, outName: 'mixin_out' }));
        expect(continuationName).toBe('mixin_out');
    });

    it('returns only the fragment and the continuation — no latency, no demux list to align', () => {
        for (const sources of [[], [SRC], [SRC, SRC2]]) {
            expect(Object.keys(buildAudioMixInput({ sources })).sort()).toEqual([
                'continuationName',
                'fragment',
            ]);
        }
    });

    it('branchAsrc false: the direct branch leaves its decode term to the caller (OQ-23)', () => {
        const { fragment } = buildAudioMixInput({ sources: [SRC], branchAsrc: false });
        expect(fragment).toBe(
            `${decoded(40001, 'mixin_demux0', null)}` +
                ' ! queue leaky=0 max-size-time=100000000 max-size-buffers=0 max-size-bytes=0' +
                ` ! capsfilter name=mixin_out caps="${CAPS2}"`,
        );
        expect(fragment).not.toContain('mrasrc');
    });

    it("branchAsrc false: a mixer's branches keep theirs, each source matched before the mix", () => {
        for (const liveInputs of [false, true]) {
            for (const sources of [[SRC], [SRC, SRC2]]) {
                if (sources.length === 1 && !liveInputs) continue; // the direct branch
                const opts = { sources, liveInputs, branchAsrc: false };
                const { fragment } = buildAudioMixInput(opts);
                expect(fragment).toBe(buildAudioMixInput({ ...opts, branchAsrc: true }).fragment);
                expect(fragment.match(/ ! mrasrc /g)).toHaveLength(sources.length);
            }
        }
    });
});

describe('helper strings carry none of the replaced mechanisms', () => {
    const MAP = [
        { srcChannel: 0, dstChannel: 0 },
        { srcChannel: 0, dstChannel: 1 },
    ];
    const SOURCES: AudioMixSource[] = [
        { ...SRC, channelMap: MAP, sourceChannels: 1, seedLatenessMs: 40 },
        { ...SRC2, socketPath: '/tmp/mr-bus-40002-abc.sock' },
        { port: 40003, connectionId: 'mod-a:out-0-mod-b:in-0', sourceChannels: 8 },
    ];

    function everyString(): string[] {
        const out: string[] = [alignedMixer({ name: 'm', caps: CAPS2, outName: 'm_out' })];
        for (let n = 0; n <= SOURCES.length; n++) {
            for (const liveInputs of [false, true]) {
                for (const channels of [1, 2, 8]) {
                    for (const pinnedLayout of [false, true]) {
                        const sources = SOURCES.slice(0, n);
                        const opts = { sources, liveInputs, channels, pinnedLayout };
                        out.push(buildAudioMixInput(opts).fragment);
                    }
                }
            }
            for (const pinnedLayout of [false, true]) {
                const apart = buildLiveMixInput({
                    sources: SOURCES.slice(0, n),
                    channels: 8,
                    pinnedLayout,
                });
                out.push(apart.fragment, ...apart.inputs.map((b) => b.description!));
            }
        }
        for (const s of SOURCES) {
            out.push(build302mMixBranch(s, { mixerName: 'm', demuxName: 'd', asrcName: 'a' }));
            out.push(liveMixInputBranch('m', s, { channels: 8 }).description!);
            out.push(liveMixInputBranch('m', s, { channels: 4, pinnedLayout: true }).description!);
            out.push(liveInputBranchFor('m', s.connectionId, s).description!);
        }
        return out;
    }

    it('no tsdemux, no ignore-pcr, no force-live, no clock pacer (sync=true)', () => {
        const all = everyString();
        expect(all.length).toBeGreaterThan(20);
        for (const s of all) {
            expect(s).not.toMatch(/\btsdemux\b/);
            expect(s).not.toContain('ignore-pcr');
            expect(s).not.toContain('force-live');
            expect(s).not.toContain('sync=true');
            expect(s).not.toContain('identity');
        }
    });

    it('every mrtsdemux selects 302M, so a TS without it fails soft (no stream, silent pad)', () => {
        for (const s of everyString()) {
            const demuxes = s.match(/\bmrtsdemux [^!]*/g) ?? [];
            for (const d of demuxes) expect(d).toMatch(/ select=audio\/x-smpte-302m $/);
            expect(demuxes.length).toBe(s.match(/avdec_s302m/g)?.length ?? 0);
        }
    });

    it('every decode resamples once, in its decode mrasrc: no audioresample (house-clock WI-P3-15)', () => {
        for (const s of everyString()) {
            expect(s).not.toContain('audioresample');
            const decodes = s.match(/avdec_s302m ! [^!]+!/g) ?? [];
            for (const d of decodes) {
                expect(d).toMatch(
                    /^avdec_s302m ! mrasrc name=\S+ bypass-below-ppm=0\.5 out-rate=48000 !$/,
                );
            }
            expect(decodes.length).toBe(s.match(/avdec_s302m/g)?.length ?? 0);
        }
    });

    it('no string the package builds is force-live or syncs to the clock (WI-P2-9)', () => {
        const all = everyString();
        const restamp = buildRestamp({ mode: 'fixed', offsetMs: -40 });
        for (const format of ['S16LE', 'S32LE'] as const) {
            for (const channels of [1, 2, 3, 4, 6, 8]) {
                for (const asrc of [false, true]) {
                    all.push(build302mEncodeBranch({ format, channels, asrc }));
                    all.push(build302mEncodeBranch({ format, channels, asrc, restamp }));
                }
            }
        }
        for (const n of [2, 4, 6, 8]) {
            all.push(positionedChannelsClause(n));
            all.push(mixMatrixClause(MAP, 2, n));
        }
        expect(all.length).toBeGreaterThan(80);
        for (const s of all) {
            expect(s).not.toContain('force-live');
            expect(s).not.toContain('sync=true');
            expect(s).not.toMatch(/\bidentity\b/);
        }
    });

    it("names each branch's demux and ASRC and the connection they serve, as the fragment has them", () => {
        for (let n = 1; n <= SOURCES.length; n++) {
            for (const liveInputs of [false, true]) {
                for (const branchAsrc of [true, false]) {
                    const opts = {
                        sources: SOURCES.slice(0, n),
                        liveInputs,
                        branchAsrc,
                        mixerName: 'progmix',
                    };
                    const named = [
                        ...buildAudioMixInput(opts).fragment.matchAll(
                            /(?:mrtsdemux|mrasrc) name=(\S+)/g,
                        ),
                    ];
                    const elements = mixInputDemuxes(opts);
                    expect([...elements.keys()]).toEqual(named.map((m) => m[1]));
                    const each = n === 1 && !liveInputs && !branchAsrc ? 1 : 2;
                    expect([...elements.values()]).toEqual(
                        opts.sources.flatMap((x) => Array(each).fill(x.connectionId)),
                    );
                    // Live names end in the connection's hash: the engine's rule needs no hook.
                    for (const [name, c] of elements) {
                        if (liveInputs) expect(name.endsWith(`_${shortHash(c)}`)).toBe(true);
                    }
                }
            }
        }
        expect(mixInputDemuxes({ sources: [] })).toEqual(new Map());
    });

    it('exports no paced mixer; a new builder must join the test above', () => {
        expect(Object.keys(core).sort()).toEqual([
            'DEFAULT_302M_BIT_DEPTH',
            'DEFAULT_LAYOUT_MASK',
            'POSITIONED_302M_MASK',
            'alignedMixer',
            'build302mEncodeBranch',
            'build302mMixBranch',
            'buildAudioMixInput',
            'buildLiveMixInput',
            'channelRange',
            'default302mChannelMap',
            'liveAsrcName',
            'liveDemuxName',
            'liveInputBranchFor',
            'liveMixInputBranch',
            'mixInputBranchName',
            'mixInputDemuxes',
            'mixMatrixClause',
            'normalize302mChannels',
            'positionedChannelsClause',
            'probe302mSupport',
            's302mFormatFor',
        ]);
    });
});

describe('build302mMixBranch — the watchdog in front of the aggregator', () => {
    it('ends in the mralignwatch (the unlinked src pad a live add ghosts) and links nothing', () => {
        const branch = build302mMixBranch(SRC, {
            mixerName: 'mixin',
            demuxName: 'd1',
            asrcName: 'a1',
        });
        expect(branch).toBe(`${decoded(40001, 'd1', 'a1')} ! ${CAPS2} ! ${watch('mixin', 'c1')}`);
        expect(branch).not.toContain('mixin.');
    });

    it('joins the pace group of the mixer it feeds, holding EOS as absence', () => {
        const { fragment } = buildAudioMixInput({ sources: [SRC, SRC2], mixerName: 'progmix' });
        const watches = fragment.match(/mralignwatch [^!]+/g)!;
        expect(watches).toHaveLength(2);
        for (const w of watches) {
            expect(w).toContain(' aligner=progmix ');
            expect(w).toContain(' hold-on-eos=true');
        }
        // The queue it replaced is gone from the mixer arm.
        expect(fragment).not.toContain('queue leaky=0');
    });

    it('names the watchdog and labels the input by connection, never by position', () => {
        const ab = buildAudioMixInput({ sources: [SRC, SRC2] }).fragment;
        const ba = buildAudioMixInput({ sources: [SRC2, SRC] }).fragment;
        for (const id of ['c1', 'c2']) {
            expect(ab).toContain(watch('mixin', id));
            expect(ba).toContain(watch('mixin', id));
        }
    });

    it('quotes the input label, so any connection id parses', () => {
        const id = 'odd id "x" \\ y';
        const branch = build302mMixBranch(
            { port: 40001, connectionId: id },
            { mixerName: 'mixin', demuxName: 'd', asrcName: 'a' },
        );
        expect(branch).toContain(
            `mralignwatch name=mixin_aw_${shortHash(id)} aligner=mixin input=${quoteGstString(id)} `,
        );
        expect(quoteGstString(id)).toBe('"odd id \\"x\\" \\\\ y"');
    });

    it('renders a seed lateness as seed-lateness in ns, and none without one', () => {
        const seeded = (seedLatenessMs: number | undefined): string =>
            build302mMixBranch(
                { ...SRC, seedLatenessMs },
                { mixerName: 'mixin', demuxName: 'd', asrcName: 'a' },
            );
        expect(seeded(12.5)).toMatch(/ hold-on-eos=true seed-lateness=12500000$/);
        // A mean (WI-P2-13 fills it) renders whole ns: gst-parse refuses a fractional int64.
        expect(seeded(12.3456789)).toMatch(/ seed-lateness=12345679$/);
        expect(seeded(0.0000004)).toMatch(/ seed-lateness=0$/);
        expect(seeded(0)).toMatch(/ seed-lateness=0$/);
        // An early producer seeds nothing: its own arrivals take the pace below 0 (B-263). A seed
        // past 1 h is 1 h.
        expect(seeded(-3)).not.toContain('seed-lateness');
        expect(seeded(5_000_000)).toMatch(/ seed-lateness=3600000000000$/);
        for (const none of [undefined, Number.NaN, Number.POSITIVE_INFINITY]) {
            expect(seeded(none)).not.toContain('seed-lateness');
            expect(seeded(none)).toMatch(/ hold-on-eos=true$/);
        }
    });

    it('common-stall=false only when asked (B-268), before any seed; every other mix keeps the default', () => {
        const opts = { mixerName: 'mixin', demuxName: 'd', asrcName: 'a' };
        expect(build302mMixBranch(SRC, opts)).not.toContain('common-stall');
        expect(build302mMixBranch(SRC, { ...opts, commonStall: true })).not.toContain(
            'common-stall',
        );
        expect(
            build302mMixBranch({ ...SRC, seedLatenessMs: 12.5 }, { ...opts, commonStall: false }),
        ).toMatch(/ hold-on-eos=true common-stall=false seed-lateness=12500000$/);
        // Through the live arm (the N:1 mixer's fan-in) and a live add's branch.
        const live = buildLiveMixInput({ sources: [SRC, SRC2], commonStall: false });
        expect(live.inputs.map((b) => b.description?.endsWith(' common-stall=false'))).toEqual([
            true,
            true,
        ]);
        expect(liveMixInputBranch('mixin', SRC, { commonStall: false }).description).toMatch(
            / hold-on-eos=true common-stall=false$/,
        );
        // Not given: the start-time mixer arms and the live arm as before.
        for (const liveInputs of [false, true]) {
            expect(buildAudioMixInput({ sources: [SRC, SRC2], liveInputs }).fragment).not.toContain(
                'common-stall',
            );
        }
        expect(buildLiveMixInput({ sources: [SRC] }).inputs[0].description).not.toContain(
            'common-stall',
        );
    });

    it('a seed reaches the start-time pipeline in both mixer modes, but not the direct branch', () => {
        const s = { ...SRC, seedLatenessMs: 250 };
        for (const liveInputs of [false, true]) {
            const { fragment } = buildAudioMixInput({ sources: [s, SRC2], liveInputs });
            expect(fragment.match(/seed-lateness=250000000/g)).toHaveLength(1);
        }
        // One source, no watchdog: nothing to seed.
        expect(buildAudioMixInput({ sources: [s] }).fragment).not.toContain('seed-lateness');
    });

    it("a start's live input carries the seed; a branch added to a running mix carries none (B-197)", () => {
        const s = { ...SRC, seedLatenessMs: 400 };
        // .108: a dark source re-linked with its producer's last transient held every input back.
        expect(buildLiveMixInput({ sources: [s] }).inputs[0].description).toMatch(
            / seed-lateness=400000000$/,
        );
        const live = liveInputBranchFor('mixin', s.connectionId, s);
        expect(live.description).not.toContain('seed-lateness');
        expect(live).toEqual(liveMixInputBranch('mixin', { ...s, seedLatenessMs: undefined }));
    });
});

describe('buildAudioMixInput — one source (direct branch, no mixer)', () => {
    it('keeps the decode chain, the branch queue bound and the channel map', () => {
        const { fragment } = buildAudioMixInput({
            sources: [
                {
                    ...SRC,
                    socketPath: '/tmp/mr-bus-40001-abc.sock',
                    channelMap: [
                        { srcChannel: 0, dstChannel: 0 },
                        { srcChannel: 0, dstChannel: 1 },
                    ],
                    sourceChannels: 1,
                },
            ],
            branchQueueMs: 250,
        });
        expect(fragment).toContain('unixfdsrc socket-path=/tmp/mr-bus-40001-abc.sock');
        expect(fragment).toContain(
            'mrtsdemux name=mixin_demux0 select=audio/x-smpte-302m ! avdec_s302m',
        );
        // `sourceChannels: 1` still means a stereo 302M wire (no mono layout
        // exists) — the matrix must be 2 columns wide, after the decode ASRC.
        expect(fragment).toContain(
            `avdec_s302m ! ${asrcOf('mixin_asrc0')} ! audioconvert mix-matrix="<<(float)1.0000, (float)0.0000>, <(float)1.0000, (float)0.0000>>" ! queue`,
        );
        expect(fragment).toContain(
            'queue leaky=0 max-size-time=250000000 max-size-buffers=0 max-size-bytes=0',
        );
        expect(fragment).not.toContain('mralignwatch');
        expect(fragment).not.toContain('audiomixer');
    });

    it('clamps the branch queue to 20–2000 ms', () => {
        const q = (ms: number) =>
            buildAudioMixInput({ sources: [SRC], branchQueueMs: ms }).fragment;
        expect(q(5)).toContain('max-size-time=20000000 ');
        expect(q(9999)).toContain('max-size-time=2000000000 ');
    });

    it('honours a custom mixer name for the terminal element', () => {
        const { fragment, continuationName } = buildAudioMixInput({
            sources: [SRC],
            mixerName: 'inmix2',
        });
        expect(continuationName).toBe('inmix2_out');
        expect(fragment).toContain('capsfilter name=inmix2_out');
        expect(fragment).toContain('mrtsdemux name=inmix2_demux0 ');
    });
});

describe('buildAudioMixInput — mixer arm', () => {
    it('pins the mixer OUTPUT caps on the continuation — left to downstream it goes mono (gate01 VU bug)', () => {
        const { fragment } = buildAudioMixInput({ sources: [SRC, SRC2], channels: 2 });
        expect(fragment).toMatch(
            /^audiomixer name=mixin [^!]+ ! capsfilter name=mixin_out caps="audio\/x-raw,rate=48000,channels=2" /,
        );
    });

    it('anchors the output timeline at the first input (never at running time 0)', () => {
        // Default `zero` + the base_time=0 house clock = the mixer starts at
        // BOOT and races the box's uptime as silence before consuming a sample
        // (ZA-SCC-FRA01, 2026-09-08: 13 min of dead Audio Out after a restart).
        const { fragment } = buildAudioMixInput({ sources: [SRC, SRC2] });
        expect(fragment).toMatch(/^audiomixer name=mixin [^!]*\bstart-time-selection=first\b/);
    });

    it('builds one branch per source, each ending at the mixer', () => {
        const { fragment } = buildAudioMixInput({
            sources: [SRC, SRC2, { ...SRC, port: 40003, connectionId: 'c3' }],
        });
        expect(fragment.match(/ ! mixin\./g)).toHaveLength(3);
        expect(fragment.match(/avdec_s302m/g)).toHaveLength(3);
        expect(fragment.match(/mralignwatch /g)).toHaveLength(3);
        expect(fragment).toContain('mrtsdemux name=mixin_demux2 ');
    });

    it('pins 48 kHz and the requested channel count on every branch and the output', () => {
        const { fragment } = buildAudioMixInput({ sources: [SRC, SRC2], channels: 8 });
        expect(
            fragment.match(/! audio\/x-raw,rate=48000,channels=8 ! mralignwatch /g),
        ).toHaveLength(2);
        expect(fragment).toContain(
            'capsfilter name=mixin_out caps="audio/x-raw,rate=48000,channels=8"',
        );
    });

    it('names the continuation off a custom mixer name', () => {
        const { fragment, continuationName } = buildAudioMixInput({
            sources: [SRC, SRC2],
            mixerName: 'progmix',
        });
        expect(continuationName).toBe('progmix_out');
        expect(fragment).toContain('capsfilter name=progmix_out ');
        expect(fragment).toContain('audiomixer name=progmix ');
    });
});

describe('pinnedLayout — a placed mix keeps one layout (MR-056, B-214)', () => {
    const MAPPED = { ...SRC2, channelMap: [{ srcChannel: 1, dstChannel: 2 }] };

    it("pins GStreamer's default layout for the width on the mix, every branch and the direct arm; mono none", () => {
        for (let channels = 1; channels <= 8; channels++) {
            const caps =
                `audio/x-raw,rate=48000,channels=${channels}` +
                (channels > 1 ? `,channel-mask=(bitmask)${DEFAULT_LAYOUT_MASK[channels]}` : '');
            for (const liveInputs of [false, true]) {
                const { fragment } = buildAudioMixInput({
                    sources: [SRC, SRC2],
                    channels,
                    liveInputs,
                    pinnedLayout: true,
                });
                expect(fragment).toContain(`capsfilter name=mixin_out caps="${caps}"`);
                expect(
                    fragment.match(
                        new RegExp(`! ${caps.replace(/[()]/g, '\\$&')} ! mralignwatch `, 'g'),
                    ),
                ).toHaveLength(2);
            }
            const direct = buildAudioMixInput({ sources: [SRC], channels, pinnedLayout: true });
            expect(direct.fragment).toContain(`capsfilter name=mixin_out caps="${caps}"`);
            const apart = buildLiveMixInput({ sources: [SRC], channels, pinnedLayout: true });
            expect(apart.fragment).toContain(`caps="${caps}"`);
            expect(apart.inputs[0].description).toContain(`! ${caps} ! mralignwatch`);
        }
        expect(DEFAULT_LAYOUT_MASK).toEqual({
            2: '0x3',
            3: '0xb',
            4: '0x33',
            5: '0x37',
            6: '0x3f',
            7: '0x13f',
            8: '0xc3f',
        });
    });

    it('brings every input to it by a matrix: its map, or the default of its wire width (MR-053)', () => {
        const wide = { port: 40003, connectionId: 'c3', sourceChannels: 8 };
        const { fragment } = buildAudioMixInput({
            sources: [SRC, MAPPED, wide],
            channels: 4,
            pinnedLayout: true,
        });
        const quad = 'audio/x-raw,rate=48000,channels=4,channel-mask=(bitmask)0x33';
        expect(fragment).toContain(
            `audioconvert${mixMatrixClause(default302mChannelMap(2, 4), 2, 4)} ! ${quad}`,
        );
        expect(fragment).toContain(
            `audioconvert${mixMatrixClause(MAPPED.channelMap, 2, 4)} ! ${quad}`,
        );
        expect(fragment).toContain(
            `audioconvert${mixMatrixClause(default302mChannelMap(8, 4), 8, 4)} ! ${quad}`,
        );
        expect(fragment).not.toMatch(/audioconvert ! /);
        // A mono mix needs no pin: an unmapped source keeps GStreamer's own (L+R)/2.
        const mono = buildAudioMixInput({ sources: [SRC, SRC2], channels: 1, pinnedLayout: true });
        expect(
            mono.fragment.match(
                /out-rate=48000 ! audioconvert ! audio\/x-raw,rate=48000,channels=1 ! /g,
            ),
        ).toHaveLength(2);
    });

    it('off by default: every other caller keeps its strings', () => {
        for (const channels of [1, 2, 4, 8]) {
            for (const liveInputs of [false, true]) {
                for (const sources of [[SRC], [SRC, MAPPED]]) {
                    const opts = { sources, channels, liveInputs };
                    expect(buildAudioMixInput({ ...opts, pinnedLayout: false })).toEqual(
                        buildAudioMixInput(opts),
                    );
                    expect(buildAudioMixInput(opts).fragment).not.toContain('channel-mask');
                }
            }
        }
        expect(liveInputBranchFor('m', 'c2', MAPPED, { channels: 4 })).toEqual(
            liveInputBranchFor('m', 'c2', MAPPED, { channels: 4, pinnedLayout: false }),
        );
    });
});

describe('buildAudioMixInput — live-input mode (#787)', () => {
    it('always builds the mixer arm, each source a named bin on an explicit pad', () => {
        const one = buildAudioMixInput({ sources: [SRC], liveInputs: true });
        expect(one.fragment).toMatch(/^audiomixer name=mixin latency=0 /);
        expect(one.continuationName).toBe('mixin_out');
        expect(one.fragment).toContain(`( name=${mixInputBranchName('mixin', 'c1')} unixfdsrc`);
        expect(one.fragment).toContain(') ! mixin.sink_0');

        const two = buildAudioMixInput({ sources: [SRC, SRC2], liveInputs: true });
        expect(two.fragment).toContain(') ! mixin.sink_0');
        expect(two.fragment).toContain(') ! mixin.sink_1');
        expect(two.fragment.match(/\( name=mixin_in_[0-9a-f]{6} /g)).toHaveLength(2);
    });

    it('keys demuxer names by connection, never by position', () => {
        const { fragment } = buildAudioMixInput({ sources: [SRC, SRC2], liveInputs: true });
        expect(fragment).not.toContain('mixin_demux0');
        expect(fragment).toContain(`mrtsdemux name=${liveDemuxName('mixin', 'c1')} `);
        expect(fragment).toContain(`mrtsdemux name=${liveDemuxName('mixin', 'c2')} `);
    });

    it('renders every start-time branch through liveMixInputBranch, byte for byte', () => {
        const source = { ...SRC, channelMap: [{ srcChannel: 0, dstChannel: 0, gain: 0.5 }] };
        const { fragment } = buildAudioMixInput({
            sources: [source],
            liveInputs: true,
            channels: 2,
        });
        const b = liveMixInputBranch('mixin', source, { channels: 2 });
        expect(b.element).toBe('mixin');
        expect(b.name).toBe(mixInputBranchName('mixin', 'c1'));
        expect(fragment).toContain(`( name=${b.name} ${b.description} ) ! mixin.sink_0`);
        expect(b.description).toContain('mix-matrix=');
        expect(b.description).toMatch(/ ! mralignwatch [^!]+$/);
    });

    it('a removed edge is named without a description (the live remove)', () => {
        expect(liveInputBranchFor('mixin', 'c1', undefined)).toEqual({
            element: 'mixin',
            name: mixInputBranchName('mixin', 'c1'),
        });
        expect(liveInputBranchFor('mixin', 'c1', SRC)).toEqual(liveMixInputBranch('mixin', SRC));
    });

    it('off by default: the classic strings have no bins', () => {
        const { fragment } = buildAudioMixInput({ sources: [SRC, SRC2] });
        expect(fragment).not.toContain('( name=');
        expect(fragment).toContain(' ! mixin. ');
        expect(fragment).toContain('mrtsdemux name=mixin_demux0 ');
    });
});

describe('buildAudioMixInput — shared branch contract', () => {
    it('ingests each source over unixfd, defaulting to the channel socket', () => {
        const { fragment } = buildAudioMixInput({ sources: [SRC, SRC2] });
        expect(fragment).toContain('unixfdsrc socket-path=/tmp/mr-bus-40001.sock');
        expect(fragment).toContain('unixfdsrc socket-path=/tmp/mr-bus-40002.sock');
    });

    it('uses the per-connection unixfd edge socket when supplied', () => {
        const { fragment } = buildAudioMixInput({
            sources: [{ ...SRC, socketPath: '/tmp/mr-bus-40001-abc.sock' }, SRC2],
        });
        expect(fragment).toContain('unixfdsrc socket-path=/tmp/mr-bus-40001-abc.sock');
    });

    it('is PTS-preserving: no pulsesrc, no do-timestamp, no tsparse re-stamping', () => {
        for (const sources of [[SRC], [SRC, SRC2]]) {
            const { fragment } = buildAudioMixInput({ sources });
            expect(fragment).not.toContain('pulsesrc');
            expect(fragment).not.toContain('do-timestamp');
            expect(fragment).not.toContain('set-timestamps');
        }
    });

    // The clause itself is covered in `channelMapMatrix.test.ts`; this pins
    // that the fan-in applies it per branch — and sizes it from the 302M wire
    // width: a producer configured mono still EMITS stereo 302M (the format has
    // no mono layout), so `sourceChannels: 1` must yield a 2-column matrix or
    // audioconvert rejects the dimensions at runtime.
    it('renders a source channelMap on that branch only', () => {
        const { fragment } = buildAudioMixInput({
            sources: [
                {
                    ...SRC,
                    channelMap: [
                        { srcChannel: 0, dstChannel: 0 },
                        { srcChannel: 0, dstChannel: 1 },
                    ],
                    sourceChannels: 1,
                },
                { port: 40002, connectionId: 'c2' },
            ],
        });
        expect(fragment).toContain(
            `${asrcOf('mixin_asrc0')} ! audioconvert mix-matrix="<<(float)1.0000, (float)0.0000>, <(float)1.0000, (float)0.0000>>" ! ${CAPS2}`,
        );
        // The unmapped branch keeps a bare audioconvert.
        expect(fragment.match(/out-rate=48000 ! audioconvert ! /g)).toHaveLength(1);
    });
});

describe('build302mEncodeBranch', () => {
    it('encodes S32LE (24-bit 302M) at 48 kHz stereo into an SRT-aligned TS', () => {
        const s = build302mEncodeBranch();
        expect(s).toContain('audio/x-raw,format=S32LE,rate=48000,channels=2');
        // strict=experimental: ffmpeg gates its (standard-output) s302m encoder.
        expect(s).toContain('avenc_s302m strict=experimental ! mpegtsmux latency=0 alignment=7');
    });

    it('supports 16-bit via S16LE', () => {
        expect(build302mEncodeBranch({ format: 'S16LE' })).toContain('format=S16LE');
    });

    it('is PTS-preserving (no capture/re-stamp elements)', () => {
        const s = build302mEncodeBranch();
        expect(s).not.toContain('pulsesrc');
        expect(s).not.toContain('do-timestamp');
        expect(s).not.toContain('set-timestamps');
    });

    it('emits wider 302M on request, snapped onto the 2/4/6/8 set the encoder accepts', () => {
        expect(build302mEncodeBranch({ channels: 8 })).toContain('rate=48000,channels=8 !');
        expect(build302mEncodeBranch({ channels: 4 })).toContain('rate=48000,channels=4 !');
        // 302M has no odd or >8 layouts — never hand avenc_s302m a count it rejects.
        expect(build302mEncodeBranch({ channels: 3 })).toContain('channels=4 !');
        expect(build302mEncodeBranch({ channels: 32 })).toContain('channels=8 !');
    });

    it("pins the mixers' branch byte for byte: no ASRC, no restamp until Phase 2", () => {
        const tail = ' ! avenc_s302m strict=experimental ! mpegtsmux latency=0 alignment=7';
        expect(build302mEncodeBranch()).toBe(
            'audioconvert ! audioresample ! audio/x-raw,format=S32LE,rate=48000,channels=2' + tail,
        );
        expect(build302mEncodeBranch({ format: 'S16LE', channels: 8, asrc: false })).toBe(
            'audioconvert ! audioresample ! audio/x-raw,format=S16LE,rate=48000,channels=8' + tail,
        );
    });

    it("countStamps stamps each AU by sample count with a 2 ms re-sync tolerance (#876's follow-up)", () => {
        expect(build302mEncodeBranch({ format: 'S16LE', countStamps: true })).toBe(
            'audioconvert ! audioresample ! audio/x-raw,format=S16LE,rate=48000,channels=2' +
                ' ! avenc_s302m strict=experimental perfect-timestamp=true tolerance=2000000' +
                ' ! mpegtsmux latency=0 alignment=7',
        );
        // Off by default: every other caller's string is unchanged.
        expect(build302mEncodeBranch()).not.toContain('perfect-timestamp');
        expect(build302mEncodeBranch({ asrc: true, countStamps: false })).not.toContain(
            'perfect-timestamp',
        );
    });

    it('a PCM capture resamples once, in mrasrc, and ends in its restamp (WI-P1-11)', () => {
        const restamp = 'mrtsrestamp name=restamp clock-mode=fixed offset-ns=-40000000';
        expect(build302mEncodeBranch({ format: 'S16LE', channels: 4, asrc: true, restamp })).toBe(
            'audioconvert ! mrasrc name=asrc ! audio/x-raw,format=S16LE,rate=48000,channels=4' +
                ' ! avenc_s302m strict=experimental ! mpegtsmux latency=0 alignment=7 ! ' +
                restamp,
        );
        // The ASRC converts the nominal rate too, so nothing resamples twice (§13.1).
        expect(build302mEncodeBranch({ asrc: true })).not.toContain('audioresample');
        // A pipewiresrc capture names its cycle input; the network ingest (AES67) does not (B-180).
        expect(build302mEncodeBranch({ asrc: true, cycleInput: true })).toContain(
            'audioconvert ! mrasrc name=asrc cycle-input=true ! audio/x-raw,format=S32LE',
        );
        expect(build302mEncodeBranch({ asrc: true })).not.toContain('cycle-input');
        expect(build302mEncodeBranch({ cycleInput: true })).toContain('! audioresample !');
        // The restamp follows the mux whichever resampler runs.
        expect(build302mEncodeBranch({ restamp })).toMatch(
            /audioresample .* alignment=7 ! mrtsrestamp /,
        );
    });
});

describe('normalize302mChannels', () => {
    it('snaps onto {2,4,6,8}: up to the next even count, clamped', () => {
        expect(normalize302mChannels(undefined)).toBe(2);
        expect(normalize302mChannels(1)).toBe(2);
        expect(normalize302mChannels(2)).toBe(2);
        expect(normalize302mChannels(3)).toBe(4);
        expect(normalize302mChannels(5)).toBe(6);
        expect(normalize302mChannels(7)).toBe(8);
        expect(normalize302mChannels(8)).toBe(8);
        expect(normalize302mChannels(48)).toBe(8);
        expect(normalize302mChannels(Number.NaN)).toBe(2);
    });

    it("sizes the per-branch mix matrix from the producer's real 302M width", () => {
        // An 8-channel 302M source with a map picking channels 7+8 (0-based 6,7)
        // → 2×8 matrix with those two cells lit. With the old stereo assumption
        // the same map would have been silently dropped (src index ≥ 2).
        const { fragment } = buildAudioMixInput({
            sources: [
                {
                    ...SRC,
                    sourceChannels: 8,
                    channelMap: [
                        { srcChannel: 6, dstChannel: 0 },
                        { srcChannel: 7, dstChannel: 1 },
                    ],
                },
            ],
        });
        const z = '(float)0.0000';
        const row0 = [z, z, z, z, z, z, '(float)1.0000', z].join(', ');
        const row1 = [z, z, z, z, z, z, z, '(float)1.0000'].join(', ');
        expect(fragment).toContain(`mix-matrix="<<${row0}>, <${row1}>>"`);
    });
});
