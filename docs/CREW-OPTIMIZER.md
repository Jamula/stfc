# Crew Optimizer — Operator Guide

> The optimizer, roster CLI, progression reports, local knowledge retrieval,
> and read-only Discord `!crew` message commands are implemented.

## What it does

The crew optimizer is a pure-compute, offline CLI feature that reads your
`data/crew/` inputs (officer database, task definitions, roster) and
produces two outputs: a ranked list of the **best legal crew for a given
task** (annotated with the scoring rationale), and a **progression report**
identifying which officer investments will yield the largest marginal gain
across the built-in task classes. No game-API traffic; no credentials required.
The skills run locally. Discord `!crew` queries are handled by the Discord
monitor workflow; the `knowledge-rebuild.yml` workflow separately refreshes
the committed knowledge-embedding artifact when its source files change.

---

## Quick start

The `demo` account (`data/crew/roster/demo.yaml`) has a pre-populated
five-officer roster. Use it to verify your install before working with
your own account.

```bash
# 1. Get the best crew for G3 mining
npm run skill:optimize-crew -- --account demo --task mining-g3
```

> Note: `generatedAt` and `stalenessDays` are replaced with placeholders; the actual CLI emits a fresh ISO-8601 timestamp and current staleness value per run.

```text
=== optimize-crew (task: mining-g3, top 3) ===

Account: demo
Status: ok
Rank  Score  Captain  Bridge  Below Deck  Rationale
----  -----  -------  ------  ----------  ---------
1     0.00   kirk     chen
{"skill":"optimize-crew","task":"mining-g3","topN":3,"generatedAt":"<timestamp>","accounts":[{"account":"demo","status":"ok","stalenessDays":<N>,"docWrite":"written","docPath":"docs/crew/demo-optimize.md","topCrews":[{"score":0,"captain":"kirk","bridge":["chen"],"belowDeck":[],"rationale":{"tags":[],"factionBonus":0,"synergyBonuses":[]}}]}]}
```

```bash
# 2. Get progression recommendations
npm run skill:progression -- --account demo
```

