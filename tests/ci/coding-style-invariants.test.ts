import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { parse as parseYaml } from "yaml";

const REPO_ROOT = path.resolve(import.meta.dirname, "..", "..");
const IGNORED_WALK_DIRS = new Set([".git", "node_modules", "dist", ".wrangler"]);

function parseJsonc(raw: string): unknown {
  let out = "";
  let inString = false;
  let i = 0;
  while (i < raw.length) {
    const ch = raw[i]!;
    if (inString) {
      out += ch;
      if (ch === "\\" && i + 1 < raw.length) {
        out += raw[i + 1]!;
        i += 2;
        continue;
      }
      if (ch === '"') {
        inString = false;
      }
      i += 1;
      continue;
    }
    if (ch === '"') {
      inString = true;
      out += ch;
      i += 1;
      continue;
    }
    if (ch === "/" && raw[i + 1] === "/") {
      i += 2;
      while (i < raw.length && raw[i] !== "\n") {
        i += 1;
      }
      continue;
    }
    if (ch === "/" && raw[i + 1] === "*") {
      i += 2;
      while (i + 1 < raw.length && !(raw[i] === "*" && raw[i + 1] === "/")) {
        if (raw[i] === "\n") out += "\n";
        i += 1;
      }
      i += 2;
      continue;
    }
    out += ch;
    i += 1;
  }
  const withoutTrailingCommas = out.replace(/,(\s*[}\]])/g, "$1");
  return JSON.parse(withoutTrailingCommas);
}

function toPosix(relativePath: string): string {
  return relativePath.split(path.sep).join("/");
}

function collectTestFiles(dir: string): string[] {
  const results: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (IGNORED_WALK_DIRS.has(entry.name)) continue;
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...collectTestFiles(fullPath));
    } else if (entry.isFile() && entry.name.endsWith(".test.ts")) {
      results.push(fullPath);
    }
  }
  return results;
}

function collectManifests(dir: string, predicate: (fileName: string) => boolean): string[] {
  const results: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (IGNORED_WALK_DIRS.has(entry.name)) continue;
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...collectManifests(fullPath, predicate));
    } else if (entry.isFile() && predicate(entry.name)) {
      results.push(fullPath);
    }
  }
  return results.sort();
}

