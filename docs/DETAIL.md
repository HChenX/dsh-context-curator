# Context curator

Cache-first, tiered context management for DeepSeek Harness. It replaces the
shipped `compaction-basic` backend inside one agent preset (`curator`) and adds
a tail focus card. This document is the behavior contract for version `0.3.0`.

## What it does

1. **Measures** the current request pressure with `ctx.tokenMeter` before every
   step. Below the clearing pressure (or the trigger, when clearing is off) it
   writes nothing at all.
2. **Checkpoints** the oldest safe span when pressure reaches the trigger. The
   summary is driven by a deterministic evidence sheet (exact paths, commands,
   error strings, and verbatim user directives) so key facts survive.
3. **Anchors** the next steps with a short focus card (goal, todos, recent
   files, last user instruction) appended at the tail, which never invalidates
   the provider's cached prefix.
4. **Optionally clears** stale tool results (superseded reads, duplicate
   read-only calls, outdated polls). Off by default because each rewrite costs a
   cache invalidation.

## Defaults

| Knob | Default | Meaning |
|---|---|---|
| `thresholdTokens` | `300000` | The one trigger knob: a checkpoint starts when pressure reaches this many tokens, capped by the usable window budget (window minus the output reservation and `headroomTokens`). There is no window-fraction trigger; set `null` in a preset or `0` from the settings page to compact only at the budget. The engine raises a non-zero trigger below `10000`, and a trigger at or below the target above the target, and reports the adjustment. |
| `targetTokens` | `120000` | Post-checkpoint pressure target (also capped at half the trigger). The checkpoint loop stops once pressure is below the trigger, so reaching this target is not mandatory when one cut is enough. |
| `retainTokens` | `24000` | Recent tail kept verbatim; clamped to a third of the resolved trigger on small windows. |
| `retainToolResults` | `3` | The last N tool results are kept whole, even when the token tail is smaller. |
| `minShadowTokens` | `60000` | Never rewrite the surface for less than this; clamped to half the resolved trigger on small windows. A summary whose input is about as large as the tokens it frees is not worth its call. |
| `clear.enabled` | `false` | Deterministic stale-result clearing between checkpoints. |
| `clear.minClearTokens` | `40000` | Estimated token saving a standard clearing pass must reach before it writes anything. |
| `clear.clearAtTokens` | `220000` | Pressure at which clearing starts, when enabled. This is also the earliest pressure at which the pressure path acts at all; checkpoints still wait for the trigger. |
| `summary.mode` | `curator` | `curator`, `augment` (base summary + evidence), or `basic`. |
| `summary.language` | `auto` | Follow the dominant language of the user's messages. |
| `protectLastUserMessage` | `true` | Keep the latest user message out of a replaced span when that still leaves a useful span; otherwise the summary carries it verbatim. |
| `focus.includeResume` | `true` | Emit the resume block in the first runtime-context snapshot after a checkpoint, listing the last three tool calls made before it. |
| `keepCurrentTurn` | `false` | Set `true` to forbid compacting the open turn. |

The standard and PTC clearing floors are independent. A standard pass is applied
only when its own saving reaches `clear.minClearTokens`; a PTC duplicate pass
only when it reaches `clear.ptcMinClearTokens`. One category meeting its floor
never authorizes a write in the other category.

Settings edits are explicit user overrides layered over the preset row. A field
the user never edited keeps the preset value; the schema defaults only describe
the form. The engine reads the override layer, not the resolved form value.

## Why these numbers (cache-first)

Earlier measurements observed the cost of rewriting too often: repeated prune
passes sharply reduced the provider cache hit rate. Those observations motivated
the policy below, but the exact numbers were environment-specific. Treat the
figures as historical guidance, not as a reproducible guarantee; measure on the
actual route before tuning.

The tuned policy therefore:

- writes nothing on the checkpoint path below `min(300k, pressure budget)`;
  on a 1M window that is one checkpoint per ~240k tokens of
  growth instead of every ~120k (clearing, when enabled, may act earlier at
  `clearAtTokens`);
- never runs a prune-only pass on the pressure path by default, so between
  checkpoints every request keeps its cached prefix (a model switch or an
  overflow recovery still runs the shipped pruner);
- keeps the target at 120k so the post-checkpoint context is small enough that
  the one re-prefill is cheap;
