# Behavior reference

This is the implementation contract for context curator 0.5.0 against DSH
0.3.0-rc.2. It describes what the code currently guarantees and what it does not.

## Composition and ownership

`CuratorEngine` is a `CompactionEngine` service. A mode mounts it as its
`ctx.compaction`. It registers its own `agent/pre-step`,
`agent/request-error`, `agent/status` and `session/event` handlers and
implements `compactIfNeeded`, `compactNow` and `compactRegion`.

There is no attachment to another engine instance, no captured original method
and no fallback branch. `CuratorRuntime` holds live settings and diagnostics
only. If a mode mounts both the basic backend and the curator, the mode is
misconfigured: the curator does not arbitrate or suppress the other provider.

DSH 0.3 still gives the shipped presets a `compaction-basic` row. On service
init the runtime reads the loaded preset rows from `ctx.loader.store`, edits
their existing plugin list without changing the preset id, and calls the
public `loader.update(id, { config })` API. Only the basic compaction row is
replaced by the curator engine and the independent tool-result pruner is
disabled. Function values and unrelated rows are kept by structural sharing.
The transform is idempotent and skips a preset whose provider was already
changed or whose declaration has an unexpected shape.

Existing Agents retain the mounted preset generation; they are not migrated.
New Agents mount the edited declaration. On disposal the runtime restores an
original declaration only when the current object is still the exact config it
applied; a user edit made in between is never overwritten. DSH has no
persistent per-session provider identity here: the provider is derived from
the live mode declaration, so absence of the plugin on a later boot yields the
original compressor. This limitation is inherent to the interception and is
reported rather than hidden.

## Triggers and safety

`agent/pre-step` checks normal pressure and a proposed model switch. The switch
uses the destination route for capacity and throws
`MODEL_SWITCH_COMPACTION_FAILED` if curation cannot make it fit. A normal
pressure failure propagates instead of allowing a knowingly over-limit request
to proceed and never calls another compressor.

`agent/request-error` handles `CONTEXT_WINDOW_EXCEEDED_CODE`. It asks the same
provider for one overflow reduction and retries only after a durable surface
replacement, up to three times. A failure without progress returns the original
request error.

`compactNow` reserves the idle agent with `runMaintenance`, serializes against
automatic work, validates the selected span, and flushes after commit when the
session service provides `flush`. `compactRegion` always owns its transaction;
it never delegates to a backend.

Pressure recalculates and checkpoints until at or below target, below the hard
limit, or no useful range remains. If the result is still at the hard limit it
throws `CURATION_NOT_CONVERGED`. Failures are logged; a `pressure-failed`
record does not hand the session to another provider. During the backoff window
normal pressure attempts fail immediately with `CURATION_BACKOFF` instead of
calling the summary model again. The step still cannot proceed as if the
context were safe. Model-switch and overflow recovery bypass that window so a
critical repair is not suppressed.

## Durable transaction

`coordinator.js` validates a balanced inclusive range outside the system head.
It appends `compaction/start`, takes a priced selection snapshot, calls the
curator summarizer, revalidates that the selected nodes are unchanged, and
rejects a framed summary that is not smaller than the shadowed route-priced
span.

On success, `compaction/summary`, the replacement `user/message` (which cites
the summary and all shadowed nodes) and
`compaction/end` are passed to one `session.append` batch. Optional clearing
pairs are planned immediately before that batch and appended between the
replacement and the close marker; their targets are outside the shadowed span.
Readers see either none or all of those events. On failure or cancellation an
end marker with its diagnostic is appended, or remains unmatched if that close
also fails. The surface is unchanged.

