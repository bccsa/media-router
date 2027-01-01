import { describe, it, expect, vi } from 'vitest';
import { LatePlayLoop, playsLate } from './latePlay.js';
import type { ModuleInstance } from '../modules/ModuleInstance.js';
import type { ModuleBusSource } from './MediaRouter.js';
import type { StreamType } from '@media-router/shared-types';

// #919: where an interpretation feed that comes late plays late, and the engine telling the mixers.
const A302 = 'audio/302m';
const TS = 'muxed/mpegts';
const e = (sourceModuleId: string, sinkModuleId: string, streamType: StreamType = TS) => ({
    sourceModuleId,
    sinkModuleId,
    streamType,
});
const plain = {};
const mixer = { latePlayWatch: (_p: string, c: string) => `aw_${c}` };
const ingest = (voiceAlone: boolean) => ({ audioOnlyRestamp: () => voiceAlone });

describe('playsLate', () => {
    /** A gate as built: a hall feed with its picture and two station feeds, decoded, mixed per
     *  language, ducked under the hall, muxed. */
    const gate = {
        edges: [
            e('hall', 'split'),
            e('split', 'dec-hall'),
            e('st1', 'dec1'),
            e('st2', 'dec2'),
            e('dec1', 'mix', A302),
            e('dec2', 'mix', A302),
            e('dec-hall', 'mix', A302),
            e('mix', 'duck', A302),
            e('dec-hall', 'duck', A302),
            e('duck', 'mix2', A302),
            e('dec-hall', 'mix2', A302),
            e('mix2', 'mux', A302),
            e('hall', 'mux'),
        ],
        plugins: {
            hall: ingest(false),
            st1: ingest(true),
            st2: ingest(true),
            split: plain,
            'dec-hall': plain,
            dec1: plain,
            dec2: plain,
            mix: mixer,
            duck: plain,
            mix2: mixer,
            mux: plain,
        } as Record<string, object>,
    };
    const lateIn = (g: typeof gate): string[] =>
        g.edges
            .filter((x) => playsLate(x, g.edges, (id) => g.plugins[id]))
            .map((x) => `${x.sourceModuleId}>${x.sinkModuleId}`);

    it("the gate's graph: the station feeds into their first mixer, and nothing else", () => {
        expect(lateIn(gate)).toEqual(['dec1>mix', 'dec2>mix']);
    });

    const one = (edges: typeof gate.edges, plugins: Record<string, object>) =>
        playsLate(edges[0], edges, (id) => plugins[id]);
    it.each<[string, boolean, typeof gate.edges, Record<string, object>]>([
        ['an ingest straight into the mixer', true, [e('in', 'm')], { in: ingest(true), m: mixer }],
        [
            'a feed with video, or a Trust one',
            false,
            [e('in', 'm')],
            { in: ingest(false), m: mixer },
        ],
        ['a capture: no network ingest', false, [e('cap', 'm')], { cap: plain, m: mixer }],
        [
            'no mixer: a player, a muxer, a ducker',
            false,
            [e('in', 'x')],
            { in: ingest(true), x: plain },
        ],
        [
            'past a mixer: late once, at the first',
            false,
            [e('m1', 'm2'), e('in', 'm1')],
            { in: ingest(true), m1: mixer, m2: mixer },
        ],
        [
            'two sources on the way',
            false,
            [e('duck', 'm'), e('in', 'duck'), e('in2', 'duck')],
            { in: ingest(true), in2: ingest(true), duck: plain, m: mixer },
        ],
        [
            'two edges from one source on the way',
            true,
            [e('dec', 'm'), e('in', 'dec'), e('in', 'dec')],
            { in: ingest(true), dec: plain, m: mixer },
        ],
        [
            'through PipeWire: the capture re-times it',
            false,
            [e('enc', 'm'), e('in', 'enc', 'audio/pcm')],
            { in: ingest(true), enc: plain, m: mixer },
        ],
        [
            'a loop',
            false,
            [e('a', 'm'), e('b', 'a'), e('a', 'b')],
            { a: plain, b: plain, m: mixer },
        ],
        ['a module that is gone', false, [e('gone', 'm')], { m: mixer }],
    ])('%s: %s', (_what, want, edges, plugins) => {
        expect(one(edges, plugins)).toBe(want);
    });
});

describe('LatePlayLoop', () => {
    function rig() {
        const setProperty = vi.fn(async (_el: string, _p: string, _on: unknown) => undefined);
        const child = { setProperty, graph: 1 };
        const sources: Array<Partial<ModuleBusSource>> = [
            { connectionId: 'c1', sinkPortId: 'audio-in', playsLate: true },
            { connectionId: 'c2', sinkPortId: 'audio-in' },
        ];
        const mod = { running: true, getPlugin: () => mixer, getChildProcess: () => child };
        const loop = new LatePlayLoop(() => sources as ModuleBusSource[]);
        const tick = (n = 1): unknown[][] => {
            setProperty.mockClear();
            for (let i = 0; i < n; i++) loop.tick([['mix', mod as unknown as ModuleInstance]]);
            return setProperty.mock.calls;
        };
        return { child, sources, mod, tick, setProperty };
    }

    it('gives every input its answer once, a JSON boolean, and a change at the next refresh', () => {
        const { sources, tick } = rig();
        expect(tick()).toEqual([
            ['aw_c1', 'plays-late', true],
            ['aw_c2', 'plays-late', false],
        ]);
        expect(tick(5)).toEqual([]);
        sources[1].playsLate = true;
        expect(tick()).toEqual([['aw_c2', 'plays-late', true]]);
    });

    it('takes it back at the next refresh too', () => {
        const { sources, tick } = rig();
        tick();
        sources[0].playsLate = undefined;
        expect(tick()).toEqual([['aw_c1', 'plays-late', false]]);
        expect(tick(5)).toEqual([]);
    });

    it('gives all again after a PLAYING or a live add: a replay or the launch text may differ', () => {
        const { child, tick } = rig();
        tick();
        child.graph = 2;
        expect(tick()).toHaveLength(2);
        expect(tick()).toEqual([]);
    });

    it('a refused one waits for the graph that has its element', async () => {
        const { child, tick, setProperty } = rig();
        setProperty.mockRejectedValue(new Error('no element named aw_c1'));
        expect(tick()).toHaveLength(2);
        await new Promise((r) => setImmediate(r));
        expect(tick(20)).toEqual([]);
        child.graph = 2; // the branch joined
        expect(tick()).toHaveLength(2);
    });

    it('leaves a stopped module, one with no runner and one that is no mixer alone', () => {
        const { mod, tick } = rig();
        mod.running = false;
        expect(tick()).toEqual([]);
        mod.running = true;
        mod.getChildProcess = () => null as never;
        expect(tick()).toEqual([]);
        mod.getPlugin = () => plain as typeof mixer;
        expect(tick()).toEqual([]);
    });
});
