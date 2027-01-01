// Which inputs of the programme mixers play late by themselves (#919). An interpretation feed on the
// house clock (Restamp) that comes late is heard late: its first mixer gives the others their sound
// on time. One that carries the picture too, a Trust one and everything past the first mixer keep
// together as ever: there the others wait.
import { createLogger } from '@media-router/shared-types';
import type { ModuleInstance } from '../modules/ModuleInstance.js';
import type { PluginModule } from '../plugins/PluginModule.js';
import { BUS_STREAM_TYPES, type Connection, type ModuleBusSource } from './MediaRouter.js';

const log = createLogger('latePlay');

type Edge = Pick<Connection, 'sourceModuleId' | 'sinkModuleId' | 'streamType'>;
type Hooks = Pick<PluginModule, 'audioOnlyRestamp' | 'latePlayWatch'>;

/** `edge` leads into a programme mixer and back, one module after the other with no other input and
 *  no mixer between, to a network ingest in Restamp mode without video. */
export function playsLate(
    edge: Edge,
    edges: readonly Edge[],
    pluginOf: (id: string) => Hooks | undefined,
): boolean {
    if (!pluginOf(edge.sinkModuleId)?.latePlayWatch) return false;
    const seen = new Set<string>();
    for (let id = edge.sourceModuleId; !seen.has(id); ) {
        seen.add(id);
        const plugin = pluginOf(id);
        if (!plugin || plugin.latePlayWatch) return false;
        const into = edges.filter((e) => e.sinkModuleId === id);
        if (!into.length) return plugin.audioOnlyRestamp?.() ?? false;
        if (into.some((e) => !BUS_STREAM_TYPES.has(e.streamType))) return false; // a capture's clock
        const from = new Set(into.map((e) => e.sourceModuleId));
        if (from.size > 1) return false;
        [id] = from;
    }
    return false;
}

/** Keeps the running mixers' `plays-late` as the routing and the ingests say now: the launch text
 *  had it as it was then, often before the ingest had seen its feed. */
export class LatePlayLoop {
    /** Input (module, connection) → the graph and the answer its element was last given. A refused
     *  one is not tried again: the live add that brings its element makes another graph. */
    private given = new Map<string, string>();

    constructor(private readonly sourcesOf: (id: string) => ModuleBusSource[]) {}

    tick(modules: Iterable<[string, ModuleInstance]>): void {
        const given = new Map<string, string>();
        for (const [id, mod] of modules) {
            const plugin = mod.getPlugin();
            const child = mod.getChildProcess();
            if (!mod.running || !plugin.latePlayWatch || !child) continue;
            for (const s of this.sourcesOf(id)) {
                const element = plugin.latePlayWatch(s.sinkPortId, s.connectionId);
                if (!element) continue;
                const on = s.playsLate ?? false;
                const key = `${id} ${s.connectionId}`;
                given.set(key, `${child.graph} ${on}`);
                if (this.given.get(key) === given.get(key)) continue;
                child
                    .setProperty(element, 'plays-late', on)
                    .catch((err: unknown) =>
                        log.debug({ err, id, element, on }, 'plays-late not set'),
                    );
            }
        }
        this.given = given;
    }
}
