// Executable behaviour tests for scripts/dead-token-alert.ts.
//
// The previous version of this coverage only regex-matched YAML substrings in
// the scheduled redemption workflow, which cannot distinguish a correct predicate
// from a semantically broken one that happens to contain the same text (and
// cannot see a single `gh issue close` sitting inside a loop). These tests run
// the real selection and close path against fixture `gh issue list --json
// number,title,labels` output with `gh` stubbed, so the invariants that matter
// are proven rather than pinned:
//
//   - an unrelated issue can never be closed,
//   - an issue with the right title but missing a required label is not the alert,
//   - at most ONE issue is ever closed, and it is the oldest exact match,
//   - lookup/close failure is non-fatal, so cleanup cannot fail a run that
//     already claimed gifts.

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

const TITLE =
  "STFC token rejected — redemption is stopped until the selected account-token source is refreshed";
const LEGACY_TITLE =
  "STFC token rejected — redemption is stopped until STFC_ACCOUNTS is refreshed";
const REQUIRED = ["bug", "priority:p1"];

const mod = await import("../../scripts/dead-token-alert.ts");
const {
  describeAccountTokenSource,
  parseIssues,
  selectAlertIssues,
  findAlertIssue,
  resolveDeadTokenAlert,
} = mod;

/** Shape returned by `gh issue list --json number,title,labels`. */
function issue(
  number: number,
  title: string,
  labels: string[],
): { number: number; title: string; labels: Array<{ name: string }> } {
  return { number, title, labels: labels.map((name) => ({ name })) };
}

// Fixture: a realistic open-issue list. Only #101 and #140 are the alert.
const FIXTURE = [
  // Decoy: a retro issue that *quotes* the alert title. `gh --search` is
  // fuzzy, so this really does come back from the API.
  issue(88, `Retro: why did "${TITLE}" go unnoticed for 11 days?`, ["bug", "priority:p1"]),
  // Decoy: exact title, but only one of the two required labels.
  issue(95, TITLE, ["bug"]),
  // Real alert, oldest. Carries extra mutable routing labels — identity is a
  // superset test, so reassignment must not orphan the alert.
  issue(101, TITLE, ["team:operations", "bug", "priority:p1"]),
  // Decoy: unrelated issue that carries both required labels.
  issue(120, "Redeem workflow push retries are unbounded", ["bug", "priority:p1"]),
  // Real alert, duplicate filed later.
  issue(140, TITLE, ["bug", "priority:p1", "team:operations"]),
];

function recorder(): { lines: string[]; log: (line: string) => void } {
  const lines: string[] = [];
  return { lines, log: (line: string) => lines.push(line) };
}

function closeRecorder(): {
  calls: Array<{ number: number; comment: string }>;
  closeIssue: (number: number, comment: string) => void;
} {
  const calls: Array<{ number: number; comment: string }> = [];
  return { calls, closeIssue: (number, comment) => calls.push({ number, comment }) };
}

const REPO_ROOT = path.resolve(import.meta.dirname, "..", "..");
const ALERT_SCRIPT = path.join(REPO_ROOT, "scripts", "dead-token-alert.ts");
const GH_STUB_MODULE = `import childProcess from "node:child_process";
import { appendFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";

const realExecFileSync = childProcess.execFileSync;
childProcess.execFileSync = (command, args, options) => {
  if (command !== "gh") return realExecFileSync(command, args, options);

  const values = Array.from(args ?? [], (value) => String(value));
  appendFileSync(process.env["GH_STUB_LOG"], JSON.stringify(values) + "\\n");
  if (values[0] === "issue" && values[1] === "list") {
    const search = values[values.indexOf("--search") + 1];
    if (search === process.env["TITLE"] + " in:title") {
      return process.env["GH_STUB_PRIMARY"] ?? "[]";
    }
    if (search === process.env["LEGACY_TITLE"] + " in:title") {
      return process.env["GH_STUB_LEGACY"] ?? "[]";
    }
    throw new Error("unexpected gh issue search: " + search);
  }
  if (values[0] === "issue" && values[1] === "close") return "";
  throw new Error("unexpected gh invocation: " + values.join(" "));
};
syncBuiltinESMExports();
`;