- retains the last 24k tokens verbatim and never shadows the latest user
  message.

Two derived floors keep the same policy usable below a 1M window: the verbatim
tail is clamped to a third of the resolved trigger and the minimum shadow span
to half of it. The adapter capacity is cached per provider/model, so the cheap
pressure check and the range selection use the same effective trigger; the
absolute ceiling never substitutes for a smaller ratio or pressure budget.

On the measured route, the summarizer call reused most of its input from cache
because the evidence sheet is appended after the replayed conversation prefix.
That measurement is historical; the design property is what matters: the
instruction and evidence are the only novel input to the auxiliary call.

When junk growth matters more than cache stability, enable clearing with
`clear.enabled: true` and keep `clearAtTokens` close to the trigger (for
example 350k) so at most one extra pass lands per cycle.

## PTC mode

Both shipped presets copy the `ptc` composition and expose only `run_code`.
Inside a program, `read`/`grep`/`glob` results are execution-local; they do not
re-enter the replayed conversation and only survive as log-only
`tool/ptc-dispatch-start` / `tool/ptc-dispatch` events. The model sees the outer
`run_code` result.

Consequences:

- **Focus card**: todos, recent files, recent actions and errors are collected
  from dispatch events. The `run_code` wrapper is not allowed to crowd out its
  sub-calls. `focus.ptcWindowEvents` (default 1200) bounds the scan.
- **Evidence**: `CuratorEngine.compactRegion` brackets the checkpoint span;
  `summarize` scans dispatch events only in that span and merges a bounded PTC
  section (files, commands, errors) into the evidence sheet. Budgets and
  `<compacted-summary>` neutralization still apply.
- **Clearing**: only an older outer `run_code` result is eligible, and only when
  every nested call settled successfully and is in `read`/`grep`/`glob`, the
  program code is identical to a later successful program, and the result is not
  in the current turn or the latest copy. PTC clearing uses
  `clear.ptcMinClearTokens` (default 2000), separate from the standard
  `minClearTokens`. Inner dispatch results are never cleared because they are
  not context.
- **Pressure**: the token meter still measures only the model-visible surface;
  PTC dispatch content is log-only and must not inflate pressure.
- **Safety**: a program containing `pwsh`, `bash`, `write`, `edit`, `subagent`,
  `web`, a failure, an image, or no sub-calls is never cleared.

The PTC-specific parameter recommendations and the safety matrix live in
[`PTC-TUNING.md`](PTC-TUNING.md).

## Settings page

The bundle declares a profile-level `curator-settings` row on the bare package
name `@hchenx/dsh-context-curator`, and its browser half registers a
`plugins.row.config` page for the key
`@hchenx/dsh-context-curator#curator-settings`. Open **Plugins**, select the
**Context Curator** bundle, click the configure control on the
`curator-settings` row, and the page renders the form bound to the row's
`curator-settings` settings namespace.

The row keeps the bare package name on purpose: `dsh-client-modules` composes a
package's browser half only for the Loader row whose specifier is the package
root, so a subpath row such as `@hchenx/dsh-context-curator/settings` would run
the Host half while its settings page never loads. The compaction engine, which
the presets mount, is the `./engine` subpath instead.

Every field is `.volatile()`, so an accepted write updates the running service
in place; the engine reads it on the next pressure check and the focus card
reads it on the next render, with no DSH restart. The form writes each edit
immediately through the shared Host form, so there is no separate save step.
The service exposes only the explicit user-layer overrides to the engine; a field
the user has not edited keeps the preset row's value.

The form covers the trigger (`thresholdTokens`, `headroomTokens`), the
post-checkpoint target, retention, and cadence (`targetTokens`, `retainTokens`,
`retainToolResults`, `minShadowTokens`, `maxRounds`, `auto`), the summary
(`maxTokens`, `summaryMode`, `summaryLanguage`, `summarizationProvider`,
`summarizationModel`, `evidenceMaxTokens`, `includeFileLedger`,
`includePtcEvidence`), clearing (`clearEnabled`, `clearAtTokens`,
`minClearTokens`, `maxReplacementsPerPass`, the `clearStale*`/`clearDuplicate*`
rules, `ptcDuplicatePrograms`, `ptcMinClearTokens`, `minResultChars`), the focus
card (`focusEnabled`, `focusMaxChars`, the `include*` switches,
`includePtcDispatch`, `ptcWindowEvents`), and the protection pair
(`protectLastUserMessage`, `keepCurrentTurn`).
The settings schema rejects values outside each field's range; the page
additionally mirrors those ranges on the number inputs and reports a rejected
write instead of silently ignoring it. Every field has a reset control that
removes the user-layer override.

