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
- **Automatic compaction** — runs on context pressure (mid-turn and as a turn finishes), model switch, provider overflow, and the manual compaction entry point. The latest real user instruction and the newest work stay verbatim; when history before the instruction is too small, an older middle span after it is summarized.
- **Current model** — summaries use the model of the current request. There is no separate summary model.
- **Staged summaries** — long spans are summarized in batches and merged into one checkpoint.
- **Omission recall** — clipped source material is stored as omission records and listed in the checkpoint.
- **Memory** — a deterministic ledger of directives, the active goal, open todos, unresolved errors, and recent files, kept across checkpoints in a per-session journal.
- **Focus card** — a short tail card with the current goal, todos, files, and pending work. It refreshes at checkpoints and when the task state changes (goal, todos, unfinished work, or a new user instruction), not on every tool step.
- **Tool-result clearing** — optional cleanup of stale or duplicate tool results before a checkpoint.
- **Image offload** — image blocks are replaced with placeholders when the provider requires it.
- **Ownership** — when loaded and bound, the plugin replaces DSH's native `compaction-basic`, `tool-result-pruner`, and `image-offload` engines and serves as the compaction provider.

## Tools

| Tool | Description |
|---|---|
| `context_recall` | Search saved memory (`id`, `query`, `kind`, `limit`, `offset`, `factOffset`) or read an omission (`omissionId`, `omissionOffset`). Deleted and superseded facts are never returned. |
| `context_status` | Show curator health for the session: phase, owner, last checkpoint, thresholds, last failure. No conversation content. |

## Retract

Hover or focus a user message and click its **Retract** action, or run `/curator-rewind <messageId>`.
Retracting a message:

- stops the session's running turn and clears its queue;
- opens a new session with the conversation up to just before that message, while the cancelled turn's teardown and the archive of the original session finish in the background;
- puts the submitted message back into the new session's composer before the view switches: text, file / folder / session / plugin reference chips, quote blocks, and image and file attachments as draft attachments, so the composer appears already filled;
- keeps the retracted message, its reply, and every later turn out of the new session's model context.

The first message of a session cannot be retracted; subagent sessions do not support retraction.

Known limits:

- Retraction is not in-place. DSH session logs are append-only and offer no truncate or
  delete-session operation, and the chat view is rendered from the full log, so a retraction
  forks a child session and archives the source. Every retraction leaves its source in the
  workspace's Archived list; these entries are not pruned automatically.
- The message is not erased from disk: the archived source log keeps it, and the new session's log
  keeps the inherited queue history (log-only `agent/inbox/spliced` events). Neither reaches the model context.
- Only quote blocks, session mentions, plugin mentions, and absolute file or folder mentions are
  rebuilt as quotes and chips; other mention kinds come back as plain text.
- Restored attachments are uploaded to the new session again. DSH 0.3.0-rc.4's local attachment
  store cannot persist the same bytes twice on Windows (`fs.link` fails, `ATTACHMENT_WRITE_FAILED`),
  so restored attachments there show DSH's upload-failed state, with the usual retry and remove controls.
  On POSIX hosts the same store deduplicates them.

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
| `focusEnabled` | `true` | Show the focus card at checkpoints and task-state changes. |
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
npm run verify:rewind
```

`verify:rewind` runs three retraction scenarios in a throwaway DSH profile against a local mock model.
`verify:browser` and `verify:rewind` need the devDependencies installed and Edge or Chrome.

## License

[MIT](LICENSE) © 2026 HChenX. Historical attribution remains in [NOTICE](NOTICE).
