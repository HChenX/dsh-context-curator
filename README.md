# Context Curator

A standalone context compaction provider for DeepSeek Harness. It owns pressure checks, model-switch checks, overflow recovery, manual compaction, clearing, memory and focus. It never calls or delegates to another compaction backend.

Version `0.7.0`, targeting DSH `0.3.0-rc.2`.

## Install and enable

```powershell
npm run pack
dsh plugin --profile desktop add "file:$PWD\dist\hchenx-dsh-context-curator-0.7.0.tgz"
```

Installing and enabling the plugin automatically claims context ownership for that profile: the bundle patch disables root-level native context providers, and the runtime binds the compaction groups in loaded presets after startup. No manual profile edit or attach command is needed. Restart DSH or reload the plugin, then create a new session; already-running sessions are not switched mid-turn. Disabling or uninstalling the plugin releases the automatic bindings.

## Behavior

- Pressure checks include committed history plus the messages already claimed for the step. Runtime context added later by downstream hooks is handled by overflow recovery. Checks protect the system head, recent work and complete tool calls; a failed or cancelled attempt leaves visible history unchanged.
- Clearing is off by default. Summary, replacement and clearing commit in one batch. An unconfirmed `flush` is never treated as durable.
- Memory is independent of summaries and keeps user directives, goals, open todos, unresolved errors and recent files. Long conversations do not archive standing directives. An omitted essential fact keeps a `context_recall` pointer.
- A damaged memory file is quarantined and rebuilt from committed log facts. Deletion writes a tombstone so facts cannot come back from the append-only log. An unavailable memory store blocks proactive rewrites; only emergency compaction above the hard limit may continue, with an explicit warning.
- Focus is an advisory projection of the log, not memory. It caches its position and tail digest and rebuilds when either no longer matches.

## Settings

By default curation starts at 53% of the working budget, targets about 21%, retains the last 4% and requires an 11% minimum rewrite span. Clearing is off; memory and focus are on. Summary language accepts `auto`, `zh` or `en`; a separate provider and model may be configured. The settings page documents the remaining options.

## Data

Memory and focus caches default to `$DSH_HOME/context-curator/{sessions,focus}`; `stateDir` overrides this. Treat them as private conversation data. Use `scripts/memory.mjs` to delete a session's private state.

## Verification and limits

Run `npm test` for component regressions. `npm run verify:profile` installs a built tarball into a throwaway real DSH profile and checks that automatic installation inserts the curator without touching the manual profile layer.

Curator does not modify DSH. Capacity uses DSH estimates, not provider-exact wire token counts; concurrent writer protection is a local plugin lease, not host-issued fencing. Automatic ownership exists only while the host loads the plugin. Preset binding edits in-memory declarations after startup, so install/reload ordering and host upgrades still need verification. This release does not claim the full industrial lifecycle contract.

## License

[MIT](LICENSE) © 2026 HChenX. Historical attribution remains in [NOTICE](NOTICE).
