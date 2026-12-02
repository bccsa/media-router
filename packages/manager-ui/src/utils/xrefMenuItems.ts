import type { MenuItem } from '@/components/common/MrContextMenu.vue';
import type { RefGroup, RefLink, RefNode } from '@/utils/crossRefTypes';
import { menuIcons } from '@/utils/moduleMenuItems';
import { PCM } from '@/utils/crossRefs';

// The three menus of a cross-reference tag (ADR-0030), split as a user sees
// it: the tag is for finding the other places of its cross-reference, its
// stub is a wire. A click on the tag lists those places (jumps); a right-click
// offers the cross-reference's own actions; a click on its stub, the wire
// actions of each of its links.

export interface XrefMenuContext {
    /** Every tag of the engine, keyed by ref key (DerivedRefs.refs). */
    refs: Record<string, RefNode>;
    /** The tag's cross-reference; absent for a read-only tag, or one the manager has yet to add. */
    group?: RefGroup;
    /** pageId → page name, in tab order. */
    pageNames: Record<string, string>;
    /** moduleId → display name. */
    moduleNames: Record<string, string>;
    /** `portLabelKey(moduleId, portId)` → the port's label; the port id when missing. */
    portLabels?: Record<string, string>;
    /** A port on another page can take a link from this tag (linkCandidates, port capacity included). */
    hasCapacity: boolean;
}

/** Key of `XrefMenuContext.portLabels`; module ids hold no ':' so it is unambiguous. */
export const portLabelKey = (moduleId: string, portId: string): string => `${moduleId}:${portId}`;

type Names = Pick<XrefMenuContext, 'pageNames' | 'moduleNames' | 'portLabels'>;
type Place = { moduleId: string; portId: string; page: string };

/** The far end of `link` seen from `ref`: the input tag of an output tag's link, and back. */
export function counterpartOf(ref: Pick<RefNode, 'kind'>, link: RefLink): Place & { key: string } {
    return ref.kind === 'out'
        ? {
              key: link.inKey,
              moduleId: link.sinkModuleId,
              portId: link.sinkPortId,
              page: link.sinkPage,
          }
        : {
              key: link.outKey,
              moduleId: link.sourceModuleId,
              portId: link.sourcePortId,
              page: link.sourcePage,
          };
}

/** '<page name> · <module>/<port>'; an unknown page is left out. */
export function placeLabel(at: Place, names: Names): string {
    const module = names.moduleNames[at.moduleId] ?? at.moduleId;
    const port = names.portLabels?.[portLabelKey(at.moduleId, at.portId)] ?? at.portId;
    return [names.pageNames[at.page], `${module}/${port}`].filter(Boolean).join(' · ');
}

/** The far end of `link`, as placeLabel names it. */
export function counterpartLabel(ref: Pick<RefNode, 'kind'>, link: RefLink, names: Names): string {
    return placeLabel(counterpartOf(ref, link), names);
}

// Channel maps apply to both audio transports (as on the wire menu, useEdgeMenu).
export const isAudio = (streamType: string | null | undefined) =>
    streamType === PCM || streamType === 'audio/302m';

const divider: MenuItem = { label: '', action: '', divider: true };

const icons = {
    remove: '<path d="M3 6h18"/><path d="M8 6V4h8v2"/><path d="M6 6l1 14h10l1-14"/>',
    /** To a destination (an input tag): the arrow points on, as the wire flows. */
    to: '<circle cx="12" cy="12" r="10"/><polyline points="12 16 16 12 12 8"/><line x1="8" y1="12" x2="16" y2="12"/>',
    /** To a source (an output tag): the arrow points back up the wire. */
    from: '<circle cx="12" cy="12" r="10"/><polyline points="12 8 8 12 12 16"/><line x1="16" y1="12" x2="8" y2="12"/>',
    wire: '<path d="M4 12h16"/><circle cx="4" cy="12" r="2"/><circle cx="20" cy="12" r="2"/>',
    link: '<path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71"/><path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71"/>',
};

/** Why a read-only tag (a PipeWire wire across pages, or an unknown port type) is in no cross-reference. */
function readOnlyNote(ref: RefNode): MenuItem[] {
    if (!ref.readOnly) return [];
    const why =
        ref.streamType === PCM
            ? 'PipeWire wire across pages: move these modules together'
            : 'Unknown port type: move these modules together';
    return [{ label: why, action: 'readonly', disabled: true }, divider];
}

