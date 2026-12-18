# Context Curator

A standalone context-compaction provider for DeepSeek Harness (DSH). Curator owns pressure, model-switch, overflow and manual compaction end to end, then keeps durable memory and a short focus card across checkpoints. Its runtime paths never call DSH's native compaction, pruning or image-offload engines.

## Install

```powershell
npm run pack
dsh plugin --profile desktop add "file:$PWD\dist\hchenx-dsh-context-curator-0.7.0.tgz"
```

Installing the bundle enables it automatically. The bundle patch disables the root native context providers. On startup, Curator replaces verified compaction groups in loaded agent presets, or mounts one guarded root engine in a preset-free profile. Existing agents keep their old revision until restarted.

Takeover is fail-closed: if a preset is incompatible or an update cannot be applied, Curator disables the native backends it can safely rewrite instead of handing compaction back to native. Health reports `failClosed` and any remaining `nativeResidual` (for example, when the host rejects an update or a third party changes the declaration). Teardown, disable and uninstall restore the original declarations.

## Behavior

- Compaction prices DSH's claimed messages and model estimates, not provider-exact wire counts. Settings and routing are frozen per transaction; model switches price the destination route. Provider overflow remains the final recovery boundary.
- A versioned transaction sidecar records intent before summarization and the validated result before the summary, replacement and close batch. Commit requires a confirmed `sessions.flush`. Recovery validates existing markers, appends only the missing suffix, and isolates contradictory evidence for operator review. A crash-closed turn with no landed summary/replacement is downgraded to a retryable failure rather than blocking the session forever.
- Oversized inputs are summarized in stages. Clipped material is written to an omission record first and the checkpoint carries a manifest or preview with a `context_recall` pointer. Deleted/superseded facts and forgotten sessions remain unavailable to recall.
- Memory distinguishes binding user/operator directives from observations. It is deliberately conservative: only explicit standing language is promoted automatically; ambiguous text stays a request. Every active directive, goal, todo or error is either resident or listed by exact ID in the memory ledger, and can be paged with `context_recall id=<id>` / `factOffset`.
- State is versioned and integrity-checked. Legacy v1 memory, focus, staging and tombstone files migrate after a backup; corrupt or newer files fail explicitly. A per-session writer lease coordinates private-state writers, and deleting a session writes a tombstone before removing its private state.

## Settings and data

Defaults: checkpoint at 53% of the working budget, target 21%, retain the last 4%, minimum rewrite span 11%; clearing is off; memory and focus are on. Percentages are shares of the model window after output reservation and a 5% safety margin. Invalid combinations and mistyped fields are rejected without changing the persisted value.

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

Tests and host checks use throwaway profiles and send no model requests. `verify:browser` needs the devDependencies installed and Edge/Chrome.

Curator does not modify DSH source or the real user profile. It does not provide provider-exact token counts, host-issued fencing, ownership while unloaded, instant switching for running agents, or an atomic host-wide boot barrier. A crash after a model call but before persisting a validated result can repeat that call without committing a partial summary; contradictory or unverifiable state requires operator review. A preset changed by a third party, or a host that rejects every update, cannot be disarmed automatically and remains visible in health. Retained old revisions continue using their original backend until released. Large memory and omission logs are scanned linearly; review their size in long-lived sessions.

## License

[MIT](LICENSE) © 2026 HChenX. Historical attribution remains in [NOTICE](NOTICE).
