import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { RosterDiff } from "./diff.ts";
import type { R2CaptureMetadata } from "./r2Capture.ts";

const execFileAsync = promisify(execFile);

export interface CommandResult {
  stdout: string;
  stderr: string;
}

export interface CommandRunner {
  run(args: {
    command: string;
    args: string[];
    cwd?: string;
  }): Promise<CommandResult>;
}

export interface PullRequestCaptureReference {
  captureId: string;
  objectKey?: string;
  stableRef: string;
}

export interface RosterSyncPrOptions {
  account: string;
  branch: string;
  baseBranch?: string;
  title: string;
  body: string;
  repo?: string;
  runner?: CommandRunner;
  now?: Date;
}

export interface RosterSyncPrResult {
  opened: boolean;
  branch: string;
  url?: string;
  title: string;
}

export class RosterSyncError extends Error {
  override readonly name = "RosterSyncError";
}

export function createExecCommandRunner(): CommandRunner {
  return {
    async run({ command, args, cwd }) {
      try {
        const result = await execFileAsync(command, args, {
          cwd,
          encoding: "utf8",
          timeout: 60_000,
          maxBuffer: 8 * 1024 * 1024,
          shell: false,
        });
        return { stdout: result.stdout, stderr: result.stderr };
      } catch (err) {
        const failure = err as Error & { stdout?: string; stderr?: string };
        throw new RosterSyncError(
          `${command} failed: ${failure.message}${failure.stderr ? `: ${failure.stderr.trim()}` : ""}`,
        );
      }
    },
  };
}

export function createSafeRosterSyncTimestamp(now: Date): string {
  return now.toISOString().replace(/:/g, "-").replace(/\.\d{3}Z$/, "Z");
}

export function createRosterSyncBranch(account: string, now: Date): string {
  if (
    !/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(account) ||
    account.includes("..")
  ) {
    throw new RosterSyncError("Invalid roster account for PR branch.");
  }
  return `roster-sync/${account}-${createSafeRosterSyncTimestamp(now)}`;
}

function isRosterSyncBranch(account: string, branch: string): boolean {
  const expectedBranch =
    `^roster-sync\/${account.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}-` +
    `\\d{4}-\\d{2}-\\d{2}T\\d{2}-\\d{2}-\\d{2}Z$`;
  return new RegExp(expectedBranch).test(branch);
}

export function buildRosterSyncPrArgs(args: RosterSyncPrOptions): {
  command: "gh";
  args: string[];
} {
  if (args.repo && args.repo !== "Jamula/stfc") {
    throw new RosterSyncError("Refusing to open a roster PR in an unexpected repository.");
  }
  if ((args.baseBranch ?? "main") !== "main") {
    throw new RosterSyncError("Refusing to open a roster PR against an unexpected base.");
  }
  if (!isRosterSyncBranch(args.account, args.branch)) {
    throw new RosterSyncError("Refusing to open a roster PR from an unexpected branch.");
  }
  return {
    command: "gh",
    args: [
      "pr",
      "create",
      "--draft",
      "--repo",
      args.repo ?? "Jamula/stfc",
      "--base",
      args.baseBranch ?? "main",
      "--head",
      args.branch,
      "--title",
      args.title,
      "--body",
      args.body,
    ],
  };
}

