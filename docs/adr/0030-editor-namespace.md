# ADR-0030: The routing editor's layout is one `editor` key in the profile, kept by the manager

The routing editor's pages and cross-reference tags (issue #871) are stored
as a top-level `editor` key in the profile JSON
(`shared-types/src/editorLayout.ts`): `pages` (keyed by an internal
`pg-<random>` id, each with a shown `name` and a tab `order`), `modulePages`
(module → page), `xrefs` (`x<n>` → a cross-reference's name; its key is its
number), `refs` (`out|in:<module>:<port>` → the cross-reference a tag belongs
to and its dragged position), `tagged` (same-page connections drawn as tags)
and `nextRef`. Which connections are tags is derived from the pages
(`shared-types/src/editorTags.ts`, shared by the UI and the manager). Decided
with the user on 2026-11-26; cross-references as objects on 2026-12-01.

- **Stored and sent like positions.** The key is saved, pushed to routers and
  patched to them like any config op, with no strip code. Routers store it and
  ignore it: no side effect, plugin or LCP reads it, and a connect push copies
  non-graph keys as they are. Export, profile copy and history need nothing
  new; an import keeps a layout's valid entries for its own graph, or the
  defaults when that is over the size cap (the graph is never refused).
- **The manager keeps it whole.** `EditorBatch` (`editorRules.ts`) runs
  inside each PatchRouter batch. It limits every sender's writes (a browser's,
  or a router relaying its local panel) to a whitelist of op shapes
  (`tree/editorWrites.ts`), stores written values as the schema keeps them
  (unknown keys dropped), seeds a missing layout, and swallows an add of an
  existing key, a remove of a missing one, or a write about a module,
  connection or cross-reference that does not exist (the writer alone gets the
  current value back). It drops a module's page and tags, a connection's
  `tagged` entry, a vanished port's tags and a deleted cross-reference's tags
  whatever removed them (`editorCleanup.ts`, also for the router's dynamic
  ports), keeps a whole layout's entries only for the modules and connections
  present (a rollback's layout lands after its graph), and refuses a batch
  whose result fails `EditorLayoutSchema` (unique page names ignoring case,
  every tag's cross-reference present, a size cap, which measures what is
  stored since values are stored as checked).
- **Never reset on read.** A stored value is read with
  `parseStoredEditorLayout`: unknown keys stripped, each invalid entry dropped
  on its own and logged, so version skew can't wipe a layout.
- **A cross-reference is an object** (decided with the user on 2026-12-01,
  replacing per-tag numbers worked out in each browser). Its tags, however
  many outputs and inputs, show its number and name; its number is never
  reused, also across rollbacks. The manager keeps it in step with the
  connections after every batch, whoever wrote it (`xrefReconcile.ts`); a
  browser only renames or deletes one, places a tag or removes an unlinked
  one, never creates one or sets a tag's membership (a whole layout is the
  manager's own, written by a rollback):
  - Tags joined by live links (not PipeWire or unknown types) are in one
    cross-reference; a new one gets `x<nextRef>`.
  - Its wires deleted, a tag stays, **unlinked** (drawn dashed, counted on its
    page tab), until it is removed or linked again. Linked again to a feed
    already in a cross-reference, it moves there (a re-patch); to one in none,
    the new link joins its cross-reference (a repair).
  - One input fed live from two cross-references merges them into the older,
    which keeps its name, else takes the other's; for good: removing that feed
    later leaves its tag unlinked in the merged one.
  - A link whose two ends come onto one page folds back into a plain wire: its
    tags leave (as with "Show as wire").
  - A cross-reference goes with its last tag. Deleting one deletes its wires
    and tags in one batch, after a confirm that lists the wires.
  - Channel maps and labels stay per wire.

## Why

The layout belongs to the profile it draws (copied, exported and rolled back
with it), and positions already travel this way, so routers needed no change.
The manager is the one place every browser's writes meet, so numbering and
cleanup there can't race between browsers, and it sees module, connection and
port removals from every source, the router's own included.

Cross-references are objects because users see one as a unit: its number and
name must not move or vanish when one of its tags leaves, nor be taken over by
a tag's old record. Worked out per tag in each browser they did both (a review
of the first design), and a broken feed vanished silently; kept as an object,
a broken feed stays visible where it was.
