![Context management overview](preview.svg)

# Context Curator

Context Curator owns conversation compaction only after it is explicitly
attached to a DSH profile. It replaces the profile's shipped compaction
provider and independent context mutators; it does not wrap or call them.

## What it keeps

- Raw conversation events remain in the DSH session log. A checkpoint replaces
  only the model-visible span, and only after the summary is smaller and the
  batch has closed its durable transaction.
- A per-session memory journal keeps directives, goals, open todos, unresolved
  errors and recently touched files outside generated summaries. Directives
  are not expired because the conversation is long. Omitted facts remain
  searchable with `context_recall`.
- The focus card is a bounded projection of committed actions, not another
  summary. It is cached with its log position and tail digest after a
  checkpoint, and rebuilt from the log when that identity no longer matches.

## Before enabling

Run the attach command described in the package README while the target
profile is stopped. Installing the bundle alone only adds settings. Attach is
persistent across a normal restart; detach is an explicit operation. Disabling
or uninstalling the package is not a way to release ownership.

Memory files are private conversation data under
`$DSH_HOME/context-curator/sessions` unless `stateDir` overrides them. They can
be listed, exported or deleted with `scripts/memory.mjs`.

## Current limits

Capacity includes the messages already claimed for the step. Runtime context
added later by downstream pre-step hooks is handled by overflow recovery. The
check still uses DSH's estimate rather than an exact provider wire token count,
so a provider may report a context overflow and invoke the curator's own
recovery path. Memory and staged summaries are separate files
from the session log. The local writer lease is not a host-issued fencing
token. Profile composition targets DSH 0.3.0-rc.2 and must be rechecked when
the host changes. This release is not yet a full industrial lifecycle
guarantee.