export function renderRosterSyncPrBody(args: {
  account: string;
  diff: RosterDiff;
  screenshotCount: number;
  captureRefs: PullRequestCaptureReference[];
  lowConfidenceFields: Array<{
    captureRef: string;
    officerName: string;
    officerId?: string;
    field: "name" | "owned" | "level" | "rank" | "promotions";
    confidence: number;
  }>;
  incompleteOfficerCards?: Array<{
    captureRef: string;
    officerName: string;
    officerId: string;
    missingFields: Array<"level" | "rank">;
  }>;
  unmatchedNames: string[];
  captureBatch?: string;
  metadataRevision?: string;
}): string {
  const lines: string[] = [
    `# Roster sync review: ${args.account}`,
    "",
    `- Screenshots processed: ${args.screenshotCount}`,
    `- Roster changes: ${args.diff.changes.length}`,
    "",
    "## Changes",
    "",
  ];
  if (args.diff.changes.length === 0) {
    lines.push("No roster changes detected.");
  } else {
    for (const change of args.diff.changes) {
      if (change.change === "added" && change.after) {
        if (change.after.owned) {
          lines.push(
            `- **Added** \`${change.officer_id}\`: owned, level ${change.after.level}, rank ${change.after.rank}, promotions ${change.after.promotions}`,
          );
        } else {
          lines.push(`- **Added** \`${change.officer_id}\`: unowned`);
        }
      } else if (change.change === "removed" && change.before) {
        lines.push(`- **Removed** \`${change.officer_id}\``);
      } else if (change.change === "changed" && change.before && change.after) {
        const before = change.before.owned
          ? `owned level ${change.before.level}/rank ${change.before.rank}/promotions ${change.before.promotions}`
          : "unowned";
        const after = change.after.owned
          ? `owned level ${change.after.level}/rank ${change.after.rank}/promotions ${change.after.promotions}`
          : "unowned";
        lines.push(`- **Changed** \`${change.officer_id}\`: ${before} -> ${after}`);
      }
    }
  }

  lines.push("", "## OCR confidence", "");
  if (args.lowConfidenceFields.length === 0) {
    lines.push("No low-confidence fields recorded.");
  } else {
    for (const field of args.lowConfidenceFields) {
      lines.push(
        `- **Review required** ${field.officerName || field.officerId || "(unknown)"}: ` +
          `\`${field.field}\` confidence ${field.confidence.toFixed(2)} ` +
          `(capture: \`${field.captureRef}\`)`,
      );
    }
  }

  if ((args.incompleteOfficerCards?.length ?? 0) > 0) {
    lines.push("", "## OCR incomplete officer cards", "");
    for (const card of args.incompleteOfficerCards ?? []) {
      lines.push(
        `- **Review required** ${card.officerName}: missing ` +
          `${card.missingFields.join(", ")} in \`${card.captureRef}\``,
      );
    }
  }

  if (args.unmatchedNames.length > 0) {
    lines.push("", "## OCR unmatched names", "");
    for (const name of args.unmatchedNames) lines.push(`- \`${name}\``);
  }

  lines.push("", "## Stable capture references", "");
  if (args.captureBatch || args.metadataRevision) {
    if (args.captureBatch) lines.push(`- Capture batch: \`${args.captureBatch}\``);
    if (args.metadataRevision) {
      lines.push(
        `- Operator-supplied metadata revision (not verified by roster-sync): ` +
          `\`${args.metadataRevision}\``,
      );
    }
    lines.push("");
  }
  if (args.captureRefs.length === 0) {
    lines.push("No capture metadata references were supplied.");
  } else {
    for (const capture of args.captureRefs) {
      lines.push(`- \`${capture.stableRef}\` (capture id: \`${capture.captureId}\`)`);
    }
  }

  lines.push(
    "",
    "## Safety",
    "",
    "- This PR is draft-only; it is never auto-approved or auto-merged.",
    "- Review the YAML diff and low-confidence fields before merging.",
    "- Screenshot binaries are not stored in this repository.",
  );
  return `${lines.join("\n")}\n`;
}

export async function openRosterSyncDraftPr(
  options: RosterSyncPrOptions,
): Promise<RosterSyncPrResult> {
  const runner = options.runner ?? createExecCommandRunner();
  const request = buildRosterSyncPrArgs(options);
  try {
    const result = await runner.run({ ...request, cwd: process.cwd() });
    const urlMatch = result.stdout.match(/https?:\/\/[^\s]+/);
    return {
      opened: true,
      branch: options.branch,
      ...(urlMatch ? { url: urlMatch[0] } : {}),
      title: options.title,
    };
  } catch (err) {
    throw new RosterSyncError(
      `Could not open draft roster-sync PR: ${(err as Error).message}`,
    );
  }
}

export async function createAndPushRosterSyncBranch(args: {
  account: string;
  rosterPath: string;
  commitMessage?: string;
  now: Date;
  runner?: CommandRunner;
  cwd?: string;
}): Promise<{ branch: string; changed: boolean }> {
  const runner = args.runner ?? createExecCommandRunner();
  const cwd = args.cwd ?? process.cwd();
  const branch = createRosterSyncBranch(args.account, args.now);

  await runner.run({
    command: "git",
    args: [
      "fetch",
      "--no-tags",
      "origin",
      "refs/heads/main:refs/remotes/origin/main",
    ],
    cwd,
  });
  const head = await runner.run({
    command: "git",
    args: ["rev-parse", "--verify", "HEAD"],
    cwd,
  });
  const main = await runner.run({
    command: "git",
    args: ["rev-parse", "--verify", "refs/remotes/origin/main"],
    cwd,
  });
  const headSha = head.stdout.trim();
  const mainSha = main.stdout.trim();
  if (!headSha || !mainSha || headSha !== mainSha) {
    throw new RosterSyncError(
      "Refusing to create roster-sync branch: HEAD does not match fetched origin/main.",
    );
  }

  const stagedBefore = await runner.run({
    command: "git",
    args: ["diff", "--cached", "--name-only"],
    cwd,
  });
  if (stagedBefore.stdout.trim() !== "") {
    throw new RosterSyncError(
      "Refusing to create roster-sync branch while the Git index contains staged changes.",
    );
  }

  await runner.run({ command: "git", args: ["switch", "-c", branch], cwd });
  await runner.run({ command: "git", args: ["add", "--", args.rosterPath], cwd });

  const stagedAfter = await runner.run({
    command: "git",
    args: ["diff", "--cached", "--name-only"],
    cwd,
  });
  if (stagedAfter.stdout.trim() === "") return { branch, changed: false };

  await runner.run({
    command: "git",
    args: [
      "-c",
      "user.name=github-actions[bot]",
      "-c",
      "user.email=41898282+github-actions[bot]@users.noreply.github.com",
      "commit",
      "--no-verify",
      "-m",
      args.commitMessage ?? `chore(roster): sync ${args.account} screenshots`,
    ],
    cwd,
  });
  await runner.run({
    command: "git",
    args: ["push", "--no-verify", "-u", "origin", `HEAD:${branch}`],
    cwd,
  });
  return { branch, changed: true };
}

