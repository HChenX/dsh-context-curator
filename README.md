# Context curator for DeepSeek Harness

A cache-first, tiered context manager for [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness).
It replaces the shipped `compaction-basic` backend inside an agent preset, keeps
the provider prefix stable between checkpoints, and carries protected facts
across lossy summaries.

Version 0.4 is validated against DSH **0.3.0-rc.2** only. It uses private
Harness contracts; widen `engines.dsh` only after the contract suite passes on
another release.

## What it does

1. **Measures pressure** with `ctx.tokenMeter` before every step. Below the
   clearing pressure (or the trigger when clearing is off) it writes nothing.
2. **Checkpoints a target-shaped safe span** when pressure reaches the trigger.
   `targetTokens` now selects how much recent work to keep: the cut is chosen so
   that the retained tail plus the expected summary is near the target, while
   still honoring `retainTokens`, recent tool results and balanced tool pairs.
   One pressure check writes at most one checkpoint by default (`maxRounds: 1`).
3. **Keeps a deterministic memory ledger.** Full user directives, open todos,
   unresolved failures, the active goal and file paths are carried in a
   structured block appended after the generated summary. Protected items are
   never silently truncated; the summary must cite their IDs or the checkpoint
   fails closed. The ledger is stored in the existing checkpoint message, so
   rollback needs no session migration.
4. **Anchors the checkpoint epoch with a focus card.** The card is frozen for
   one checkpoint cycle instead of being re-appended whenever a file or todo
   changes. Its per-session projection folds only new log events.
5. **Optionally clears stale tool results** (superseded reads, duplicate calls,
   outdated polls, and identical successful read-only PTC programs). Clearing is
   off by default because every rewrite invalidates the cached prefix. On the
   pressure path only the priced planner can write: the shipped unconditional
   tool-result pruner is not called.

## Summary modes and routing

`summary.mode` supports:

- `curator`: the evidence-backed structured prompt.
- `augment`: the shipped-style basic prompt with the deterministic evidence and
  memory ledger included **before** the model call.
- `basic`: the shipped-style prompt without the evidence sheet.

All three modes use the same live effective configuration, resolved once for the
routed provider/model. A per-route policy may set `thresholdTokens`,
`headroomTokens`, `retainTokens`, `maxTokens`, `summarizationProvider`,
`summarizationModel`, `compactionRetries` and `maxOverflowRetries`; the
curator-only keys are stripped before the table is passed to the base engine.
`summarizationProvider` and `summarizationModel` must be empty together or set
together. An incomplete live edit keeps the previous effective route and reports
a warning instead of silently sending evidence to another provider.

## Defaults

| Knob | Default | Meaning |
|---|---|---|
| `thresholdTokens` | `300000` | One absolute trigger, capped by the usable window budget. `0`/`null` compacts only at that budget. Live settings raise values below 10,000 and values not above the target. |
| `targetTokens` | `120000` | Desired post-checkpoint working set. Selection retains approximately `targetTokens - expectedSummaryTokens`; after one checkpoint the loop stops once below the hard trigger, even if protection prevented exact target attainment. |
| `retainTokens` | `24000` | Minimum recent tail kept verbatim, scaled down to a third of the trigger on small windows. |
| `retainToolResults` | `3` | Last N tool results kept whole, with a balanced cut. |
| `minShadowTokens` | `60000` | Minimum useful rewrite size, clamped to half the trigger on small windows. |
| `maxRounds` | `1` | Checkpoint writes allowed in one pressure check. Values above one are an explicit compatibility/experimentation choice. |
| `headroomTokens` | `32768` | Completion reserve subtracted from the usable window. |
| `maxTokens` | `16384` | Effective summary output cap, further limited by the summary target's remaining context capacity. |
| `clear.enabled` | `false` | Enables priced deterministic clearing between checkpoints. |
| `clear.minClearTokens` | `40000` | Standard clearing saving floor, applied before the per-pass replacement cap. |
| `clear.ptcMinClearTokens` | `2000` | Independent PTC clearing saving floor. |
| `memory.enabled` | `true` | Append and carry the deterministic ledger. |
| `memory.maxTokens` | `8000` | Token-metered ledger budget. Exceeding it with protected facts stops the checkpoint. |
| `memory.requireCoverage` | `true` | Require the generated summary to cite every protected `[ID]`; one corrective retry, then fail closed. |
| `focus.enabled` | `true` | Emit one focus card per checkpoint epoch (and once on first use). |
| `focus.maxChars` | `1600` | Character budget for the card. |
| `focus.includeResume` | `true` | Include the last calls before the checkpoint in the new epoch's card. |
| `focus.includePtcDispatch` | `true` | Use PTC sub-calls; when off, use direct calls including the wrapper. |

Settings edits are explicit user overrides layered over the preset. Fields the
user never edited keep preset values; schema defaults describe the form. The
settings page exposes memory controls and integer validation. **Reset all**
clears overrides and returns unmodified fields to preset values (not schema
defaults).

