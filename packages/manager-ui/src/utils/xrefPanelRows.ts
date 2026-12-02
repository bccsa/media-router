import type { RefGroup, RefNode } from './crossRefTypes';
import { portLabelKey } from './xrefMenuItems';

/** An output or input tag of a cross-reference, as its panel lists it. */
export interface XrefEnd {
    /** Its tag's ref key (the jump target). */
    key: string;
    /** '<module>/<port>'. */
    label: string;
    pageName: string;
    /** None of its wires is left. */
    unlinked: boolean;
}

/** A wire of a cross-reference, as its panel lists it (to read). */
export interface XrefWire {
    connectionId: string;
    /** '<module>/<port>' of each end. */
    from: string;
    to: string;
    label?: string;
}

export interface XrefNames {
    pageNames: Record<string, string>;
    moduleNames: Record<string, string>;
    /** `portLabelKey(moduleId, portId)` → port label; the port id when missing. */
    portLabels?: Record<string, string>;
}

/**
 * What the side panel lists for tag `tag` (ADR-0030): its cross-reference's
 * outputs and inputs (in link order, then its unlinked tags) and its wires,
 * each once, plus the tag's own read-only wires; a read-only tag, in none,
 * lists its own. `refs` gives a tag's place.
 */
export function xrefRows(
    tag: RefNode,
    group: RefGroup | undefined,
    refs: Record<string, RefNode>,
    names: XrefNames,
): { outputs: XrefEnd[]; inputs: XrefEnd[]; wires: XrefWire[] } {
    const links = group ? [...group.links, ...tag.links.filter((l) => l.readOnly)] : tag.links;
    const at = (moduleId: string, portId: string) =>
        `${names.moduleNames[moduleId] ?? moduleId}/${names.portLabels?.[portLabelKey(moduleId, portId)] ?? portId}`;
    const ends: Record<'out' | 'in', Map<string, XrefEnd>> = { out: new Map(), in: new Map() };
    const add = (
        kind: 'out' | 'in',
        key: string,
        moduleId: string,
        portId: string,
        page: string,
    ) => {
        if (ends[kind].has(key)) return;
        const pageName = names.pageNames[page] ?? '';
        ends[kind].set(key, {
            key,
            label: at(moduleId, portId),
            pageName,
            unlinked: !!refs[key]?.unlinked,
        });
    };
    for (const l of links) {
        add('out', l.outKey, l.sourceModuleId, l.sourcePortId, l.sourcePage);
        add('in', l.inKey, l.sinkModuleId, l.sinkPortId, l.sinkPage);
    }
    for (const key of group?.keys ?? []) {
        const r = refs[key];
        if (r) add(r.kind, key, r.moduleId, r.portId, r.page);
    }
    return {
        outputs: [...ends.out.values()],
        inputs: [...ends.in.values()],
        wires: links.map((l) => ({
            connectionId: l.connectionId,
            from: at(l.sourceModuleId, l.sourcePortId),
            to: at(l.sinkModuleId, l.sinkPortId),
            label: l.label,
        })),
    };
}