Automatic, overflow, manual and model-switch entry points are serialized per
session through a promise queue. Before any mutating task the queue acquires a
per-session filesystem lease under the curator state directory. `mkdir` is the
atomic winner boundary across processes; the owner records its process id and
a random release token. A live owner is never evicted for taking a long time.
A dead owner is moved to a unique quarantine name and removed, and a process
that crashes between creating the directory and writing its owner file is
recovered after five seconds. The durable compaction marker remains the
authoritative session-log lock: a live marker is busy and a start before the
newest lifecycle seed is stale. The lease is advisory and depends on a shared,
atomic filesystem; a deployment whose hosts use unrelated local state
directories still must not open the same session concurrently.

## Summary, clearing and budgets

The summary replay, deterministic evidence and capacity check follow the
existing route policy. Input that fits is summarized directly for prefix-cache
reuse. If it exceeds the summary model's input capacity, the curator groups
complete tool-call/result units, summarizes them in stages, reduces their notes
when the final request still does not fit, and then asks the same route for the
single final checkpoint. An oversized individual unit is represented by a
clipped text rendering for that auxiliary request; the durable source log is
not changed. No other model or compaction backend is selected. The ordinary cap
retry remains one doubled attempt within capacity and the 100k ceiling; staged
calls reserve their output space before splitting.

Clearing remains opt-in. When enabled during pressure it is part of the
checkpoint batch. The standalone planner still has the same stale-read,
duplicate-call, poll and identical read-only PTC rules. Savings floors apply to
the replacements that will actually be selected.

Budgets are factors of the working window as documented in the README. They do
not yet price tool schemas and system framing independently: the token meter's
measurement is authoritative, with the fixed 5% margin as the only envelope
allowance. The summary output cap does not include memory appended afterwards;
that block is separately bounded by `memoryTokens`, but both compete in the
committed checkpoint.

## Memory journal

`journal.js` writes a private per-session JSON document atomically through a
fsynced temporary file and rename. It stores stable identities for directives,
the latest active goal, open todos, unresolved errors and recent files. Directives
are deduplicated by a digest of their exact text, so a model repeating a
user's words in a checkpoint does not create a second entry. The journal is
the source for the deterministic `<context-ledger>` block in new checkpoints.
It also stores a durable session-log cursor: a refresh folds only events after
that cursor, carries the previous recent-file set forward and leaves earlier
facts intact. A journal without a cursor or one whose cursor exceeds the
current log rebuilds from the start of the source log.

The journal is refreshed and persisted before a checkpoint summary. The
generated summary does not edit entries, and model citation checks are bypassed
when this external journal supplies the block. A fixed resident set is chosen
by kind and recency. Facts that do not fit stay active in the journal and are
omitted only from that checkpoint; absence is logged. Active facts are not
deleted. The model-facing read-only `context_recall` tool searches the current
session journal by words, kind and limit, including active facts omitted from
the resident set and archived superseded facts. It materializes a current view
in memory for the answer without writing or changing facts. The file can also
be read by an operator.

Schema version 1 is required. A malformed journal is an explicit failure; it is
not overwritten with an empty one. There is no migration from pre-0.5 inline
ledgers beyond extracting directives naturally from the remaining log.

## Focus

Focus is runtime context, not a session message. Each render folds only new
events into a weak per-session projection and renders the current goal, open
todos, recent verified actions, latest user instruction and touched files. It
is not frozen to a checkpoint epoch. The first line is the last event included,
so a reader never has to infer how fresh it is. A render before any fact is
empty. The projection is rebuilt from the log after restart.

## Diagnostics and verification

Structured `[context-curator]` records include `checkpoint`, `clear`,
`memory-archived`, `pressure-failed` and `overflow-failed`. They include the
measured before/after pressure where available. They are diagnostic logs, not
a promise that a provider accepted the next request.

Component tests cover transaction success, failure and cancellation ordering,
journal persistence and bounded residency, clearing floors, policy math, focus
freshness, recall of omitted/archived facts and direct plus staged summarization. No end-to-end real-provider soak, model-switch
trace, multi-process conflict test or cache-price measurement has been run for
this version. Those remain acceptance gaps, not hidden guarantees.
