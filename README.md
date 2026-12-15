# Context curator for DeepSeek Harness

Context curator extends the compaction service that a mode already uses. It
shortens long conversations, keeps a small memory of important instructions and
decisions, and leaves current work intact. It works with standard, PTC, chat,
minimal, custom and subagent sessions; each mode keeps its own tools, prompt and
compaction backend.

Version 0.4.0 targets DSH 0.3.0-rc.2.

## What it does

- Starts when the routed model's working budget reaches a configured percentage.
  Budgets scale with the model window instead of using fixed token counts.
- Replaces an older conversation span with a checkpoint. The newest tool result
  is kept whole; older tool results are kept while they fit the retention budget.
- Caps checkpoint overhead with evidence extracted from the removed span: user
  instructions, failures, commands and touched files.
- Optionally appends a memory block containing full user constraints, open
  todos, unresolved errors, the current goal and file paths. If protected items
  do not fit, the checkpoint fails instead of dropping them.
- Adds a short focus card that stays fixed until the next checkpoint, so it does
  not leave a new runtime message after every file or todo change.
- Optionally clears stale tool results. This is off by default because every
  rewrite invalidates the provider's cached prefix.

The runtime attaches to agents created after it starts. Existing live agents are
not changed. A mode without a compatible compaction service is skipped.

## Install

Install a packed copy, not a linked checkout:

```powershell
$profile = "$env:USERPROFILE\.dsh\profiles\desktop"
npm run pack
New-Item -ItemType Directory -Force "$profile\vendor" | Out-Null
Copy-Item .\dist\hchenx-dsh-context-curator-0.4.0.tgz "$profile\vendor\"
dsh plugin --profile desktop add "file:$profile\vendor\hchenx-dsh-context-curator-0.4.0.tgz"
```

You can use the same tarball from **Plugins → Add plugin**. Replace the package
by removing the old dependency, adding the new tarball and restarting DSH. No
preset needs to be selected or changed.

## Settings

Settings are the fields of the `curator-runtime` row and appear at the top of
the plugin detail page.

| Field | Default | Meaning |
|---|---:|---|
| Organize conversations automatically | on | Use the curator when the mode provides compaction |
| Short-session test | off | Overlay lower factors for quick checks |
| Clear stale tool results | off | Remove superseded or duplicate tool output |
| Keep key memory | on | Append and validate the memory block |
| Show the context card | on | Add the focus card to runtime context |
| Start at (%) | 53 | Share of the working budget before a checkpoint |
| Target after a checkpoint (%) | 21 | Desired share used after rewriting a span |
| Recent work kept (%) | 4 | Verbatim tail protected from rewriting |
| Smallest span to rewrite (%) | 11 | Minimum amount removed by one checkpoint |
| Summary language | auto | `auto`, `zh` or `en` |
| Summary provider / model | empty | Optional route for summary requests |

Test mode uses the factors 12% trigger, 5% target, 4% retained and 3% minimum
span. Turn it off for normal work.

## Budget factors

For a model with context window `W` and an `R`-token output reservation:

```text
safety    = 5% of W
available = W - R - safety
trigger   = available × start%
target    = available × target%
retain    = available × recent%
minSpan   = available × minimum%
```

The same factors apply to every mode. Clearing floors, summary output, evidence
and memory sizes are derived from the trigger or target as percentages; they are
not separate token settings. Changing the model or output reservation changes
the token values, not the stored factors.

The defaults are calibrated for a 1M window with a 384k output reservation:
566k working budget, a 300k trigger, 119k target, 22.6k recent tail and 62k
minimum span. Other model windows scale by the same formulas.

Per-route `modelPolicies` may override all four factors. They must set all four
together and use the same percentage fields. `excludePresets` can skip specific
presets by id.

## Run and test

```powershell
npm test
npm run bench
```

`npm test` covers policy math, clearing, memory, focus, summarization and DSH
integration contracts. `npm run bench` replays structural workloads; it does not
measure provider quality or real cache prices.

## Documentation

- [Behavior reference](docs/BEHAVIOR.md): runtime, budgets, clearing, checkpoints, PTC and failure rules.
- Plugin detail image: [English](docs/DETAIL.md) / [Chinese](docs/DETAIL.zh.md).

Repository: <https://github.com/HChenX/dsh-context-curator>

## License

[MIT](LICENSE) © 2026 HChenX. Historical preset-composition attribution remains
in [NOTICE](NOTICE).
