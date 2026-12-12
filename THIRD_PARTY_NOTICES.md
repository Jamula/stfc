# Third-Party Notices & Provenance Inventory

This document records the evidence-based license, attribution, and provenance
audit for all non-original, third-party-referenced, and external materials
associated with `Jamula/stfc` (`main`), tracked under
[issue #402](https://github.com/Jamula/stfc/issues/402).

> **Important:** Recording provenance, source links, or contributor credits in
> this file is factual attribution metadata only. Attribution, public
> availability, or external links do **not** establish redistribution
> permission or grant any third-party license.

---

## Audit Method and Repository Evidence

This inventory was refreshed on 2026-12-12 against `origin/main`
`b68d679329cbca5cd91a8124d71ff06915e3cd15`, reusing the merged provenance work in
[PR #489](https://github.com/Jamula/stfc/pull/489),
[PR #517](https://github.com/Jamula/stfc/pull/517), and
[PR #529](https://github.com/Jamula/stfc/pull/529).

- A `git ls-files` audit of image, font, audio, video, document/archive, and
  model-weight extensions found one tracked non-code asset:
  `web/public/pwa-icon.svg`. Its repository-local authorship and scope are
  recorded in §4.
- The committed knowledge cache's source list is derived from
  `data/crew/knowledge-embeddings.json` and checked against §3 by
  `tests/ci/license-provenance-invariants.test.ts`; the test also verifies the
  cache's model, chunker version, chunk count, and officer-record count.
- All six committed npm lockfiles and their SPDX license metadata are
  inventoried in §6, including copyleft transitive dependencies and the two
  non-root packages lacking license metadata.
- Tracked model-weight binaries remain prohibited, and external model
  identifiers are confined to the opt-in references in §5.
- A Git-history review confirms that PR #429 removed the eleven community-sheet
  mirrors from the current tree but did not establish permission for the
  historical blobs or authorize a history rewrite.

These checks establish the current repository disposition and detect future
inventory drift. They are not a legal determination, an upstream license
search, or evidence that any unresolved material may be redistributed.

---

## 1. Original Project Code (`LICENSE` & `NOTICE`)

- **License:** [Apache License 2.0](./LICENSE) (`Copyright 2026 Jamula, Inc.`).
- **Scope:** Original project source code authored for `Jamula/stfc` only.
  Excludes third-party materials, linked external publisher/community
  references, optional external models, and npm dependencies (see also
  [`NOTICE`](./NOTICE)).
- **Verification basis:**
  - Owner confirmation in
    [#402](https://github.com/Jamula/stfc/issues/402#issuecomment-6882288068)
    confirmed `Jamula, Inc.` as copyright holder for original project code with
    authority to grant Apache-2.0 (explicitly excluding third-party material).
  - [PR #460](https://github.com/Jamula/stfc/pull/460) aligned `LICENSE` to the
    canonical Apache-2.0 Appendix layout so automated license detectors
    recognize `Apache-2.0`.
  - [PR #474](https://github.com/Jamula/stfc/pull/474) removed the Squad
    framework and updated `LICENSE`'s Appendix scope note to drop obsolete
    `.squad/LICENSE.*` and `.github/skills/` references.

---

## 2. Reconciled / Removed Third-Party Content (Not Present on `main`)

The following previously tracked third-party items were removed from `main` and
are no longer distributed in the current working tree:

| Material | Prior location(s) | Removal PR | Current `main` status | Historical Git status |
| --- | --- | --- | --- | --- |
| Upstream Squad framework & MIT-adapted agent/skill templates (`bradygaster/squad`, `tamirdresher/squad-skills`) | `.squad/`, `.squad/LICENSE.squad`, `.squad/LICENSE.squad-skills`, `.github/agents/squad.agent.md`, `.github/skills/*`, `.mcp.json` | [PR #474](https://github.com/Jamula/stfc/pull/474) (prior MIT notices added in [PR #438](https://github.com/Jamula/stfc/pull/438)) | **Removed** — zero tracked files remain under `.squad/`, `.github/agents/`, `.github/skills/`, or `.mcp.json` | Retained in pre-#474 Git history alongside their upstream MIT notices |
| Mirrored CSV snapshots of the STFC Community Reference Sheet (*Starfleet Academy, Athena & Duo Waves — M90 & M91*) | `docs/stfc-knowledge/community-reference-sheet/*.md` | [PR #429](https://github.com/Jamula/stfc/pull/429) | **Replaced with link-only stubs** — zero sheet rows, excerpts, or calculators on `main`; `scripts/fetch-community-sheet.ts` (renamed from `.mjs` in [PR #484](https://github.com/Jamula/stfc/pull/484)) exits with an error before fetching or writing | **Unresolved** — pre-#429 commits remain in Git history; redistribution permission for historical copies has not been established |

---

## 3. In-Tree STFC Reference, Knowledge, and Crew Data on `main`

Every tracked file on `main` that compiles, links, or references external game
or community information is inventoried below with its verified origin and
current rights status.

| Path(s) | Origin | Contents | Rights & Terms Status |
| --- | --- | --- | --- |
| [`docs/stfc-game-knowledge.md`](./docs/stfc-game-knowledge.md) | Commit `13bfe1e9` / [PR #3](https://github.com/Jamula/stfc/pull/3); Section 14 converted to link-only in [PR #429](https://github.com/Jamula/stfc/pull/429) | Hand-compiled STFC overview (buildings, resources, ships, officers, factions, research, web-store endpoints, news links, promo-code trackers, and external links to `startrekfleetcommand.com`, `stfc.space`, STFC Fandom Wiki, Reddit, and the community sheet index) | **Unresolved.** No item-level source mapping or verified reuse grant exists in-repo. See §3.1 below for publisher terms evidence. |
| [`data/crew/officers.json`](./data/crew/officers.json) | [PR #98](https://github.com/Jamula/stfc/pull/98); expanded to the current taxonomy in [PR #494](https://github.com/Jamula/stfc/pull/494) | 322 structured officer records spanning the `added_in_patch` values represented in the file, with Star Trek / STFC character names, factions, synergy groups, and original tag-oriented maneuver/ability summaries. Every record cites `docs/CREW-OPTIMIZER.md#provenance`, whose in-repository statement says no third-party text or dataset was copied. | **Unresolved.** The repository statement records authorship/provenance for the taxonomy, but it does not establish rights for any referenced trademarked names or verify any external item-level source terms. |
| [`data/crew/tasks/armada-25.yaml`](./data/crew/tasks/armada-25.yaml), [`hostile-grind.yaml`](./data/crew/tasks/hostile-grind.yaml), [`mining-g3.yaml`](./data/crew/tasks/mining-g3.yaml), [`station-defense.yaml`](./data/crew/tasks/station-defense.yaml) | [PR #98](https://github.com/Jamula/stfc/pull/98) | Hand-authored crew-optimizer scoring weight configurations | **Unresolved** for any community-derived gameplay heuristics or STFC-specific terminology (no external source or terms recorded in-file); schema and optimizer weights are original project configuration. |
| [`data/crew/roster/demo.yaml`](./data/crew/roster/demo.yaml), [`docs/crew/demo.md`](./docs/crew/demo.md) | Crew optimizer demo fixtures | Synthetic demo account roster referencing 5 STFC officer IDs (`chen`, `gowron`, `kirk`, `pike`, `seven-of-eleven`) and generated sample report | **Unresolved** only to the extent officer identifiers reference Star Trek / STFC character names; demo roster values are synthetic. |
| [`data/crew/knowledge-embeddings.json`](./data/crew/knowledge-embeddings.json) | [PR #130](https://github.com/Jamula/stfc/pull/130); rebuilt for the current corpus in [PR #494](https://github.com/Jamula/stfc/pull/494) | Deterministic hashed bag-of-words retrieval cache (`model: hashed-bow-v2`, `chunkerVersion: v2`) containing 363 literal text chunks and line-anchored citations built exclusively from 6 tracked files: `docs/stfc-game-knowledge.md`, `data/crew/officers.json`, and the 4 `data/crew/tasks/*.yaml` files. Does **not** ingest `docs/stfc-knowledge/**`. | **Inherits unresolved status** of its 6 input files because literal chunks are committed and returned by `!crew knowledge`. |
| [`docs/stfc-knowledge/README.md`](./docs/stfc-knowledge/README.md) & [`docs/stfc-knowledge/community-reference-sheet/`](./docs/stfc-knowledge/community-reference-sheet/README.md) (`README.md`, `01-intro.md`–`11-critical-damage-mitigation.md`) | [PR #429](https://github.com/Jamula/stfc/pull/429) | Strictly link-only six-field `## Lineage` stubs pointing to Google Sheet `19gxHFoje5GGRWSmE9BtSp97j_zOnMY4jBP9gFr1zi90` (previously recorded contributors: JulesVern, Quasel, BlueMandalorian, STFC Officer Tool Discord `#data-collection`). Zero mirrored rows or excerpts. | **Link-only; redistribution permission not established.** Upstream sheet content is not redistributed on `main`. |
| [`docs/stfc-knowledge/ops-progression/README.md`](./docs/stfc-knowledge/ops-progression/README.md) | Link-only lineage index | Strictly link-only references to the Ops Progression Google Sheet (previously recorded contributors: JulesVern, BlueMandalorian, RevDeuce), `1337wiki.com`, Scopely Helpshift FAQs, and YouTube videos. Zero local data. | **Link-only; redistribution permission not established.** |
| [`docs/stfc-knowledge/discord-channels/README.md`](./docs/stfc-knowledge/discord-channels/README.md) & [`officer-tool-data-collection/README.md`](./docs/stfc-knowledge/discord-channels/officer-tool-data-collection/README.md) | Link-only lineage stub | Metadata stub for STFC Officer Tool Discord `#data-collection` (guild `639255937869152267`, channel `1115978499400933473`). Zero messages ingested; bot access unverified. | **Link-only; redistribution permission not established.** |
| [`promo-codes.txt`](./promo-codes.txt) | Seeded from public community trackers (`mrguider.org`, `gamerant.com`, `levelgeeks.net`, `axeetech.com`, `gamesroid.com`, May 2026) | Plain list of short alphanumeric STFC promo-code strings and brief Ops-level comments | Contains short factual code strings rather than copied prose; web-store redemption remains governed by Scopely Terms of Service (see `README.md` Disclaimer). |

### 3.1 Verified Publisher & Community Terms Findings (2026-11-15)

- **Scopely Fan Content Policy:** The official
  [STFC Legal Hub](https://startrekfleetcommand.com/legal-hub/) lists a Fan
  Content Policy linking to
  `https://www.scopely.com/en/legal?id=fan-content-policy&langSection=en`, but
  loading that URL in a standard browser on 2026-11-15 rendered Scopely's legal
  shell without Fan Content Policy text. Its current wording therefore remains
  unverified via public web routes.
- **Scopely Terms of Service:** Viewed in-browser on 2026-11-15 (marked
  modified November 29, 2024). Section 2 grants a limited personal,
  non-commercial license to access/use Scopely Services and includes
  restrictions against copying/reproducing Services except as expressly
  permitted, creating derivative works, and scraping/harvesting/extracting data
  from Services. This repository makes no claim that Scopely's ToS permits
  automated redemption or redistribution of publisher material.
- **Community sites (`stfc.space`, STFC Fandom Wiki, community sheets):**
  Automated fetches did not retrieve verifiable reuse grants (`stfc.space` did
  not render in fetch; Fandom terms returned HTTP 403). No permission is
  inferred from public access, links, or attribution.

---

## 4. Original Code Modules, Assets & Runtime Integrations (Zero Vendored Data)

The following files are original project code or assets authored for
`Jamula/stfc` and do **not** vendor third-party code or datasets:

- **`src/crew/spocksClub.ts`** ([PR #473](https://github.com/Jamula/stfc/pull/473)):
  Original TypeScript JSON import/export format adapter compatible with
  `spocks.club`-style officer arrays; vendors zero `spocks.club` datasets,
  schemas, or source code.
- **`src/discord/redditFeed.ts`** and **`src/discord/redditClient.ts`**
  ([PR #473](https://github.com/Jamula/stfc/pull/473) and
  [PR #487](https://github.com/Jamula/stfc/pull/487)): Original Atom/RSS XML and
  Reddit OAuth JSON listing implementations; vendor zero Reddit posts or
  third-party code. Runtime use is subject to Reddit API/feed terms.
- **`src/api/client.ts` & `src/api/endpoints.ts`**:
  Original HTTP client for the STFC Web Store v2 API
  (`cdn-nv3-webstore-api.startrek.digitgaming.com`). Operators use it at their
  own risk under Scopely's Terms of Service.
- **`web/public/pwa-icon.svg`**:
  Original minimal geometric SVG icon authored for this repository (does not
  reproduce official Star Trek, Scopely, or Digit Game Studios artwork).

---

## 5. Optional External Machine-Learning Models (Not Vendored in Git)

No model weight binaries (`*.onnx`, `*.bin`, `*.safetensors`, `*.pt`, `*.gguf`)
are committed to this repository. Two optional HuggingFace model identifiers
are referenced in code/configuration for opt-in local execution:

| Model ID | Referenced in | Default behavior | Operator responsibility |
| --- | --- | --- | --- |
| `Xenova/all-MiniLM-L6-v2` | [`src/crew/knowledge.ts`](./src/crew/knowledge.ts) (`DEFAULT_MODEL_ID`) | Disabled by default; the committed cache uses deterministic `hashed-bow-v2`. Enabled only when opting in via `STFC_KNOWLEDGE_MODEL=minilm`. | Verify upstream model card and license terms on HuggingFace before downloading or distributing model weights. |
| `Xenova/nli-deberta-v3-xsmall` | [`config/classifier-model.json`](./config/classifier-model.json), [`src/discord/classifier.ts`](./src/discord/classifier.ts) | Disabled by default via all-zero placeholder `weightSha256`; only tier-1 heuristics run unless an operator supplies a verified SHA-256. | Verify upstream model card and license terms on HuggingFace before enabling tier-2 zero-shot classification. |

---

## 6. Third-Party Software Dependencies (npm Lockfiles)

Third-party JavaScript/TypeScript packages are declared in 6 manifests and
pinned in committed lockfiles rather than vendored into Git:

- `package.json` / `package-lock.json`
- `api/package.json` / `api/package-lock.json`
- `web/package.json` / `web/package-lock.json`
- `worker/package.json` / `worker/package-lock.json`
- `pwa-browser/package.json` / `pwa-browser/package-lock.json`
- `pwa-token-api/package.json` / `pwa-token-api/package-lock.json`

### Observed SPDX License Summary (from committed lockfiles)

- **Permissive packages (majority):** `MIT`, `Apache-2.0`, `ISC`,
  `BSD-3-Clause`, `BSD-2-Clause`, `0BSD`, `BlueOak-1.0.0`, `CC0-1.0`,
  `Python-2.0`, `PSF-2.0`, and permissive dual-licensed expressions
  (`MIT OR Apache-2.0`, `(MIT OR CC0-1.0)`, `(BSD-3-Clause OR GPL-2.0)`,
  `(BSD-2-Clause OR MIT OR Apache-2.0)`, `(MIT OR WTFPL)`).
- **Weak-copyleft / copyleft transitive packages (note if redistributing
  compiled binaries or container images):**
  - `LGPL-3.0-or-later` (and compound `Apache-2.0 AND LGPL-3.0-or-later` /
    `Apache-2.0 AND LGPL-3.0-or-later AND MIT`): `@img/sharp-libvips-*`,
    `@img/sharp-win32-*`, and `@img/sharp-wasm32`, pulled transitively via
    `@huggingface/transformers` → `sharp` (root `package-lock.json`) and
    `wrangler` → `miniflare` → `sharp` (`worker/package-lock.json`,
    devDependency).
  - `MPL-2.0`: `lightningcss` and platform packages, pulled as build-time
    devDependencies via `vite` (`web/package-lock.json`) and `vitest` → `vite`
    → `lightningcss` (`worker/package-lock.json`).
- **Packages with unspecified `license` metadata in lockfile (devDependencies
  only, not bundled into runtime outputs):**
  - `spawn-command@0.0.2` (transitive via `concurrently` →
    `@azure/static-web-apps-cli` in root `package-lock.json`).
  - `valid-url@1.0.9` (transitive via `json-schema-library` →
    `@azure/static-web-apps-cli` in root `package-lock.json`).

---

## 7. Remaining Owner / Rights-Holder Decisions (`#402`)

This audit does **not** resolve the following legal/rights-holder decisions,
which require explicit owner action before closing
[issue #402](https://github.com/Jamula/stfc/issues/402):

1. **In-tree STFC game-reference & crew corpus**
   (`docs/stfc-game-knowledge.md`, `data/crew/officers.json`,
   `data/crew/tasks/*.yaml`, `data/crew/knowledge-embeddings.json`): Decide
   whether to retain these hand-curated summaries/tags under the existing
   trademark and non-affiliation notices **or** replace/trim them to link-only
   or user-supplied inputs.
2. **Historical pre-#429 community-sheet commits in Git history:** Obtain
   upstream contributor permission (`JulesVern`, `Quasel`, `BlueMandalorian`,
   STFC Officer Tool Discord `#data-collection`) to keep historical snapshots
   publicly available **or** include those historical blobs in an
   owner-authorized history rewrite alongside
   [#401](https://github.com/Jamula/stfc/issues/401).
3. **Publisher Fan Content Policy / Terms of Service risk acceptance:** Because
   Scopely's Fan Content Policy wording could not be retrieved via the public
   Legal Hub route and Scopely's ToS §2 restricts extraction/derivative use of
   Scopely Services, the owner must confirm acceptable disposition for public
   hosting.
