# Context curator for DeepSeek Harness

A cache-first, tiered context manager for [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness). It replaces the shipped `compaction-basic` backend inside an agent preset and adds a tail focus card, so long coding sessions keep their instructions, decisions, and recent work without rewriting history on every few turns.

## What it does

1. **Measures** request pressure with `ctx.tokenMeter` before every step. Below the clearing pressure (or the trigger, when clearing is off) it writes nothing.
2. **Checkpoints** the oldest safe span when pressure reaches the trigger. The summary is driven by a deterministic evidence sheet: verbatim user directives, exact file paths, commands, and error strings.
3. **Anchors** the next steps with a short focus card (goal, todos, recent files, last user instruction) appended at the tail; it never invalidates the provider's prefix cache.
4. **Survives the compaction cliff**: the last `retainToolResults` tool results stay whole, and the runtime-context snapshot right after a checkpoint grows a resume block listing the last three tool calls made before it.
5. **Optional clearing** of stale tool results (superseded reads, duplicate calls, outdated polls). Off by default: every rewrite costs a cache invalidation.

## Defaults

| Knob | Default | Meaning |
|---|---|---|
| `thresholdRatio` / `thresholdTokens` | `0.42` / `400000` | Effective trigger is the smaller of the ratio and the absolute ceiling; `0` (or `null`) means the ratio alone. |
| `targetTokens` | `120000` | Post-checkpoint working set (also capped at half the trigger). |
| `retainTokens` | `24000` | Recent tail kept verbatim, scaled down to a third of the trigger on small windows. |
| `minShadowTokens` | `40000` | Never rewrite the surface for less, scaled down to half the trigger on small windows. |
| `retainToolResults` | `3` | Last N tool results kept whole, with a balanced cut. |
| `clear.enabled` | `false` | Deterministic clearing between checkpoints; `clear.minClearTokens` floors the pass. |
| `summary.mode` | `curator` | `curator`, `augment`, or `basic`. |
| `summary.language` | `auto` | Follow the dominant language of user messages. |
| `focus.includeResume` | `true` | Resume block in the first runtime-context snapshot after each checkpoint. |

The full contract lives in [`docs/DETAIL.md`](docs/DETAIL.md).

## Layout

```
index.js            package root: the profile-level settings row (service form,
                    provides ctx.curatorSettings) whose browser half opens the form
client.js           browser half: registers the row's `plugins.row.config` page
engine.js           CuratorEngine extends BasicCompactionEngine (mounted as ./engine)
settings.js         live settings service (ctx.curatorSettings) and merge rules
config.js           defaults and validation
policy.js           pressure budgets and range selection
plan-clear.js       deterministic clearing planner (pure)
clear-apply.js      durable replacements for clearing
evidence.js         evidence sheet for the summarizer
summarize.js        evidence-backed summarization (with a MAX_TOKENS retry)
focus.js            runtime focus card and post-checkpoint resume card
focus-render.js     pure focus-card rendering
cordis.patch.yml    preset declarations (curator, curator-bench)
locale/ icon.svg docs/ test/
```

## Install

Install the package as a local bundle in a DSH profile (Plugin Manager or
`dsh plugin --profile <name> add <dir>`), then select the **整理模式** preset in
Settings → General → Agent preset and start a new session. The benchmark preset
appears as **整理模式（测试）**.

The bundle imports the shipped `@deepseek-ai/*` packages at runtime. Keep a
`node_modules/@deepseek-ai` junction to the installation **inside the bundle**;
do not add one under the profile, because it breaks the host's own dependency
resolution (`koffi`, `zod`, …).

## Test

```powershell
node --test --experimental-test-isolation=none
```

`--experimental-test-isolation=none` is needed when the shell sandbox blocks job
objects. The tests cover the pure decision modules (policy, clearing plan and
its priced gate, evidence, focus rendering, summary routing) and config and
settings validation.

## Notes

- Every checkpoint invalidates the prefix cache once; the hit rate recovers on
  the next request. Between checkpoints the plugin writes nothing.
- The `整理模式` preset is a copy of the shipped `ptc` preset with this
  bundle's compaction backend; after a DSH upgrade, compare the plugin list and
  reinstall if it changed.
- **Plugins → 上下文管理员 → `curator-settings` row → configure control** opens
  the live settings form (trigger, target, retention, clearing, summary, focus
  card). Values apply without a DSH restart and drive the pressure path; the
  base engine's model-switch and overflow recovery keep the preset baseline.
  The benchmark preset ignores them (`inheritSettings: false`).
- `modelPolicies` entries can override `thresholdRatio`, `headroomTokens`,
  `retainTokens`, `maxTokens`, and the summarization pair for one exact
  provider/model on the pressure path as well; curator-only knobs stay global.
- The `curator-settings` row must keep the bare package name
  `@local/dsh-context-curator`: `dsh-client-modules` composes a package's browser
  half only for that specifier, so a subpath row would hide the settings page.
  The engine the presets mount is the `./engine` subpath.
- `curator-bench` is a test-only preset with a 65k trigger used to force
  compaction in a short session.

Private package, not published.