The page toolbar also provides **Reset all**, **Export JSON**, and **Import
JSON**:

- **Reset all** unsets every field in sequence. The form then shows the schema
  defaults (trigger `300000`, evidence `2000`); fields with no
  explicit override continue to resolve from the preset row in the engine.
- **Export JSON** downloads a document with `format:
  "dsh-context-curator/settings"`, `version: 1`, the namespace, a timestamp,
  and the current effective field values. The same JSON is placed in the
  import box for copying when a download is not available.
- **Import JSON** accepts that document or a bare `{ "values": { ... } }`
  object, from a pasted textarea or a selected `.json` file. Known fields are
  validated by type/range/option before any write and then applied with the
  normal volatile settings writes, so changes are live. Unknown fields are
  ignored; if no known field is present the import is rejected. Imports are
  partial: fields absent from the JSON keep their current overrides.

The page is locale-aware (English and Chinese) through the Client locale
service. Unsafe combinations are surfaced before they reach the engine: a
non-zero trigger below `10000` is raised, a shadow minimum above the target is
clamped, and unusual headroom, retention-count, clearing-pressure, or
zero-clearing-floor values are reported as warnings. The engine applies the
same sanitization and logs the guardrail once per changed combination.

These values drive the pressure path. The base engine's model-switch compaction
and overflow recovery keep the preset baseline captured when the engine was
constructed.

`modelPolicies` may override `thresholdTokens`, `headroomTokens`, `retainTokens`,
`maxTokens`, and `summarizationProvider`/`summarizationModel` for one exact
provider/model on the pressure path too; the summarization pair is applied
before the auxiliary route is selected, including in `curator` mode.
Curator-only knobs (`targetTokens`, `minShadowTokens`, `clear`, `focus`) stay
global.

The live `maxTokens` setting applies to `curator` summary mode. In `basic` and
`augment` modes the shipped summarizer uses the cap captured from the preset
row; change that row (or use `curator` mode) when tuning those modes.

## Surviving the compaction cliff

A checkpoint is lossy by design, so the plugin makes recovery cheap instead of
pretending nothing is lost:

- `retainToolResults` keeps the last few tool results whole. A large file read
  cannot be cut in half just because the token tail was smaller, and the cut
  still moves to a balanced tool-call/result boundary.
- Immediately after a checkpoint, the runtime-context snapshot grows a
  `Resume after checkpoint:` block listing the last three tool calls that
  landed before it (`read src/x.js`, `pwsh node --test (error)`), so the model
  knows what it was doing before re-reading anything. The block appears once
  per checkpoint; the following snapshot no longer carries it.
- The summary's evidence sheet already carries verbatim user directives, the
  file ledger, commands, and error strings, so the contract survives even when
  file bodies do not.
- In the production preset the trigger is 300k and the post-checkpoint target
  is 120k, leaving ~180k of headroom: a re-read after a checkpoint cannot
  immediately trigger another one.
- Manual `/compact` keeps the shipped behaviour (a deep cut that keeps only the
  last unit); `retainToolResults` and `protectLastUserMessage` apply to the
  automatic pressure checkpoints.

## Safety properties

- The system prompt (surface node 0), the tools, and the skill catalog are never
  inside a replaced span.
- The last user message is kept out of a replaced span when the remaining span
  is still useful; a single old instruction at the head of a long turn does not
  block compaction. The evidence sheet then quotes it (clipped to its budget)
  as part of the checkpoint.
- Tool-call/result pairs are never split.
- A measured surface that no longer matches the session's current nodes is
  rejected instead of being priced. The compaction transaction validates the
  durable lock, and the pressure path rechecks the lock after model-info
  resolution and before any clearing write.
- The summary replacement is shrink-validated by the shipped transaction. The
  summary transaction itself is atomic; when clearing is enabled, clearing
  writes are separate durable operations that landed before the checkpoint and
  remain if the summary later fails.