function runAlertCli(
  command: "find" | "resolve",
  primaryIssues: unknown[],
  legacyIssues: unknown[],
): {
  status: number | null;
  stdout: string;
  stderr: string;
  calls: string[][];
} {
  const tempRoot = mkdtempSync(path.join(tmpdir(), "stfc-dead-token-alert-"));
  const stubPath = path.join(tempRoot, "stub-gh.mjs");
  const logPath = path.join(tempRoot, "gh-calls.jsonl");
  writeFileSync(stubPath, GH_STUB_MODULE);

  try {
    const result = spawnSync(
      process.execPath,
      ["--import", "tsx", "--import", pathToFileURL(stubPath).href, ALERT_SCRIPT, command],
      {
        cwd: REPO_ROOT,
        encoding: "utf8",
        timeout: 10_000,
        env: {
          ...process.env,
          TITLE,
          LEGACY_TITLE,
          REQUIRED_LABELS: REQUIRED.join(","),
          RUN_URL: "https://github.com/Jamula/stfc/actions/runs/test",
          TOKEN_SOURCE: "azure",
          GH_STUB_LOG: logPath,
          GH_STUB_PRIMARY: JSON.stringify(primaryIssues),
          GH_STUB_LEGACY: JSON.stringify(legacyIssues),
        },
      },
    );
    const calls = existsSync(logPath)
      ? readFileSync(logPath, "utf8")
          .trim()
          .split("\n")
          .filter(Boolean)
          .map((line) => JSON.parse(line) as string[])
      : [];

    return {
      status: result.status,
      stdout: result.stdout ?? "",
      stderr: result.stderr ?? "",
      calls,
    };
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
  }
}

function listSearches(result: ReturnType<typeof runAlertCli>): string[] {
  return result.calls
    .filter((call) => call[0] === "issue" && call[1] === "list")
    .map((call) => call[call.indexOf("--search") + 1]!);
}

function closedIssueNumbers(result: ReturnType<typeof runAlertCli>): string[] {
  return result.calls
    .filter((call) => call[0] === "issue" && call[1] === "close")
    .map((call) => call[2]!);
}

describe("dead-token-alert — token-source evidence", () => {
  it("distinguishes canonical Azure Blob access from legacy secret recovery", () => {
    assert.match(
      describeAccountTokenSource("azure"),
      /canonical private Azure Blob.*GitHub OIDC/i,
    );
    assert.match(
      describeAccountTokenSource("secret"),
      /legacy `STFC_ACCOUNTS` recovery fallback.*did not verify Azure Blob/i,
    );
  });

  it("rejects an unknown token source instead of fabricating evidence", () => {
    assert.throws(
      () => describeAccountTokenSource("configured-somehow"),
      /unknown account-token source/i,
    );
  });
});

