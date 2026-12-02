import {
    EDITOR_PATH,
    classifyConnections,
    foldedBack,
    isPlainObject,
    isRefKey,
    isWholeLayout,
    parseRefKey,
    parseStoredEditorLayout,
    xrefId,
    xrefNumber,
    type ConnectionEnds,
    type EditorLayout,
    type PatchOp,
    type TagLink,
} from '@media-router/shared-types';

// The manager keeps the routing editor's cross-references (ADR-0030) in step
// with the connections, after every batch and whoever wrote it: a cross-page
// (or tagged) link's two tags belong to one cross-reference. A cross-reference
// is an object: its number and name stay while wires come and go, its tags
// stay (unlinked) when their wires go, and it is deleted by hand or with its
// last tag. Pure: returns profile-relative ops for the caller to apply.

/** A port's stream type: '' when it has none, undefined when there is no such port. */
export type PortTypeOf = (moduleId: string, portId: string) => string | undefined;

/**
 * Port types as the editor sees them: a static-port plugin's manifest is
 * authoritative, a dynamic-port one keeps what the engine pushed (the
 * manager's manifest overlay, PluginRegistry).
 */
export function portTypeResolver(
    modules: Record<string, unknown>,
    manifestPorts: (pluginId: string) => readonly unknown[] | undefined,
): PortTypeOf {
    return (moduleId, portId) => {
        const mod = modules[moduleId];
        if (!isPlainObject(mod)) return undefined;
        const declared = typeof mod.pluginId === 'string' ? manifestPorts(mod.pluginId) : undefined;
        const ports: unknown[] =
            declared && declared.length > 0
                ? [...declared]
                : Array.isArray(mod.ports)
                  ? mod.ports
                  : [];
        const port = ports.find((p) => isPlainObject(p) && p.id === portId) as
            | { streamType?: unknown }
            | undefined;
        if (!port) return undefined;
        return typeof port.streamType === 'string' ? port.streamType : '';
    };
}

/** Ops that can change what is drawn as a tag: connections, the layout, a module or its ports. */
const TAG_PATH = /^\/(?:connections|editor)(?:\/|$)|^\/modules\/[^/]+(?:\/ports)?$/;

/** True when a batch can have changed which links are tag links. */
export function touchesTags(ops: readonly PatchOp[]): boolean {
    return ops.some((op) => TAG_PATH.test(op.path));
}

const isConnection = (c: unknown): c is ConnectionEnds =>
    isPlainObject(c) &&
    ['id', 'sourceModuleId', 'sourcePortId', 'sinkModuleId', 'sinkPortId'].every(
        (k) => typeof c[k] === 'string',
    );

/**
 * The ops that bring a stored profile's cross-references in step with its
 * connections; none when they already are. A stored layout that is not whole
 * (an older one, a broken entry) is rewritten in one `replace /editor`.
 */
export function reconcileEditor(config: Record<string, unknown>, portType: PortTypeOf): PatchOp[] {
    const raw = config.editor;
    if (raw === undefined) return [];
    const { layout, dropped } = parseStoredEditorLayout(raw);
    const modules = isPlainObject(config.modules) ? config.modules : {};
    const hasModule = (id: string) => Object.hasOwn(modules, id);
    const connections = Array.isArray(config.connections)
        ? config.connections.filter(isConnection)
        : [];
    const { direct, links } = classifyConnections(connections, layout, hasModule, portType);
    const hasPort = (moduleId: string, portId: string) => portType(moduleId, portId) !== undefined;
    const ops = reconcileLayout(layout, links, direct, hasPort);
    if (ops.length === 0) return [];
    return isWholeLayout(raw, dropped)
        ? ops
        : [{ op: 'replace', path: EDITOR_PATH, value: layout }];
}

/** Applies its changes to `layout` and records each as an op. */
class LayoutWriter {
    readonly ops: PatchOp[] = [];
    constructor(readonly layout: EditorLayout) {}

    memberOf(key: string): string | undefined {
        return Object.hasOwn(this.layout.refs, key) ? this.layout.refs[key].x : undefined;
    }

    join(key: string, x: string): void {
        const record = Object.hasOwn(this.layout.refs, key) ? this.layout.refs[key] : undefined;
        if (record?.x === x) return;
        if (record) {
            record.x = x;
            this.ops.push({ op: 'add', path: `${EDITOR_PATH}/refs/${key}/x`, value: x });
        } else {
            this.layout.refs[key] = { x };
            this.ops.push({ op: 'add', path: `${EDITOR_PATH}/refs/${key}`, value: { x } });
        }
    }

    dropRecord(key: string): void {
        delete this.layout.refs[key];
        this.ops.push({ op: 'remove', path: `${EDITOR_PATH}/refs/${key}` });
    }

    create(): string {
        const id = xrefId(this.layout.nextRef);
        this.layout.xrefs[id] = {};
        this.layout.nextRef += 1;
        this.ops.push(
            { op: 'add', path: `${EDITOR_PATH}/xrefs/${id}`, value: {} },
            { op: 'replace', path: `${EDITOR_PATH}/nextRef`, value: this.layout.nextRef },
        );
        return id;
    }

