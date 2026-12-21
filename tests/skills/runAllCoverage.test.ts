import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import * as path from "node:path";
import { ApiError, SchemaMismatchError, type ApiClient } from "../../src/api/client.ts";
import type { Account } from "../../src/lib/accounts.ts";
import { Outcomes } from "../../src/lib/outcomes.ts";
import { runAll } from "../../src/skills/runAll.ts";

const REPO = path.resolve(import.meta.dirname, "../..");

function b64url(value: string): string {
  return Buffer.from(value, "utf8").toString("base64").replace(/=/g, "").replace(/\+/g, "-").replace(/\//g, "_");
}

function jwt(payload: object = { exp: 4_000_000_000 }): string {
  return `${b64url(JSON.stringify({ alg: "none" }))}.${b64url(JSON.stringify(payload))}.sig`;
}

function account(name = "main", token = jwt()): Account {
  return { name, token };
}

function client(overrides: Partial<ApiClient> = {}): ApiClient {
  return {
    getMe: async () => ({ id: 1, level: 50 }),
    listGifts: async () => ({ items: [] }),
    claimGift: async (id: number | string) => ({ success: true, bundleId: id }),
    redeemCode: async () => ({ code: 0, message: "redeem_success" }),
    ...overrides,
  } as ApiClient;
}

async function tempDir(label: string): Promise<string> {
  return fs.mkdtemp(path.join(REPO, `coverage-runall-${label}-`));
}

describe("runAll coverage gaps", () => {
  it("decodes a bad token, records generic auth and gift-list failures, and names gifts without titles", async () => {
    const dir = await tempDir("gifts");
    try {
      const deadCodesPath = path.join(dir, "dead.json");
      const promoCodesPath = path.join(dir, "codes.txt");
      await fs.writeFile(promoCodesPath, "HONOR26\n", "utf8");
      const result = await runAll({
        accounts: [account("main", "not-a-jwt")],
        promoCodesPath,
        deadCodesPath,
        clientFactory: () => client({
          getMe: async () => { throw new Error("auth down"); },
          listGifts: async () => { throw new ApiError("list exploded", 500); },
        }),
      });
      assert.equal(result.result.accounts[0]?.expiryHuman, "(could not decode)");
      assert.match(result.result.errors.map((entry) => entry.message).join("\n"), /auth\/me failed/);

      const named = await runAll({
        accounts: [account()],
        promoCodesPath,
        deadCodesPath,
        clientFactory: () => client({
          listGifts: async () => ({
            items: [
              {},
              { name: "", bundleId: 11 },
              { title: "", bundle_id: 12 },
              { title: "", name: "", id: 13 },
            ],
          }),
          claimGift: async () => { throw new SchemaMismatchError("claim schema"); },
          redeemCode: async () => { throw new SchemaMismatchError("redeem schema"); },
        }),
      });
      assert.ok(named.result.accounts[0]?.items.some((item) => item.detail === "no bundleId/bundle_id/id field"));
      assert.ok(named.result.accounts[0]?.items.some((item) => item.id === "11"));
      assert.ok(named.result.accounts[0]?.items.some((item) => item.id === "12"));
      assert.ok(named.result.accounts[0]?.items.some((item) => item.id === "13"));
      assert.match(named.result.errors.map((entry) => entry.message).join("\n"), /gifts\/claim schema mismatch/);
      assert.match(named.result.errors.map((entry) => entry.message).join("\n"), /redeem\/claim schema mismatch/);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it("rejects every invalid persistent degraded-gift shape and survives a later write failure", async () => {
    const dir = await tempDir("state");
    try {
      const payloads = [
        "[]",
        JSON.stringify({ version: 9, accounts: {} }),
        JSON.stringify({ version: 3, accounts: { abc: [] } }),
        JSON.stringify({ version: 1, accounts: { abc: { gift: 0 } } }),
        JSON.stringify({ version: 3, accounts: { abc: { gift: "nope" } } }),
        JSON.stringify({ version: 3, accounts: { abc: { gift: { streak: 0, title: "x" } } } }),
        JSON.stringify({ version: 3, accounts: { abc: { gift: { streak: 1, title: 1 } } } }),
        JSON.stringify({ version: 3, accounts: { abc: { gift: { streak: 1, title: "x", nextAttemptAt: "nope" } } } }),
      ];
      for (const payload of payloads) {
        const statePath = path.join(dir, `state-${payloads.indexOf(payload)}.json`);
        await fs.writeFile(statePath, payload, "utf8");
        const result = await runAll({
          accounts: [],
          deadCodesPath: path.join(dir, "dead.json"),
          degradedStatePath: statePath,
        });
        assert.equal(result.exitCode, 1);
        assert.match(result.result.errors[0]?.message ?? "", /persistent degraded-gift/);
      }

      const stateDir = path.join(dir, "state-dir");
      await fs.mkdir(stateDir);
      const statePath = path.join(stateDir, "state.json");
      await fs.writeFile(statePath, JSON.stringify({ version: 3, accounts: {} }), "utf8");
      const broken = await runAll({
        accounts: [account()],
        deadCodesPath: path.join(dir, "dead-ok.json"),
        degradedStatePath: statePath,
        clientFactory: () => client({
          getMe: async () => {
            await fs.rm(stateDir, { recursive: true, force: true });
            await fs.writeFile(stateDir, "blocked");
            return { id: 1, level: 50 };
          },
        }),
      });
      assert.match(broken.result.errors.map((entry) => entry.message).join("\n"), /could not update persistent degraded-gift state|could not load persistent degraded-gift state/);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it("warns when summary or history writes fail and appends history without a table", async () => {
    const dir = await tempDir("history");
    try {
      const historyPath = path.join(dir, "history.md");
      await fs.writeFile(historyPath, "not a table\n", "utf8");
      const promoCodesPath = path.join(dir, "codes.txt");
      await fs.writeFile(promoCodesPath, "", "utf8");
      const warned = await runAll({
        accounts: [account()],
        promoCodesPath,
        deadCodesPath: path.join(dir, "dead.json"),
        historyPath,
        summary: { path: null, append: async () => { throw new Error("summary full"); } },
        clientFactory: () => client({
          listGifts: async () => ({ items: [{ bundleId: 7, title: "Daily Pack", isClaimable: true }] }),
        }),
      });
      assert.equal(warned.exitCode, 0);
      const appended = await fs.readFile(historyPath, "utf8");
      assert.match(appended, /Daily Pack/);

      const blocked = await runAll({
        accounts: [account()],
        deadCodesPath: path.join(dir, "dead.json"),
        historyPath: dir,
        clientFactory: () => client({
          listGifts: async () => ({ items: [{ bundleId: 8, title: "Other Pack", isClaimable: true }] }),
        }),
      });
      assert.equal(blocked.exitCode, 0);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it("ignores a non-object dead-code cache and records a second account against an existing dead code", async () => {
    const dir = await tempDir("dead");
    try {
      const deadCodesPath = path.join(dir, "dead.json");
      await fs.writeFile(deadCodesPath, "[]", "utf8");
      const promoCodesPath = path.join(dir, "codes.txt");
      await fs.writeFile(promoCodesPath, "OLDCODE\n", "utf8");
      const result = await runAll({
        accounts: [account("alpha"), account("beta")],
        promoCodesPath,
        deadCodesPath,
        clientFactory: () => client({
          redeemCode: async () => ({ code: 1, message: "invalid" }),
        }),
      });
      assert.equal(result.exitCode, 0);
      const cache = JSON.parse(await fs.readFile(deadCodesPath, "utf8")) as { OLDCODE: { accounts_tried: string[] } };
      assert.deepEqual(cache.OLDCODE.accounts_tried.sort(), ["alpha", "beta"]);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
});
