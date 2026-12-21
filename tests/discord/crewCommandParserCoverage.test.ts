import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  CrewCommandRateLimiter,
  handleCrewCommand,
  isCommandChannelAllowed,
  isCrewCommandPrefix,
  parseCrewCommand,
  processCrewCommands,
  tokenizeArgs,
  type CrewCommandHandlerMap,
} from "../../src/discord/crewCommandParser.ts";
import type { CommandChannelAllowlistEntry, DiscordMessage } from "../../src/discord/schemas.ts";

const GUILD = "509679626763632640";
const CHANNEL = "111111111111111111";
const USER = "333333333333333333";
const allowlist: CommandChannelAllowlistEntry[] = [
  { guild_id: GUILD, channel_id: CHANNEL, account: "main" },
];

function message(content: string, overrides: Partial<DiscordMessage> = {}): DiscordMessage {
  return {
    id: "444444444444444444",
    channel_id: CHANNEL,
    content,
    timestamp: "2026-05-31T23:10:00Z",
    edited_timestamp: null,
    author: { id: USER, username: "tester", bot: false },
    guild_id: GUILD,
    type: 0,
    ...overrides,
  };
}

function handlers(impl: (name: string) => Promise<string> = async (name) => name): CrewCommandHandlerMap {
  return {
    best: (command) => impl(`best:${command.args._0 ?? ""}`),
    status: () => impl("status"),
    progression: () => impl("progression"),
    explain: () => impl("explain"),
    synergy: () => impl("synergy"),
    tasks: () => impl("tasks"),
    officers: () => impl("officers"),
    rosterShow: () => impl("roster"),
    knowledge: () => impl("knowledge"),
  };
}

describe("crew command parser remaining branches", () => {
  it("tokenizes escapes, boolean flags, and guild-optional channel checks", () => {
    assert.equal(isCrewCommandPrefix("!crew\tbest"), true);
    assert.deepEqual(tokenizeArgs("\"a\\\"b\" 'c\\d' trailing\\"), ["a\"b", "cd", "trailing\\"]);
    const parsed = parseCrewCommand(
      message("!crew officers --owned --account --top"),
      allowlist,
    );
    assert.equal(parsed?.args.owned, "true");
    assert.equal(parsed?.args.account, "true");
    assert.equal(parsed?.args.top, "true");

    const unscoped = message("!crew help", { guild_id: undefined });
    assert.equal(isCommandChannelAllowed(unscoped, allowlist), true);
    assert.equal(parseCrewCommand(unscoped, allowlist)?.subcommand, "help");
    assert.equal(
      isCommandChannelAllowed(message("!crew help", { guild_id: "999999999999999999" }), allowlist),
      false,
    );
  });

  it("dispatches every verb and reports handler failures", async () => {
    const map = handlers();
    for (const verb of ["best", "status", "progression", "explain", "synergy", "tasks", "officers", "knowledge"]) {
      const output = await handleCrewCommand(parseCrewCommand(message(`!crew ${verb} mining`), allowlist)!, map);
      assert.match(output, new RegExp(verb));
    }
    assert.equal(
      await handleCrewCommand(parseCrewCommand(message("!crew roster show"), allowlist)!, map),
      "roster",
    );
    assert.equal(
      await handleCrewCommand(parseCrewCommand(message("!crew roster hide"), allowlist)!, map),
      "Unknown command. Try !crew help.",
    );
    assert.match(await handleCrewCommand(parseCrewCommand(message("!crew HELP"), allowlist)!, map), /STFC crew commands/);

    const failing = handlers(async () => {
      throw new Error("handler exploded");
    });
    assert.equal(
      await handleCrewCommand(parseCrewCommand(message("!crew status"), allowlist)!, failing),
      "Error: handler exploded",
    );
    const plain = handlers(async () => {
      throw "plain failure";
    });
    assert.equal(
      await handleCrewCommand(parseCrewCommand(message("!crew status"), allowlist)!, plain),
      "Error: plain failure",
    );
  });

  it("prunes expired rate-limit windows and logs dropped commands", async () => {
    const limiter = new CrewCommandRateLimiter();
    const command = parseCrewCommand(message("!crew status"), allowlist)!;
    const old = new Date("2026-01-01T00:00:00Z");
    for (let index = 0; index < 5; index++) assert.equal(limiter.check(command, old).allowed, true);
    const later = new Date("2026-01-01T00:02:00Z");
    assert.equal(limiter.check(command, later).allowed, true);

    const logs: string[] = [];
    const posted: string[] = [];
    const processed: string[] = [];
    let ticks = 0;
    const stats = await processCrewCommands(
      [
        message("not a command"),
        message("!crew status"),
        message("!crew status"),
      ],
      allowlist,
      { postMessage: async (_channel, content) => { posted.push(content); } },
      {
        now: () => new Date(Date.parse("2026-02-01T00:00:00Z") + ticks++),
        rateLimiter: new CrewCommandRateLimiter(),
        logger: (line) => logs.push(line),
        handlers: handlers(async () => "ok"),
        onProcessed: async (item) => { processed.push(item.content); },
      },
    );
    assert.equal(stats.ignored, 1);
    assert.equal(stats.processed, 2);
    assert.deepEqual(posted, ["ok", "ok"]);
    assert.deepEqual(processed, ["!crew status", "!crew status"]);
    assert.deepEqual(logs, []);

    const blocked = new CrewCommandRateLimiter();
    for (let index = 0; index < 10; index++) blocked.check(command, later);
    const limitedLogs: string[] = [];
    const limited = await processCrewCommands(
      [message("!crew status")],
      allowlist,
      { postMessage: async () => {} },
      { now: later, rateLimiter: blocked, logger: (line) => limitedLogs.push(line), handlers: handlers() },
    );
    assert.equal(limited.rateLimited, 1);
    assert.match(limitedLogs[0] ?? "", /rate-limited !crew command in user/);
  });
});
