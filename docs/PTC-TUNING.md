# PTC mode: behavior and tuning

This guide covers `run_code` sessions. The general contract and safety rules are
in [BEHAVIOR.md](BEHAVIOR.md).

The Host runtime attaches to every compatible Agent backend, including the
ordinary PTC preset. There is no dedicated preset requirement.

## Execution model

The model sees only `run_code`; nested `read`, `grep`, `glob`, shell and other
bindings execute locally. Their results do not re-enter the replayed surface.
Only the outer `run_code` result is model-visible and priced. Inner calls leave
`tool/ptc-dispatch-start` and `tool/ptc-dispatch` log events used for evidence
and focus.

Consequences:

1. Never plan to clear inner dispatch content; it is not in context.
2. Evidence and focus read the dispatch log as facts.
3. Clearing targets only older outer `run_code` results that have a genuinely
   equivalent later result.

## Focus anchor

The focus projection reads dispatch starts once per session and then
incrementally. For PTC it includes:

- open items from the latest `todo_write`;
- the latest unique read/edit/write paths, capped for display;
- the last three sub-calls for resume, with error markers from settled
  dispatches;
- latest direct user instruction and the active goal.

The card is frozen for one checkpoint epoch. Mid-epoch file/todo changes do not
append runtime snapshots. A successful checkpoint opens a new epoch and captures
the calls immediately before it as resume lines. `focus.includePtcDispatch:
false` falls back to direct calls, including the `run_code` wrapper.

## Evidence and memory

During a checkpoint the engine records the exact shadowed seq range and reads
PTC dispatch facts only inside it:

- paths from successful read/edit/write calls;
- commands from bash/pwsh calls;
- failed sub-call output;
- no full `run_code` source or unbounded dispatch content in the evidence sheet.

The deterministic memory ledger goes one step further than evidence: full direct
user directives, open todos, unresolved PTC failures, the active goal and file
paths are carried in a structured payload appended to the checkpoint. Protected
IDs must be cited by the generated summary; overflow or persistent omission
fails closed rather than silently dropping them. See `memory` settings below.

## Clearing: equivalent PTC results only

An older outer `run_code` result is eligible only when all of the following hold:

1. the program has at least one nested call;
2. every nested call settled;
3. every nested call succeeded;
4. every nested call name is in `read`, `grep`, `glob`;
5. a later successful run has identical code **and identical normalized result
   content**;
6. the older result's length reaches `minResultChars`;
7. it belongs to an earlier turn;
8. it is not the latest equivalent copy;
9. the PTC category's actual token saving reaches `ptcMinClearTokens`.

Identical code can produce a different result through time, randomness,
environment or changed files. Such results are not treated as duplicates and
the older one is retained. Programs with shell, writes, subagents, web, errors,
images or no nested calls are never cleared. The inner dispatch content is
never tombstones because it is not in the model context.

The pressure path no longer invokes the shipped unconditional pruner before
curator clearing. The standard and PTC floors are independent and are checked
on the saving of replacements actually selected under the per-pass cap. A
category missing its floor is dropped and the other eligible category is
retried. Each accepted replacement is one atomic batch with its shadow-price
marker.

Model-switch and overflow recovery still use the base engine; enabling clearing
does not govern those inherited paths.

## Parameter starting points

These are starting points to benchmark, not measured guarantees.

| Parameter | 1M window | 2M window |
|---|---:|---:|
| `thresholdTokens` | 300000 | 700000–840000 |
| `targetTokens` | 120000 | 180000–240000 |
| `retainTokens` | 24000 | 32000–48000 |
| `minShadowTokens` | 60000 | 60000–80000 |
| `maxRounds` | 1 | 1 |
| `headroomTokens` | 32768 | 32768–65536 |
| `clear.enabled` | false | false |
| `memory.maxTokens` | 8000 | 8000–12000 |
| `focus.maxChars` | 1600 | 1600–2000 |

PTC results are usually small; do not lower the trigger merely because many
files were read locally. Enable clearing only after measuring repeated
exploration and checking that the target route's cache economics justify the
extra rewrites. Raise `memory.maxTokens` when protected directives and open
todos legitimately need more room; do not work around overflow by silently
truncating facts.

## Diagnostic checklist

| Observation | Check |
|---|---|
| no clearing | `clear.enabled`, PTC result-equivalence gate, current-turn exclusion, `ptcMinClearTokens` |
| a PTC result stayed | same code but different result, failed/non-text, only copy, shell/write sub-call |
| focus lacks todos | whether the latest full `todo_write` snapshot is before/after the current checkpoint epoch |
| focus did not refresh | expected: it is frozen until the next successful checkpoint; check `focus` settings signature |
| evidence lacks a path | whether dispatch fell inside the checkpoint's shadowed span and the evidence budget fit |
| ledger overflow | protected facts exceed `memory.maxTokens`; raise budget or disable memory explicitly |
| summary refused | inspect `MEMORY_COVERAGE` / `LEDGER_OVERFLOW` / `SUMMARY_INPUT_TOO_LARGE` and the structured decision log |
| PTC pressure not dropping enough | inspect outer `run_code` results and assistant code; inner reads are not priced |

## Compatibility

Depends on DSH 0.3.0-rc.2 `tool/ptc-dispatch(-start)` events and the installed
compaction/runtime-context contracts. Upgrade validation is mandatory.
Automatic pressure checkpoints carry the ledger and PTC evidence. Manual
`/compact` still uses the shipped range and transaction, but for an Agent
managed by the curator its summary also passes through the shared controller.