describe("dead-token-alert — selection", () => {
  it("returns nothing when no issue matches", () => {
    const matches = selectAlertIssues(
      [issue(120, "Redeem workflow push retries are unbounded", REQUIRED)],
      { title: TITLE, requiredLabels: REQUIRED },
    );
    assert.deepEqual(matches, []);
  });

  it("rejects an exact title that is missing a required label", () => {
    const matches = selectAlertIssues([issue(95, TITLE, ["bug"])], {
      title: TITLE,
      requiredLabels: REQUIRED,
    });
    assert.deepEqual(matches, [], "priority:p1 is part of alert identity");
  });

  it("rejects an unrelated title even when it carries every required label", () => {
    const matches = selectAlertIssues([issue(120, "Something else entirely", REQUIRED)], {
      title: TITLE,
      requiredLabels: REQUIRED,
    });
    assert.deepEqual(matches, []);
  });

  it("rejects an issue that merely quotes the alert title", () => {
    const matches = selectAlertIssues([FIXTURE[0]!], { title: TITLE, requiredLabels: REQUIRED });
    assert.deepEqual(matches, [], "fuzzy gh --search results must be filtered to exact titles");
  });

  it("accepts one exact match that carries extra mutable labels", () => {
    const matches = selectAlertIssues([FIXTURE[2]!], { title: TITLE, requiredLabels: REQUIRED });
    assert.deepEqual(
      matches.map((m) => m.number),
      [101],
    );
  });

  it("still finds an existing alert carrying unrelated extra labels", () => {
    const legacy = issue(101, TITLE, ["help wanted", ...REQUIRED]);
    const matches = selectAlertIssues([legacy], { title: TITLE, requiredLabels: REQUIRED });
    assert.deepEqual(matches.map((match) => match.number), [101]);
  });

  it("matches the legacy title during migration without accepting unrelated issues", () => {
    const legacy = issue(451, LEGACY_TITLE, ["bug", "priority:p1"]);
    const unrelated = issue(452, "Redeem tokens need an owner decision", ["bug", "priority:p1"]);
    const matches = selectAlertIssues([legacy, unrelated], {
      title: TITLE,
      legacyTitles: [LEGACY_TITLE],
      requiredLabels: REQUIRED,
    });
    assert.deepEqual(matches.map((match) => match.number), [451]);
  });

  it("matches an alert whose priority was escalated from priority:p1 to priority:p0 (#451)", () => {
    const escalated = issue(451, TITLE, ["bug", "priority:p0"]);
    const matches = selectAlertIssues([escalated], { title: TITLE, requiredLabels: REQUIRED });
    assert.deepEqual(
      matches.map((match) => match.number),
      [451],
      "escalating priority:p1 -> priority:p0 during triage must not orphan the alert",
    );
  });

  it("rejects an issue whose priority is lower than the required priority threshold", () => {
    const downgraded = issue(452, TITLE, ["bug", "priority:p2"]);
    const matches = selectAlertIssues([downgraded], { title: TITLE, requiredLabels: REQUIRED });
    assert.deepEqual(matches, []);
  });

  it("returns multiple exact matches oldest-first, ignoring every decoy", () => {
    const matches = selectAlertIssues(FIXTURE, { title: TITLE, requiredLabels: REQUIRED });
    assert.deepEqual(
      matches.map((m) => m.number),
      [101, 140],
    );
  });

  it("sorts by issue number rather than API order", () => {
    const matches = selectAlertIssues([FIXTURE[4]!, FIXTURE[2]!], {
      title: TITLE,
      requiredLabels: REQUIRED,
    });
    assert.deepEqual(
      matches.map((m) => m.number),
      [101, 140],
    );
  });

  it("parses raw gh --json output and tolerates a genuine empty array", () => {
    const raw = JSON.stringify(FIXTURE);
    assert.deepEqual(
      selectAlertIssues(parseIssues(raw), { title: TITLE, requiredLabels: REQUIRED }).map(
        (m) => m.number,
      ),
      [101, 140],
    );
    assert.deepEqual(parseIssues("[]"), []);
  });

  it("throws on empty or non-array output instead of silently treating it as no issues", () => {
    // Fail-open here would let a broken `gh` call (nothing on stdout, or an
    // unexpected JSON shape) masquerade as "no alert exists yet" and file a
    // duplicate P1 — only a genuine parsed `[]` may mean that.
    assert.throws(() => parseIssues(""), /expected a JSON array.*empty output/);
    assert.throws(() => parseIssues(undefined), /expected a JSON array.*empty output/);
    assert.throws(() => parseIssues(null), /expected a JSON array.*empty output/);
    assert.throws(() => parseIssues("{}"), /expected a JSON array.*got object/);
    assert.throws(() => parseIssues("null"), /expected a JSON array.*got object/);
  });

  it("refuses to select without a title (never matches everything)", () => {
    assert.throws(() => selectAlertIssues(FIXTURE, { title: "" }), /non-empty title/);
  });
});

