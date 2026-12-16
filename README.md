# Context curator for DeepSeek Harness

Context curator is a complete compaction provider for DeepSeek Harness. When a
mode selects it, the curator owns automatic pressure checks, model-switch
checks, context-overflow recovery, manual compaction, range selection,
summarization, clearing and the durable checkpoint transaction. It does not
wrap or call another compaction backend.

Version 0.5.0 targets DSH 0.3.0-rc.2.

## Ownership

DSH composes one `ctx.compaction` service per agent scope. A mode using the
curator must mount `@hchenx/dsh-context-curator/engine` in place of
`@deepseek-ai/dsh-compaction-basic`; it must not mount both. The curator never
selects another provider when it fails, loses its eligibility, meets a model
switch, recovers an overflow or restarts. A failed attempt closes its own
transaction and returns an explicit error.

The package root is only the settings and health service. It does not attach to
or replace providers at runtime. This explicit composition is required because
DSH 0.3 places automatic scheduling and transaction handling inside the basic
backend rather than in a provider-neutral coordinator.

The Host runtime edits the already-loaded mode declarations through the public
`loader.update()` service. It replaces only the `compaction-basic` row inside
each mode's compaction group with `@hchenx/dsh-context-curator/engine` and
disables the independently acting tool-result pruner. Mode ids stay unchanged;
no duplicate modes are declared. Existing Agents keep the preset generation
they already mounted, so sessions already running under the previous provider
are not switched mid-life. New sessions compose the edited declaration and get
the curator as their only compressor.

On plugin disposal the runtime restores the declarations it edited, unless a
user changed them in the meantime. This binding is live process state, not a
new persistent field in DSH session storage. If the plugin is absent on a later
restart, DSH composes its original mode again and the session resumes with the
shipped compressor; the curator does not control that outcome. A stable
per-session provider binding needs a DSH contract, which this plugin does not
modify.

## Install

Build and install a packed copy, not a linked checkout:

```powershell
npm run pack
$profile = "$env:USERPROFILE\.dsh\profiles\desktop"
New-Item -ItemType Directory -Force "$profile\vendor" | Out-Null
Copy-Item .\dist\hchenx-dsh-context-curator-0.5.0.tgz "$profile\vendor\"
dsh plugin --profile desktop add "file:$profile\vendor\hchenx-dsh-context-curator-0.5.0.tgz"
```

The tarball can also be added from **Plugins → Add plugin**. Restart DSH and
create a new session. Existing mode names are kept; their new compositions use
the curator. An already-open Agent is not migrated.

## Behavior

- The curator measures the routed request against its model window. Normal
  pressure starts at the configured factor and continues until the request is
  below the safe hard limit or no smaller valid plan exists. A model switch is
  checked against the destination route before the new request is admitted.
- A checkpoint protects the system head and recent work, keeps tool calls and
  results paired, and commits the summary, replacement and closing marker as
  one validated append batch. A failed or cancelled summary closes the durable
  marker without changing the visible history.
- Clearing is off by default. When enabled, prune pairs are planned after the
  summary and committed in the same batch as the checkpoint. Targets inside the
  checkpoint's shadowed span are excluded.
- Memory is stored in a separate per-session JSON journal. It deduplicates
  directives, keeps the latest open todo snapshot, archives resolved errors and
  superseded todos, and never depends on a generated summary for truth. Each
  checkpoint carries only a bounded resident set; omitted entries stay active
  in the journal and can be retrieved with the read-only `context_recall` tool.
- The focus contribution is derived incrementally from the session log and is
  rendered from current facts rather than frozen to a checkpoint epoch. It
  states the event it is true for.

The journal defaults to `$DSH_HOME/context-curator/sessions` (or
`~/.dsh/context-curator/sessions`). `stateDir` can override it in the internal
configuration. Treat journal files as private conversation data.

## Settings

The root `curator-runtime` row serves the settings shown on the plugin detail
page. The mounted engine reads the same live settings.

| Field | Default | Meaning |
|---|---:|---|
| Start at (%) | 53 | Share of working budget before automatic curation |
| Target after a checkpoint (%) | 21 | Desired share after rewriting |
| Recent work kept (%) | 4 | Verbatim tail protected from rewriting |
| Smallest span to rewrite (%) | 11 | Minimum tokens removed by one checkpoint |
| Clear stale tool results | off | Include safe tool-output pruning in a checkpoint |
| Keep key memory | on | Persist the memory journal and include its resident set |
| Show the context card | on | Add the focus card to runtime context |
| Summary language | auto | `auto`, `zh` or `en` |
| Summary provider / model | empty | Optional exact route for summary requests |

Automatic attachment and short-session test overlays have been removed: there
is no runtime switch that hands a session to another compressor.

## Budgets

For a model window `W`, output reservation `R` and a 5% safety margin:

```text
safety    = 5% of W
available = W - R - safety
trigger   = available × start%
target    = available × target%
retain    = available × recent%
minSpan   = available × minimum%
```

Derived limits scale from the trigger or target. Per-route `modelPolicies` can
replace all four factors for one exact provider/model route. A summary call
also checks its own route capacity.

## Verification and limits

`npm test` exercises policy math, clearing, durable batch ordering, failure and
cancellation behavior, journal persistence and bounded resident memory, focus
projection and summarization. These are component checks, not a claim about
provider quality or cache economics. `npm run bench` replays structural
workloads only.

The live mode binding depends on the `loader.update()` API in the targeted DSH
release and is not a stable provider-selection contract. The per-session
binding is not persisted independently of the plugin. The curator's process
and filesystem writer leases protect its own writers on a shared atomic state
directory, but they cannot replace the host storage contract.
The package therefore must not be presented as meeting the full industrial
contract until those are addressed.

## License

[MIT](LICENSE) © 2026 HChenX. Historical attribution remains in [NOTICE](NOTICE).