For your own account, first build a roster (see [skill:roster family](#skillroster-family)):

```bash
npm run skill:roster -- add --account main --officer kirk --level 60 --rank 4 --promotions 3
npm run skill:roster -- add --account main --officer chen --level 35 --rank 2 --promotions 1
npm run skill:roster -- validate --account main
npm run skill:optimize-crew -- --account main --task mining-g3

# Or import/export a spocks.club-compatible JSON roster directly (pass --force to replace an existing account YAML):
npm run skill:roster -- import-json --account main --file ./spocks-club-officers.json --force
npm run skill:roster -- export-json --account main --out ./spocks-club-export.json
```

---

## Officer database

**Location:** `data/crew/officers.json`

A JSON array of 322 `Officer` objects spanning major Star Trek Fleet Command arcs (TOS, Kelvin, TNG/Enterprise-E, DS9, Voyager, Enterprise NX-01, Discovery, Strange New Worlds, Lower Decks, Wrath of Khan/Augments, Mirror Universe, Borg/Ex-Borg, Picard, and Syndicate/Mining/Faction specialists). Each officer has:

| Field | Type | Description |
|---|---|---|
| `id` | `string` | Stable kebab-case id (e.g. `"kirk"`, `"chen"`, `"snw-pike"`) |
| `name` | `string` | Display name (e.g. `"James T. Kirk"`) |
| `faction` | enum | `federation`, `klingon`, `romulan`, `independent`, `rogue`, `non_aligned` |
| `synergy_groups` | `string[]` | Group names used for synergy-bonus computation |
| `captain_maneuver` | `{ text, tags[] }` | Original tag-oriented maneuver summary + closed `TagId` tags |
| `officer_ability` | `{ text, tags[] }` | Original tag-oriented bridge ability summary + closed `TagId` tags |
| `below_deck_ability` | `{ text, tags[] }` *(optional)* | Original tag-oriented below-deck summary + closed `TagId` tags |
| `bda_role` | enum | `captain`, `officer`, or `either` |
| `rank_curve` | enum | `linear`, `back_loaded`, or `front_loaded` |
| `arc` | `string` *(optional)* | Story/release arc slug (snake_case, e.g. `"tng"`, `"ds9"`, `"snw"`) |
| `rarity` | enum *(optional)* | `common`, `uncommon`, `rare`, or `epic` |
| `max_rank` | `integer` *(optional)* | Maximum officer rank (`1..5`) |
| `max_tier` | `integer` *(optional)* | Maximum officer tier (`1..5`) |
| `aliases` | `string[]` *(optional)* | Alternate shorthand/card labels for `spocks.club` JSON matching |
| `added_in_patch` | `string` | Patch/milestone reference (e.g. `"M91"`) |
| `source` | `string` | Provenance reference |

### Provenance

`data/crew/officers.json` is an original factual taxonomy curated directly for `Jamula/stfc` (compliant with `#402`). Officer ability texts are concise, original tag-oriented summaries authored for this repository's deterministic scorer—no verbatim in-game tooltips, community spreadsheet mirrors, or third-party datasets are copied or redistributed. Star Trek and Star Trek Fleet Command are trademarks of their respective owners; this project is independent and unaffiliated.

`src/crew/spocksClub.ts` is an original clean-room JSON format adapter for `spocks.club`-compatible roster import/export and vendors zero upstream code or datasets.

Coverage across factions and BDA roles:

| Faction | Captains | Officers | Either |
|---|---:|---:|---:|
| `federation` | 31 | 98 | 13 |
| `independent` | 15 | 31 | 4 |
| `klingon` | 13 | 17 | 5 |
| `non_aligned` | 12 | 15 | 3 |
| `rogue` | 15 | 20 | 1 |
| `romulan` | 8 | 21 | 0 |

See `data/crew/officers.json` for the current records; PRs are welcome to
broaden coverage.

**Adding a new officer:** Drop a new entry in `data/crew/officers.json`
following the shape above. The closed `TagId` enum (15 tags) is defined in
`src/crew/schemas.ts`; use only those values in `tags[]`. Submit as a PR.
The unknown-officer error (FR-010) in `src/crew/database.ts` fires when a
roster references an id not in this file — that is the in-CLI signal that a
new officer entry is needed.

---

## OCR roster import

Automated screenshot-to-roster OCR is implemented through `skill:roster-sync`,
including authorized R2 capture input and draft-only PR creation. The
implementation remains fail-closed behind its approval gates; the 20-real-image
acceptance evidence for [#85](https://github.com/Jamula/stfc/issues/85) is still
external and must pass before the OCR path is treated as operationally
accepted. Manual roster maintenance remains available through
`npm run skill:roster` or direct edits to `data/crew/roster/{account}.yaml`.

To run the local `#85` multimodal-vision vs. crop-OCR benchmark spike once
20 real iPhone screenshots are placed in the gitignored
`data/crew/poc-screenshots/` directory:

```bash
# Smoke-test the harness and report format (emits DRY_RUN_ONLY; never passes #85):
npm run crew:ocr-benchmark -- --dry-run

# Initialize a starter 20-screenshot ground-truth manifest in the gitignored folder:
npm run crew:ocr-benchmark -- --init-template data/crew/poc-screenshots

# Evaluate crop-OCR vs. multimodal-vision outputs against the 20 real screenshots:
npm run crew:ocr-benchmark -- \
  --dir data/crew/poc-screenshots \
  --crop-predictions data/crew/poc-screenshots/crop-predictions.json \
  --vision-predictions data/crew/poc-screenshots/vision-predictions.json \
  --out data/crew/poc-screenshots/issue-85-report.md
```

Raw screenshots must stay in gitignored local folders
(`data/crew/poc-screenshots/`, `data/crew/ocr-poc/`, or outside the checkout)
and are never committed. Each manifest sample must reference a distinct
screenshot. Ground-truth owned officers must explicitly provide `owned`,
`level`, `rank`, and `promotions`; omitted prediction fields are scored as
missing rather than replaced with roster defaults. Prediction files must
declare `"cpuOnly": true`; local `--crop-cmd` / `--vision-cmd` runs must be
paired with the matching `--crop-cpu-only` / `--vision-cpu-only`
attestation or they fail the CPU-only criterion. Both prediction metadata and
command adapters must also record a measured cold start
(`coldStartSeconds` or the matching `--*-cold-start-seconds` flag) at or below
120 seconds. `--out` is create-only and must name a new report file so
existing benchmark inputs cannot be replaced.

### Independent v1.5 review gate

Use the repository review evidence command for issue
[#90](https://github.com/Jamula/stfc/issues/90):

```bash
npm run crew:v15-review-gate -- --repo Jamula/stfc --prs <pr-number,...>
```

The command fails closed unless every supplied PR is merged and carries a
`**APPROVE**` header attributed by name to Data for the current PR head.
A Data review is revision-bound through GitHub review metadata. If Data
records the verdict as an issue-style comment instead, the comment must also
use an allowed shared author and this exact structure:

```text
**APPROVE**
Data independently reviewed this PR.
Reviewed revision: `<40-or-64-character-head-SHA>`
```

The SHA line must use literal backticks, and the affirmative Data line must
stand alone. Formal GitHub reviews bind through the review's commit metadata
but must still contain the same standalone affirmative Data line when the
review author is a shared account. Draft or open PRs remain blocked. This
report verifies GitHub-visible state only; it does not enable merge,
establish live R2 access, or claim that a roster sync succeeded.

For a pre-merge independent review, use the explicit opt-in mode:

```bash
npm run crew:v15-review-gate -- --repo Jamula/stfc --prs <pr-number,...> --premerge
```

Pre-merge mode allows an approved, non-draft open PR; default issue #90
acceptance still requires `MERGED`.

The deterministic local acceptance matrix is available with:

```bash
npm run crew:v15-review-gate -- --local
```

| Gate | Repository-visible result | External limitation |
|---|---|---|
| Private R2 and metadata contract | PASS — FR-017/FR-018/FR-019 define R2 binaries, metadata/lineage, and human review | None |
| Roster diff and local import | PASS — diff, roster, and spocks.club implementation/tests exist | None |
| Screenshot privacy | PASS — staging paths are ignored and invariant tests guard tracked media | Operator screenshots were not inspected in this checkout |
| OCR POC real-data evidence | BLOCKED — no repository-visible 20-real-screenshot measurement table | Real screenshots and measurements remain operator-provided external evidence |
| OCR pipeline | PASS — OCR extraction, parsing, and focused tests exist | 20-real-image acceptance evidence remains external |
| Authorized R2 access | PASS — capture selection and signed R2 access implementation/tests exist | Live R2 access remains operator-unverified |
| Roster-sync workflow and PR automation | PASS — fail-closed workflow and CLI draft-PR wiring exist | End-to-end live sync remains operator-unverified |

### Mobile capture and roster sync

The capture path is implemented but **not verified for production use**.
An authorized Discord operator may use `/game-state` only after the separately
tracked #158 production-validation gate is complete to upload a Discord
attachment to the private `stfc-game-state` R2 bucket. The handler records
metadata, lineage, and an index on `automation-state`; it does not commit the
binary or a public Discord CDN URL. The OCR-to-roster PR loop is implemented
as a manual, fail-closed workflow; it is not automatic and has not been
verified with production data. Until the remaining #416 acceptance evidence
is recorded, maintain rosters with `npm run skill:roster` or a direct,
reviewed roster PR.

The command description advertises images and short videos, but the current
Worker and handler do not enforce a MIME-type allowlist or media-duration
limit. Any supported Discord attachment may be archived, but videos are
archive-only; `roster-sync.yml` can consume only PNG, JPEG, or WebP captures
for OCR. Operators must manually verify that each attachment is appropriate
before uploading. The dated metadata, lineage, manifest, and commit messages
are committed to the public repository's `automation-state` branch; names,
identifiers, notes, source URLs, and R2 keys must therefore be treated as
public metadata, not as private Discord state.

Do not use `/game-state` as a substitute for production OCR until its capture
selection and authorized R2 access are externally verified. The operator must
bind the roster account and reviewed batch explicitly during manual
`roster-sync.yml` dispatch; the implementation never infers either value from
the screenshot. The bot never commits screenshots, opens a roster change by
itself, or auto-merges a roster PR.

### Capture a representative roster card

Use an iPhone or Discord image-capture workflow only with operator
authorization. Before starting a batch:

1. Open the STFC **OFFICERS** roster/card view for the account you intend to
   update.
2. Keep the whole officer name, level, rank, and promotion/tier information
   inside the frame. Do not zoom past the card boundary or crop the value
   fields.
3. Avoid overlays, chat, player identifiers, alliance identifiers, balances,
   and unrelated screen content. Do not photograph your device PIN or another
   person's account.
4. Keep the phone in one orientation and at full resolution. Night mode,
   filters, UI scaling, and redacted/non-merchantable screenshots can make
   fields ambiguous.
5. Take complete, legible cards rather than partial cards or duplicate
   cards. Include cards needed to cover owned and unowned officers
   consistently.
6. Upload named captures as one file per `/game-state` invocation. A suggested
   note format is `main roster, officers, batch 01`. The note is only a human
   caption; it does not bind an account. The operator binds the account and
   capture selection explicitly when dispatching `roster-sync.yml`.

The POC uses 20 representative screenshots from actual gameplay. Its target
is:

| Criterion | Required result |
|---|---:|
| Field accuracy | at least 95% |
| Human review for a batch | no more than 2 minutes |
| Compressed model | no more than 500 MB |
| CPU runner time | no more than 30 seconds per screenshot |
| Cold start | no more than 2 minutes |

The known iOS test surface is a roughly `2000x921` OFFICERS view with a 6x2
sort-view card grid. That resolution and framing are test assumptions, not a
promise that every iOS model or STFC UI scale is supported. OCR must preserve
apostrophes and OCR-ambiguous names. Rank 1–5 maps to promotions 0–4
(`tier = promotions + 1`). Failures may require manual verification or
`npm run skill:roster`.

### `/game-state` batch limits

The capture handler is fail-safe, not a warning-only queue:

- `/game-state` upload: at most 50 MiB for one attachment;
- roster-sync OCR input: at most 20 MiB for one PNG, JPEG, or WebP capture;
- one UTC day: at most 20 attachments and 100 MiB of indexed bytes;
- supported archive types: the Discord attachment supplied to `/game-state`;
- OCR-ready types: PNG, JPEG, or WebP;
- videos: archive-only; they cannot enter the current OCR roster-sync workflow;
- private R2 objects: not listed as public URLs or committed to this
  repository;
- metadata: the dated `automation-state` folder, `_index.json`,
  `manifest.json`, and per-capture `.lineage.json`.

Each `/game-state` invocation uploads one file, not a batch. The 20-file and
100 MiB limits accumulate across the UTC day from `_index.json`; a file at or
below 50 MiB does not bypass them.

The upload and OCR limits are intentionally different: `/game-state` accepts
attachments up to 50 MiB, but the manual roster-sync reader rejects selected
PNG, JPEG, or WebP captures above 20 MiB and has no video input contract.
Keep OCR-ready captures at or below 20 MiB.

If one file is rejected, compress or split the content into a smaller file and
upload only the next valid capture; do not resubmit the same oversized object.
If the daily 20-file or 100 MiB cap is exhausted, wait until the next UTC day
or obtain an approved cap change before trying again.

Capture approval is intentionally day- and selection-bounded. If an approved
UTC-day manifest contains an unlabeled video, HEIC, or other unsupported
object, that object is treated as part of the reviewed input and blocks the
entire roster-sync batch rather than being silently omitted. The supported
recovery path is to publish a new `automation-state` revision that explicitly
marks non-roster objects as `classification: other`, retains only the intended
PNG/JPEG/WebP objects as roster captures, and then re-review and dispatch the
new metadata revision. Do not delete, relabel, or bypass metadata ad hoc during
a roster run.

Do not rename or move a published capture outside the handler unless an
operator has reconciled the R2 object and automation-state metadata explicitly.
Raw screenshots must remain outside Git: `.gitignore` excludes
`data/crew/poc-screenshots/` and `data/crew/ocr-poc/`.

### Operator review loop

After the #416 production prerequisites and authorization gates are satisfied,
the human review loop is:

1. Upload the roster screenshots through `/game-state` in an allowlisted,
   private Discord server.
2. Confirm that the bot follow-up contains the `automation-state` manifest
   reference and R2 key. Do not follow or publish the R2 object as a public
   link.
3. Manually dispatch `roster-sync.yml` only after confirming the account,
   capture batch, approved full `automation-state` metadata revision, capture
   selection, and restore-history decision:

   ```bash
   gh workflow run roster-sync.yml \
     -f account=<account> \
     -f capture_batch=<YYYY-MM-DD> \
     -f metadata_revision=<40-character-automation-state-commit-SHA> \
     -f capture_selection_approved=true \
     -f restore_history=false \
     -f complete_snapshot_approved=false \
     -f mode=diff \
     -f open_pr=true
   ```

   The workflow fails closed unless POC, R2 authorization, capture-contract,
   and capture-selection approval variables/inputs are set; overwrite mode
   additionally requires complete-snapshot approval. It also fails unless the
   `STFC_R2_ENDPOINT`, `STFC_R2_ACCESS_KEY_ID`,
   and `STFC_R2_SECRET_ACCESS_KEY` credentials are available. The bucket
   variable is optional: it defaults to `stfc-game-state` unless
   `STFC_GAME_STATE_R2_BUCKET` overrides it. Uploading `/game-state` does not
   trigger this workflow and does not authorize it.
4. If `open_pr=true`, wait for the workflow to open a draft PR such as
   `Roster sync (main): N changes from M screenshots`; with `open_pr=false`,
   inspect the generated YAML in the workflow summary.
5. Review each changed YAML field on GitHub, especially names, levels, rank,
   promotions, additions, and removals. Treat low-confidence fields and
   stable capture references as review evidence, not as approval.
6. Edit or reject uncertain changes. Merge only after the roster diff matches
   the screenshots and the operator is satisfied.
7. Never enable auto-merge, and never merge an OCR PR from an unverified
   account or batch.

The PR is the review boundary: it must show the roster diff, list low-confidence
fields only for fields below the OCR confidence floor, and link to stable
capture references from the committed metadata. It does not assign confidence
scores to every changed field. A successful screenshot upload does not authorize
a roster change.

### Troubleshooting

| Symptom | What it means | Operator action |
|---|---|---|
| `/game-state` is unavailable or responds with an enablement error | The guild, allowlist, command registration, or bot permissions differ | Use the private guild setup and guild allowlist in [`DISCORD-BOT-SETUP.md`](DISCORD-BOT-SETUP.md#game-state-private-roster-channel); do not broaden guild access |
| Upload exceeds 50 MiB or 20 files/100 MiB in one UTC day | A handler cap rejected the batch | Split the batch and retry only after confirming the rejected object was not published |
| The bot reports an R2 bucket/key after a timeout or uncertain PUT | Upload publication is ambiguous | Inspect the R2 object and `automation-state` metadata before retrying or deleting; never overwrite or delete a referenced object blindly |
| The follow-up is missing or the Discord response timed out | The dispatch or handler follow-up failed | Check `discord-command-handler.yml` and `wrangler tail`, and inspect the original interaction without posting its payload; retry only when the run is understood |
| OCR output changes names or fields | OCR, sorting, or rank/promotion interpretation is uncertain | Low-confidence fields should remain unmerged; verify manually and use `skill:roster` if needed |
| A roster PR includes no stable capture reference | The implementation or metadata contract is incomplete | Stop; do not merge. Review #88/#89 and the verified R2/lineage contract before changing the workflow |

For command registration, R2 setup, secrets, and storage maintenance, see
[`DISCORD-BOT-SETUP.md`](DISCORD-BOT-SETUP.md) and
[`discord/RUNBOOK.md`](../discord/RUNBOOK.md).

---

## Tasks

**Location:** `data/crew/tasks/*.yaml` (4 built-in definitions)

| File | id | Name |
|---|---|---|
| `mining-g3.yaml` | `mining-g3` | G3 Mining Run |
| `hostile-grind.yaml` | `hostile-grind` | Hostile Grinding |
| `armada-25.yaml` | `armada-25` | Level 25 Armada |
| `station-defense.yaml` | `station-defense` | Station Defense |

Each task file specifies three crew slots (`captain`, `officer_a`,
`officer_b`), a `tag_weights` map (closed `TagId` keys → integer scores),
an optional `synergy_bonus`, optional `faction_bonus`, and
`constraints.exclude_officers`.

**Adding a new task:** Create a new YAML file under `data/crew/tasks/`
with a unique `id` matching the filename (sans `.yaml`). Include at least
one of `tag_weights`, `synergy_bonus > 0`, or `faction_bonus` so the score
function is non-trivial. Submit as a PR. See
`specs/004-crew-optimizer/contracts/task.contract.md` for the full schema.

---

## Rosters

**Location:** `data/crew/roster/{account}.yaml`

The filename basename (without `.yaml`) is the account name. The optimizer
iterates every file in `data/crew/roster/` — **skipping `demo.yaml`** —
unless `--account X` narrows the run to one file.

### Staleness policy

`last_updated` is bumped automatically by every `skill:roster` maintenance
verb. The optimizer emits a banner warning at **7 days** (`warn`) and
escalates at **14 days** (`error`). These thresholds are the defaults from
`src/crew/staleness.ts`; override them per-account via
`staleness_overrides` in the YAML:

```yaml
staleness_overrides:
  warn: 10
  error: 21
```

### Opting out of committing a roster

Rosters are tracked by default so `discord-monitor.yml` can answer read-only
`!crew` commands in Discord and operators can generate `docs/crew/` reports
locally. To keep a new account roster private, add it to `.gitignore` (or
`.git/info/exclude` for a local-only override):

```
# private roster — not committed
data/crew/roster/main.yaml
```

If a roster was already committed, untrack it (`git rm --cached
data/crew/roster/<account>.yaml`) and commit that removal so future hosted
checkouts omit it.

Local CLI runs read on-disk YAML files in `data/crew/roster/` without consulting
Git ignore rules, so local runs still process an ignored roster and can still
write `docs/crew/<account>-optimize.md` while the file exists on disk. When the
untracked file is absent (such as in a clean `discord-monitor.yml` checkout),
the optimizer and Discord `!crew` handlers skip the missing account and continue
processing remaining rosters.

---

## `skill:roster` family

Seven subcommands for maintaining your roster (five YAML maintenance verbs plus `spocks.club`-compatible JSON import/export). All mutating verbs write keys in
stable order (`account`, `last_updated`, `staleness_overrides`,
`officers`) and sort `officers[]` by `id` before serializing (YAML
round-trip is idempotent modulo `last_updated`).

### `status`

```bash
npm run skill:roster -- status --account main   # single account
npm run skill:roster -- status                  # all accounts
```

Prints a table of account / officer count / age / freshness. Read-only;
no file mutations.

### `add`

```bash
npm run skill:roster -- add --account main --officer kirk --level 60 --rank 4 --promotions 3
```

Creates `data/crew/roster/main.yaml` if absent; upserts the named officer
entry; bumps `last_updated`. Flags: `--account` (required), `--officer`
(required), `--level`, `--rank`, `--promotions` (all optional; default to
1/1/0 for a new entry). Exits 1 if the officer id is unknown.

### `promote`

```bash
npm run skill:roster -- promote --account main --officer chen --level +5
npm run skill:roster -- promote --account main --officer chen --level 45
```

Updates `level` by delta (`+N`) or absolute value. Bumps `last_updated`.

### `rankup`

```bash
npm run skill:roster -- rankup --account main --officer pike
npm run skill:roster -- rankup --account main --officer pike --rank 3
```

Increments `rank` by 1 (default) or sets it to `--rank R`. Bumps
`last_updated`.

### `validate`

```bash
npm run skill:roster -- validate --account main   # single account
npm run skill:roster -- validate                  # all accounts
```

Validates the roster YAML against the zod schema in `src/crew/schemas.ts`
and cross-checks every officer id against `data/crew/officers.json`. Exit
0 = clean; exit 1 = unknown-officer warning; exit 2 = schema or YAML error
(message names the offending field). Read-only; no file mutations.

### `import-json`

```bash
npm run skill:roster -- import-json --account main --file ./spocks-club-officers.json [--force]
```

Imports a `spocks.club`-compatible JSON roster (`[...]`, `{ "officers": [...] }`,
`{ "officers": { "<id>": { ... } } }`, `{ "roster": [...] }`, or
`{ "data": { "officers": ... } }`) into `data/crew/roster/{account}.yaml`.
Resolves officers by canonical id, display name, or configured alias (normalizing
case, punctuation, apostrophes, and diacritics), derives `rank` and `promotions`
from `tier` when omitted, preserves `staleness_overrides` when overwriting with
`--force`, and reports any unknown officers as warnings without crashing.

### `export-json`

```bash
npm run skill:roster -- export-json --account main [--out ./spocks-club-export.json]
```

Exports `data/crew/roster/{account}.yaml` as a deterministic
`spocks.club-compatible/v1` JSON payload enriched with canonical officer display
names and `tier = promotions + 1`. Prints to stdout when `--out` is omitted.

---

## `skill:optimize-crew`

Ranks the top N legal crews for a given task against a roster.

```bash
npm run skill:optimize-crew -- --account main --task mining-g3
npm run skill:optimize-crew -- --account main --task mining-g3 --top 5
npm run skill:optimize-crew -- --all --task hostile-grind
```

| Flag | Default | Notes |
|---|---|---|
| `--account X` | — | Roster `data/crew/roster/{X}.yaml` must exist. Mutually exclusive with `--all`. |
| `--all` | — | Run against every roster in `data/crew/roster/` (skipping `demo.yaml`). |
| `--task T` | required | Task file `data/crew/tasks/{T}.yaml` must exist. |
| `--top N` | `3` | Number of recommendations to return per account. |

**Output format:** text table followed by a single-line JSON summary. Example
from `npm run skill:optimize-crew -- --account demo --task mining-g3`:

> Note: `generatedAt` and `stalenessDays` are replaced with placeholders; the actual CLI emits a fresh ISO-8601 timestamp and current staleness value per run.

```text
=== optimize-crew (task: mining-g3, top 3) ===

Account: demo
Status: ok
Rank  Score  Captain  Bridge  Below Deck  Rationale
----  -----  -------  ------  ----------  ---------
1     0.00   kirk     chen
{"skill":"optimize-crew","task":"mining-g3","topN":3,"generatedAt":"<timestamp>","accounts":[{"account":"demo","status":"ok","stalenessDays":<N>,"docWrite":"written","docPath":"docs/crew/demo-optimize.md","topCrews":[{"score":0,"captain":"kirk","bridge":["chen"],"belowDeck":[],"rationale":{"tags":[],"factionBonus":0,"synergyBonuses":[]}}]}]}
```

Exit codes:

- Exit 0 = success, including partial success when at least one account
  produced a recommendation.
- Exit 1 = infrastructure/load failure, such as officer database, task
  definition, roster directory, or schema mismatch failure before per-account
  recommendation processing can proceed.
- Exit 2 = usage/selector error or all configured accounts degraded (for
  example, every selected roster is missing or malformed).

The skill also writes `docs/crew/{account}-optimize.md` (regenerated only
when the input hash changes) and appends a job summary for CI.

---

## `skill:progression`

Ranks the top officer upgrades by marginal utility across built-in task
classes (`mining`, `hostiles`, `armada`, `isolytic`, `pvp`, `utility`). The
progression analyzer uses hard-coded task-class tag groups in
`src/crew/progression.ts`; it does not iterate the task YAML files.

```bash
npm run skill:progression -- --account main
npm run skill:progression -- --all
```

| Flag | Default | Notes |
|---|---|---|
| `--account X` | — | Single account. Mutually exclusive with `--all`. |
| `--all` | — | Run against every roster in `data/crew/roster/` (skipping `demo.yaml`). |

**Output format:** text table followed by a single-line JSON summary. Example
from `npm run skill:progression -- --account demo`:

> Note: `generatedAt` and `stalenessDays` are replaced with placeholders; the actual CLI emits a fresh ISO-8601 timestamp and current staleness value per run.

```text
=== progression ===

Account: demo
Status: ok
Rank  Officer  Priority  Current    Reason
----  -------  --------  ---------  ----------------------------------------------------
1     chen     45.00     L35 R2 P1  Raises hostiles impact while closing level/rank gap.
2     pike     35.00     L45 R3 P2  Raises hostiles impact while closing level/rank gap.
{"skill":"progression","generatedAt":"<timestamp>","accounts":[{"account":"demo","status":"ok","stalenessDays":<N>,"docWrite":"written","docPath":"docs/crew/demo-progression.md","nextActions":[{"officerId":"chen","priority":45,"reason":"Raises hostiles impact while closing level/rank gap.","level":35,"rank":2,"promotions":1},{"officerId":"pike","priority":35,"reason":"Raises hostiles impact while closing level/rank gap.","level":45,"rank":3,"promotions":2}],"qualitySignals":[{"task_class":"pvp","covered_by_owned":1,"missing_high_value":19,"top_missing_officers":["mccoy","spock","sulu"]},{"task_class":"hostiles","covered_by_owned":2,"missing_high_value":12,"top_missing_officers":["sulu","chang","dajash-tolra"]},{"task_class":"utility","covered_by_owned":1,"missing_high_value":9,"top_missing_officers":["mccoy","spock","uhura"]},{"task_class":"armada","covered_by_owned":0,"missing_high_value":6,"top_missing_officers":["byr-chkelrer","chakotay","dajash-tolra"]},{"task_class":"mining","covered_by_owned":0,"missing_high_value":4,"top_missing_officers":["stonn","t-pring","tom-paris"]},{"task_class":"isolytic","covered_by_owned":0,"missing_high_value":2,"top_missing_officers":["locutus","seven-of-eleven"]}]}]}
```

Exit codes:

- Exit 0 = success, including partial success when at least one account
  produced a recommendation.
- Exit 1 = infrastructure/load failure, such as officer database, roster
  directory, or schema mismatch failure before per-account recommendation
  processing can proceed.
- Exit 2 = usage/selector error or all configured accounts degraded (for
  example, every selected roster is missing or malformed).

The skill also writes `docs/crew/{account}-progression.md` (regenerated
only when the input hash changes) and appends a job summary for CI.

---

## Automation

There is no `optimize-crew.yml` workflow in the repository. Run the optimizer
and progression skills locally to generate reports under `docs/crew/`.
`knowledge-rebuild.yml` only rebuilds `data/crew/knowledge-embeddings.json`;
it does not run the optimizer or regenerate account reports.

---

## Discord v2 commands

The read-only Discord message commands are implemented and reuse the committed
crew database, task definitions, and roster YAML.

Read-only Discord commands reuse the committed crew database, task
definitions, and roster YAML. Every account-scoped command requires
`--account X`; if omitted, the bot responds with the discovered roster file
names.

**Operator note:** Responses from `best`, `status`, `progression`, `roster show`, `knowledge`, and `officers` are rendered as plain Discord markdown strings and may be truncated to **1900 characters** to fit Discord's message limits. If
truncation occurs, the response ends with a footer suggesting you narrow the
query using available filters (e.g., `--owned`, `--faction`). The `synergy` and `tasks` commands produce fixed-shape output and do not truncate. Output is
**retrieval-only** — no LLM generation, no speculation; every byte is
traceable to a committed source.

### Reference table

| Command | Usage | Flags | Truncation behavior |
|---|---|---|---|
| `best` | `!crew best <task-id>` | `--account X` (req), `--top N` (opt, 1–3, def 1) | 1900-char footer with filter guidance |
| `status` | `!crew status` | `--account X` (req) | 1900-char limit (rarely hit; roster table is compact) |
| `progression` | `!crew progression` | `--account X` (req) | 1900-char footer with guidance |
| `roster show` | `!crew roster show` | `--account X` (req) | 1900-char footer with guidance |
| `explain` | `!crew explain <officer>` | `--account X` (req); officer id or case-insensitive name | 1900-char limit (single officer fits) |
| `synergy` | `!crew synergy <group>` | `--account X` (req); exact snake_case group name (case-insensitive input) | no truncation (fixed-shape output) |
| `tasks` | `!crew tasks` | `--account X` (req) | no truncation (fixed-shape output) |
| `officers` | `!crew officers` | `--account X` (req), `--owned` (opt), `--faction X` (opt) | 1900-char footer **requires** `--owned` or `--faction` to narrow |
| `knowledge` | `!crew knowledge <query>` | `--top N` (opt, 1–5, def 3) | 1900-char footer with guidance |

### Detailed usage

#### `!crew best <task-id> --account X [--top N]`

Ranks the top N legal crews for a task against your roster.

```
!crew best mining-g3 --account main
!crew best hostile-grind --account demo --top 3
```

**Flags:**
- `--account X` (required): Roster account name (`data/crew/roster/{X}.yaml` must exist)
- `--top N` (optional): Number of recommendations (1–3, default 1)

**Output:** Numbered crew recommendations with:
- Score (higher = better match; 0.00 = no matched signals)
- Captain, bridge officers, below-deck officers
- Matched tags and their weights (`tag(+weight)←contributor`)
- Synergy bonuses and groups
- Captain maneuver and officer ability summaries

**Example:**

```
**Crew best — mining-g3**
- account: `main`
- task: `mining-g3`
- top: 3

### #1 — score 0.00
\`\`\`text
captain   kirk
bridge    chen, scott
below     pike
\`\`\`
- matched tags: mining(+10)←task, exploration(+5)←kirk_maneuver, resilience(+3)←chen_ability
- synergies: federation_command (+10), minerology_experts (+5)
- captain maneuver: Boost mining yield
- officer abilities: Enhanced ore processing | Extended scan range
```

#### `!crew status --account X`

Summarizes roster freshness and validation (count of owned/unowned officers,
staleness level, unknown officer ids).

```
!crew status --account main
```

**Output:** A table of officer names, ownership status (yes/no), and for owned
officers: level, rank, promotions. Staleness level (`ok`/`warn`/`error`) and
staleness age in days. List of unknown officer ids (roster references an officer
not in `data/crew/officers.json`).

#### `!crew progression --account X`

Shows which officers to upgrade next for maximum impact across all task classes.

```
!crew progression --account main
```

**Output:** Two sections:
1. **Promotion order** — officers ranked by priority score (higher = bigger
   marginal gain). Each line shows: officer id, priority score, current state
   (L{level} R{rank} P{promotions}), and the reason (e.g., "Raises hostiles
   impact while closing level/rank gap").
2. **Missing high-value officers** — officers not in your roster that would
   yield large gains if obtained. Listed by task class (mining, hostiles,
   armada, isolytic, pvp, utility).

#### `!crew roster show --account X`

Displays your current roster entries (all officers, owned/unowned).

```
!crew roster show --account main
```

**Output:** Table with columns: id, owned (yes/no), level, rank, promotions.

#### `!crew explain <officer> --account X`

Looks up officer details by kebab-case id or case-insensitive name.

```
!crew explain kirk --account main
!crew explain "James T. Kirk" --account main
```

**Output:** Officer profile:
- Faction, BDA role, synergy groups
- Captain maneuver (text + tags)
- Officer ability (text + tags)
- Rank curve, added in patch, source citation

#### `!crew synergy <group> --account X`

Lists all members of a synergy group (case-insensitive input, matches exact
snake_case group name from the database).

```
!crew synergy federation_command --account main
!crew synergy FEDERATION_COMMAND --account main  # case-insensitive input
```

**Output:**
- Canonical group name (as stored in the database)
- Member count and member list: name (kebab-case id) — faction, BDA role

#### `!crew tasks --account X`

Lists available task definitions.

```
!crew tasks --account main
```

**Output:**
- Per-task line: \`{task-id}\` — {task-name}: {short description}

Built-in task ids: `mining-g3`, `hostile-grind`, `armada-25`,
`station-defense`. New tasks can be added to `data/crew/tasks/` — see
[Tasks](#tasks) section above.

#### `!crew officers --account X [--owned] [--faction X]`

Dumps the officer inventory, optionally filtered.

```
!crew officers --account main                   # all officers in database
!crew officers --account main --owned           # officers in your roster
!crew officers --account main --faction federation
!crew officers --account main --owned --faction klingon
```

**Flags:**
- `--owned` (optional): Show only officers in your roster
- `--faction X` (optional): Filter by faction (federation, klingon, romulan,
  independent, rogue, non_aligned; case-insensitive)

**Output:** Per-officer line: name (\`id\`) — faction, BDA role; roster state
(owned L{level} R{rank} P{promotions}, unowned, or not in roster); synergy
groups.

**Note:** Full output (all 37 officers) is ~3000 chars and truncates. Operators
are asked to use `--owned` or `--faction X` to narrow the results.

#### `!crew knowledge <query> [--top N]`

Retrieves knowledge from the embedded crew knowledge base without generation.
Query is matched against chunks from:
- `docs/stfc-game-knowledge.md` (domain reference)
- `data/crew/officers.json` (officer profiles)
- `data/crew/tasks/*.yaml` (task definitions)

```
!crew knowledge what are federation command synergies?
!crew knowledge mining gear requirements --top 5
```

**Flags:**
- `--top N` (optional): Number of results (1–5, default 3)

**Output:**
- Per-hit section: score (raw cosine similarity, -1..1), citation with line range,
  and 320-character preview of the matched chunk
- Citation format: `**source:LX-LY**` (e.g., `**docs/stfc-game-knowledge.md:L42-L58**`)
- Every byte is traceable to committed source files; no generation

**Example:**

```
**Crew knowledge — \`mining synergies\`** (top 3)

### #1 — score 0.843
**data/crew/officers.json:L142-L168**
\`\`\`text
Officer Scott (id: scott)
Faction: federation. Role: captain.
Synergy groups: federation_engineering, minerology_experts.
Captain maneuver: +15% mining yield per minerology_experts ally
Officer ability: Reduce ship power draw during extended mining…
\`\`\`

### #2 — score 0.781
**docs/stfc-game-knowledge.md:L423-L445**
\`\`\`text
Minerology synergy group bonuses:
- +5% ore value per member present in crew
- +2% mining duration reduction per promotion level of highest…
\`\`\`
```

### Knowledge embedding and rebuild

**Source files (auto-watched):**
- `docs/stfc-game-knowledge.md`
- `data/crew/officers.json`
- `data/crew/tasks/`

**Artifact:** `data/crew/knowledge-embeddings.json` — committed cache of chunked
and embedded knowledge. Built at:
1. **Push time:** The `knowledge-rebuild.yml` workflow watches the source paths
   and auto-rebuilds on change. Takes ~10 seconds; commits the updated
   `knowledge-embeddings.json` back to the branch.
2. **Manual rebuild:** Run `npm run crew:knowledge:rebuild -- --force` locally to force a
   rebuild; the bare command skips when sources are unchanged (useful for testing or offline development).

**CLI:** `npm run crew:knowledge:rebuild [--force]`

```bash
npm run crew:knowledge:rebuild              # rebuild if sources changed
npm run crew:knowledge:rebuild --force      # force rebuild even if unchanged
STFC_KNOWLEDGE_MODEL=minilm npm run crew:knowledge:rebuild    # use MiniLM embedder (opt-in)
```

**Environment variable:** `STFC_KNOWLEDGE_MODEL`
- Unset or `hashed` (default): Use hashed bag-of-words embedder (fast,
  offline, no network, ~384 dims, deterministic, no ML model download)
- `minilm`: Use Xenova/all-MiniLM-L6-v2 (requires network on first run to
  download ONNX weights, then cached locally, better semantic matching)

**Rebuild output:**
```
up-to-date: data/crew/knowledge-embeddings.json (<N> chunks, hash abcd1234…)
```

or (if changed):

```
rebuilt: data/crew/knowledge-embeddings.json (<N> chunks, hash efgh5678…)
```

**Workflow behavior (`knowledge-rebuild.yml`):**
1. Watches: `docs/stfc-game-knowledge.md`, `data/crew/officers.json`,
   `data/crew/tasks/**`
2. Triggers on: push to watched paths OR `workflow_dispatch` (manual run)
3. Runs: `npm run crew:knowledge:rebuild` with default embedder (hashed)
4. Commits back: If embeddings changed, commits
   `data/crew/knowledge-embeddings.json` with message
   `chore(crew): regen knowledge embeddings [skip ci]`
5. No periodic cron; pipeline is pure-compute and completes in seconds

---

The crew optimizer's Discord interface currently uses read-only `!crew`
message commands. The separate Discord interaction bridge exposes the
commands listed in `discord/commands.json`; crew slash commands are not
defined there.

See also `docs/stfc-game-knowledge.md` for the domain reference (officer
stats, faction synergy groups, BDA role taxonomy) that underpins the
officer database and scoring model.

---

## Troubleshooting

### Unknown-officer error

```text
ERROR: roster references officer 'X' which is not in data/crew/officers.json. Add the officer (PR welcomed) or remove it from the roster.
```

Source: `src/crew/database.ts` (`UNKNOWN_OFFICER_TEMPLATE`). The officer id
in your roster YAML does not exist in `data/crew/officers.json`. Either:

1. Fix the id spelling (kebab-case, e.g. `seven-of-eleven` not `7-of-11`).
2. Remove the entry from the roster with `skill:roster` if you don't own it.
3. Add the missing officer to `data/crew/officers.json` and file a PR.

### Stale roster

The optimizer emits a staleness banner but continues. To silence it,
refresh your roster by running `skill:roster add` or `skill:roster promote`
for any officer (this bumps `last_updated`). Or raise the thresholds via
`staleness_overrides` in the roster YAML.

### Missing task definition

```text
ERROR: Missing required --task <id>.
Usage: optimize-crew --task <id> [--account X | --all] [--top N]
```

or (from the task loader):

```text
ERROR: Could not load task "nope" (data/crew/tasks): Could not read task definition data/crew/tasks/nope.yaml: ENOENT: no such file or directory, open 'data/crew/tasks/nope.yaml'
```

Check `ls data/crew/tasks/` for the available ids, or add a new task YAML.

### Schema mismatch

```
Officer database schema mismatch in data/crew/officers.json at {path}: {message}
```

Source: `src/crew/database.ts`. The JSON at the named path failed zod
schema validation. The error message names the failing field. Run
`skill:roster validate` to surface roster-level schema issues separately.
If you've hand-edited `data/crew/officers.json`, compare against the shape
in `specs/004-crew-optimizer/contracts/officer-db.contract.md`.

### `Could not read officer database`

```
Could not read officer database data/crew/officers.json: ENOENT
```

The file is missing. Confirm you are running from the repo root and that
`data/crew/officers.json` is not in your `.gitignore`.
