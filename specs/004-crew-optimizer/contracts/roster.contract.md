# Contract — Roster YAML (`data/crew/roster/{account}.yaml`)

## Shape

```yaml
account: <string, matches filename sans .yaml>
last_updated: <ISO 8601 UTC string>
staleness_overrides:            # optional
  warn: <int, days>
  error: <int, days>
officers:
  - { id: <officer_id>, owned: <bool>, level: <int 1..100>, rank: <int 1..5>, promotions: <int ≥ 0> }
  - { id: <officer_id>, owned: false }    # unowned: only `id` and `owned` required
```

## Required fields

- `account` — must equal the filename basename (sans `.yaml`).
- `last_updated` — ISO 8601 UTC.
- `officers` — array (may be empty for a brand-new account).

## Owned-officer required fields

If `owned: true`, the entry MUST carry `level`, `rank`, `promotions`.

## Unowned-officer entries

`owned: false` allows tracking progression targets (officer ids the
operator wants to surface in `skill:progression`). Excluded from
`skill:optimize-crew` candidate enumeration.

## Stable round-trip

`skill:roster` maintenance verbs MUST:

- Write YAML with a stable key order (`account`, `last_updated`,
  `staleness_overrides`, `officers`).
- Sort `officers[]` by `id` before serialization.
- Bump `last_updated` to the current UTC ISO timestamp.
- Round-trip byte-equivalent for idempotent operations: running
  `add --officer X` twice yields the same file the second time.

This invariant is asserted by `tests/skills/roster.test.ts`.

## Validation

- Schema: zod schema in `src/crew/schemas.ts`.
- Cross-check: every `officers[].id` MUST exist in
  `data/crew/officers.json` or the unknown-officer error (FR-010)
  fires.
- Test coverage: `tests/crew/realdata.test.ts` validates every
  committed `data/crew/roster/*.yaml` against the schema on every CI
  run (catches schema drift).

## Roster-sync reconciliation

The default gated `roster-sync.yml` flow is a merge-and-diff operation, not a
whole-roster overwrite. The separately selectable `overwrite` mode is
destructive and is allowed only with complete-snapshot approval; it must fail
closed rather than operate on a freshness-filtered subset. OCR output may
identify a subset of officers or fields. A diff sync must:

- preserve existing values for fields not detected or below the confidence
  threshold;
- never invent an officer id or silently retain an unknown officer id;
- merge detected owned/unowned state, level, rank, and promotions through
  `upsertRosterOfficer` semantics;
- run `diffRosters` against the current file and the merged candidate;
- emit no PR when the diff is empty, except an accepted R2 batch may advance
  `last_updated` and publish a timestamp-only PR to record freshness;
- write low-confidence field annotations in the PR body and preserve human
  review.

The `id`, `owned`, and required owned-officer fields are schema contracts,
not optional screenshot metadata. Missing OCR fields cannot be converted
into a valid roster entry; they must be left unchanged or flagged for
manual review. `roster-sync.yml` must never auto-merge or change live
Discord/R2 configuration.

## Privacy

Tracked-by-default. Operators who want private rosters add the
account file to `.gitignore` per `docs/CREW-OPTIMIZER.md` § 6.
Missing roster files are NOT an error — the optimizer skips the
account with a single warning and continues processing other accounts.
