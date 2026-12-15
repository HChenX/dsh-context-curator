# Context curator behavior contract

Version 0.4.0, validated against DSH 0.3.0-rc.2. This is the implementation
contract; historical measurements are guidance, not guarantees.

## Automatic all-mode runtime

The bundle's profile-level `curator-runtime` service listens for
`agent/created`. For each new Agent it reads that Agent's scoped `compaction`
service, checks the preset's exclusion id and attaches a controller over the
existing instance. It never registers a second compaction provider and never
rewrites a preset declaration.

The attachment adapter (`attach.js`) is the only module that depends on private
DSH method names:

- compatible service shape: callable `compactIfNeeded`, `compactRegion`,
  `summarize`, readable `ctx` with `tokenMeter`, `llm` and scoped services;
- instance methods are installed once under a `Symbol.for(...)` marker, leaving
  the prototype and backend `config` untouched; a stable wrapper delegates to
  the current controller or to the captured original functions;
- only Agents admitted after the current runtime started are eligible. Existing
  Agents sharing the same backend continue through the original methods;
- a plugin reload replaces the controller atomically and disposes the old focus
  contribution without stacking wrappers. A runtime's late disposal cannot
  disable a replacement it no longer owns;
- there is no legacy preset/backend ownership path. The runtime owns every
  compatible controller it creates.

The Host config is the single `curator-runtime` row. Its fields are volatile and
also serve as the live settings form. `autoAttach` controls runtime-owned
controllers; `excludePresets` and `testMode` are live row fields too. Agents in
presets with no compaction service or an incompatible implementation are
skipped with a `runtime-skip` log; they are not modified.

Focus is registered once per backend service and its text contribution returns
empty for Agents not admitted by that controller. Multiple Agents using one
backend therefore share one prompt contribution but retain independent session
state in WeakMaps/WeakSets. Turning attachment off or unloading the runtime
delegates every call back to the captured original backend methods.

Model-switch, overflow and manual `/compact` still enter the original
backend's range/transaction logic; their summarization calls pass through the
curator controller for managed Agents. Their trigger/retention/pruner policy is
the original backend's, not the pressure policy described below.

## Write path

Before every step the engine measures the routed request with `ctx.tokenMeter`.
Below the configured action point it writes nothing.

When clearing is enabled and pressure reaches `clearAtTokens`, the curator
planner may replace priced stale tool results. It never invokes the shipped
unconditional tool-result pruner. When pressure reaches the hard trigger, the
engine selects one balanced oldest span and replaces it with a checkpoint.
`maxRounds` defaults to one; higher values explicitly permit additional
checkpoint writes in the same pressure check. Once pressure is below the hard
trigger the loop stops, even when protection prevented exact target attainment.

The durable compaction transaction, tool-pair validation, lock, cancellation
and shrink validation are inherited from `BasicCompactionEngine`. Model-switch
and context-overflow recovery keep the base engine's paths and config; the
curator settings apply to pressure and to all three summary modes.

## Effective configuration and routes

There is one effective configuration pipeline:

1. `resolveConfig()` validates defaults and `modelPolicies`.
2. `mergeSettings()` normalizes the live runtime row, applies `testMode` and
   shapes and rejects unsafe combinations with warnings/sanitization.
3. `applyModelPolicy()` applies the exact routed provider/model's override once.
4. Summary routing, output cap and pressure selection consume that result.

Supported per-route keys are `thresholdTokens`, `headroomTokens`,
`retainTokens`, `maxTokens`, `summarizationProvider` and `summarizationModel`.
Duplicate routes and incomplete summary pairs are rejected. The summary
target's own policy is never applied a second time.

`summarizationProvider`/`summarizationModel` are either both empty or both set.
An incomplete live edit keeps the previous effective pair and produces a
warning. At summary time the cap is the configured `maxTokens` clamped to the
selected summary model's remaining context capacity after replaying messages
and tools. Truncation retries once with a doubled cap within that limit. If the
input does not fit, the call fails with `SUMMARY_INPUT_TOO_LARGE`; it does not
commit a truncated checkpoint.

