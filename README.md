# Context curator for DeepSeek Harness

A cache-first, tiered context manager for [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness).
It replaces the shipped `compaction-basic` backend inside one agent preset and
adds a tail focus card, so long coding sessions keep their instructions,
decisions, and recent work without rewriting history on every few turns.

Version `0.2.5` adds one-click reset and JSON import/export to the live settings
page, and corrects the settings guide's clearing pressure example. It keeps the
0.2.4 pressure and packaging fixes: a route whose effective trigger is below the
absolute ceiling compacts on time, standard and PTC clearing floors are
independent, preset values remain until a user overrides a field, PTC evidence
is isolated per session, and the pack/install path is reproducible.

## What it does

1. **Measures** request pressure with `ctx.tokenMeter` before every step. Below
   the clearing pressure (or the trigger, when clearing is off) it writes
   nothing.
2. **Checkpoints** the oldest safe span when pressure reaches the trigger. The
   summary is driven by a deterministic evidence sheet: verbatim user
   directives, exact file paths, commands, and error strings. It stops as soon
   as pressure is back under the trigger, not after an arbitrary number of
   extra cuts.
3. **Anchors** the next steps with a short focus card (goal, open todos, recent
   files, last user instruction) appended at the tail; it never invalidates the
   provider's prefix cache. The last instruction is found across the whole open
   turn, even when a tool-heavy turn is longer than the recent scan window.
4. **Survives the compaction cliff**: the last `retainToolResults` tool results
   stay whole, and the runtime-context snapshot right after a checkpoint grows
   a resume block listing the last three tool calls made before it.
5. **Optional clearing** of stale tool results (superseded reads, duplicate
   calls, outdated polls). Off by default: every rewrite costs a cache
   invalidation. A failed or partial later call never supersedes an earlier
   successful result, and each shadow-price marker is committed atomically with
   its replacement.

## PTC mode

Both shipped presets are based on the `ptc` preset, so the model only sees
`run_code`. Nested `read`/`grep`/`glob` calls are execution-local and are never
replayed into context; they survive only as log-only `tool/ptc-dispatch(-start)`
events. The curator therefore:

- builds the focus card's todos, recent files, errors and resume actions from
  PTC dispatch events instead of the `run_code` wrapper;
- adds PTC dispatch facts (files, commands, errors) to checkpoint evidence;
- clears only **older duplicate results of identical, successful read-only
  `run_code` programs**. Mixed, mutating, failed, unique, or current-turn
  programs are never cleared;
- never tries to clear inner read results: they are not in context, so clearing
  them would have no token benefit.

PTC clearing has its own `clear.ptcMinClearTokens` floor because `run_code`
results are usually small. The full behavior, parameter recommendations for 1M
and 2M windows, and troubleshooting live in
[`docs/PTC-TUNING.md`](docs/PTC-TUNING.md).

## Defaults

| Knob | Default | Meaning |
|---|---|---|
| `thresholdRatio` / `thresholdTokens` | `0.42` / `400000` | Effective trigger is the smaller of the ratio, the pressure budget, and the absolute ceiling; `0` (or `null`) means the ratio alone. The engine raises a non-zero trigger below `10000`, and a trigger at or below the target above that target, to avoid a checkpoint storm; the settings page reports both adjustments. |
| `targetTokens` | `120000` | Desired post-checkpoint working set (also capped at half the trigger). |
| `retainTokens` | `24000` | Recent tail kept verbatim, scaled down to a third of the trigger on small windows. |
| `minShadowTokens` | `40000` | Never rewrite the surface for less, scaled down to half the trigger on small windows. |
| `retainToolResults` | `3` | Last N tool results kept whole, with a balanced cut. |
| `clear.enabled` | `false` | Deterministic clearing between checkpoints; `clear.minClearTokens` floors standard clearing. |
| `clear.ptcDuplicatePrograms` | `true` | PTC: clear older duplicate results of identical, successful read-only `run_code` programs. |
| `clear.ptcMinClearTokens` | `2000` | PTC: separate saving floor for duplicate `run_code` results. |
| `summary.includePtcEvidence` | `true` | Include PTC dispatch files/commands/errors in checkpoint evidence. |
| `focus.includePtcDispatch` | `true` | Build the focus card from PTC sub-calls instead of the `run_code` wrapper. |
| `focus.ptcWindowEvents` | `1200` | PTC focus scan window. |
| `summary.mode` | `curator` | `curator`, `augment`, or `basic`. `maxTokens` applies to curator mode; `basic`/`augment` use the preset baseline. |
| `summary.language` | `auto` | Follow the dominant language of user messages. |
| `focus.includeResume` | `true` | Resume block in the first runtime-context snapshot after each checkpoint. |

