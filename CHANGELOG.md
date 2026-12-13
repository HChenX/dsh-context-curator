# Changelog

## 0.2.5 — settings transfer and reset

- The live settings page now has a **Reset all** action that clears every
  user-layer override in one pass. The form returns to schema defaults (window
  ratio `0.42`, absolute trigger `400000`); fields without an override still
  resolve from the preset row in the engine.
- Added **Export JSON** and **Import JSON**. Export downloads a versioned
  document with the current effective values and also places the JSON in the
  import box. Import accepts that document or a bare `values` object, from a
  paste or a `.json` file; recognized fields are validated and applied live,
  unknown fields are ignored, and invalid types/ranges/options are rejected
  before any write.
- Guardrail wording now tells the user to raise `clearAtTokens` above
  `targetTokens` instead of only reporting the invalid pair.
- Corrected the comprehensive acceptance guide: `clearAtTokens` is `30000`
  against a `20000` target, so the settings page no longer warns.

## 0.2.4 — pressure correctness and release hardening

- The pressure path now caches adapter capacity per routed target and evaluates
  the same effective trigger as range selection. The old absolute-ceiling
  prefilter could skip a 200k/ratio-0.3 route entirely; it is removed.
- Standard and PTC clearing floors are independent: one category meeting its
  floor no longer authorizes tombstones in the other category.
- Settings expose only explicit user-layer overrides. A preset's trigger,
  retention, clearing, summary, or focus values remain in effect until the user
  edits that field; schema defaults are display defaults only.
- PTC evidence spans are keyed per session, so concurrent compactions cannot
  read another session's dispatch facts.
- A result without `turn` metadata is not cleared while a turn is open.
- A continuation turn without a user message falls back to the previous turn's
  last instruction instead of dropping it from the focus card.
- `CHANGELOG.md` is included in the packed artifact; `verify:pack` installs the
  tarball into a temporary prefix, links host packages, and imports both roots;
  `verify:install` checks the profile dependency source as well as the
  installed files.
- Added `inspect:session` and `test:coverage` scripts; removed the stale review
  document and old external test fixtures from the checkout.

## 0.2.3 — PTC-specific tuning

- **PTC focus card**: todos, recent files, recent actions, resume entries and
  errors now come from `tool/ptc-dispatch(-start)`; the `run_code` wrapper no
  longer hides its sub-calls.
- **PTC evidence**: checkpoint evidence now includes dispatch-derived files,
  commands and errors, bounded to the exact shadowed span and the existing
  evidence budget.
- **PTC clearing**: older duplicate results of successful, read-only `run_code`
  programs can be tombstoned; mixed, mutating, failed, unique and current-turn
  programs are never cleared. A separate `clear.ptcMinClearTokens` floor handles
  small `run_code` outputs.
- New settings: `clear.ptcDuplicatePrograms`, `clear.ptcMinClearTokens`,
  `summary.includePtcEvidence`, `focus.includePtcDispatch`,
  `focus.ptcWindowEvents`.
- Documented PTC behavior and parameter recommendations in
  `docs/PTC-TUNING.md`; updated README/DETAIL and both PTC presets.

## 0.2.2 — theme-token correction

- Use the current `--dsw-alias-state-warn-primary` theme token for guardrail
  warnings (the earlier draft used a token name that the theme does not
  provide).

## 0.2.1 — final hardening polish

- Raise a settings trigger that is at or below the target above the target, in
  addition to the 10k floor, and report both adjustments.
- Skip the lock scan and model-info call when clearing is disabled and pressure
  is below the trigger (the absolute prefilter now respects `clear.enabled`).
- Add a real-Session integration test for the atomic clearing batch, and extend
  the client tests to cover guardrail warnings and per-field reset.
- Repackage with the preset drift check, CHANGELOG, LICENSE, setup and pack
  scripts, and the pinned Harness version.

## 0.2.0 — industrial hardening

### Correctness

- Clearing no longer lets a failed or non-text **later** call supersede an
  earlier successful result (reads, duplicates, and stale polls).
- A partial `read` (explicit `offset`/`limit`) no longer supersedes a
  whole-file read; a later whole read still does.
- The shadow-price marker and its `tool/result` replacement are committed as
  one atomic Session batch, so a rejected replacement leaves no orphan prune
  event; the returned token saving reflects only landed replacements.
- `currentTurnOf()` now stops at `turn/end`, so a closed turn is not treated as
  current.
- Pressure checkpoints now stop once pressure is below the trigger, not only
  at `targetTokens`; this avoids needless extra summaries and cache
  invalidations.
- The compaction lock is rechecked after `resolveModelInfo()` before any
  clearing write; a cheap absolute-pressure prefilter avoids a full-log lock
  scan and model-info call on ordinary steps.
- Summary text and evidence neutralize `<compacted-summary>` framing tags.

### Configuration

- Live settings are sanitized with visible warnings: a trigger below 10k is
  raised, a shadow minimum above the target is clamped, and suspicious
  headroom/retention/clearing combinations are reported.
- Settings page: locale-aware labels (English + Chinese), schema ranges on
  number inputs, per-field reset, localized validation/warning messages, and
  associated labels/ARIA attributes.

### Summarization

- A routed target's `modelPolicies` entry is applied before the auxiliary
  route is selected, so its summarization pair is honored in `curator` mode.
- `augment` mode preserves the base call's `usage`/`maxTokens`/`rawOutput`
  metadata.
- Evidence keeps the error section ahead of the file ledger under budget
  pressure.

### Context quality

- Focus card "Open todos" excludes completed items.
- The last instruction is found across the whole open turn, not only the last
  600 events.

### Engineering

- `engines.dsh` is pinned to the verified `0.2.2-rc.5`; the engine declares an
  explicit permissive Config and extends the base injection list.
- `npm test` links the host packages automatically via
  `scripts/link-host.mjs`; `npm run pack` builds a tarball in `dist/`.
- Added a real-Session compaction integration test, a CI workflow, LICENSE, and
  CHANGELOG. The temporary internal review document was removed in 0.2.4.