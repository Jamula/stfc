import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync, existsSync } from "node:fs";

const role = process.env.FAKE_ROLE || "git";
const args = process.argv.slice(2);
const gitMode = process.env.FAKE_GIT_MODE || "";
const ghMode = process.env.FAKE_GH_MODE || "success";

function isBatch() {
  return args[0] === "cat-file" && args[1] === "--batch";
}

function isBatchCheck() {
  return args[0] === "cat-file" && typeof args[1] === "string" && args[1].startsWith("--batch-check");
}

function commandNeedsStdin() {
  return args[0] === "cat-file" && (
    args[1] === "--batch" ||
    (typeof args[1] === "string" && args[1].startsWith("--batch-check"))
  );
}

function delegate(input) {
  const stdin = input !== undefined ? input : commandNeedsStdin() ? readStdin() : Buffer.alloc(0);
  const result = spawnSync(process.env.REAL_GIT, args, {
    input: stdin,
    env: process.env,
    stdio: ["pipe", "pipe", "pipe"],
  });
  if (result.stdout) process.stdout.write(result.stdout);
  if (result.stderr) process.stderr.write(result.stderr);
  process.exit(result.status ?? 1);
}

function readStdin() {
  return readFileSync(0);
}

function increment() {
  const countFile = process.env.FAKE_GIT_COUNT_FILE;
  let count = 0;
  if (countFile && existsSync(countFile)) {
    count = Number(readFileSync(countFile, "utf8")) || 0;
  }
  count += 1;
  if (countFile) writeFileSync(countFile, String(count));
  return count;
}

if (role === "gh") {
  let query = "";
  let hasCursor = false;
  for (const arg of args) {
    if (arg.startsWith("query=")) query = arg.slice("query=".length);
    if (arg.startsWith("endCursor=")) hasCursor = true;
  }
  if (ghMode === "errors") {
    process.stdout.write("{\"errors\":[{\"message\":\"nope\"}]}");
    process.exit(0);
  }
  if (ghMode === "incomplete") {
    process.stdout.write("{\"data\":{\"repository\":{\"pullRequest\":null}}}");
    process.exit(0);
  }
  if (ghMode === "fail") {
    process.stderr.write("gh unavailable\n");
    process.exit(1);
  }
  const connection = query.includes("comments(") ? "comments" : "reviews";
  const revision = "a".repeat(40);
  const pageInfo = hasCursor
    ? "\"hasNextPage\":false"
    : "\"hasNextPage\":true,\"endCursor\":\"page-2\"";
  const approve = `**APPROVE**\\nData approved this PR.\\nReviewed revision: \`${revision}\``;
  const nodes = ghMode === "blocked"
    ? "[]"
    : connection === "comments"
      ? `[{"author":{"login":"cyrusjamula"},"body":"${approve}","createdAt":"2026-12-06T11:00:00Z"}]`
      : `[{"author":{"login":"cyrusjamula"},"state":"APPROVED","body":"**APPROVE**\\nData approved this PR.","submittedAt":"2026-12-06T11:00:00Z","commit":{"oid":"${revision}"}}]`;
  process.stdout.write(
    `{"data":{"repository":{"pullRequest":{"number":90,"title":"fixture","state":"OPEN","isDraft":false,"mergedAt":null,"headRefOid":"${revision}","${connection}":{"pageInfo":{${pageInfo}},"nodes":${nodes}}}}}}`,
  );
  process.exit(0);
}

if (gitMode === "batch-fail" && isBatch()) {
  process.stderr.write("forced git failure\n");
  process.exit(1);
}
if (gitMode === "batch-missing" && isBatch()) {
  process.stdout.write("deadbeef missing\n");
  process.exit(0);
}
if (gitMode === "batch-not-blob" && isBatch()) {
  process.stdout.write("deadbeef commit 1\n");
  process.exit(0);
}
if (gitMode === "batch-bad-size" && isBatch()) {
  process.stdout.write("deadbeef blob nope\n");
  process.exit(0);
}
if (gitMode === "batch-truncated" && isBatch()) {
  process.stdout.write("deadbeef blob 50\nshort\n");
  process.exit(0);
}
if (gitMode === "batch-header" && isBatch()) {
  process.stdout.write("no-newline");
  process.exit(0);
}
if (gitMode === "batch-empty" && isBatch()) {
  process.exit(0);
}
if (gitMode === "bad-peel" && isBatchCheck()) {
  process.stdout.write("abc blob\n");
  process.exit(0);
}
if ((gitMode === "short-inventory" || gitMode === "bad-type") && isBatchCheck()) {
  const text = readStdin().toString("utf8");
  if (text.includes("^{")) delegate(text);
  process.stdout.write(gitMode === "bad-type" ? "abc widget\n" : "abc blob\n");
  process.exit(0);
}
if (gitMode === "tag-incomplete" && args[0] === "cat-file" && args[1] === "-p") {
  process.stdout.write("not a tag object\n");
  process.exit(0);
}
if (gitMode === "tag-payload-fail" && args[0] === "cat-file" && args[1] === "-p" && increment() >= 3) {
  process.stderr.write("forced tag payload failure\n");
  process.exit(1);
}

delegate();