The full contract lives in [`docs/DETAIL.md`](docs/DETAIL.md). Settings values
are sanitized with visible warnings for unsafe combinations (low trigger,
trigger at/below target, retention shadow larger than target, high tool-result
retention, high headroom, clearing pressure at/below target, and a zero clearing
floor); the engine logs the same guardrail notes once per changed combination.
The page also provides **Reset all**, **Export JSON**, and **Import JSON**
(paste or file). Import applies recognized fields immediately, ignores unknown
fields, and reports type/range/option errors before writing anything. `Reset all`
clears every user override and restores the schema defaults: window ratio
`0.42` and absolute trigger `400000` tokens. Those are display defaults; fields
still without an override continue to use the preset values.

Settings are **explicit user overrides** layered over the preset row. A field
the user never edited keeps the preset value; the schema defaults only describe
the display form. The standard `clear.minClearTokens` and PTC
`clear.ptcMinClearTokens` floors are independent: one category meeting its floor
does not authorize clearing the other category.

## Why these numbers (cache-first)

The policy was tuned after observing that rewriting too often is expensive:
repeated prune passes dropped the provider cache-hit rate sharply. The numbers
below describe one local measurement on a 1M-window route; they are **historical
and environment-specific**, not a guarantee, and this repository does not ship
the original benchmark harness.

- Below the checkpoint trigger `min(0.42 × window, pressure budget, 400k)` the
  checkpoint path writes nothing; when clearing is enabled it may act earlier at
  `clearAtTokens`. On a 1M window this is roughly one checkpoint per 280k tokens
  of growth.
- It never runs a prune-only pass on the pressure path by default, so between
  checkpoints every request keeps its cached prefix (a model switch or an
  overflow recovery still runs the shipped pruner).
- The target is 120k so the post-checkpoint context is small enough that the
  one re-prefill is cheap.
- The last 24k tokens stay verbatim and the latest user message is never
  shadowed when a useful span remains.

Two derived floors keep the same policy usable below a 1M window: the verbatim
tail is clamped to a third of the resolved trigger and the minimum shadow span
to half of it.

The summarization instruction is appended after the replayed conversation
prefix, so the provider can reuse the warm prefix up to that instruction; the
instruction and evidence sheet are the only novel input.

When junk growth matters more than cache stability, enable clearing with
`clear.enabled: true` and keep `clearAtTokens` close to the trigger (for
example 350k) so at most one extra pass lands per cycle.

## Layout

```
index.js            package root: the profile-level settings row (service form,
                    provides ctx.curatorSettings) whose browser half opens the form
client.js           browser half: locale-aware `plugins.row.config` page
engine.js           CuratorEngine extends BasicCompactionEngine (mounted as ./engine)
settings.js         live settings service (ctx.curatorSettings), merge and guardrails
config.js           defaults and validation
policy.js           pressure budgets and range selection
ptc.js              PTC dispatch facts, read-only run detection, evidence adapter
plan-clear.js       deterministic clearing planner (pure)
clear-apply.js      atomic durable replacements for clearing
evidence.js         evidence sheet for the summarizer (pure)
summarize.js        evidence-backed summarization (with a MAX_TOKENS retry)
focus.js            runtime focus card and post-checkpoint resume card
focus-render.js     pure focus-card rendering
cordis.patch.yml    preset declarations (curator, curator-bench)
scripts/            host-package linker, session inspector, pack and verification helpers
locale/ icon.svg docs/

`docs/PTC-TUNING.md` is the PTC-specific behavior and parameter guide.
```

## Install

