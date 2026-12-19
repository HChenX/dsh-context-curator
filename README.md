# Context Curator

Context compaction for DeepSeek Harness. It replaces DSH's native compaction with structured checkpoints, durable memory, and a short focus card.

## Install

Requires DeepSeek Harness `^0.3.0-rc.2`.

```powershell
dsh plugin --profile web add github:HChenX/dsh-context-curator
```

Replace `web` with your profile name. To pin a commit, append `#<commit>` to the GitHub spec. Installing the bundle enables the plugin. Restart DSH after installing or upgrading.

## Features

- **Checkpoints** — one structured summary replaces older history; the newest messages stay verbatim. Each checkpoint includes a UTC timestamp, the covered event range, an omission manifest, and the memory ledger.
- **Automatic compaction** — runs on context pressure, model switch, provider overflow, and the manual compaction entry point.
- **Current model** — summaries use the model of the current request. There is no separate summary model.
- **Staged summaries** — long spans are summarized in batches and merged into one checkpoint.
- **Omission recall** — clipped source material is stored as omission records and listed in the checkpoint.
- **Memory** — a deterministic ledger of directives, the active goal, open todos, unresolved errors, and recent files, kept across checkpoints in a per-session journal.
- **Focus card** — a short tail card with the current goal, todos, files, and pending work.
- **Tool-result clearing** — optional cleanup of stale or duplicate tool results before a checkpoint.
- **Image offload** — image blocks are replaced with placeholders when the provider requires it.
- **Ownership** — the plugin disables DSH's native `compaction-basic`, `tool-result-pruner`, and `image-offload` engines and serves as the compaction provider.

## Tools

| Tool | Description |
|---|---|
| `context_recall` | Search saved memory (`id`, `query`, `kind`, `limit`, `offset`, `factOffset`) or read an omission (`omissionId`, `omissionOffset`). Deleted and superseded facts are never returned. |
| `context_status` | Show curator health for the session: phase, owner, last checkpoint, thresholds, last failure. No conversation content. |

## Settings

Plugin settings are edited on the plugin detail page.

| Setting | Default | Description |
|---|---|---|
| `triggerPercent` | `20` | Start a checkpoint when context reaches this percentage of the model window. |
| `targetPercent` | `12` | Target context usage after a checkpoint. |
| `retainPercent` | `4` | Newest part of the window kept verbatim. |
| `minShadowPercent` | `8` | Smallest span rewritten into a checkpoint. |
| `clearEnabled` | `false` | Clear stale or duplicate tool results before checkpointing. |
| `memoryEnabled` | `true` | Keep the memory ledger and journal. |
| `focusEnabled` | `true` | Add the focus card to the context. |
| `summaryLanguage` | `en` | Checkpoint language: `en`, `zh`, or `auto`. |
| `stateDir` | `''` | Custom state directory. Default is `$DSH_HOME/context-curator`. |
| `modelPolicies` | `[]` | Per-route budget overrides. |

## Memory CLI

Inspect and edit memory for closed sessions without running DSH:

```powershell
node scripts/memory.mjs list
node scripts/memory.mjs show <session-id>
node scripts/memory.mjs export <session-id> <file>
node scripts/memory.mjs pin <session-id> <fact-id>
node scripts/memory.mjs unpin <session-id> <fact-id>
node scripts/memory.mjs forget <session-id> <fact-id>
node scripts/memory.mjs supersede <session-id> <fact-id> "new text"
node scripts/memory.mjs delete <session-id> --yes
node scripts/memory.mjs audit <session-id>
```

## Data

- State lives under `$DSH_HOME/context-curator` by default.
- State files are versioned and checksummed. Corrupt or newer files fail explicitly.
- Compaction commits through a transaction and a confirmed session flush.
- A per-session writer lease coordinates access across processes.
- Deleting a session writes a tombstone and removes its private state.

## Limits

- Token counts are host estimates, not provider-exact wire counts.
- No host-issued fencing, ownership while unloaded, or atomic host-wide boot barrier.
- Running agents keep their current revision until restarted.
- A crash after a model call may repeat that call; partial summaries are never committed.
- Preset takeover is fail-closed. Health reports `failClosed` and any remaining `nativeResidual`.
- The plugin does not modify DSH source code.

## Development

```powershell
npm test
npm run pack
npm run verify:profile
npm run verify:host
npm run verify:browser
```

`verify:browser` needs the devDependencies installed and Edge or Chrome.

## License

[MIT](LICENSE) © 2026 HChenX. Historical attribution remains in [NOTICE](NOTICE).