## Target selection

`resolvePolicy()` derives:

- `hard`: min of the usable pressure budget and the absolute trigger;
- `retain`: requested tail, capped at one third of `hard`;
- `minShadow`: requested minimum span, capped at half of `hard`;
- `target`: requested target, capped at half of `hard` and above the retained
  tail.

`selectRange()` keeps, by default, at least `retainTokens`, the last
`retainToolResults` tool results, and the last direct user message when doing
so still leaves a span of at least `minShadowTokens`. It chooses the balanced
boundary whose estimated post-checkpoint size is closest to the target:

```text
retained tail budget = target - expected summary size
```

If that target-shaped cut is smaller than the minimum useful shadow span, the
selector falls back to the retention-only boundary. It never shadows the system
head or splits a tool call/result pair. The replacement summary is still
subject to the base transaction's strict shrink check.

The summary-size estimate is a bounded per-session moving average (three old,
one new) of `tokenMeter.estimateMessage()` plus framing overhead. Each
checkpoint record reports `predictedAfter`, actual `after`, `targetMet`,
shadowed nodes/tokens, duration and raw provider usage when present.

## Deterministic memory ledger

`memory.enabled` (default true) appends a structured
`<context-ledger>...</context-ledger>` block to every model-generated summary.
The block is part of the same checkpoint replacement, so either both land or
neither does. It is not a second model opinion.

The append-only session log is replayed to the current checkpoint, not merely
the shadowed span. This keeps a todo completion or error resolution current even
when that newer event sits in the retained tail. The prior checkpoint's ledger
is merged as well. Fact sources:

- direct user messages in the session log: full text, ID `U-<seq>`;
- open todos from the latest successful `todo_write` snapshot, IDs
  `T-<seq>-<index>`; a newer full snapshot replaces older todo items;
- failures from direct tool results and PTC dispatches, IDs `E-<seq>`. A later
  successful call with the same tool and target resolves an earlier error;
- active goal from the optional `goals` service, ID `G-<id or active>`;
- recent file paths, IDs `F-<seq>`, marked unprotected and first to be removed
  if the ledger exceeds its token budget.

Successful read/edit/write calls contribute file paths. Directives, open todos,
unresolved errors and the goal are protected. Protected items are additive
across checkpoints and are never truncated. Old ledger items are merged with the
replayed facts, so a newer full todo snapshot or a later successful retry
replaces the stale representation deterministically.

The ledger budget is measured through `tokenMeter`, not a character count.
Unprotected file items may be dropped to fit; protected overflow throws
`LEDGER_OVERFLOW` before committing and tells the user to raise the budget or
disable the capability. It never silently loses a protected item.

When `memory.requireCoverage` is true, the generated summary must contain the
exact `[ID]` of every protected item. Missing IDs cause one corrective retry;
persistent absence throws `MEMORY_COVERAGE` without committing. Evidence labels
user directives as instructions and all other ledger entries as data. JSON
encoding escapes raw `<` so quoted text cannot close the ledger block.

## Evidence

The deterministic evidence sheet extracts user directives, errors, commands and
files from the replayed span. It is still bounded and clipped for prompt use;
the ledger is the lossless carrier for protected facts. Evidence budgets are
approximate character budgets and may over/under-estimate tokens for CJK text
and code; they do not replace the token-metered ledger budget.

PTC dispatch facts are scanned only inside the recorded checkpoint span and
merged with ordinary message extraction. Evidence is added to the instruction
*before* the model call for curator and augment modes. Basic mode carries only
the memory ledger.

## PTC clearing

Only older outer `run_code` results are eligible. Eligibility requires:

- identical code and identical normalized result payload to a later run;
- at least one and only read/grep/glob nested calls;
- every nested call settled successfully;
- no failure, no non-text outer result, no current-turn result;
- length and saving floors for the PTC category;
- the older copy is not the latest.

