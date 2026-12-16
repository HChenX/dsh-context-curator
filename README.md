# Context Curator

A standalone context compaction provider for DeepSeek Harness. It owns pressure checks, model-switch checks, overflow recovery, manual compaction, clearing, memory and focus. It never calls or delegates to another compaction backend.

Version `0.7.0`, targeting DSH `0.3.0-rc.2`.

## Install and enable

```powershell
npm run pack
dsh plugin --profile desktop add "file:$PWD\dist\hchenx-dsh-context-curator-0.7.0.tgz"
node scripts/provision.mjs attach --profile desktop
```

Installing only adds settings. **Attach** is what replaces the profile's native compaction provider and independent context mutators with Curator. Attach requires a writable, empty user patch layer. Restart DSH and create a new session after attaching; an already-running session is not switched mid-turn.

Release ownership with `detach`, which restores the original profile patch. Do not use disable or uninstall as a substitute. Do not hand-edit the managed profile layer while attached. The startup drift check can only refuse a changed layer while the plugin is still loaded.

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

Run `npm test` for component regressions. `npm run verify:profile` installs a built tarball into a throwaway real DSH profile, checks attach composition and verifies detach restores the original layer.

Curator does not modify DSH. Capacity uses DSH estimates, not provider-exact wire token counts; concurrent writer protection is a local plugin lease, not host-issued fencing. Ownership cannot be enforced when the host does not load the plugin. This release therefore does not claim the full industrial lifecycle contract. See [docs/DETAIL.md](docs/DETAIL.md) for limitations.

## License

[MIT](LICENSE) © 2026 HChenX. Historical attribution remains in [NOTICE](NOTICE).