export async function prepareRosterSyncBaseCheckout(args: {
  account: string;
  rosterPath: string;
  runner?: CommandRunner;
  cwd?: string;
}): Promise<void> {
  const runner = args.runner ?? createExecCommandRunner();
  const cwd = args.cwd ?? process.cwd();

  await runner.run({
    command: "git",
    args: [
      "fetch",
      "--no-tags",
      "origin",
      "refs/heads/main:refs/remotes/origin/main",
    ],
    cwd,
  });
  const branchResult = await runner.run({
    command: "git",
    args: ["branch", "--show-current"],
    cwd,
  });
  const branch = branchResult.stdout.trim();
  if (branch && branch !== "main") {
    if (!isRosterSyncBranch(args.account, branch)) {
      throw new RosterSyncError(
        "Refusing to publish roster sync from an unexpected Git branch.",
      );
    }
    const staged = await runner.run({
      command: "git",
      args: ["diff", "--cached", "--name-only"],
      cwd,
    });
    if (staged.stdout.trim() !== "") {
      throw new RosterSyncError(
        "Refusing to recover roster sync from a branch with staged changes.",
      );
    }
    const rosterStatus = await runner.run({
      command: "git",
      args: ["status", "--short", "--", args.rosterPath],
      cwd,
    });
    if (rosterStatus.stdout.trim() !== "") {
      throw new RosterSyncError(
        "Refusing to recover roster sync from a branch with roster worktree changes.",
      );
    }
    await runner.run({ command: "git", args: ["switch", "main"], cwd });
  } else if (!branch) {
    throw new RosterSyncError(
      "Refusing to publish roster sync from a detached HEAD.",
    );
  }

  const head = await runner.run({
    command: "git",
    args: ["rev-parse", "--verify", "HEAD"],
    cwd,
  });
  const main = await runner.run({
    command: "git",
    args: ["rev-parse", "--verify", "refs/remotes/origin/main"],
    cwd,
  });
  if (!head.stdout.trim() || head.stdout.trim() !== main.stdout.trim()) {
    throw new RosterSyncError(
      "Refusing to publish roster sync: local main does not match fetched origin/main.",
    );
  }

  const staged = await runner.run({
    command: "git",
    args: ["diff", "--cached", "--name-only"],
    cwd,
  });
  if (staged.stdout.trim() !== "") {
    throw new RosterSyncError(
      "Refusing to publish roster sync while the Git index contains staged changes.",
    );
  }
  const rosterStatus = await runner.run({
    command: "git",
    args: ["status", "--short", "--", args.rosterPath],
    cwd,
  });
  if (rosterStatus.stdout.trim() !== "") {
    throw new RosterSyncError(
      "Refusing to overwrite an existing roster worktree change.",
    );
  }
}

export async function recoverRosterSyncBaseCheckout(args: {
  account: string;
  rosterPath: string;
  runner?: CommandRunner;
  cwd?: string;
}): Promise<void> {
  const runner = args.runner ?? createExecCommandRunner();
  const cwd = args.cwd ?? process.cwd();
  const branchResult = await runner.run({
    command: "git",
    args: ["branch", "--show-current"],
    cwd,
  });
  const branch = branchResult.stdout.trim();

  try {
    await runner.run({
      command: "git",
      args: ["restore", "--staged", "--worktree", "--", args.rosterPath],
      cwd,
    });
  } catch {
    await runner.run({
      command: "git",
      args: ["rm", "--cached", "--ignore-unmatch", "--", args.rosterPath],
      cwd,
    });
  }
  if (branch === "main") return;
  if (isRosterSyncBranch(args.account, branch)) {
    await runner.run({ command: "git", args: ["switch", "main"], cwd });
    return;
  }
  throw new RosterSyncError(
    `Cannot recover roster sync from unexpected Git branch '${branch || "(detached)"}'.`,
  );
}

export function captureRefsFromMetadata(
  captures: R2CaptureMetadata[],
): PullRequestCaptureReference[] {
  return captures.map((capture) => ({
    captureId: capture.capture_id,
    objectKey: capture.object_key,
    stableRef: `r2:${capture.bucket}/${capture.object_key}`,
  }));
}