/**
 * Left click: one jump per other place of the tag's cross-reference
 * (its sources, the output tags, first; a line; then its destinations; each
 * by page), an unlinked one marked. Its arrow points the
 * way the signal goes: back to a source (an output tag), on to a destination
 * (an input tag). A tag in none lists the far end of each of its links.
 */
export function buildXrefJumpItems(ref: RefNode, ctx: XrefMenuContext): MenuItem[] {
    const keys = ctx.group?.keys ?? ref.links.map((l) => counterpartOf(ref, l).key);
    const pageOrder = Object.keys(ctx.pageNames);
    const places = [...new Set(keys)]
        .filter((key) => key !== ref.key && ctx.refs[key])
        .map((key) => ctx.refs[key])
        .sort(
            (a, b) =>
                (a.kind === b.kind ? 0 : a.kind === 'out' ? -1 : 1) ||
                pageOrder.indexOf(a.page) - pageOrder.indexOf(b.page),
        );
    const items: MenuItem[] = [];
    for (const r of places) {
        // A line between the sources and the destinations.
        if (r.kind === 'in' && items.length > 0 && items.at(-1)!.action.startsWith('goto:out:'))
            items.push(divider);
        items.push({
            label: placeLabel(r, ctx) + (r.unlinked ? ' · unlinked' : ''),
            action: `goto:${r.key}`,
            icon: r.kind === 'out' ? icons.from : icons.to,
        });
    }
    if (items.length === 0) items.push({ label: 'No other place', action: 'none', disabled: true });
    return [...readOnlyNote(ref), ...items];
}

/** Right click: the cross-reference's own actions. */
export function buildXrefTagItems(ref: RefNode): MenuItem[] {
    const items: MenuItem[] = [
        { label: 'Settings…', action: 'settings', icon: menuIcons.settings },
    ];
    if (ref.unlinked) items.push({ label: 'Remove tag', action: 'remove', icon: icons.remove });
    if (ref.group) {
        items.push(divider, {
            label: 'Delete cross-reference…',
            action: 'delete',
            icon: menuIcons.delete,
            danger: true,
        });
    }
    return items;
}

function linkWireItems(ref: RefNode, link: RefLink, ctx: XrefMenuContext): MenuItem[] {
    const id = link.connectionId;
    const items: MenuItem[] = [];
    // The feed's type: an input tag's links may come from different outputs.
    if (isAudio(ctx.refs[link.outKey]?.streamType ?? ref.streamType)) {
        items.push({ label: 'Channel Map', action: `chmap:${id}`, icon: menuIcons.channelMap });
    }
    items.push({ label: 'Edit Label', action: `label:${id}`, icon: menuIcons.editLabel });
    if (link.tagged && !link.readOnly && link.sourcePage === link.sinkPage) {
        items.push({ label: 'Show as wire', action: `wire:${id}`, icon: icons.wire });
    }
    if (!link.readOnly && !ref.readOnly) {
        // As a wire's menu says it, with a confirm: the far end is on another page.
        items.push({
            label: 'Delete Connection…',
            action: `unlink:${id}`,
            icon: menuIcons.delete,
            danger: true,
        });
    }
    return items;
}

/**
 * A click on the tag's stub: the wire actions of each of its links (a fan-out
 * stub carries several, each headed by its far end), then "Link to another
 * page…" while a port there can take one.
 */
export function buildXrefWireItems(ref: RefNode, ctx: XrefMenuContext): MenuItem[] {
    const items: MenuItem[] = readOnlyNote(ref);
    ref.links.forEach((link, i) => {
        if (i > 0) items.push(divider);
        if (ref.links.length > 1) {
            items.push({
                // Its far end: the source of an input tag's link, the destination of an output's.
                label: `${ref.kind === 'in' ? '←' : '→'} ${counterpartLabel(ref, link, ctx)}`,
                action: 'far',
                disabled: true,
            });
        }
        items.push(...linkWireItems(ref, link, ctx));
    });
    if (ctx.hasCapacity && !ref.readOnly) {
        if (items.length > 0 && !items[items.length - 1].divider) items.push(divider);
        items.push({ label: 'Link to another page…', action: 'link', icon: icons.link });
    }
    if (items.length === 0) items.push({ label: 'No wires', action: 'none', disabled: true });
    return items;
}
