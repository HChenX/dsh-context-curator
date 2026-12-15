# Behavior reference

This is the implementation contract for context curator 0.4.0 against DSH
0.3.0-rc.2.

## Runtime attachment

The bundle has one Host service, `curator-runtime`. On `agent/created` it reads
the agent's scoped `compaction` service and wraps its instance methods once.
It does not register another compaction provider or rewrite a preset.

`attach.js` is the only module that uses private methods:

- compatible methods are `compactIfNeeded`, `compactRegion`, `summarize` and
  readable `ctx` services;
- wrappers are installed once under a `Symbol.for` marker and keep a stable
  reference to the current controller;
- only agents admitted after the runtime starts use the curator; old agents keep
  their original methods;
- replacing a runtime swaps the controller and disposes old focus registration
  without stacking wrappers;
- a mode with no compatible service is skipped and logged.

`autoAttach` controls the runtime. When off, every managed agent calls the
original backend functions. Model switch, overflow recovery and manual
`/compact` still enter that backend's transaction and range logic.

## Working budget

For the routed request, let `W` be `contextWindow` and `R` the request output
limit from the durable header (or the adapter default). The runtime keeps a 5%
safety margin and derives:

```text
B = W - R - floor(0.05 × W)
trigger = floor(B × triggerPercent / 100)
target  = floor(B × targetPercent / 100)
retain  = floor(B × retainPercent / 100)
minSpan = floor(B × minShadowPercent / 100)
```

Factor defaults are 53/21/4/11 percent, calibrated for a 1M window with a 384k
output reservation (300k trigger and 119k target). A model policy may replace all four
factors for an exact provider/model route. Validation requires `target <
trigger`, `retain < target` and `minSpan ≤ target`. Test mode overlays
12/5/4/3 factors; other settings are unchanged.

Derived token budgets:

| Use | Derivation |
|---|---|
| Clearing starts | `trigger × 0.75` |
| Standard clearing floor | `trigger × 0.13` |
| PTC clearing floor | `trigger × 0.007` |
| Summary output cap | `max(512, target × 0.12)` |
| Memory block | `max(512, target × 0.06)` |
| Evidence sheet | `max(256, target × 0.015)` |

The summary output cap is also limited by the selected summary model's remaining
input capacity. `resolvePolicy()` returns these values once; range selection,
clearing, summary, evidence and memory consume the same resolved object.

## Checkpoint range

Before each request the engine measures the header with `ctx.tokenMeter`. Below
`trigger × 0.75` it does nothing.

Candidate ranges start after the system head and stop before the protected recent
work. The newest tool result is always kept whole. Earlier tool results are added
in reverse order only while their priced total fits `retain`; there is no fixed
number of results. The last direct user message is protected when doing so still
leaves at least `minSpan` tokens to remove.

A candidate must:

- leave at least `minSpan` tokens shadowed;
- keep assistant tool calls and results paired;
- fit the rooted `target` after accounting for the estimated summary size.

When the rooted target produces too few tokens, the runtime falls back to the
retained-tail boundary if that removes at least `minSpan`. No range means no
write. One pressure check performs one checkpoint.

## Clearing

Clearing is off by default. When enabled, the planner may replace:

- reads superseded by a later complete read of the same file;
- duplicate successful read-only calls;
- outdated poll results;
- successful read-only PTC programs whose code and result are identical.

The standard and PTC floors are checked against the savings that will actually be
written under the 40-replacement cap. A category that does not clear its floor is
dropped. Every replacement is written as an atomic pair: a `compaction/prune`
marker and a `tool/result` replacement citing the shadowed sequence.

## Summary and evidence

The model receives the replayed conversation prefix plus a final instruction;
the original prefix remains intact for provider cache reuse. The runtime builds
a deterministic evidence sheet from the removed span: user instructions,
failures, commands and touched files. Evidence is fitted with `tokenMeter`
rather than a character ratio.

The only production summary form is the evidence-backed checkpoint. A truncated
summary is rejected; one retry uses twice the cap up to the model's available
capacity and the 100k ceiling. A summary that exceeds the available input fails
with `SUMMARY_INPUT_TOO_LARGE` and writes nothing.

## Memory

With `memoryEnabled`, the runtime replays the session log and merges protected
facts into the existing memory block: full user directives, open todos,
unresolved errors, the active goal and file paths. The generated summary must
cite each protected item by its `[ID]`. A missing item triggers one corrective
retry, then `MEMORY_COVERAGE`; overflow beyond the memory budget triggers
`LEDGER_OVERFLOW` before commit. Protected facts are never dropped silently.

## Focus card

The focus contribution is registered once per backend service. It contains the
active goal, open todos, recently touched files, the latest direct user
instruction and resume actions. The newest PTC dispatch facts are preferred for
resume when a PTC dispatch exists; direct calls are used otherwise.

The card is frozen for one checkpoint epoch. File or todo changes inside an epoch
do not append another runtime message. A successful checkpoint starts a new epoch
and refreshes the card with resume data. The first empty render is not frozen.

## PTC

PTC exposes only `run_code`; nested read, grep, glob and shell calls are log
events and do not appear as model-visible tool results. The curator therefore:

- reads `tool/ptc-dispatch-start` and `tool/ptc-dispatch` for evidence and focus;
- clears only older successful read-only `run_code` results with identical code
  and identical output;
- uses the same model-capacity factors as direct tool modes. PTC decides which
  facts and results are available, not the token budget.

## Failure and diagnostics

Pressure failures back off for 30 seconds, doubling to 15 minutes; a successful
checkpoint clears the backoff. No background timer is started. An active
compaction lock or an unusable factor set returns without writing.

Structured `[context-curator] {"event":...}` records include `checkpoint`,
`clear` and `pressure-failed`; `checkpoint` includes before/after pressure,
target, target attainment, shadowed tokens, predicted and estimated summary
size, duration and provider usage when reported. Policy errors are logged once
per distinct message.

## Tests

`npm test` runs unit tests and DSH contract tests; `npm run pack` builds the
installable tarball. `npm run bench` is a structural replay and does not measure
provider quality, cache hits or prices. Real cache and quality decisions need
matched session traces on the target model.
