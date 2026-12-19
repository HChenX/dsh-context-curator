# Context Curator

A standalone context-compaction provider for DeepSeek Harness (DSH). Curator owns pressure, model-switch, overflow and manual compaction end to end, then keeps durable memory and a short focus card across checkpoints. Its runtime paths never call DSH's native compaction, pruning or image-offload engines.

## Install

```powershell
npm run pack
dsh plugin --profile desktop add "file:$PWD\dist\hchenx-dsh-context-curator-1.0.0.tgz"
```

Installing the bundle enables it automatically. The bundle patch disables the root native context providers. On startup, Curator replaces verified compaction groups in loaded agent presets, or mounts one guarded root engine in a preset-free profile. Existing agents keep their old revision until restarted.

### Upgrading from 0.7.x

1.0 removes the separate summary provider/model settings and tightens factor validation. Remove `summarizationProvider` and `summarizationModel` from any saved `curator-runtime` configuration (including empty values), then reset or adjust saved budget overrides that violate the new rules. A profile with the removed keys fails validation with an explicit unknown-key error until they are removed.

Takeover is fail-closed: if a preset is incompatible or an update cannot be applied, Curator disables the native backends it can safely rewrite instead of handing compaction back to native. Health reports `failClosed` and any remaining `nativeResidual` (for example, when the host rejects an update or a third party changes the declaration). Teardown, disable and uninstall restore the original declarations.

## Behavior

- Compaction uses the current request's model route (there is no separate summary model) and prices DSH's claimed messages and model estimates, not provider-exact wire counts. Settings and routing are frozen per transaction; model switches price the destination route. Provider overflow remains the final recovery boundary.
- A versioned transaction sidecar records intent before summarization and the validated result before the summary, replacement and close batch. Commit requires a confirmed `sessions.flush`. Recovery validates existing markers, appends only the missing suffix, and isolates contradictory evidence for operator review. A crash-closed turn with no landed summary/replacement is downgraded to a retryable failure rather than blocking the session forever.
- Oversized inputs are summarized in stages. Clipped material is written to an omission record first and the checkpoint carries a manifest or preview with a `context_recall` pointer. Deleted/superseded facts and forgotten sessions remain unavailable to recall.
- Memory distinguishes binding user/operator directives from observations. It is deliberately conservative: only explicit standing language is promoted automatically; ambiguous text stays a request. Every active directive, goal, todo or error is either resident or listed by exact ID in the memory ledger, and can be paged with `context_recall id=<id>` / `factOffset`.
- State is versioned and integrity-checked. Legacy v1 memory, focus, staging and tombstone files migrate after a backup; corrupt or newer files fail explicitly. A per-session writer lease coordinates private-state writers, and deleting a session writes a tombstone before removing its private state.

## Settings and data

Defaults are quality-first: start a checkpoint at 20% of the full model context window, aim for a 12% post-checkpoint total (including the summary, memory, system, tool and checkpoint overhead), keep at least the newest 4% verbatim, and require a rewritten span of at least 8%; clearing is off; memory and focus are on. The low trigger keeps prompts out of the long-context degradation range before quality drops. The low target restores as much recent verbatim work as fits after the checkpoint reserve, keeps the next prompts shorter and leaves a wide trigger-to-target gap so checkpoints are infrequent and the prefix cache stays intact. Target is a budget target: a single indivisible message or protected block can leave measured context slightly above it. Trigger must fit within the window after output reservation and the 5% safety margin. Target must fit the recent-work floor plus the checkpoint reserve, and the minimum span must fit between target and trigger. Invalid combinations and mistyped fields are rejected without changing the persisted value.

Static settings validation checks the same concrete token floors and checkpoint reserve as the runtime at both a 32K reference window and a large-window horizon, so it rejects combinations that cannot fit any supported window without rejecting budgets intended only for large-context models. The routed model's actual context window remains the final authority: an infeasible combination for that window fails explicitly with the budget error and is never silently clamped.

Generated checkpoints default to English (`summaryLanguage: en`) regardless of the conversation's language. Every staged chunk, merged note, and final checkpoint is instructed to use the selected language consistently, so mixed-language transcripts do not prompt mixed-language summaries. Chinese and automatic per-session detection remain explicit settings choices. Machine-maintained data is appended below the narrative as separate top-level sections (`# Omission Manifest`, then `# Durable Context Data`), never as extra Open Threads bullets. Each generated checkpoint also starts `Current Work` with a curator-stamped UTC status line: when it was generated and the newest supplied event it covers. The model is instructed to trust the newest direct evidence in that supplied history and keep one resolved state instead of carrying superseded reads or prior-checkpoint claims forward as parallel facts. Older stored checkpoints are not retroactively rewritten.

State lives under `$DSH_HOME/context-curator` (default `~/.dsh/context-curator`); set `stateDir` in the curator row to override it. Memory can be inspected or edited offline without a running Harness:

```powershell
node scripts/memory.mjs list
node scripts/memory.mjs show <session-id>
node scripts/memory.mjs pin <session-id> <fact-id>
node scripts/memory.mjs forget <session-id> <fact-id>
node scripts/memory.mjs supersede <session-id> <fact-id> "replacement text"
node scripts/memory.mjs delete <session-id> --yes
```

## Verification and limits

```powershell
npm test
npm run pack
npm run verify:profile
npm run verify:host
npm run verify:browser
```

Run these commands from a source checkout; the installed plugin tarball contains only the runtime files and the offline memory/bench helpers. Tests and host checks use throwaway profiles and send no model requests. `verify:browser` needs the devDependencies installed and Edge/Chrome.

Curator does not modify DSH source or the real user profile. It does not provide provider-exact token counts, host-issued fencing, ownership while unloaded, instant switching for running agents, or an atomic host-wide boot barrier. A crash after a model call but before persisting a validated result can repeat that call without committing a partial summary; contradictory or unverifiable state requires operator review. A preset changed by a third party, or a host that rejects every update, cannot be disarmed automatically and remains visible in health. Retained old revisions continue using their original backend until released. Large memory and omission logs are scanned linearly; review their size in long-lived sessions.

## License

[MIT](LICENSE) © 2026 HChenX. Historical attribution remains in [NOTICE](NOTICE).