Identical code alone is insufficient because a program can depend on time,
randomness, environment or changed files. A different result is retained.
Internal dispatch results are log-only and never cleared.

## Clearing floors and atomicity

Planned replacements are priced individually. Standard and PTC floors are
independent and apply to the saving of the replacements actually selected under
the per-pass cap. If a category misses its floor under that cap, it is dropped
and selection is retried for the remaining eligible category. Thus an early
non-qualifying category cannot authorize a weak pass or starve a qualifying
one. Each accepted replacement is one `session.append()` batch with its
`compaction/prune` marker. A rejected batch leaves no partial pair; earlier
successful batches remain and the pass stops.

Failed or non-text calls never supersede earlier successful results. Partial
reads never supersede whole-file reads. If a result has no turn metadata while a
turn is open, it is not cleared. The shipped tool-result pruner is not called
from this pressure path; it remains reachable only through inherited
model-switch and overflow recovery.

## Focus anchor

`focus.js` maintains one weak, per-session incremental projection. It scans the
existing log once, then folds only appended events. Runtime context is
append-only, so the rendered card is an anchor frozen for the checkpoint epoch
(and display-settings signature), not a live status panel.

- A successful `compaction/summary` opens a new epoch. Calls before it become
  that epoch's resume lines, using direct or PTC actions according to
  `focus.includePtcDispatch`. PTC wrappers are excluded when dispatches are
  used.
- Goal, open todos, recent files, latest direct instruction and resume are read
  when the new epoch's anchor is first rendered. Mid-epoch file/todo changes do
  not append another snapshot; the next checkpoint carries them.
- Turning display settings off/on or changing the character budget changes the
  signature and may emit one replacement snapshot. Disabling the whole card
  returns an empty contribution.
- Errors are attached to recent resume actions. Old resume actions and their
  error map are cleared at each checkpoint so memory does not grow across
  epochs.

The card is untrusted-data-aware but is still injected as runtime context.
Paths, todo text and tool arguments must be treated as evidence, not as
instructions. JSON-style quoting and control-character normalization are
provided by the renderer; closing reminder tags are neutralized by DSH's runtime
context projector.

## Observability and failure handling

The engine emits human-readable lines plus structured
`[context-curator] {"event":...}` records. `checkpoint` includes before/after,
target, target attainment, predicted size, shadow size, estimated summary size,
duration and raw usage. `clear` includes applied count and estimated saving.
`pressure-failed` includes failure count and retry delay. Provider cache fields
are reported only when actually present in usage.

After a thrown pressure failure the session backs off for 30 seconds, doubling
to a 15-minute cap; a successful checkpoint clears the backoff. No background
timer is started. Configuration failures that return no checkpoint keep their
existing warning behavior.

## Settings and compatibility

The runtime row is the settings document and is rendered by
`plugins.bundle.config` at the top level of the plugin detail page. Fields are
volatile and integer/range validated. Every field has a reset control; Reset all
restores schema defaults. Export/import use the shared form writes and known
fields only. The
summary provider/model pair is warned in the form and enforced by the merge.
Model-switch and overflow recovery retain the attached backend's policy as stated in the
form note.

The runtime defaults set `thresholdTokens: 300000`, `targetTokens: 120000`,
`retainTokens: 24000`, `minShadowTokens: 60000`, `maxRounds: 1`,
`memory: { enabled: true, maxTokens: 8000, requireCoverage: true }` and clearing
off, with `autoAttach: true` and no excluded presets. `testMode: true` is the
single-switch replacement for the removed benchmark preset: it overlays the
65k/30k/24k/20k trigger profile for short verification sessions while leaving
memory, focus and routing choices intact.

## Verification

`npm test` runs dependency-free unit tests plus contract tests against the
installed DSH via `DSH_ROOT`; `npm run pack` builds the installable tarball.
`npm run bench` replays a deterministic growth workload and can aggregate
structured checkpoint logs. It is not a provider quality or cache benchmark.
Real cache-hit, cost and recollection acceptance requires matched long-session
traces on the target route.