Build and verify the package, install it into a profile, then link the host
packages **inside the installed copy**:

```powershell
npm run pack
npm run verify:pack
dsh plugin --profile web add "file:$((Get-Location).Path)\dist\local-dsh-context-curator-0.2.5.tgz"
node "$env:USERPROFILE\.dsh\profiles\web\node_modules\@local\dsh-context-curator\scripts\link-host.mjs"
npm run verify:install
```

The bundle imports the shipped `@deepseek-ai/*` packages at runtime. The link
script finds the installation (or respects `DSH_HOST_PACKAGES` / `DSH_ROOT`) and
creates `node_modules/@deepseek-ai` as a junction inside the installed bundle.
Running it in the checkout only helps local tests; it does not travel inside the
tarball. Do **not** add a host-package junction under the profile: it makes the
host load its own packages through the profile path, so their sibling
dependencies (`koffi`, `zod`, …) can no longer be resolved and every subprocess
tool fails with `Cannot find module 'koffi'`.

Then select the **整理模式** preset in Settings → General → Agent preset and
start a new session. The benchmark preset appears as **整理模式（测试）**.

The package pins `engines.dsh` to the verified `0.2.2-rc.5`. It uses private
Harness contracts, so a Harness upgrade is an explicit re-validation step, not
an automatic range upgrade.

## Local development

The test suite and changelog are part of this checkout; only runtime files,
locale/icon assets, docs, scripts, and the changelog are packed. In the checkout:

```powershell
npm test
npm run test:coverage
npm run check:preset
npm run verify:pack
```

`pretest` runs `scripts/link-host.mjs`; no manual junction knowledge is needed.
`verify:pack` packs the tarball, installs it into a temporary prefix, links the
host packages, and imports both package roots. `npm run verify:install` checks an
installed profile's version, shipped-file hashes, host-package junction, profile
dependency source, and pinned Harness version. Neither proves the running Host
loaded the new module generation; `plugin_manager` reports that as
`restart-required`.

## Notes

- Every checkpoint invalidates the prefix cache once; the hit rate recovers on
  the next request. Between checkpoints the plugin writes nothing.
- Settings edits are explicit user overrides. A field never edited keeps the
  preset value; schema defaults are only the form's display defaults.
- The evidence sheet can include exact commands, error strings, file paths, and
  user directives. If `summarizationProvider`/`summarizationModel` names a
  different provider, that content is sent to that provider; keep the default
  route or review the data flow before switching.
- The `整理模式` preset is a copy of the shipped `ptc` preset with this
  bundle's compaction backend. After a DSH upgrade, compare the plugin list and
  reinstall if it changed.
- **Plugins → 上下文管理员 → `curator-settings` row → configure control** opens
  the live settings form (trigger, target, retention, clearing, summary, focus
  card). Values apply without a DSH restart and drive the pressure path; the
  base engine's model-switch and overflow recovery keep the preset baseline.
  The benchmark preset ignores them (`inheritSettings: false`). The page is
  available in English and Chinese and includes per-field reset, reset-all,
  JSON import/export (paste or file), and range validation. Imported values
  apply immediately; unknown keys are ignored and invalid values are rejected
  before any write.
- `modelPolicies` entries can override `thresholdRatio`, `headroomTokens`,
  `retainTokens`, `maxTokens`, and the summarization pair for one exact
  provider/model on the pressure path. The pair is applied before the
  summarization route is selected, including in `curator` mode.
- The `curator-settings` row must keep the bare package name
  `@local/dsh-context-curator`: `dsh-client-modules` composes a package's browser
  half only for that specifier, so a subpath row would hide the settings page.
  The engine the presets mount is the `./engine` subpath.
- `curator-bench` is a test-only preset with a 65k trigger used to force
  compaction in a short session.
- Manual `/compact` uses the shipped transaction directly, so its summary does
  not get the PTC dispatch evidence block; automatic pressure checkpoints do.
- `npm run inspect:session -- --latest [--workspace <text>] [--preset <id>]`
  prints compaction, prune, focus, and PTC counts for a durable session log.

Private package, not published. See [`LICENSE`](LICENSE) for the MIT terms and
the upstream preset attribution.
