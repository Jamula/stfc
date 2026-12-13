import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { DEFAULT_MODEL_ID, type KnowledgeCache } from "../../src/crew/knowledge.ts";

const REPO_ROOT = path.resolve(import.meta.dirname, "..", "..");

function readRepoFile(...segments: string[]): string {
  return readFileSync(path.join(REPO_ROOT, ...segments), "utf8").replace(/\r\n/g, "\n");
}

function listTrackedFiles(...pathspecs: string[]): string[] {
  const args = pathspecs.length > 0 ? ["ls-files", "-z", "--", ...pathspecs] : ["ls-files", "-z"];
  const result = spawnSync("git", args, {
    cwd: REPO_ROOT,
    encoding: "utf8",
  });
  assert.ifError(result.error);
  assert.equal(result.status, 0, `git ls-files failed: ${result.stderr}`);
  return result.stdout.split("\0").filter(Boolean);
}

describe("license, notice, and third-party provenance invariants (#402)", () => {
  it("preserves canonical Apache-2.0 LICENSE layout, Jamula copyright, and reconciled scope note", () => {
    const license = readRepoFile("LICENSE");
    assert.match(
      license,
      /^\s*Apache License\n\s*Version 2\.0, January 2004\n\s*http:\/\/www\.apache\.org\/licenses\//,
      "LICENSE must start with the canonical Apache-2.0 header for automated license detection",
    );

    const endIdx = license.indexOf("END OF TERMS AND CONDITIONS");
    assert.ok(endIdx > 0, "LICENSE must contain END OF TERMS AND CONDITIONS");
    const appendix = license.slice(endIdx);

    assert.match(appendix, /Copyright 2026 Jamula, Inc\./);
    assert.match(
      appendix,
      /This Apache-2\.0 license applies to original project code only\./,
      "LICENSE Appendix must scope Apache-2.0 to original project code only",
    );
    assert.doesNotMatch(
      license,
      /GitHub, Inc\.|\.squad\/|\.github\/skills\//,
      "LICENSE must not retain obsolete GitHub, Inc. copyright or removed .squad/.github/skills references",
    );
  });

  it("ships root NOTICE with Apache-2.0 §4(d) attribution, scope boundary, and non-affiliation disclaimer", () => {
    const notice = readRepoFile("NOTICE");
    assert.match(notice, /Copyright 2026 Jamula, Inc\./);
    assert.match(notice, /Apache\s+License,\s+Version 2\.0/);
    assert.match(notice, /Section 4\(d\)/);
    assert.match(notice, /original project code/i);
    assert.match(notice, /THIRD_PARTY_NOTICES\.md/);
    assert.match(notice, /Scopely/i);
    assert.match(notice, /Digit Game Studios/i);
    assert.match(notice, /Paramount/i);
    assert.match(notice, /CBS/i);
    assert.match(notice, /not affiliated with/i);
  });

  it("keeps removed Squad framework paths absent from main and free of stale references in license/notice docs", () => {
    const removedSquadPaths = listTrackedFiles(
      ".squad",
      ".github/agents",
      ".github/skills",
      ".mcp.json",
    );
    assert.deepEqual(
      removedSquadPaths,
      [],
      `Removed Squad paths must not reappear without restoring upstream MIT notices (found: ${removedSquadPaths.join(", ")})`,
    );

    for (const relPath of [
      ["LICENSE"],
      ["NOTICE"],
      ["README.md"],
      ["CONTRIBUTING.md"],
      ["docs", "stfc-knowledge", "README.md"],
      ["docs", "stfc-knowledge", "community-reference-sheet", "README.md"],
    ]) {
      const content = readRepoFile(...relPath);
      assert.doesNotMatch(
        content,
        /\.squad\/LICENSE|squad\.agent\.md/,
        `${relPath.join("/")} must not cite removed .squad/LICENSE or squad.agent.md paths as active`,
      );
    }
  });

  it("maintains an evidence-based THIRD_PARTY_NOTICES.md covering all live corpus inputs, models, lockfiles, and unresolved #402 items", () => {
    const notices = readRepoFile("THIRD_PARTY_NOTICES.md");
    const officers = JSON.parse(
      readRepoFile("data", "crew", "officers.json"),
    ) as Array<{ source?: string }>;

    // Must inventory every real input file embedded into data/crew/knowledge-embeddings.json.
    const cache = JSON.parse(
      readRepoFile("data", "crew", "knowledge-embeddings.json"),
    ) as KnowledgeCache;
    const cacheSources = [...new Set(cache.chunks.map((chunk) => chunk.source))].sort();
    assert.ok(cacheSources.length >= 6, "Expected committed knowledge cache to cite its source files");
    for (const source of cacheSources) {
      assert.ok(
        notices.includes(source),
        `THIRD_PARTY_NOTICES.md must document knowledge-cache input ${source}`,
      );
    }
    assert.ok(
      notices.includes("data/crew/knowledge-embeddings.json"),
      "THIRD_PARTY_NOTICES.md must document data/crew/knowledge-embeddings.json",
    );
    assert.ok(
      notices.includes(`model: ${cache.model}`),
      `THIRD_PARTY_NOTICES.md must record cache model ${cache.model}`,
    );
    assert.ok(
      notices.includes(`chunkerVersion: ${cache.chunkerVersion}`),
      `THIRD_PARTY_NOTICES.md must record cache chunker version ${cache.chunkerVersion}`,
    );
    assert.ok(
      notices.includes(`${cache.chunks.length} literal text chunks`),
      "THIRD_PARTY_NOTICES.md must record the current committed cache chunk count",
    );

    assert.ok(
      notices.includes(`${officers.length} structured officer records`),
      "THIRD_PARTY_NOTICES.md must record the current officer-record count",
    );
    const officerProvenance = new Set(officers.map((officer) => officer.source));
    assert.deepEqual(
      [...officerProvenance],
      [
        "original factual taxonomy curated for Jamula/stfc (non-affiliated; no third-party text copied; see docs/CREW-OPTIMIZER.md#provenance)",
      ],
      "Officer records must retain the documented repository-local provenance statement",
    );
    assert.ok(
      notices.includes("docs/CREW-OPTIMIZER.md#provenance"),
      "THIRD_PARTY_NOTICES.md must point to the officer corpus provenance statement",
    );

    // Must inventory every tracked npm lockfile across root and subpackages.
    const lockfiles = listTrackedFiles("*package-lock.json").sort();
    assert.ok(lockfiles.length >= 6, "Expected root and all 5 subpackage lockfiles");
    for (const lockfile of lockfiles) {
      assert.ok(
        notices.includes(lockfile),
        `THIRD_PARTY_NOTICES.md must document tracked lockfile ${lockfile}`,
      );
    }

    const workerPackages = JSON.parse(
      readRepoFile("worker", "package-lock.json"),
    ) as {
      packages: Record<
        string,
        {
          dependencies?: Record<string, string>;
          peerDependencies?: Record<string, string>;
        }
      >;
    };
    assert.ok(
      workerPackages.packages["node_modules/miniflare"]?.dependencies?.sharp,
      "worker miniflare must remain the package-lock source of sharp",
    );
    assert.ok(
      workerPackages.packages["node_modules/wrangler"]?.dependencies?.miniflare,
      "worker wrangler must remain the package-lock source of miniflare",
    );
    assert.ok(
      workerPackages.packages["node_modules/vite"]?.dependencies?.lightningcss,
      "worker Vite must remain the package-lock source of lightningcss",
    );
    assert.ok(
      workerPackages.packages["node_modules/vitest"]?.peerDependencies?.vite,
      "worker Vitest must remain the package-lock source of the Vite peer",
    );
    assert.ok(
      notices.includes("`wrangler` → `miniflare` → `sharp`"),
      "THIRD_PARTY_NOTICES.md must document the worker sharp dependency chain",
    );
    assert.ok(
      notices.includes("`vitest` → `vite`") &&
        notices.includes("→ `lightningcss` (`worker/package-lock.json`)"),
      "THIRD_PARTY_NOTICES.md must document the worker lightningcss dependency chain",
    );

    // Must inventory optional external ML models and keep model weight binaries out of Git.
    const classifierConfig = JSON.parse(
      readRepoFile("config", "classifier-model.json"),
    ) as { id: string };
    assert.ok(
      notices.includes(DEFAULT_MODEL_ID),
      `THIRD_PARTY_NOTICES.md must document optional embedding model ${DEFAULT_MODEL_ID}`,
    );
    assert.ok(
      notices.includes(classifierConfig.id),
      `THIRD_PARTY_NOTICES.md must document optional classifier model ${classifierConfig.id}`,
    );

    const trackedModelBinaries = listTrackedFiles().filter((file) =>
      /\.(?:onnx|bin|safetensors|gguf|pt|pth|ckpt)$/i.test(file),
    );
    assert.deepEqual(
      trackedModelBinaries,
      [],
      `External ML weight binaries must not be vendored in Git (found: ${trackedModelBinaries.join(", ")})`,
    );

    // Must record remaining non-original / external-referencing paths and reconciled removals.
    for (const requiredRef of [
      "docs/stfc-knowledge/README.md",
      "docs/stfc-knowledge/community-reference-sheet/",
      "docs/stfc-knowledge/ops-progression/README.md",
      "docs/stfc-knowledge/discord-channels/README.md",
      "data/crew/roster/demo.yaml",
      "promo-codes.txt",
      "src/crew/spocksClub.ts",
      "src/discord/redditFeed.ts",
      "src/discord/redditClient.ts",
      "PR #429",
      "PR #460",
      "PR #474",
      "PR #484",
      "PR #487",
      "PR #494",
    ]) {
      assert.ok(
        notices.includes(requiredRef),
        `THIRD_PARTY_NOTICES.md must record ${requiredRef}`,
      );
    }

    // Must never invent publisher/community permissions and must preserve open #402 owner decisions.
    const normalizedNotices = notices.replace(/\n>\s*/g, " ").replace(/\s+/g, " ");
    assert.match(
      normalizedNotices,
      /Attribution, public availability, or external links do \*\*not\*\* establish redistribution permission/i,
    );
    assert.match(notices, /Scopely Fan Content Policy/i);
    assert.match(notices, /Scopely Terms of Service/i);
    assert.match(notices, /Remaining Owner \/ Rights-Holder Decisions/i);
    assert.match(notices, /pre-#429/i);
  });

  it("accounts for every tracked non-code asset in THIRD_PARTY_NOTICES.md", () => {
    const notices = readRepoFile("THIRD_PARTY_NOTICES.md");
    const substantialAssetExtensions =
      /\.(?:7z|aac|apng|avi|avif|azw|bmp|bz2|docx?|eot|epub|flac|gif|gz|heic|heif|ico|jpe?g|m4a|m4v|mkv|mobi|mov|mp3|mp4|mpeg|mpg|odp|ods|odt|oga|ogg|ogv|opus|otf|pdf|png|pptx?|rar|rtf|svg|tar|tgz|tiff?|ttf|wav|webm|webp|wma|wmv|woff2?|xls|xlsx|xz|zip)$/i;
    for (const representativeAsset of ["reference.docx", "interview.flac", "photo.heic"]) {
      assert.match(
        representativeAsset,
        substantialAssetExtensions,
        `asset inventory must include ${representativeAsset}`,
      );
    }
    const trackedAssets = listTrackedFiles().filter((file) =>
      substantialAssetExtensions.test(file),
    );

    assert.deepEqual(
      trackedAssets,
      ["web/public/pwa-icon.svg"],
      `New tracked non-code assets must be reviewed before extending the inventory (found: ${trackedAssets.join(", ")})`,
    );
    for (const asset of trackedAssets) {
      assert.ok(
        notices.includes(asset),
        `THIRD_PARTY_NOTICES.md must document tracked non-code asset ${asset}`,
      );
    }
  });

  it("enforces six-field link-only Lineage headers across all docs/stfc-knowledge artifacts", () => {
    const knowledgeFiles = listTrackedFiles("docs/stfc-knowledge")
      .filter((file) => file.endsWith(".md"))
      .sort();
    assert.ok(knowledgeFiles.length >= 15, "Expected full docs/stfc-knowledge link-stub tree");

    const indexOnlyFiles = new Set([
      "docs/stfc-knowledge/README.md",
      "docs/stfc-knowledge/discord-channels/README.md",
    ]);

    for (const relPath of knowledgeFiles) {
      const content = readRepoFile(...relPath.split("/"));
      if (indexOnlyFiles.has(relPath)) {
        assert.match(content, /redistribution permission/i, `${relPath} must state rights policy`);
        continue;
      }

      const fields = Array.from(content.matchAll(/^\| \*\*([^*]+)\*\* \|/gm), (m) => m[1]);
      assert.deepEqual(
        fields,
        [
          "Source URL",
          "Source name",
          "Author(s) / contributors",
          "Captured on",
          "License / attribution requirements",
          "Refresh strategy",
        ],
        `${relPath} must declare all six required Lineage fields`,
      );
      assert.match(
        content,
        /Redistribution permission (?:has )?not been established|Redistribution permission not established/i,
        `${relPath} must explicitly state redistribution permission is not established`,
      );
    }

    const sheetReadme = readRepoFile("docs", "stfc-knowledge", "community-reference-sheet", "README.md");
    assert.match(
      sheetReadme,
      /scripts\/fetch-community-sheet\.ts/,
      "community-reference-sheet/README.md must reference the live TypeScript guard script path",
    );
  });

  it("keeps README, CONTRIBUTING, game knowledge doc, and protected-paths aligned with NOTICE and THIRD_PARTY_NOTICES.md", () => {
    const readme = readRepoFile("README.md");
    assert.ok(readme.includes("[NOTICE](NOTICE)"), "README.md must link NOTICE");
    assert.ok(
      readme.includes("[THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)"),
      "README.md must link THIRD_PARTY_NOTICES.md",
    );

    const contributing = readRepoFile("CONTRIBUTING.md");
    assert.ok(contributing.includes("[NOTICE](NOTICE)"), "CONTRIBUTING.md must link NOTICE");
    assert.ok(
      contributing.includes("[THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)"),
      "CONTRIBUTING.md must link THIRD_PARTY_NOTICES.md",
    );

    const gameKnowledge = readRepoFile("docs", "stfc-game-knowledge.md");
    assert.match(gameKnowledge, /Provenance & non-affiliation notice/i);
    assert.ok(gameKnowledge.includes("../NOTICE"), "docs/stfc-game-knowledge.md must link ../NOTICE");
    assert.ok(
      gameKnowledge.includes("../THIRD_PARTY_NOTICES.md"),
      "docs/stfc-game-knowledge.md must link ../THIRD_PARTY_NOTICES.md",
    );

    const protectedPaths = readRepoFile(".github", "workflows", "protected-paths.yml");
    for (const requiredFile of ["LICENSE", "NOTICE", "THIRD_PARTY_NOTICES.md"]) {
      assert.match(
        protectedPaths,
        new RegExp(`^\\s*${requiredFile.replace(".", "\\.")}$`, "m"),
        `protected-paths.yml must protect ${requiredFile}`,
      );
      assert.deepEqual(
        listTrackedFiles(requiredFile),
        [requiredFile],
        `${requiredFile} must be tracked in Git`,
      );
    }

    const hygieneScanner = readRepoFile("scripts", "check-artifact-hygiene.ts");
    const hygieneWorkflow = readRepoFile(".github", "workflows", "artifact-hygiene.yml");
    assert.ok(
      hygieneWorkflow.includes(
        "README.md|CHANGELOG.md|SECURITY.md|CONTRIBUTING.md|LICENSE|NOTICE|THIRD_PARTY_NOTICES.md|\\",
      ),
      "artifact hygiene workflow changed-file case filter must include root provenance files",
    );
    assert.ok(
      hygieneWorkflow.includes("package.json|package-lock.json|"),
      "artifact hygiene workflow must scan root package manifests and lockfiles",
    );
    assert.match(
      hygieneWorkflow,
      /pwa-token-api\/\*|pwa-token-api\//,
      "artifact hygiene workflow must scan the PWA token API",
    );
    assert.match(
      hygieneWorkflow,
      /pwa-browser\/\*|pwa-browser\//,
      "artifact hygiene workflow must scan the PWA browser",
    );
    assert.doesNotMatch(
      hygieneWorkflow,
      /on:\r?\n\s+pull_request:\r?\n\s+paths:/,
      "artifact hygiene must trigger on every pull request",
    );
    for (const provenanceFile of ["LICENSE", "NOTICE", "THIRD_PARTY_NOTICES.md"]) {
      assert.match(
        hygieneScanner,
        new RegExp(`"${provenanceFile.replace(".", "\\.")}"`),
        `artifact hygiene scanner must watch ${provenanceFile}`,
      );
      assert.ok(
        hygieneWorkflow.includes(provenanceFile),
        `artifact hygiene workflow scan filter must include ${provenanceFile}`,
      );
    }
  });
});