describe("coding style & repository manifest invariants", () => {
  it("persists the owner-approved Dependabot maintenance policy", () => {
    const trackedPolicyArtifacts = spawnSync(
      "git",
      ["ls-files", "--error-unmatch", "--", ".github/dependabot.yml", "CONTRIBUTING.md"],
      { cwd: REPO_ROOT, encoding: "utf8" },
    );
    assert.ifError(trackedPolicyArtifacts.error);
    assert.equal(
      trackedPolicyArtifacts.status,
      0,
      `expected Dependabot policy artifacts to be tracked: ${trackedPolicyArtifacts.stderr}`,
    );

    const contributing = readFileSync(path.join(REPO_ROOT, "CONTRIBUTING.md"), "utf8").replace(/\r\n/g, "\n");
    assert.match(contributing, /## Dependency maintenance and Dependabot policy/);
    assert.match(contributing, /owner-approved \[policy in #316\]/);
    assert.match(contributing, /designates Seven for weekly Dependabot triage/);
    assert.match(contributing, /minor and patch updates are grouped by[\s\S]*major updates remain separate by dependency/);
    assert.match(contributing, /Major updates require explicit maintainer review[\s\S]*manual merge/);
    assert.match(contributing, /must not be blanket auto-merged/);
  });

  it("covers tracked npm manifests and GitHub Actions with weekly routine Dependabot groups", () => {
    const lsFiles = spawnSync("git", ["ls-files", "-z", "--", "*package.json"], {
      cwd: REPO_ROOT,
      encoding: "utf8",
    });
    assert.ifError(lsFiles.error);
    assert.equal(lsFiles.status, 0, `git ls-files failed: ${lsFiles.stderr}`);

    const npmDirectories = lsFiles.stdout.split("\0")
      .filter((file) => path.posix.basename(file) === "package.json")
      .map((file) => {
        const directory = path.posix.dirname(file);
        return directory === "." ? "/" : `/${directory}`;
      });
    assert.ok(npmDirectories.includes("/"), "root package.json must be tracked");

    const config = parseYaml(readFileSync(path.join(REPO_ROOT, ".github", "dependabot.yml"), "utf8")) as {
      version: number;
      updates: Array<{
        "package-ecosystem": string;
        directory?: string;
        directories?: string[];
        schedule: { interval: string };
        groups: Record<string, {
          patterns?: string[];
          "group-by"?: string;
          "update-types"?: string[];
        }>;
      }>;
    };
    assert.equal(config.version, 2);
    const sharedPlaywright = config.updates.find((entry) =>
      entry["package-ecosystem"] === "npm" &&
      entry.directories?.includes("/") && entry.directories.includes("/pwa-browser"));
    assert.ok(sharedPlaywright, "root and browser relay must share a Dependabot update entry");
    assert.deepEqual(sharedPlaywright.directories, ["/", "/pwa-browser"]);
    assert.equal(Object.keys(sharedPlaywright.groups)[0], "playwright");
    assert.deepEqual(sharedPlaywright.groups.playwright?.patterns, ["playwright"]);
    assert.equal(sharedPlaywright.groups.playwright?.["group-by"], "dependency-name");
    assert.equal(sharedPlaywright.groups.playwright?.["update-types"], undefined);

    const expectedEntries: Array<[string, string]> = [
      ...npmDirectories.map((directory): [string, string] => ["npm", directory]),
      ["github-actions", "/"],
    ];
    for (const [ecosystem, directory] of expectedEntries) {
      const entries = config.updates.filter((entry) =>
        entry["package-ecosystem"] === ecosystem &&
        (entry.directory === directory || entry.directories?.includes(directory)));
      assert.equal(entries.length, 1, `expected exactly one ${ecosystem} entry for ${directory}`);
      const entry = entries[0]!;
      assert.equal(entry.schedule.interval, "weekly", `${ecosystem} ${directory} cadence`);
      assert.deepEqual(entry.groups.routine?.patterns, ["*"]);
      assert.deepEqual([...(entry.groups.routine?.["update-types"] ?? [])].sort(), ["minor", "patch"]);
      for (const [name, group] of Object.entries(entry.groups)) {
        if (entry === sharedPlaywright && name === "playwright") continue;
        assert.ok(group["update-types"], `${ecosystem} ${directory} group ${name} must not include majors`);
        assert.ok(!group["update-types"].includes("major"), `${ecosystem} ${directory} group ${name} includes majors`);
      }
    }
  });

  it("keeps the root and browser relay Playwright lockfiles aligned", () => {
    const readLock = (...segments: string[]) =>
      JSON.parse(readFileSync(path.join(REPO_ROOT, ...segments), "utf8")) as {
        packages: Record<string, { version?: string }>;
      };
    const root = readLock("package-lock.json");
    const browser = readLock("pwa-browser", "package-lock.json");
    for (const dependency of ["playwright", "playwright-core"]) {
      const key = `node_modules/${dependency}`;
      const rootVersion = root.packages[key]?.version;
      assert.ok(rootVersion, `${dependency} must be present in the root lockfile`);
      assert.equal(browser.packages[key]?.version, rootVersion, `${dependency} versions must match`);
    }
  });

  it("imports every tests/**/*.test.ts suite in tests/index.test.ts", () => {
    const testsDir = path.join(REPO_ROOT, "tests");
    const indexFile = path.join(testsDir, "index.test.ts");
    const indexSource = readFileSync(indexFile, "utf8").replace(/\r\n/g, "\n");

    const importedSpecifiers = new Set<string>();
    for (const line of indexSource.split("\n")) {
      const trimmed = line.trim();
      if (trimmed.startsWith("//")) continue;
      const match = /^import\s+["'](\.\/[^"']+\.test\.ts)["']\s*;/.exec(trimmed);
      if (match?.[1]) {
        importedSpecifiers.add(match[1]);
      }
    }

    const discoveredSpecifiers = collectTestFiles(testsDir)
      .filter((filePath) => path.resolve(filePath) !== path.resolve(indexFile))
      .map((filePath) => `./${toPosix(path.relative(testsDir, filePath))}`)
      .filter((specifier) => !specifier.startsWith("./worker/"))
      .sort();

    const unimported = discoveredSpecifiers.filter(
      (specifier) => !importedSpecifiers.has(specifier),
    );
    const missingOnDisk = [...importedSpecifiers]
      .filter((specifier) => !discoveredSpecifiers.includes(specifier))
      .sort();

    assert.deepEqual(
      unimported,
      [],
      `Every tests/**/*.test.ts file must be registered in tests/index.test.ts (missing: ${unimported.join(", ")})`,
    );
    assert.deepEqual(
      missingOnDisk,
      [],
      `tests/index.test.ts imports nonexistent test files: ${missingOnDisk.join(", ")}`,
    );
  });

  it("keeps package.json and tsconfig*.json manifests free of tab indentation", () => {
    const manifests = collectManifests(
      REPO_ROOT,
      (name) => name === "package.json" || /^tsconfig(?:\..+)?\.json$/.test(name),
    );

    const expectedManifests = [
      "package.json",
      "api/package.json",
      "web/package.json",
      "pwa-browser/package.json",
      "pwa-token-api/package.json",
      "worker/package.json",
      "tsconfig.json",
      "api/tsconfig.json",
      "web/tsconfig.json",
      "pwa-browser/tsconfig.json",
      "pwa-token-api/tsconfig.json",
      "worker/tsconfig.json",
    ];
    const discoveredRelative = manifests.map((filePath) =>
      toPosix(path.relative(REPO_ROOT, filePath)),
    );
    for (const expected of expectedManifests) {
      assert.ok(
        discoveredRelative.includes(expected),
        `Expected manifest ${expected} to be covered by style invariant check`,
      );
    }

    const tabViolations: string[] = [];
    for (const filePath of manifests) {
      const relative = toPosix(path.relative(REPO_ROOT, filePath));
      const lines = readFileSync(filePath, "utf8").replace(/\r\n/g, "\n").split("\n");
      lines.forEach((line, idx) => {
        if (/^\s*\t/.test(line)) {
          tabViolations.push(`${relative}:${idx + 1}`);
        }
      });
    }

    assert.deepEqual(
      tabViolations,
      [],
      `Manifests must use 2-space indentation without tabs (violations: ${tabViolations.join(", ")})`,
    );
  });

  it("retains compilerOptions.strict === true across all tsconfig*.json files", () => {
    const tsconfigs = collectManifests(REPO_ROOT, (name) => /^tsconfig(?:\..+)?\.json$/.test(name));
    assert.ok(tsconfigs.length >= 6, "Expected root and all 5 subpackage tsconfig files");

    const strictViolations: string[] = [];
    for (const filePath of tsconfigs) {
      const relative = toPosix(path.relative(REPO_ROOT, filePath));
      const raw = readFileSync(filePath, "utf8");
      let config: { compilerOptions?: { strict?: unknown } } | undefined;
      try {
        config = parseJsonc(raw) as { compilerOptions?: { strict?: unknown } };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        strictViolations.push(`${relative} (parse error: ${message})`);
        continue;
      }
      if (config?.compilerOptions?.strict !== true) {
        strictViolations.push(
          `${relative} (compilerOptions.strict = ${JSON.stringify(config?.compilerOptions?.strict)})`,
        );
      }
    }

    assert.deepEqual(
      strictViolations,
      [],
      `All tsconfig*.json files must retain "strict": true (${strictViolations.join(", ")})`,
    );
  });

  it("defines canonical EditorConfig and Prettier configuration at repository root", () => {
    const editorconfig = readFileSync(path.join(REPO_ROOT, ".editorconfig"), "utf8").replace(
      /\r\n/g,
      "\n",
    );
    assert.match(editorconfig, /^root\s*=\s*true$/m);
    assert.match(editorconfig, /^charset\s*=\s*utf-8$/m);
    assert.match(editorconfig, /^indent_style\s*=\s*space$/m);
    assert.match(editorconfig, /^indent_size\s*=\s*2$/m);
    assert.match(editorconfig, /^end_of_line\s*=\s*lf$/m);
    const gitattributes = readFileSync(path.join(REPO_ROOT, ".gitattributes"), "utf8").replace(
      /\r\n/g,
      "\n",
    );
    if (!/\beol=crlf\b/.test(gitattributes)) {
      assert.doesNotMatch(
        editorconfig,
        /^end_of_line\s*=\s*crlf$/m,
        ".editorconfig must not force end_of_line = crlf when .gitattributes enforces eol=lf",
      );
    }

    const prettierrc = JSON.parse(
      readFileSync(path.join(REPO_ROOT, ".prettierrc.json"), "utf8"),
    ) as Record<string, unknown>;
    assert.equal(prettierrc.semi, true);
    assert.equal(prettierrc.singleQuote, false);
    assert.equal(prettierrc.tabWidth, 2);
    assert.equal(prettierrc.useTabs, false);
    assert.equal(prettierrc.endOfLine, "lf");

    const prettierignore = readFileSync(path.join(REPO_ROOT, ".prettierignore"), "utf8").replace(
      /\r\n/g,
      "\n",
    );
    assert.match(prettierignore, /^shared\/contracts\/$/m);
  });

  it("keeps *.local-backup crust untracked and ignored across the repository", () => {
    const lsFiles = spawnSync("git", ["ls-files", "-z"], {
      cwd: REPO_ROOT,
      encoding: "utf8",
    });
    assert.ifError(lsFiles.error);
    assert.equal(lsFiles.status, 0, `git ls-files failed: ${lsFiles.stderr}`);

    const trackedPaths = lsFiles.stdout.split("\0").filter(Boolean);
    assert.deepEqual(
      trackedPaths.filter((file) => file.endsWith(".local-backup")),
      [],
      "No *.local-backup crust files may be tracked",
    );

    const checkIgnore = spawnSync(
      "git",
      ["check-ignore", "--no-index", "-q", "--", "README.md.local-backup"],
      { cwd: REPO_ROOT },
    );
    assert.ifError(checkIgnore.error);
    assert.equal(checkIgnore.status, 0, "README.md.local-backup must remain gitignored");
  });

  it("keeps agent-history session files out of tracked public-facing repository state", () => {
    const lsFiles = spawnSync("git", ["ls-files", "-z"], {
      cwd: REPO_ROOT,
      encoding: "utf8",
    });
    assert.ifError(lsFiles.error);
    assert.equal(lsFiles.status, 0, `git ls-files failed: ${lsFiles.stderr}`);

    const trackedPaths = lsFiles.stdout.split("\0").filter(Boolean);
    const agentHistoryPaths = trackedPaths.filter((file) =>
      /(?:^|\/)(?:\.squad\/agents|agents)\/[^/]+\/history\.md$/i.test(
        file.replace(/\\/g, "/"),
      ),
    );
    assert.deepEqual(
      agentHistoryPaths,
      [],
      "Tracked agent-history files are private state and must not be published",
    );

    const checkIgnore = spawnSync(
      "git",
      ["check-ignore", "--no-index", "-q", "--", ".squad/agents/example/history.md"],
      { cwd: REPO_ROOT },
    );
    assert.ifError(checkIgnore.error);
    assert.equal(
      checkIgnore.status,
      0,
      ".squad/agents/*/history.md must remain gitignored",
    );
    const checkLegacyIgnore = spawnSync(
      "git",
      ["check-ignore", "--no-index", "-q", "--", "agents/example/history.md"],
      { cwd: REPO_ROOT },
    );
    assert.ifError(checkLegacyIgnore.error);
    assert.equal(
      checkLegacyIgnore.status,
      0,
      "agents/*/history.md must remain gitignored",
    );
  });

  it("keeps local OCR POC screenshots gitignored and prevents screenshot/video binaries under data/crew and tests", () => {
    const lsFiles = spawnSync("git", ["ls-files", "-z", "--", "data/crew", "tests"], {
      cwd: REPO_ROOT,
      encoding: "utf8",
    });
    assert.ifError(lsFiles.error);
    assert.equal(lsFiles.status, 0, `git ls-files failed: ${lsFiles.stderr}`);

    const trackedMedia = lsFiles.stdout
      .split("\0")
      .filter(Boolean)
      .filter((file) => /\.(?:png|jpe?g|webp|gif|bmp|heic|heif|mp4|mov)$/i.test(file));
    assert.deepEqual(
      trackedMedia,
      [],
      `No gameplay screenshot or video binaries may be tracked under data/crew or tests (found: ${trackedMedia.join(", ")})`,
    );

    for (const ignoredSample of [
      "data/crew/poc-screenshots/roster-sample-01.png",
      "data/crew/poc-screenshots/roster-sample-02.heic",
      "data/crew/ocr-poc/crop-01.pgm",
    ]) {
      const checkIgnore = spawnSync(
        "git",
        ["check-ignore", "--no-index", "-q", "--", ignoredSample],
        { cwd: REPO_ROOT },
      );
      assert.ifError(checkIgnore.error);
      assert.equal(checkIgnore.status, 0, `${ignoredSample} must remain gitignored`);
    }
  });

  it("keeps the crew v1.5 OCR contract R2-backed and private", () => {
    const readRepoFile = (...segments: string[]): string =>
      readFileSync(path.join(REPO_ROOT, ...segments), "utf8").replace(/\r\n/g, "\n");

    const spec = readRepoFile("specs", "004-crew-optimizer", "spec.md");
    const tasks = readRepoFile("specs", "004-crew-optimizer", "tasks.md");
    const dataModel = readRepoFile("specs", "004-crew-optimizer", "data-model.md");

    assert.match(spec, /private Cloudflare R2/i);
    assert.match(spec, /metadata,\s+index,\s+and\s+lineage are committed to the `automation-state` branch/i);
    assert.match(spec, /committed metadata is not the binary source/i);
    assert.match(spec, /Discord CDN image URL rotation/i);
    assert.match(spec, /OCR cannot proceed; the metadata location is not treated as image bytes/i);
    assert.match(spec, /≥95% field accuracy/);
    assert.match(spec, /≤2 minutes per-batch review/);
    assert.match(spec, /≤2-minute cold start/);
    assert.match(spec, /≤500 MB model/);
    assert.match(spec, /≤30s\s+per screenshot/);
    assert.match(spec, /repository folders or Discord CDN URLs as the screenshot source/i);

    assert.match(tasks, /\| T200 \| #85 \|/);
    assert.match(tasks, /\| T202 \| #87 \|/);
    assert.match(tasks, /\| T203 \| #88 \|/);
    assert.match(tasks, /\| T204 \| #89 \|/);
    assert.match(tasks, /do not implement Discord CDN attachment ingestion as the OCR source/i);
    assert.match(tasks, /R2-backed image input and authorized access path/i);

    assert.match(dataModel, /No screenshot binaries are committed to the repository/i);
    assert.doesNotMatch(dataModel, /screenshot binary in the repository/i);
  });

  it("keeps the PR template, enforcement-gate checklist, and secondary docs aligned with the 0.1.0 baseline", () => {
    const readRepoFile = (...segments: string[]): string =>
      readFileSync(path.join(REPO_ROOT, ...segments), "utf8").replace(/\r\n/g, "\n");

    const prTemplate = readRepoFile(".github", "pull_request_template.md");
    for (const heading of [
      "## Type of change",
      "## Test-first evidence",
      "## Spec linkage",
      "## Tests run",
      "## Enforcement-gate changes",
      "## Constitution check",
      "## Reviewer lanes",
      "## What was changed and why",
      "## Manual smoke-test",
    ]) {
      assert.ok(prTemplate.includes(heading), `PR template must keep heading ${heading}`);
    }

    assert.match(prTemplate, /same PR includes the migration/i);
    assert.match(prTemplate, /tracked mutable paths are untracked and ignored/i);
    assert.match(prTemplate, /static configuration remains trackable/i);
    assert.match(prTemplate, /real repository invariant, not only synthetic fixtures/i);
    assert.match(prTemplate, /classified as static or mutable/i);

    const instructions = readRepoFile(".github", "copilot-instructions.md");
    assert.match(
      instructions,
      /classify every guarded path as static configuration or mutable runtime state/i,
    );
    assert.match(instructions, /companion migration in the same PR/i);
    assert.match(instructions, /actual repository invariant/i);
    assert.match(instructions, /STFC_ACCOUNTS_FILE/);
    assert.match(instructions, /automation-state/);
    assert.doesNotMatch(
      instructions,
      /read `STFC_ACCOUNTS`, claim gifts, redeem promo codes, commit `docs\/redeem-history\.md`/,
    );

    for (const file of [
      [".github", "pull_request_template.md"],
      [".github", "copilot-instructions.md"],
      ["docs", "ARCHITECTURE.md"],
      ["docs", "DISCORD-BOT-SETUP.md"],
      ["docs", "SETUP.md"],
      ["docs", "CREW-OPTIMIZER.md"],
      ["docs", "STFC-TOKEN-PWA.md"],
      ["docs", "SWA-SETUP.md"],
      ["discord", "RUNBOOK.md"],
    ]) {
      const content = readRepoFile(...file);
      assert.doesNotMatch(
        content,
        /\bPrinciple [IVX]+\b|\bRule \d+[a-z]?\b|Complexity Tracking|Development Workflow & Quality Gates/,
        `${file.join("/")} must not cite retired Spec Kit principles or removed numbered rules`,
      );
    }

    const architecture = readRepoFile("docs", "ARCHITECTURE.md");
    assert.match(architecture, /0\.1\.0/);
    assert.match(architecture, /pwa-token-api\//);
    assert.match(architecture, /pwa-browser\//);
    assert.match(architecture, /STFC_ACCOUNTS_FILE/);
    assert.match(architecture, /automation-state/);
  });

  it("enforces TypeScript script consolidation and Node 26 LTS baseline across tracked files", () => {
    const lsFiles = spawnSync("git", ["ls-files", "-z"], {
      cwd: REPO_ROOT,
      encoding: "utf8",
    });
    assert.ifError(lsFiles.error);
    assert.equal(lsFiles.status, 0, `git ls-files failed: ${lsFiles.stderr}`);

    const trackedPaths = lsFiles.stdout.split("\0").filter(Boolean);
    assert.deepEqual(
      trackedPaths.filter((file) => /\.(mjs|mts|ps1)$/i.test(file)),
      [],
      "No .mjs, .d.mts, or .ps1 scripts may remain tracked; consolidate on TypeScript (.ts)",
    );

    const rootNodeVersion = readFileSync(path.join(REPO_ROOT, ".nvmrc"), "utf8").trim();
    assert.equal(rootNodeVersion, "26");

    for (const relPkg of [
      "package.json",
      "web/package.json",
      "pwa-browser/package.json",
      "pwa-token-api/package.json",
    ]) {
      const pkg = JSON.parse(readFileSync(path.join(REPO_ROOT, relPkg), "utf8")) as {
        engines?: { node?: string };
      };
      assert.equal(
        pkg.engines?.node,
        `>=${rootNodeVersion}`,
        `${relPkg} engines.node must match root .nvmrc (>=${rootNodeVersion})`,
      );
    }

    const apiNodeVersion = readFileSync(path.join(REPO_ROOT, "api", ".nvmrc"), "utf8").trim();
    assert.equal(apiNodeVersion, "22", "Azure SWA managed Functions runtime stays pinned to Node 22");
  });

  it("allows only the intentional check-api-auth fixture triplet as byte-identical tracked blobs", () => {
    const lsFiles = spawnSync("git", ["ls-files", "-z"], {
      cwd: REPO_ROOT,
      encoding: "utf8",
    });
    assert.ifError(lsFiles.error);
    assert.equal(lsFiles.status, 0, `git ls-files failed: ${lsFiles.stderr}`);

    const trackedPaths = lsFiles.stdout.split("\0").filter(Boolean);
    const byHash = new Map<string, string[]>();
    for (const relPath of trackedPaths) {
      const hash = createHash("sha256")
        .update(readFileSync(path.join(REPO_ROOT, relPath)))
        .digest("hex");
      const group = byHash.get(hash) ?? [];
      group.push(relPath);
      byHash.set(hash, group);
    }

    const duplicateGroups = [...byHash.values()]
      .filter((group) => group.length > 1)
      .map((group) => group.sort())
      .sort((a, b) => a[0]!.localeCompare(b[0]!));

    assert.deepEqual(
      duplicateGroups,
      [
        [
          "tests/ci/fixtures/badPosition/_lib/auth.ts",
          "tests/ci/fixtures/good/_lib/auth.ts",
          "tests/ci/fixtures/goodTryWrap/_lib/auth.ts",
        ],
      ],
      "Unexpected byte-identical tracked files found; deduplicate or document an explicit allowance in docs/CODEBASE-HYGIENE-AUDIT.md",
    );
  });

  it("executes scripts/check-artifact-hygiene.ts end-to-end against both real repository fixtures", () => {
    const scanner = path.join(REPO_ROOT, "scripts", "check-artifact-hygiene.ts");
    const cleanFixture = "tests/fixtures/artifact-hygiene/clean-spec.md";
    const contaminatedFixture = "fixtures/artifact-hygiene/contaminated-spec.md";

    const cleanRun = spawnSync(process.execPath, [scanner, cleanFixture], {
      cwd: REPO_ROOT,
      encoding: "utf8",
    });
    assert.ifError(cleanRun.error);
    assert.equal(
      cleanRun.status,
      0,
      `clean fixture must pass artifact hygiene scan (stderr: ${cleanRun.stderr})`,
    );

    const contaminatedRun = spawnSync(process.execPath, [scanner, contaminatedFixture], {
      cwd: REPO_ROOT,
      encoding: "utf8",
    });
    assert.ifError(contaminatedRun.error);
    assert.equal(
      contaminatedRun.status,
      1,
      "contaminated fixture must fail artifact hygiene scan with exit code 1",
    );
    const combinedOutput = `${contaminatedRun.stdout}\n${contaminatedRun.stderr}`;
    for (const patternName of [
      "JWT",
      "BEARER_TOKEN",
      "GITHUB_TOKEN",
      "AWS_ACCESS_KEY",
      "API_KEY",
      "STFC_ACCOUNT_DATA",
    ]) {
      assert.match(
        combinedOutput,
        new RegExp(`\\b${patternName}\\b`),
        `contaminated fixture must trigger ${patternName}`,
      );
    }
  });

  it("keeps scripts/discord-ops/set-discord-app-metadata.ts CLI-only with zero exports or ESM importers", () => {
    const targetRel = "scripts/discord-ops/set-discord-app-metadata.ts";
    const source = readFileSync(path.join(REPO_ROOT, targetRel), "utf8").replace(/\r\n/g, "\n");
    assert.doesNotMatch(
      source,
      /^\s*export\s+/m,
      `${targetRel} is CLI-only (FR-009) and must not export internal declarations`,
    );

    const lsFiles = spawnSync("git", ["ls-files", "-z"], {
      cwd: REPO_ROOT,
      encoding: "utf8",
    });
    assert.ifError(lsFiles.error);
    assert.equal(lsFiles.status, 0, `git ls-files failed: ${lsFiles.stderr}`);

    const importerPattern =
      /(?:(?:\bfrom|\bimport)\s+|import\s*\(\s*)["'][^"']*set-discord-app-metadata(?:\.(?:ts|js|mjs|mts))?["']/;
    assert.ok(
      importerPattern.test('import "./set-discord-app-metadata.ts";'),
      "importer guard must detect side-effect ESM imports",
    );
    assert.ok(
      importerPattern.test('import { x } from "./set-discord-app-metadata.ts";'),
      "importer guard must detect static from imports",
    );
    assert.ok(
      importerPattern.test('await import("./set-discord-app-metadata.ts");'),
      "importer guard must detect dynamic imports",
    );

    const importers: string[] = [];
    for (const relPath of lsFiles.stdout.split("\0").filter(Boolean)) {
      if (
        relPath === targetRel ||
        relPath === "tests/ci/coding-style-invariants.test.ts" ||
        !/\.(?:ts|tsx|js|jsx|mjs|mts)$/.test(relPath)
      ) {
        continue;
      }
      const content = readFileSync(path.join(REPO_ROOT, relPath), "utf8");
      if (importerPattern.test(content)) {
        importers.push(relPath);
      }
    }
    assert.deepEqual(
      importers,
      [],
      `${targetRel} must not be imported via ESM (found: ${importers.join(", ")})`,
    );
  });

  it("publishes docs/CODEBASE-HYGIENE-AUDIT.md linked from docs/ARCHITECTURE.md and keeps .squad/ absent", () => {
    const auditDocPath = path.join(REPO_ROOT, "docs", "CODEBASE-HYGIENE-AUDIT.md");
    assert.ok(existsSync(auditDocPath), "docs/CODEBASE-HYGIENE-AUDIT.md must exist");

    const architecture = readFileSync(path.join(REPO_ROOT, "docs", "ARCHITECTURE.md"), "utf8");
    assert.match(
      architecture,
      /docs\/CODEBASE-HYGIENE-AUDIT\.md/,
      "docs/ARCHITECTURE.md must link to docs/CODEBASE-HYGIENE-AUDIT.md",
    );

    const squadFiles = spawnSync("git", ["ls-files", "-z", "--", ".squad"], {
      cwd: REPO_ROOT,
      encoding: "utf8",
    });
    assert.ifError(squadFiles.error);
    assert.equal(squadFiles.status, 0, `git ls-files failed: ${squadFiles.stderr}`);
    assert.deepEqual(
      squadFiles.stdout.split("\0").filter(Boolean),
      [],
      "Retired .squad/ directory must not re-enter tracked files",
    );
  });
});
