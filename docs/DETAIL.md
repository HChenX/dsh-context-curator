# Context curator

Cache-first, tiered context management for DeepSeek Harness. It replaces the
shipped `compaction-basic` backend inside one agent preset (`curator`) and adds
a tail focus card.

## What it does

1. **Measures** the current request pressure with `ctx.tokenMeter` before every
   step. Below the trigger it writes nothing at all.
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
| `thresholdRatio` | `0.42` | Window fraction ceiling for the trigger. |
| `thresholdTokens` | `400000` | Absolute working-set ceiling; the effective trigger is the smaller of the two. Set `null` for pure ratio behavior. |
| `targetTokens` | `120000` | Post-checkpoint pressure target (also capped at half the trigger). |
| `retainTokens` | `24000` | Recent tail kept verbatim. |
| `retainToolResults` | `3` | The last N tool results are kept whole, even when the token tail is smaller. |
| `minShadowTokens` | `40000` | Never rewrite the surface for less than this. |
| `clear.enabled` | `false` | Deterministic stale-result clearing between checkpoints. |
| `clear.clearAtTokens` | `300000` | Pressure at which clearing would start, when enabled. |
| `summary.mode` | `curator` | `curator`, `augment` (base summary + evidence), or `basic`. |
| `summary.language` | `auto` | Follow the dominant language of the user's messages. |
| `protectLastUserMessage` | `true` | Keep the latest user message out of a replaced span when that still leaves a useful span; otherwise the summary carries it verbatim. |
| `focus.includeResume` | `true` | Emit one resume card right after a checkpoint, listing the last three tool actions. |
| `keepCurrentTurn` | `false` | Set `true` to forbid compacting the open turn. |

## Why these numbers (cache-first)

The first test run measured the cost of rewriting too often: 18 large tool
outputs caused **five prune passes**, and the provider cache hit rate fell from
about **99% to 70%**. Every rewrite invalidates the cached prefix from the
changed node to the end, so a 40k-token clearing cadence is far more expensive
than one large checkpoint.

The tuned policy therefore:

- writes nothing below `min(0.42 × window, 400k)`; on a 1M window that is one
  checkpoint per ~280k tokens of growth instead of every ~120k;
- never runs a prune-only pass by default, so between checkpoints every request
  keeps its cached prefix;
- keeps the target at 120k so the post-checkpoint context is small enough that
  the one re-prefill is cheap;
- retains the last 24k tokens verbatim and never shadows the latest user
  message.

Measured on a 1M-window route: the summarizer call reused **85,120 of 86,552
input tokens from cache (98.4%)**, because the evidence sheet is appended after
the replayed conversation prefix.

When junk growth matters more than cache stability, enable clearing with
`clear.enabled: true` and keep `clearAtTokens` close to the trigger (for
example 350k) so at most one extra pass lands per cycle.

## Settings menu

The bundle declares a profile-level `curator-settings` row. Open **Plugins**,
select the **Context Curator** bundle, open the `curator-settings` row and
choose **Configure**: the official page renders the form from the row's
`Config` schema. Every field is `.volatile()`, so saving a value updates the
running service in place; the engine reads it on the next pressure check and
the focus card reads it on the next render, with no DSH restart.

The form covers the trigger (`thresholdRatio`, `thresholdTokens`), the
post-checkpoint target and retention (`targetTokens`, `retainTokens`,
`retainToolResults`), the summary (`maxTokens`, `summaryMode`,
`summaryLanguage`, `evidenceMaxTokens`), clearing (`clearEnabled`,
`clearAtTokens`, `minClearTokens`, `minResultChars`) and the focus card
(`focusEnabled`, `focusMaxChars`, the `include*` switches).

The `整理模式` preset inherits these settings. The `整理模式（测试）` preset sets
`inheritSettings: false`, so the benchmark keeps its 65k trigger regardless of
the menu.

## Surviving the compaction cliff

A checkpoint is lossy by design, so the plugin makes recovery cheap instead of
pretending nothing is lost:

- `retainToolResults` keeps the last few tool results whole. A large file read
  cannot be cut in half just because the token tail was smaller, and the cut
  still moves to a balanced tool-call/result boundary.
- Immediately after a checkpoint, the focus card grows a
  `Resume after checkpoint:` block listing the last three tool actions
  (`read src/x.js`, `pwsh node --test (error)`), so the model knows what it was
  doing before re-reading anything. The card is emitted once per checkpoint and
  stays in the log.
- The summary's evidence sheet already carries verbatim user directives, the
  file ledger, commands, and error strings, so the contract survives even when
  file bodies do not.
- In the production preset the trigger is 400k and the post-checkpoint target
  is 120k, leaving ~280k of headroom: a re-read after a checkpoint cannot
  immediately trigger another one.
- Manual `/compact` keeps the shipped behaviour (a deep cut that keeps only the
  last unit); `retainToolResults` and `protectLastUserMessage` apply to the
  automatic pressure checkpoints.

## Safety properties

- The system prompt (surface node 0), the tools, and the skill catalog are never
  inside a replaced span.
- The last user message is kept out of a replaced span when the remaining span
  is still useful; a single old instruction at the head of a long turn does not
  block compaction, and the summary quotes it verbatim instead.
- Tool-call/result pairs are never split.
- No write happens while another compaction transaction holds the lock.
- The summary is shrink-validated by the shipped transaction; a failing summary
  leaves history untouched.

## How to use

1. The bundle is installed in the `web` profile and adds the **整理模式**
   agent preset (based on the shipped `ptc` preset) plus the **整理模式（测试）**
   test preset.
2. Open **Settings → General → Agent preset** and select **整理模式**.
3. Start a new session. Existing sessions keep the preset they started with.

`/compact` keeps working and is the way to force a checkpoint below the trigger.

## Deployment notes for this installation

- Out-of-tree bundle code imports the shipped `@deepseek-ai/*` packages, so the
  bundle carries a `node_modules/@deepseek-ai` junction to the installation.
  Keep that junction inside the bundle only. Do **not** add a second one under
  `<profile>/node_modules`: it makes the host load its own packages through the
  profile path, so their sibling dependencies (`koffi`, `zod`, …) can no longer
  be resolved and every subprocess tool fails with `Cannot find module 'koffi'`.
- The `整理模式` preset is a copy of the shipped `ptc` preset with this
  bundle's compaction backend. After a DSH upgrade, compare it with the shipped
  preset and re-install if the plugin list changed.
- `curator-bench` is a test-only preset with a 90k trigger, used to force
  compaction inside a short realistic coding session. Do not use it for daily
  work.

## Limits

- Each checkpoint invalidates the prefix cache once; the hit rate recovers as
  the conversation continues, so longer cycles mean higher average hit rates.
- The evidence sheet is deterministic and heuristic; the model still writes the
  actual checkpoint.
- Cross-session memory is out of scope for this version.

## Rollback

Switch the agent preset back to `cordis`, or disable the bundle's row in
**Plugins**. No session data is modified by uninstalling.
