# Tasks — Crew Optimizer

> **Scope of this file.** Per the Part-1 plan decision in
> `~/.copilot/session-state/.../plan.md` and the issue body of #77,
> this `tasks.md` is for **in-spec consumption only**. It is NOT used
> to generate additional GitHub issues; the 19 issues on the board
> (#77 + #78..#95) are the authoritative work breakdown.
> `speckit.taskstoissues` is explicitly **skipped** for this feature.

## Conventions

- Per-task IDs are `T###` and stable across edits.
- Each task references the GitHub issue it lands under.
- "Wired into `tests/index.test.ts`" is required for every new test
  file in the same PR.
- All maintenance verbs auto-bump `last_updated` (FR-006); all
  workflow YAML edits ship with the matching Rule 3 pinning test
  update in the same commit (`.github/copilot-instructions.md` Rule 3).

## Phase 0 — `speckit.specify` (issue #77)

- **T001** Author `specs/004-crew-optimizer/spec.md` covering v1, v1.5,
  v2 with FR-001..FR-026, the POC acceptance bar verbatim, and the
  pre-resolved decisions (tracked-by-default roster, v1 tag enum
  locked). _Status: done._

## Phase 1 — `speckit.clarify` (issue #77)

- **T002** Resolve the 5 open questions from the source plan Part 3
  ("Open questions to resolve in P1") and encode answers into the
  spec. _Status: done — Q1 hand-curate for v1 (research R2); Q2 lock
  v1 tag enum (FR-002 / R3); Q3 tracked-by-default (FR-004 / R4); Q4
  defer multi-account to v2+ (R5); Q5 subcommand UX (FR-006 / R6)._

## Phase 2 — `speckit.plan` (issue #77)

- **T003** Author `plan.md` with the Constitution Check table,
  technical context, project structure, and the v1 amendment plan.
- **T004** Author `research.md` (R1–R11) covering scoring model,
  officer DB seeding, tag enum lock, roster privacy, multi-account,
  CLI UX, staleness, report regeneration, v1.5 OCR (deferred), v2
  knowledge retrieval, and the test-layer matrix.
- **T005** Author `data-model.md` with the Officer / Task / Roster /
  Recommendation / KnowledgeChunk shapes and their invariants.
- **T006** Author `quickstart.md` (v1 operator walkthrough).
- **T007** Author the four contract docs:
  `contracts/officer-db.contract.md`,
  `contracts/roster.contract.md`,
  `contracts/task.contract.md`,
  `contracts/optimizer-cli.contract.md`. _Status: T003–T007 done._

## Phase 3 — `speckit.constitution` + plan-template re-sync (issue #77)

- **T008** Draft v1 amendment to `.specify/memory/constitution.md`:
  Principle II adds skill:roster (+5 subcommands), skill:optimize-crew,
  skill:progression. Principle V adds the four crew-optimizer durable
  inputs (officers, tasks, roster tracked-by-default, generated
  per-account report). Security & Compliance adds optimize-crew.yml
  to the SHA-pinning enumeration. Version bump v1.5.0 → v1.6.0.
- **T009** Editorial pass on the amendment. Apply surgical grammar fixes and
  flag any out-of-scope claim for review.
- **T010** Rule 1 plan-template re-sync: run the grep
  `grep -nE 'STFC_ACCOUNTS|promo-codes\.txt|DISCORD_BOT_TOKEN|data/discord|data/digests|huggingface|discord\.com|data/crew|skill:roster|skill:optimize-crew|optimize-crew\.yml' .specify/templates/*.md`,
  cross-check each match, update lagging templates. Single match in
  `plan-template.md:44` updated to enumerate the new durable inputs
  and reference v1.6.0. _Status: T008–T010 done._

## Phase 4 — `speckit.analyze` (issue #77)

- **T011** Cross-artifact consistency sweep. Verdict: PASS.
  Issue cross-references audited against `gh issue list --search
  'crew-plan-id in:body'`; #79/#81/#82/#83/#90/#91/#92/#93 references
  corrected to #85/#87/#88/#83/#91/#92/#93/#94 per the live board.
  _Status: done._

## Phase 5 — `speckit.tasks` (issue #77)

- **T012** Author this `tasks.md`. _Status: done._
- **T013** Open PR with `Closes #77` (single line, per Rule 6),
  title `feat(004-crew-optimizer): P0–P5 spec pipeline + v1
  constitution amendment`. Request technical and scope review.

## Implementation tasks (in-spec map for the 19-issue board)

> These T### identifiers are referenced inside the spec/plan/research
> artifacts for future cross-linking. They are NOT issue creation
> targets. The board issues are the authoritative work breakdown.

### v1 — core

| T### | Maps to issue | Scope | Test acceptance |
|---|---|---|---|
| T100 | #78 | Data layer: `src/crew/{schemas,database,roster,tasks}.ts` + `data/crew/officers.json` seed (~30–50 officers) + `data/crew/tasks/*.yaml` (4 tasks: `mining-g3`, `hostile-grind`, `armada-25`, `station-defense`) + `data/crew/roster/demo.yaml` | `tests/crew/{schemas,database,roster,tasks,realdata}.test.ts`; unknown-officer error path verbatim; wired into `tests/index.test.ts` |
| T101 | #79 | Engine: `src/crew/{optimizer,progression,staleness,diff}.ts` + tiny-world fixtures under `tests/crew/fixtures/` | Engine tests + ≥1 fixture end-to-end run; wired into `tests/index.test.ts` |
| T102 | #80 | `skill:roster` family (5 subcommands) with stable YAML round-trip + auto-bump `last_updated` + temp-dir-scoped CLI tests | Per-subcommand CLI tests + byte-stable round-trip assertion; tests NEVER touch live `data/crew/roster/`; wired into `tests/index.test.ts` |
| T103 | #81 | `skill:optimize-crew` + `skill:progression`, wired into `src/cli.ts`, honour `runAll` exit-code convention | Per-account iteration + exit-code tests; wired into `tests/index.test.ts` |
| T104 | #82 | `.github/workflows/optimize-crew.yml` (no cron, group `stfc-crew-optimizer`, push on `data/crew/**` + `workflow_dispatch`, rebase-before-push) + workflow pinning tests | `tests/skills/optimizeCrew.test.ts` asserts triggers, group, SHA-pinned actions; `pre-commit-checks.mjs` workflow-pinning gate passes |
| T105 | #83 | Operator docs: `README.md` section, `docs/CREW-OPTIMIZER.md` (incl. `.gitignore` opt-out snippet), `data/crew/roster/demo.yaml`, quickstart cross-ref | `demo.yaml` validates via T100's real-data test |
| T106 | #84 | v1 review | Review the linked PRs before merging |

### v1.5 — Discord/OCR (gated on OCR POC)

| T### | Maps to issue | Scope | Test acceptance |
|---|---|---|---|
| T200 | #85 | Local OCR POC measured against every FR-020 criterion using 20 representative screenshots from actual gameplay. Prerequisite: production `/game-state` capture validation and operator upload per the #158/#85 blocker history; that validation is not part of this local OCR spike. | Post a measurement table to #85 covering field accuracy (≥95%), per-batch human review (≤2 minutes), compressed model size (≤500 MB), CPU `ubuntu-latest` runner time (≤30 seconds per screenshot), and cold start (≤2 minutes) |
| T201 | #86 | Review #85 measurements and record the gate verdict before #87–#90 proceed; retain the outcome routing defined by the issue. | Verdict comment uses the exact Rule 9b header `**APPROVE**` or `**CHANGES_REQUESTED**` |
| T202 | #87 | Reconciled R2-backed OCR source, metadata/index/lineage on `automation-state`, and the explicit capture-selection/account-association contract in `contracts/capture.contract.md`; preserve `skill:bootstrap-roster` and applicable template re-sync requirements. Production authorization and live evidence remain separate gates. | Second constitution PR merged and Rule 1 re-sync evidence recorded after the issue scope and applicable template target are reconciled |
| T203 | #88 | Proposed revised scope, pending reconciliation of #88's issue body: `src/crew/ocr.ts` + R2-backed image input and authorized access path + `.github/workflows/roster-sync.yml` + PR-opening logic and pinning tests; do not implement Discord CDN attachment ingestion as the OCR source. | End-to-end capture-to-human-reviewed-PR loop works on a test channel; OCR and diff-vs-overwrite tests, tests for the agreed R2/metadata input contract, PR-opening and pinning tests pass; re-check `tests/skills/discordMonitor.test.ts` only if shared behavior changes; wire new test files into `tests/index.test.ts` |
| T204 | #89 | Proposed revised scope, pending reconciliation of #89's issue body: v1.5 operator docs for screenshot capture, device resolution, Discord guidance, and troubleshooting, based only on the source/access behavior verified by #88. | Doc-only, after #88 establishes supported behavior |
| T205 | #90 | v1.5 review | Review the linked PRs with `npm run crew:v15-review-gate -- --prs <numbers>` against the current head revision; every linked PR must be merged, not draft, and carry an independent **APPROVE** header attributed to Data. GitHub review metadata or an explicit `Reviewed revision` comment must bind the verdict to the PR head SHA. The report is evidence only and never enables merge or claims live sync. |

### v2 — Read-only interactive Discord commands (gated on v1 ship)

| T### | Maps to issue | Scope | Test acceptance |
|---|---|---|---|
| T300 | #91 | `src/crew/commandParser.ts` (allowlist class + rate limit + `!crew help`) | `tests/discord/commandParser.test.ts`; wired into `tests/index.test.ts` |
| T301 | #92 | `src/crew/commandHandlers.ts` for the 8 read-only verbs (`best`, `status`, `progression`, `explain`, `synergy`, `tasks`, `officers`, `roster show`) | `tests/crew/commandHandlers.test.ts` per verb + integration test via the parser; wired into `tests/index.test.ts` |
| T302 | #93 | `src/crew/knowledge.ts` (chunking + embeddings) + `data/crew/knowledge-embeddings.json` + `skill:knowledge-rebuild` + `!crew knowledge` handler — RETRIEVAL-ONLY, no LLM generation (FR-024) | `tests/crew/knowledge.test.ts` (chunking determinism + cache invalidation + top-k ordering); wired into `tests/index.test.ts` |
| T303 | #94 | `.github/workflows/knowledge-rebuild.yml` (triggers on push to `docs/stfc-game-knowledge.md` / `data/crew/officers.json` / `data/crew/tasks/**`; group `stfc-knowledge-rebuild`) + workflow pinning tests | `tests/skills/knowledgeRebuild.test.ts` asserts triggers, group, action SHAs |
| T304 | #95 | v2 operator docs (Discord commands section, `!crew help` output documented, v3 slash-commands deferred-scope note) + review | Review the linked PRs before merging |

## Hand-off note for #78 (the first impl issue after #77 merges)

When implementing #78:

1. The schemas in `src/crew/schemas.ts` MUST match the shapes in
   `data-model.md` exactly. zod validation errors should be human-
   readable (the unknown-officer error is verbatim per FR-010).
2. The `officers.json` seed (~30–50 entries) sources from
   `docs/stfc-game-knowledge.md` section 6. Every tag in the
   `captain_maneuver.tags` and `officer_ability.tags` arrays MUST be a
   member of the locked v1 enum (FR-002).
3. `data/crew/roster/demo.yaml` is the schema-documentation file
   that operators copy when bootstrapping. It MUST validate against
   the schema in `tests/crew/realdata.test.ts`.
4. Tests are wired into `tests/index.test.ts` in the SAME PR (Part 2
   of the source plan; non-negotiable per the closing criteria).