`focus.ptcWindowEvents` and the standard 600-event scan window remain accepted
in the config for compatibility but no longer limit the card: the incremental
projection scans the log once per session and then only new events.

## Cache, cost and evidence

The defaults are **initial policy values, not measured guarantees**. The older
300k/120k/40k observations were environment-specific. Before claiming a cache
or quality benefit on a route, measure it:

- between checkpoints, only appended messages and tool results should change;
  system messages, tools and the existing prefix must remain byte-stable;
- one pressure check performs at most one cache-invalidating checkpoint by
  default, and clearing is off unless explicitly enabled;
- structured `[context-curator] {"event":"checkpoint",...}` log records include
  before/after pressure, target, estimated and actual summary size, duration and
  provider-reported usage; an absent field was not reported by the provider;
- provider cache prices, hit rates and quality remain deployment measurements.
  `npm run bench` is an offline structural replay and does not invent them.

Use `node scripts/bench.mjs --logs <engine-log.jsonl>` to aggregate checkpoint
savings and target attainment from structured log records.

The bundled offline replay makes the tradeoff explicit: keeping a ~120k target
instead of cutting to the ~24k retention tail triggers more checkpoints over the
same growth (for example 8 versus 5 in the 1M structural case). More recent
detail is retained, but each additional cut invalidates more cached prefix.
Choose the target using real cache and quality data rather than assuming the
larger working set is free.

Every summary call replays the conversation prefix and appends the instruction
and evidence after it. The summary output cap is clamped to the summary route's
remaining window. A truncated summary is retried once with a doubled cap within
that limit; otherwise it fails closed.

## Clearing and PTC

Clearing candidates are priced through the token meter. Each category's floor
is checked against the saving of the replacements actually selected under
`maxReplacementsPerPass`; a category that misses is dropped and the remaining
eligible category is retried, so earlier candidates cannot starve it. Each
replacement and its shadow-price marker are one atomic batch.

- A later failed or non-text call never supersedes an earlier successful result.
- A later partial `read` never supersedes a whole-file read.
- Only identical, successful, settled, read-only PTC `run_code` programs with
  **identical normalized results** can clear an older duplicate. Same code with
  a different result is retained.
- The pressure path never calls the shipped `toolResultPruner`. Model-switch and
  overflow recovery are inherited from the base engine and keep the base
  pruner/limits; they are separate from the curated pressure path.
- Inner PTC dispatch results are log-only and are never cleared or priced as
  model-visible tokens.

Clearing remains off by default. Enabling it authorizes both a clearing pass
before a checkpoint and the base engine's independent behavior for model-switch
and overflow recovery.

## Install and verify

Install a **packed copy**, never a linked checkout:

```powershell
$profile = "$env:USERPROFILE\.dsh\profiles\desktop"
npm run pack
New-Item -ItemType Directory -Force "$profile\vendor" | Out-Null
Copy-Item .\dist\hchenx-dsh-context-curator-0.4.0.tgz "$profile\vendor\"
dsh plugin --profile desktop add "file:$profile\vendor\hchenx-dsh-context-curator-0.4.0.tgz"
```

Use the same tarball from **Plugins → Add plugin**. The package is a real copy
under the profile; do not install the checkout or add a `node_modules` junction
inside it. After replacing the bundle, remove the old dependency, rebuild and
add the new tarball. Select **整理模式** in agent-preset settings and start a new
session.

Tests use Node's built-in runner and the installed DSH packages through
`DSH_ROOT` (the default resolver looks in the current Windows global npm path):

```powershell
npm test
npm run bench
npm run pack
```

CI runs unit and upstream-contract tests on Windows and Linux with DSH
0.3.0-rc.2, then builds the tarball. Manual `/compact` still uses the shipped
transaction and does not include the PTC dispatch evidence or this memory
ledger.

## Layout

```text
index.js / settings.js      host settings service and live overrides
client.js                   locale-aware settings form
engine.js                   curator engine on top of BasicCompactionEngine
config.js / policy.js       validation, effective config, budget and range math
plan-clear.js               pure clearing planner
clear-apply.js              atomic priced replacements
evidence.js                 deterministic evidence sheet
memory.js                   durable memory ledger and coverage checks
summarize.js                all summary modes, routing, capacity and evidence
focus.js / focus-render.js  per-epoch incremental focus anchor
ptc.js                      PTC dispatch facts and read-only classification
test/                       unit, integration and upstream-contract tests
scripts/bench.mjs           offline structural replay and log aggregation
scripts/pack.mjs            tarball helper
```

Repository: <https://github.com/HChenX/dsh-context-curator>

## License

[MIT](LICENSE) © 2026 HChenX. The agent-preset composition is derived from the
DSH `ptc` preset under MIT; see [NOTICE](NOTICE).