describe("dead-token-alert — lookup-shape failures propagate on find, are swallowed on resolve", () => {
  // listIssues stands in for the whole "fetch + parseIssues" combo (see the
  // real ghListIssues), so these route raw output through parseIssues itself
  // to reproduce the actual failure the create/resolve steps would see.
  it("find (create side) throws when gh returns empty output — it must never look like 'no alert'", () => {
    assert.throws(
      () =>
        findAlertIssue({
          title: TITLE,
          requiredLabels: REQUIRED,
          listIssues: () => parseIssues(""),
          log: () => {},
        }),
      /expected a JSON array.*empty output/,
    );
  });

  it("find (create side) throws when gh returns a non-array JSON shape", () => {
    assert.throws(
      () =>
        findAlertIssue({
          title: TITLE,
          requiredLabels: REQUIRED,
          listIssues: () => parseIssues("{}"),
          log: () => {},
        }),
      /expected a JSON array.*got object/,
    );
  });

  for (const [description, invalidOutput] of [
    ["empty output", ""],
    ["a non-array JSON shape", "{}"],
  ] as const) {
    it(`resolve (cleanup side) reports ${description} as a non-fatal lookup failure`, () => {
      const { lines, log } = recorder();
      const result = resolveDeadTokenAlert({
        title: TITLE,
        requiredLabels: REQUIRED,
        listIssues: () => parseIssues(invalidOutput),
        log,
        closeIssue: () => {
          throw new Error("must not be called");
        },
      });

      assert.equal(result.status, "lookup-failed");
      assert.match(lines.join("\n"), /::warning::Dead-token alert lookup failed/);
    });
  }
});

