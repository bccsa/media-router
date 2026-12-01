import type { RefGroup, RefLink, RefNode } from './crossRefTypes';
import { isAudio, portLabelKey } from './xrefMenuItems';

/** An output or input tag of a cross-reference, as its panel lists it. */
export interface XrefEnd {
    /** Its tag's ref key (the jump target). */
    key: string;
    /** '<module>/<port>'. */
    label: string;
    pageName: string;
}

/** A wire of a cross-reference, as its panel lists it. */
export interface XrefWire {
    connectionId: string;
    /** '<module>/<port>' of each end. */
    from: string;
    to: string;
    label?: string;
    /** Has a channel map (audio feed). */
    audio: boolean;
    /** Not a read-only (PipeWire or unknown type) wire. */
    canDelete: boolean;
}

export interface XrefNames {
    pageNames: Record<string, string>;
    moduleNames: Record<string, string>;
    /** `portLabelKey(moduleId, portId)` → port label; the port id when missing. */
    portLabels?: Record<string, string>;
}

/**
 * What the side panel lists for tag `tag` (ADR-0030): its cross-reference's
 * outputs, inputs and wires, each once in link order; a read-only tag, in
 * none, lists its own. `refs` gives a wire its feed's type.
 */
export function xrefRows(
    tag: RefNode,
    group: RefGroup | undefined,
    refs: Record<string, RefNode>,
    names: XrefNames,
): { outputs: XrefEnd[]; inputs: XrefEnd[]; wires: XrefWire[] } {
    const links = group?.links ?? tag.links;
    const at = (moduleId: string, portId: string) =>
        `${names.moduleNames[moduleId] ?? moduleId}/${names.portLabels?.[portLabelKey(moduleId, portId)] ?? portId}`;
    const ends = (pick: (l: RefLink) => [string, string, string, string]): XrefEnd[] => {
        const seen = new Map<string, XrefEnd>();
        for (const l of links) {
            const [key, moduleId, portId, page] = pick(l);
            if (!seen.has(key))
                seen.set(key, {
                    key,
                    label: at(moduleId, portId),
                    pageName: names.pageNames[page] ?? '',
                });
        }
        return [...seen.values()];
    };
    return {
        outputs: ends((l) => [l.outKey, l.sourceModuleId, l.sourcePortId, l.sourcePage]),
        inputs: ends((l) => [l.inKey, l.sinkModuleId, l.sinkPortId, l.sinkPage]),
        wires: links.map((l) => ({
            connectionId: l.connectionId,
            from: at(l.sourceModuleId, l.sourcePortId),
            to: at(l.sinkModuleId, l.sinkPortId),
            label: l.label,
            audio: isAudio(refs[l.outKey]?.streamType ?? tag.streamType),
            canDelete: !l.readOnly,
        })),
    };
}