    /** `from`'s tags join `into`, which keeps its name, else takes `from`'s; `from` goes. */
    merge(from: string, into: string): void {
        const name = this.layout.xrefs[from]?.name;
        if (name && !this.layout.xrefs[into].name) {
            this.layout.xrefs[into].name = name;
            this.ops.push({ op: 'add', path: `${EDITOR_PATH}/xrefs/${into}/name`, value: name });
        }
        for (const key of Object.keys(this.layout.refs)) {
            if (this.memberOf(key) === from) this.join(key, into);
        }
        this.removeXref(from);
    }

    removeXref(id: string): void {
        delete this.layout.xrefs[id];
        this.ops.push({ op: 'remove', path: `${EDITOR_PATH}/xrefs/${id}` });
    }
}

/** Sets of tag keys joined by live links, each with its links, in connection order. */
function components(live: readonly TagLink[]): Array<{ keys: string[]; links: TagLink[] }> {
    const parent = new Map<string, string>();
    const root = (key: string): string => {
        let r = key;
        while (parent.has(r) && parent.get(r) !== r) r = parent.get(r)!;
        for (let k = key; k !== r; ) {
            const next = parent.get(k)!;
            parent.set(k, r);
            k = next;
        }
        return r;
    };
    for (const l of live) {
        for (const key of [l.outKey, l.inKey]) if (!parent.has(key)) parent.set(key, key);
        const a = root(l.outKey);
        const b = root(l.inKey);
        if (a !== b) parent.set(a, b);
    }
    const parts = new Map<string, { keys: Set<string>; links: TagLink[] }>();
    for (const l of live) {
        const r = root(l.outKey);
        const part = parts.get(r) ?? { keys: new Set<string>(), links: [] };
        part.keys.add(l.outKey).add(l.inKey);
        part.links.push(l);
        parts.set(r, part);
    }
    return [...parts.values()].map((p) => ({ keys: [...p.keys], links: p.links }));
}

const byAge = (a: string, b: string) => xrefNumber(a) - xrefNumber(b);

/** Mutates `layout`; returns the ops that did it. Running it again on the result gives none. */
export function reconcileLayout(
    layout: EditorLayout,
    links: readonly TagLink[],
    direct: readonly ConnectionEnds[],
    hasPort: (moduleId: string, portId: string) => boolean,
): PatchOp[] {
    const w = new LayoutWriter(layout);
    // A tag key no patch path can carry (a port id with '/' or '~') is read-only too: else it never settles.
    const live = links.filter((l) => !l.readOnly && isRefKey(l.outKey) && isRefKey(l.inKey));
    const before = new Map(Object.entries(layout.refs).map(([key, r]) => [key, r.x]));

    // Every set of tags joined by live links is in one cross-reference.
    for (const part of components(live)) {
        const held = [
            ...new Set(part.keys.map((k) => w.memberOf(k)).filter((x) => x !== undefined)),
        ];
        // Live in it: one of its links already has both ends in it.
        const liveIn = held
            .filter((x) =>
                part.links.some((l) => w.memberOf(l.outKey) === x && w.memberOf(l.inKey) === x),
            )
            .sort(byAge);
        let target: string;
        if (liveIn.length > 0) {
            // Fed live from several: they merge into the oldest. An unlinked tag re-patched moves to it.
            target = liveIn[0];
            for (const other of liveIn.slice(1)) w.merge(other, target);
        } else if (held.length > 0) {
            // A repair: the new link joins the unlinked tag's cross-reference (the oldest of several).
            target = held.sort(byAge)[0];
        } else target = w.create();
        for (const key of part.keys) w.join(key, target);
    }

    // A tag with no live link leaves when its wire folded back onto one page
    // (its ends shared a cross-reference before this run or after it), or when
    // its port is gone. One whose links turned read-only keeps its place in
    // it: the UI draws it grey, and it is back if the type is.
    const linked = new Set(live.flatMap((l) => [l.outKey, l.inKey]));
    const shared = (a: string, b: string, of: (key: string) => string | undefined) =>
        of(a) !== undefined && of(a) === of(b);
    const leaving = foldedBack(
        direct,
        linked,
        (a, b) => shared(a, b, (k) => before.get(k)) || shared(a, b, (k) => w.memberOf(k)),
    );
    for (const key of Object.keys(layout.refs)) {
        const at = parseRefKey(key);
        if (!at || !hasPort(at.moduleId, at.portId)) leaving.add(key);
    }
    for (const key of leaving) {
        if (!linked.has(key) && w.memberOf(key) !== undefined) w.dropRecord(key);
    }

    // A cross-reference goes with its last tag.
    const used = new Set(Object.values(layout.refs).map((r) => r.x));
    for (const id of Object.keys(layout.xrefs)) if (!used.has(id)) w.removeXref(id);

    // A record in no cross-reference only keeps a drawn read-only tag's place.
    const drawn = new Set(links.flatMap((l) => [l.outKey, l.inKey]));
    for (const [key, record] of Object.entries(layout.refs)) {
        if (record.x === undefined && (record.pos === undefined || !drawn.has(key)))
            w.dropRecord(key);
    }
    return w.ops;
}
