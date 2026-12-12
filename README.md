# Context curator for DeepSeek Harness

A cache-first, tiered context manager for [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness). It replaces the shipped `compaction-basic` backend inside an agent preset and adds a tail focus card, so long coding sessions keep their instructions, decisions, and recent work without rewriting history on every few turns.

## What it does

1. **Measures** request pressure with `ctx.tokenMeter` before every step. Below the trigger it writes nothing.
2. **Checkpoints** the oldest safe span when pressure reaches the trigger. The summary is driven by a deterministic evidence sheet: verbatim user directives, exact file paths, commands, and error strings.
3. **Anchors** the next steps with a short focus card (goal, todos, recent files, last user instruction) appended at the tail; it never invalidates the provider's prefix cache.
4. **Survives the compaction cliff**: the last `retainToolResults` tool results stay whole, and one resume card after each checkpoint lists the last three tool actions.
5. **Optional clearing** of stale tool results (superseded reads, duplicate calls, outdated polls). Off by default: every rewrite costs a cache invalidation.

## Defaults

| Knob | Default | Meaning |
|---|---|---|
| `thresholdRatio` / `thresholdTokens` | `0.42` / `400000` | Effective trigger is the smaller of the ratio and the absolute ceiling. |
| `targetTokens` | `120000` | Post-checkpoint working set (also capped at half the trigger). |
| `retainTokens` | `24000` | Recent tail kept verbatim. |
| `retainToolResults` | `3` | Last N tool results kept whole, with a balanced cut. |
| `clear.enabled` | `false` | Deterministic clearing between checkpoints. |
| `summary.mode` | `curator` | `curator`, `augment`, or `basic`. |
| `summary.language` | `auto` | Follow the dominant language of user messages. |
| `focus.includeResume` | `true` | One resume card right after each checkpoint. |

The full contract lives in [`docs/DETAIL.md`](docs/DETAIL.md).

## Layout

```
index.js            plugin entry (service-form, provides ctx.compaction)
engine.js           CuratorEngine extends BasicCompactionEngine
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
objects. The tests cover the pure decision modules (policy, clearing plan,
evidence, focus rendering) and config validation.

## Notes

- Every checkpoint invalidates the prefix cache once; the hit rate recovers on
  the next request. Between checkpoints the plugin writes nothing.
- The `整理模式` preset is a copy of the shipped `ptc` preset with this
  bundle's compaction backend; after a DSH upgrade, compare the plugin list and
  reinstall if it changed.
- **Plugins → Context Curator → `curator-settings` → Configure** opens the
  live settings form (trigger, target, retention, clearing, summary, focus
  card). Values apply without a DSH restart; the benchmark preset ignores them
  (`inheritSettings: false`).
- `curator-bench` is a test-only preset with a 65k trigger used to force
  compaction in a short session.

Private package, not published.
