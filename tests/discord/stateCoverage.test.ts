import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  AllowlistFileError,
  StateFileError,
  appendTipSeen,
  loadAllowlist,
  loadCommandAcknowledgements,
  loadCommandChannelAllowlist,
  loadCooldowns,
  loadCursors,
  loadSuppression,
  readCandidates,
  readTipsSeen,
  saveCommandAcknowledgements,
  saveCooldowns,
} from "../../src/discord/state.ts";

const CHANNEL = "111111111111111111";
const MESSAGE = "222222222222222222";

async function withTemp(run: (dir: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(path.join(tmpdir(), "state-coverage-"));
  try {
    await run(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

describe("discord state remaining branches", () => {
  it("reads default files and command-channel or acknowledgement failures", async () => {
    const allowlist = await loadAllowlist();
    assert.equal(allowlist.version, 1);
    assert.deepEqual(await loadCommandChannelAllowlist(), []);
    assert.deepEqual(await loadCommandAcknowledgements(), {});

    await withTemp(async (dir) => {
      const directory = path.join(dir, "not-a-file");
      await mkdir(directory);
      await assert.rejects(() => loadAllowlist(directory), AllowlistFileError);
      await assert.rejects(() => loadCursors(directory), /Could not read/);
      await assert.rejects(() => loadSuppression(directory), StateFileError);
      await assert.rejects(() => loadCooldowns(directory), StateFileError);

      const malformed = path.join(dir, "malformed.json");
      await writeFile(malformed, "{", "utf8");
      await assert.rejects(() => loadCommandChannelAllowlist(malformed), /Malformed JSON/);
      await assert.rejects(() => loadCommandAcknowledgements(malformed), /Malformed JSON/);

      const invalidChannels = path.join(dir, "channels.json");
      await writeFile(invalidChannels, JSON.stringify({ nope: true }), "utf8");
      await assert.rejects(() => loadCommandChannelAllowlist(invalidChannels), /failed schema validation/);

      const acks = path.join(dir, "acks.json");
      await writeFile(acks, JSON.stringify({ [CHANNEL]: [MESSAGE] }), "utf8");
      assert.deepEqual(await loadCommandAcknowledgements(acks), { [CHANNEL]: [MESSAGE] });
      await writeFile(acks, JSON.stringify({ abc: [MESSAGE] }), "utf8");
      await assert.rejects(() => loadCommandAcknowledgements(acks), /failed schema validation/);
      const cursors = path.join(dir, "cursors.json");
      await writeFile(cursors, JSON.stringify({ nope: true }), "utf8");
      await assert.rejects(() => loadCursors(cursors), /failed schema validation/);
      const cooldowns = path.join(dir, "bad-cooldowns.json");
      await writeFile(cooldowns, JSON.stringify({ CODE: { nope: true } }), "utf8");
      await assert.rejects(() => loadCooldowns(cooldowns), /failed schema validation/);
      await saveCommandAcknowledgements({ [CHANNEL]: [MESSAGE] }, acks);
      await assert.rejects(
        () => saveCommandAcknowledgements({ bad: ["x"] } as never, acks),
        /Refusing to write command acknowledgements/,
      );
    });
  });

  it("rejects malformed JSONL and invalid appended rows", async () => {
    await withTemp(async (dir) => {
      const candidates = path.join(dir, "candidates.jsonl");
      await writeFile(candidates, "\r\n\r\nnot-json\r\n", "utf8");
      await assert.rejects(() => readCandidates(candidates), /Malformed JSONL line 3/);
      await assert.rejects(() => readCandidates(dir), /Could not read/);

      const invalidCandidate = path.join(dir, "invalid-candidates.jsonl");
      await writeFile(invalidCandidate, `${JSON.stringify({ value: "bad" })}\n`, "utf8");
      await assert.rejects(() => readCandidates(invalidCandidate), /failed schema validation/);

      const tips = path.join(dir, "tips.jsonl");
      await writeFile(tips, "\n{}\n", "utf8");
      await assert.rejects(() => readTipsSeen(tips), /Tips-seen line/);
      await assert.rejects(
        () => appendTipSeen({ contentHash: "short", firstSeenAt: "2026-01-01T00:00:00Z", category: "tip" } as never, tips),
        /Refusing to append tip-seen/,
      );

      const cooldowns = path.join(dir, "cooldowns.json");
      await assert.rejects(
        () => saveCooldowns({
          CODE: {
            firstFailedAt: "2026-01-01T00:00:00Z",
            lastFailedAt: "2026-01-01T00:00:00Z",
            suppressedUntil: "not-a-date",
            failureOutcomes: [],
          },
        } as never, new Date("2026-02-01T00:00:00Z"), cooldowns),
        /Refusing to write cooldowns/,
      );
      await assert.rejects(
        () => saveCooldowns({
          CODE: {
            firstFailedAt: "2026-13-01T00:00:00Z",
            lastFailedAt: "2026-13-01T00:00:00Z",
            suppressedUntil: "2026-13-01T00:00:00Z",
            failureOutcomes: [],
          },
        }, new Date("2026-02-01T00:00:00Z"), cooldowns),
        /unparseable suppressedUntil/,
      );
    });
  });
});