- A failed or non-text later call never causes an earlier successful tool result
  to be tombstoned, and a partial `read` never supersedes a whole-file read.
  Each clearing replacement is one atomic batch with its shadow-price marker.
  Standard and PTC clearing floors are independent; a qualifying standard pass
  never authorizes PTC tombstones and vice versa. A result without `turn`
  metadata is not cleared while a turn is open.
- The presets keep the shipped tool-result-pruner budget (`thresholdChars`
  `8192`, `headChars` `4096`, `tailChars` `1024`). When clearing is enabled, the
  base pruner truncates over-budget results to head/tail before curator
  clearing runs; the two passes are independent.
- PTC evidence spans are tracked per session. Two concurrent compactions in one
  process cannot read the other session's dispatch facts.
- Summary text and evidence neutralize `<compacted-summary>` framing tags, so an
  untrusted quote cannot forge a checkpoint boundary. Tool error text is
  labelled as data in the evidence sheet.
- The pressure loop stops once pressure is below the trigger; it does not keep
  compressing toward `targetTokens` when the trigger is already satisfied.

## How to use

1. The bundle is installed in the `web` profile and adds the **整理模式**
   agent preset (based on the shipped `ptc` preset).
2. Open **Settings → General → Agent preset** and select **整理模式**.
3. Start a new session. Existing sessions keep the preset they started with.

`/compact` keeps working and is the way to force a checkpoint below the trigger.
It uses the shipped transaction directly, so its summary does not get the PTC
dispatch evidence block; automatic pressure checkpoints do.

## Deployment notes for this installation

- Out-of-tree bundle code imports the shipped `@deepseek-ai/*` packages at
  runtime. Since DSH 0.3 the profile module resolver answers those bare imports
  from the dsh installation for every profile-installed package, so the bundle
  needs no `node_modules/@deepseek-ai` junction. Do **not** add one inside the
  installed copy (or under `<profile>/node_modules`): a physical copy shadows the
  resolver's mapping, the host then loads its own packages through the profile
  path, and their sibling dependencies (`koffi`, `zod`, …) can no longer be
  resolved, so every subprocess tool fails with `Cannot find module 'koffi'`.
- Install a packed tarball, not a directory: a directory install is a link to the
  checkout, so DSH reads and rewrites the working tree, and removing or replacing
  that dependency can delete it.
- `engines.dsh` is `^0.3.0-rc.1`, the range the plugin was validated against. The
  plugin uses private Harness contracts; validate a Harness upgrade explicitly
  and raise the range before moving to 0.4.
- The `整理模式` preset is a copy of the shipped `ptc` preset with this
  bundle's compaction backend, re-synced on each DSH upgrade. 0.3 renamed the PTC
  executor row to `@deepseek-ai/dsh-tool-registry-ptc`, renamed the Office row to
  `@deepseek-ai/dsh-tool-document`, and added the bundled skill directory to
  `skill-filesystem`; `tool-fs.applyPatch: false` and the disabled plugin-manager
  rows remain curator-only choices. Preset-drift checks are kept outside the
  published tree.

## Limits

- Each checkpoint invalidates the prefix cache once; the hit rate recovers as
  the conversation continues, so longer cycles mean higher average hit rates.
- The evidence sheet is deterministic and heuristic; the model still writes the
  actual checkpoint. Historical cache/size measurements are guidance, not a
  reproducible guarantee.
- Clearing never tombstones a failed candidate, a result with non-text blocks,
  or a result shorter than `minResultChars`: error text stays available as
  evidence. It also does not let a failed/non-text later call supersede an
  earlier successful result. `compactionRetries` bounds the shipped backend's
  model-switch and overflow attempts; `maxRounds` bounds the curator's pressure
  checkpoints, and the loop stops once pressure is below the trigger.
- Cross-session memory is out of scope for this version.
- The evidence sheet may contain exact commands, error strings, file paths, and
  user directives. The default summarization route is the current request route;
  if `summarizationProvider`/`summarizationModel` names another provider, that
  content is sent there.
- The focus card is optional runtime context. If the deployment suppresses
  optional runtime context, the card and its resume block are omitted; the
  checkpoint and evidence behavior are unaffected.

## Rollback

Switch the agent preset back to `cordis`, or disable the bundle (not merely its
settings row) in **Plugins**. No session data is modified by uninstalling.