describe("dead-token-alert — CLI legacy-title migration", () => {
  it("finds and resolves an alert returned only by the legacy search", () => {
    const legacyOnly = issue(451, LEGACY_TITLE, REQUIRED);
    const found = runAlertCli("find", [], [legacyOnly]);
    const resolved = runAlertCli("resolve", [], [legacyOnly]);

    assert.equal(found.status, 0, found.stderr);
    assert.equal(resolved.status, 0, resolved.stderr);
    assert.equal(found.stdout.trim(), "451");
    assert.deepEqual(listSearches(found), [
      `${TITLE} in:title`,
      `${LEGACY_TITLE} in:title`,
    ]);
    assert.deepEqual(listSearches(resolved), [
      `${TITLE} in:title`,
      `${LEGACY_TITLE} in:title`,
    ]);
    assert.deepEqual(closedIssueNumbers(resolved), ["451"]);
  });

  it("deduplicates overlapping searches before find and resolve select the oldest alert", () => {
    const oldest = issue(101, LEGACY_TITLE, REQUIRED);
    const repeated = issue(140, LEGACY_TITLE, REQUIRED);
    const found = runAlertCli("find", [repeated], [repeated, oldest]);
    const resolved = runAlertCli("resolve", [repeated], [repeated, oldest]);

    assert.equal(found.status, 0, found.stderr);
    assert.equal(resolved.status, 0, resolved.stderr);
    assert.equal(found.stdout.trim(), "101");
    assert.deepEqual(closedIssueNumbers(resolved), ["101"]);
    assert.match(found.stderr, /Found 2 matching dead-token alerts; using oldest #101\./);
    assert.match(resolved.stderr, /Found 2 matching dead-token alerts; using oldest #101\./);
    assert.doesNotMatch(found.stderr, /Found 3 matching/);
    assert.doesNotMatch(resolved.stderr, /Found 3 matching/);
  });
});

describe("dead-token-alert — find", () => {
  it("finds and resolves the same alert regardless of its mutable priority", () => {
    for (const labels of [
      ["bug", "priority:p0"],
      ["bug", "priority:p2"],
      ["bug"],
    ]) {
      const listIssues = () => [
        issue(88, `Retro: ${TITLE}`, labels),
        issue(95, TITLE, ["priority:p1"]),
        issue(101, TITLE, labels),
      ];
      const closed: number[] = [];
      const found = findAlertIssue({ title: TITLE, listIssues, log: () => {} });
      const resolved = resolveDeadTokenAlert({
        title: TITLE,
        listIssues,
        closeIssue: (number) => closed.push(number),
        log: () => {},
      });

      assert.equal(found.number, 101);
      assert.equal(resolved.number, 101);
      assert.deepEqual(closed, [101]);
    }
  });

  it("returns the oldest exact match and warns about duplicates", () => {
    const { lines, log } = recorder();
    const result = findAlertIssue({
      title: TITLE,
      requiredLabels: REQUIRED,
      listIssues: () => FIXTURE,
      log,
    });

    assert.equal(result.number, 101);
    assert.equal(result.matchCount, 2);
    assert.equal(lines.filter((l) => l.startsWith("::warning::")).length, 1);
    assert.match(lines.join("\n"), /Found 2 matching dead-token alerts; using oldest #101\./);
  });

  it("stays idempotent across a burst of queued runs (queue: max, PR #266)", () => {
    // The scheduled redemption workflow now serializes on `stfc-gift-redeemer`
    // with `queue: max`, so up to 100 redeem runs can queue and then execute
    // back-to-back where the old `queue: single` silently dropped all but the
    // newest pending one. A burst of consecutive exit-2 runs must therefore
    // still converge on the SAME single alert issue — every run resolves the
    // oldest exact match, so the create step's "already open, don't file a
    // duplicate" branch is taken every time after the first.
    const seen = new Set<number | undefined>();
    for (let run = 0; run < 25; run += 1) {
      const result = findAlertIssue({
        title: TITLE,
        requiredLabels: REQUIRED,
        listIssues: () => FIXTURE,
        log: () => {},
      });
      seen.add(result.number);
    }
    assert.deepEqual([...seen], [101], "a queued burst must not fan out across alert issues");
  });

  it("routes its default diagnostics to stderr, never stdout", () => {
    // The workflow's create step captures this function's stdout with
    // `existing=$(node scripts/dead-token-alert.ts find)` to get a single
    // issue number. If the default logger wrote the duplicate warning to
    // stdout too, `existing` would become a multi-line value and corrupt the
    // downstream `gh issue comment "$existing"` call.
    const originalLog = console.log;
    const originalError = console.error;
    const stdoutLines: string[] = [];
    const stderrLines: string[] = [];
    console.log = (line?: unknown) => stdoutLines.push(String(line));
    console.error = (line?: unknown) => stderrLines.push(String(line));
    try {
      const result = findAlertIssue({
        title: TITLE,
        requiredLabels: REQUIRED,
        listIssues: () => FIXTURE,
      });
      assert.equal(result.number, 101);
    } finally {
      console.log = originalLog;
      console.error = originalError;
    }

    assert.deepEqual(stdoutLines, [], "duplicate-alert diagnostics must never reach stdout");
    assert.equal(stderrLines.filter((l) => l.startsWith("::warning::")).length, 1);
  });

  it("returns undefined and does not warn when nothing matches", () => {
    const { lines, log } = recorder();
    const result = findAlertIssue({
      title: TITLE,
      requiredLabels: REQUIRED,
      listIssues: () => [FIXTURE[0]!, FIXTURE[1]!, FIXTURE[3]!],
      log,
    });

    assert.equal(result.number, undefined);
    assert.equal(result.matchCount, 0);
    assert.deepEqual(lines, []);
  });

  it("propagates a lookup failure so the create side fails visibly", () => {
    // The create side must NOT swallow this: guessing "no alert open" after a
    // failed lookup files a duplicate P1 every 10 minutes.
    assert.throws(
      () =>
        findAlertIssue({
          title: TITLE,
          requiredLabels: REQUIRED,
          listIssues: () => {
            throw new Error("gh: API rate limit exceeded");
          },
          log: () => {},
        }),
      /rate limit/,
    );
  });

  it("searches on the alert title", () => {
    const seen: string[] = [];
    findAlertIssue({
      title: TITLE,
      requiredLabels: REQUIRED,
      listIssues: (title: string) => {
        seen.push(title);
        return [];
      },
      log: () => {},
    });
    assert.deepEqual(seen, [TITLE]);
  });
});

describe("dead-token-alert — resolve", () => {
  for (const {
    source,
    expected,
    hasLegacyCaveat,
  } of [
    {
      source: "azure",
      expected: /canonical private Azure Blob account-token store through GitHub OIDC/,
      hasLegacyCaveat: false,
    },
    {
      source: "secret",
      expected: /legacy `STFC_ACCOUNTS` recovery fallback/,
      hasLegacyCaveat: true,
    },
  ] as const) {
    it(`records ${source} evidence in the close comment`, () => {
      const { calls, closeIssue } = closeRecorder();
      resolveDeadTokenAlert({
        title: TITLE,
        requiredLabels: REQUIRED,
        runUrl: "https://github.com/Jamula/stfc/actions/runs/source",
        tokenSource: source,
        listIssues: () => FIXTURE,
        closeIssue,
        log: () => {},
      });
      assert.equal(calls.length, 1);
      assert.match(calls[0]!.comment, expected);
      assert.equal(
        /does not verify Azure Blob\/OIDC/.test(calls[0]!.comment),
        hasLegacyCaveat,
      );
    });
  }

  it("closes exactly one issue — the oldest exact match — and never a decoy", () => {
    const { calls, closeIssue } = closeRecorder();
    const { log } = recorder();

    const result = resolveDeadTokenAlert({
      title: TITLE,
      requiredLabels: REQUIRED,
      runUrl: "https://github.com/Jamula/stfc/actions/runs/1",
      tokenSource: "secret",
      listIssues: () => FIXTURE,
      closeIssue,
      log,
    });

    assert.equal(result.status, "closed");
    assert.equal(result.number, 101);
    assert.equal(calls.length, 1, "at most one issue may ever be closed");
    assert.equal(calls[0]!.number, 101);
    assert.match(
      calls[0]!.comment,
      /Token accepted again from the legacy `STFC_ACCOUNTS` recovery fallback as of https:\/\/github\.com\/Jamula\/stfc\/actions\/runs\/1 — closing automatically\./,
    );
    assert.match(calls[0]!.comment, /does not verify Azure Blob\/OIDC production access/);
    // The decoys and the duplicate are all still open.
    assert.deepEqual(
      calls.map((c) => c.number).filter((n) => n !== 101),
      [],
    );
  });

  it("closes nothing when only decoys are open", () => {
    const { calls, closeIssue } = closeRecorder();
    const { lines, log } = recorder();

    const result = resolveDeadTokenAlert({
      title: TITLE,
      requiredLabels: REQUIRED,
      runUrl: "https://example.com/run",
      listIssues: () => [FIXTURE[0]!, FIXTURE[1]!, FIXTURE[3]!],
      closeIssue,
      log,
    });

    assert.equal(result.status, "none");
    assert.equal(calls.length, 0);
    assert.match(lines.join("\n"), /nothing to resolve/);
  });

  it("is non-fatal when the lookup fails, and closes nothing", () => {
    const { calls, closeIssue } = closeRecorder();
    const { lines, log } = recorder();

    const result = resolveDeadTokenAlert({
      title: TITLE,
      requiredLabels: REQUIRED,
      runUrl: "https://example.com/run",
      listIssues: () => {
        throw new Error("gh: API rate limit exceeded");
      },
      closeIssue,
      log,
    });

    assert.equal(result.status, "lookup-failed");
    assert.equal(calls.length, 0, "a failed lookup must not close a guessed issue");
    assert.match(lines.join("\n"), /::warning::Dead-token alert lookup failed/);
  });

  it("is non-fatal when the close fails", () => {
    const { lines, log } = recorder();
    let attempts = 0;

    const result = resolveDeadTokenAlert({
      title: TITLE,
      requiredLabels: REQUIRED,
      runUrl: "https://example.com/run",
      listIssues: () => FIXTURE,
      closeIssue: () => {
        attempts += 1;
        throw new Error("gh: 403 Resource not accessible by integration");
      },
      log,
    });

    assert.equal(result.status, "close-failed");
    assert.equal(result.number, 101);
    assert.equal(attempts, 1, "a failed close must not be retried into a loop");
    assert.match(lines.join("\n"), /::warning::Failed to close dead-token alert #101/);
  });

  it("uses the configured alert name in lookup and close diagnostics", () => {
    const { lines: lookupLines, log: logLookup } = recorder();
    const lookupResult = resolveDeadTokenAlert({
      title: TITLE,
      alertName: "Persistent degraded-gift alert",
      requiredLabels: REQUIRED,
      listIssues: () => {
        throw new Error("API unavailable");
      },
      closeIssue: () => assert.fail("a failed lookup must not close an issue"),
      log: logLookup,
    });
    assert.equal(lookupResult.status, "lookup-failed");
    assert.match(lookupLines.join("\n"), /Persistent degraded-gift alert lookup failed/);

    const { lines: closeLines, log: logClose } = recorder();
    const closeResult = resolveDeadTokenAlert({
      title: TITLE,
      alertName: "Persistent degraded-gift alert",
      requiredLabels: REQUIRED,
      listIssues: () => FIXTURE,
      closeIssue: () => {
        throw new Error("permission denied");
      },
      log: logClose,
    });
    assert.equal(closeResult.status, "close-failed");
    assert.match(closeLines.join("\n"), /Failed to close persistent degraded-gift alert #101/);
  });

  it("uses the same identity rule as the create side", () => {
    // Symmetry is structural: both workflow halves call findAlertIssue, so the
    // number the create step treats as "already open" is exactly the number
    // the resolve step closes.
    const { calls, closeIssue } = closeRecorder();
    const found = findAlertIssue({
      title: TITLE,
      requiredLabels: REQUIRED,
      listIssues: () => FIXTURE,
      log: () => {},
    });
    const resolved = resolveDeadTokenAlert({
      title: TITLE,
      requiredLabels: REQUIRED,
      runUrl: "https://example.com/run",
      listIssues: () => FIXTURE,
      closeIssue,
      log: () => {},
    });

    assert.equal(found.number, resolved.number);
    assert.equal(calls.length, 1);
  });
});

describe("dead-token-alert — source, label, and lookup edges", () => {
  it("rejects unknown sources and selects higher-priority or default labels", () => {
    assert.throws(() => describeAccountTokenSource("blob"), /unknown account-token source: blob/);
    assert.match(describeAccountTokenSource("azure"), /Azure Blob/);
    assert.match(describeAccountTokenSource("secret"), /STFC_ACCOUNTS/);

    assert.throws(() => selectAlertIssues({}, { title: TITLE }), /issue list must be an array/);
    assert.throws(() => selectAlertIssues([], { title: "" }), /non-empty title/);

    const selected = selectAlertIssues(
      [
        { number: 4, title: TITLE, labels: ["bug", "priority:p0"] },
        { number: 2, title: TITLE, labels: ["bug", "priority:p1"] },
        { number: 8, title: TITLE, labels: ["bug", "priority:p3"] },
        { number: 3, title: TITLE, labels: "bug" },
        null,
      ],
      { title: TITLE, requiredLabels: ["bug", "priority:p1"] },
    );
    assert.deepEqual(selected.map((item) => item.number), [2, 4]);

    const defaults = selectAlertIssues(
      [{ number: 9, title: TITLE, labels: [{ name: "bug" }] }],
      { title: TITLE },
    );
    assert.equal(defaults[0]?.number, 9);
  });

  it("parses string lookup results and reports non-Error close failures", () => {
    const logs = recorder();
    const found = findAlertIssue({
      title: TITLE,
      requiredLabels: ["bug"],
      listIssues: () => JSON.stringify([{ number: 7, title: TITLE, labels: [{ name: "bug" }] }]),
      log: logs.log,
    });
    assert.equal(found.number, 7);

    const failed = resolveDeadTokenAlert({
      title: TITLE,
      requiredLabels: ["bug"],
      resolutionComment: "closed after refresh",
      listIssues: () => [{ number: 7, title: TITLE, labels: [{ name: "bug" }] }],
      closeIssue: () => {
        throw "close failed";
      },
      log: logs.log,
    });
    assert.equal(failed.status, "close-failed");
    assert.match(logs.lines.join("\n"), /close failed/);

    assert.throws(
      () => resolveDeadTokenAlert({
        title: TITLE,
        requiredLabels: ["bug"],
        tokenSource: "blob",
        listIssues: () => [],
        closeIssue: () => {},
        log: () => {},
      }),
      /unknown account-token source: blob/,
    );

    const blank = closeRecorder();
    const closed = resolveDeadTokenAlert({
      title: TITLE,
      requiredLabels: ["bug"],
      tokenSource: "  ",
      runUrl: "https://example.com/run/1",
      listIssues: () => [{ number: 7, title: TITLE, labels: [{ name: "bug" }] }],
      closeIssue: blank.closeIssue,
      log: () => {},
    });
    assert.equal(closed.status, "closed");
    assert.match(blank.calls[0]?.comment ?? "", /Token accepted again as of https:\/\/example.com\/run\/1/);
  });

  it("describes the selected account-token source from the CLI", () => {
    const described = spawnSync(process.execPath, [ALERT_SCRIPT, "describe-source"], {
      encoding: "utf8",
      env: { ...process.env, TOKEN_SOURCE: "azure" },
    });
    assert.equal(described.status, 0, described.stderr);
    assert.match(described.stdout, /Azure Blob/);

    const missing = spawnSync(process.execPath, [ALERT_SCRIPT, "describe-source"], {
      encoding: "utf8",
      env: { ...process.env, TOKEN_SOURCE: "   " },
    });
    assert.equal(missing.status, 1);
    assert.match(missing.stderr, /TOKEN_SOURCE is required/);

    const usage = spawnSync(process.execPath, [ALERT_SCRIPT, "nope"], {
      encoding: "utf8",
      env: {
        ...process.env,
        LEGACY_TITLE: "  legacy alert  ",
        REQUIRED_LABELS: " bug , , priority:p1 ",
      },
    });
    assert.equal(usage.status, 1);
    assert.match(usage.stderr, /usage: dead-token-alert.ts/);

    const blankEnv = spawnSync(process.execPath, [ALERT_SCRIPT, "nope"], {
      encoding: "utf8",
      env: { ...process.env, LEGACY_TITLE: "   ", REQUIRED_LABELS: "   " },
    });
    assert.equal(blankEnv.status, 1);
  });

  it("uses lookup and resolve defaults when optional hooks are omitted", () => {
    const logs: string[] = [];
    const originalError = console.error;
    console.error = (line?: unknown) => {
      logs.push(String(line));
    };
    try {
      const none = resolveDeadTokenAlert({
        title: TITLE,
        listIssues: () => [],
      });
      assert.equal(none.status, "none");
      assert.match(logs.join("\n"), /nothing to resolve/);
    } finally {
      console.error = originalError;
    }

    assert.throws(
      () => findAlertIssue({
        title: TITLE,
        listIssues: () => null as unknown as string,
        log: () => {},
      }),
      /expected a JSON array/,
    );
  });
});
