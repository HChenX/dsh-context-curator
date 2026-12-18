# Context Curator

A standalone context-compaction provider for DeepSeek Harness. It handles pressure checks, model-switch checks, manual compaction, overflow recovery, clearing, durable memory and focus, without delegating to a native compaction engine.

Version `0.7.0`, targeting DSH `0.3.0-rc.2`.

## Install

```powershell
npm run pack
dsh plugin --profile desktop add "file:$PWD\dist\hchenx-dsh-context-curator-0.7.0.tgz"
```

Installing the bundle enables it automatically: the bundle patch disables the root native context components and inserts the runtime.

After loader startup, the runtime replaces verified compaction groups in loaded agent presets, or mounts one guarded root engine in a preset-free profile.
Existing Agents keep their old revision until restarted.
Incompatible or concurrently changed declarations produce explicit errors, and incomplete rollback or teardown ownership is reported in health; rollback only touches content the call actually updated.
Disabling or uninstalling restores native composition for new processes.

## Behavior

- Compaction uses DSH's claimed messages and estimates, not provider-exact wire counts or host fencing.
  Settings and model policy are frozen per transaction; model switches use the destination route.
  Provider overflow remains the final recovery boundary.
- Transactions use a versioned sidecar: intent is flushed before summarization, the validated result is persisted before the summary/replacement/end batch, and `sessions.flush` confirms durability before commit.
  Recovery appends only the missing suffix, validates existing markers against the sidecar (or the complete log once every marker landed), reconstructs the real DSH surface (including tool, developer and historical replacement nodes), and fails closed on contradictory or uncertain evidence.
  Already-landed terminal records that later become corrupt are isolated through a revision-bound, backfillable integrity-checked terminal index; unproven corruption still blocks recovery.
- Hierarchical summarization persists a full omission record before clipping a source message or note, and keeps a bounded structured preview (roles, tool names, ids, argument keys/values, attachment references) in the prompt.
  Clipping is versioned so old staged notes are recomputed.
  Models can page originals through `context_recall`; omissions are local state and are not included in settings exports.
- Memory stores explicit standing user constraints, goals, todos, errors, files, operator-adopted directives and unverified candidates.
  Classification is intentionally conservative: quoted or reported text, titles and proper names, others' habits, attachment filenames and ambiguous natural language remain ordinary requests or candidates, with explicit operator operations for promotion.
  Pin, supersede, forget and promote operations are audited; deleted facts are not returned by recall.
- Memory, focus, tombstones, staging caches, omissions and transaction sidecars use versioned, integrity-checked state envelopes.
  Legacy v1 memory/focus/staging documents migrate after a backup.
  Corrupt or newer documents fail explicitly rather than being overwritten.
  A local lease coordinates curator private-state writers.
  Session deletion publishes a tombstone, removes that session's private state and blocks later Curator private-state writes and recovery for it.

## Data and settings

State lives under `$DSH_HOME/context-curator` (default `~/.dsh/context-curator`); use `--state-dir <dir>` for offline commands.
It contains `sessions/` journals and tombstones, `staging/`, `omissions/`, `focus/`, `transactions/` and `leases/`.
The settings page saves through the Host's validated config path, including budget ordering, paired summary routes and model policies; invalid combinations are rejected without changing the persisted file.
Exports are versioned JSON (`dsh-context-curator/settings`, version 1).

Memory operations run in plain Node without a booted Harness or test resolver:

```powershell
node scripts/memory.mjs list
node scripts/memory.mjs audit <session-id>
node scripts/memory.mjs pin <session-id> <fact-id>
node scripts/memory.mjs forget <session-id> <fact-id>
node scripts/memory.mjs supersede <session-id> <fact-id> "replacement text"
node scripts/memory.mjs candidate <session-id> "unverified model suggestion"
node scripts/memory.mjs promote <session-id> <candidate-id>
node scripts/memory.mjs export <session-id> <file>
node scripts/memory.mjs delete <session-id> --yes
```

Defaults: trigger at 53% of the working budget, target about 21%, retain the last 4%, minimum rewrite span 11%; clearing is off, memory and focus are on.
Focus is an advisory rebuilt cache.

## Verification and limits

```powershell
npm test
npm run pack
npm run verify:profile
npm run verify:host
npm run verify:browser
```

The checks use temporary `DSH_HOME` and profiles and send no model requests.
`verify:host` exercises the real DSH process lifecycle, direct settings validation and root fallback; `verify:browser` drives the settings page with Edge/Chrome and needs the `playwright-core` devDependency (`npm install --include=dev`).
Browser failures write diagnostics under `dist/verify-artifacts/`, which CI uploads.

Curator does not modify DSH, global installs or a real user profile.
It does not provide provider-exact token counts, host-issued fencing, ownership while the plugin is unloaded, instant revision switching for running Agents, or an atomic host-wide boot barrier.
A crash after a model call but before persisting a validated result can cause that call to be retried; no summary is committed in that case.
Recovery requires operator review for contradictory evidence or unverifiable newer schemas.
Takeover rollback or teardown may be incomplete if third-party content changes; remaining handles and unreleased ownership are reported.
Large memory and omission stores are scanned linearly and should be monitored.

## License

[MIT](LICENSE) © 2026 HChenX. Historical attribution remains in [NOTICE](NOTICE).
