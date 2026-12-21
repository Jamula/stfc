import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  DiscordAuthError,
  DiscordChannelAccessError,
  DiscordChannelNotFoundError,
  DiscordClient,
  DiscordRateLimitError,
  DiscordTransientError,
  SchemaMismatchError,
} from "../../src/discord/client.ts";

const TOKEN = "abcdefghij.klmnopqr.stuvwxyz01";
const CHANNEL = "123456789012345678";
const MESSAGE = {
  id: "223456789012345678",
  channel_id: CHANNEL,
  content: "hello",
  timestamp: "2026-01-01T00:00:00.000Z",
  author: { id: "323456789012345678", username: "poster" },
};
const BOT = {
  id: "423456789012345678",
  username: "stfc-bot",
  discriminator: "0",
  bot: true,
};

function jsonResponse(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
}

function client(
  fetchImpl: typeof fetch,
  options: { sleep?: (ms: number) => Promise<void>; baseUrl?: string; rateLimitRetryCap?: number } = {},
): DiscordClient {
  return new DiscordClient({
    token: TOKEN,
    fetchImpl,
    baseUrl: options.baseUrl,
    rateLimitRetryCap: options.rateLimitRetryCap,
    ...(options.sleep ? { sleep: options.sleep } : {}),
  });
}

describe("DiscordClient remaining HTTP branches", () => {
  it("posts a message and pages channel history with an explicit cursor", async () => {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    const discord = client(async (url, init) => {
      calls.push({ url: String(url), init: init ?? {} });
      const urlText = String(url);
      if (urlText.includes("/users/")) return jsonResponse(200, BOT);
      if (init?.method === "POST") return jsonResponse(200, MESSAGE);
      return jsonResponse(200, [MESSAGE]);
    }, { baseUrl: "https://discord.test/api/v10/" });

    const posted = await discord.postMessage(CHANNEL, "hello");
    assert.equal(posted.id, MESSAGE.id);
    assert.equal(calls[0]!.init.method, "POST");
    assert.equal(calls[0]!.init.body, JSON.stringify({ content: "hello" }));
    assert.equal(new Headers(calls[0]!.init.headers).get("authorization"), `Bot ${TOKEN}`);
    assert.equal(calls[0]!.url, `https://discord.test/api/v10/channels/${CHANNEL}/messages`);

    const page = await discord.getChannelMessages(CHANNEL, { after: "100", limit: 2 });
    assert.equal(page[0]?.id, MESSAGE.id);
    assert.match(calls[1]!.url, /after=100/);
    assert.match(calls[1]!.url, /limit=2/);

    const defaults = await discord.getChannelMessages(CHANNEL);
    assert.match(calls[2]!.url, /limit=100/);
    assert.doesNotMatch(calls[2]!.url, /after=/);
    assert.equal(defaults.length, 1);
  });

  it("maps 404, exhausted 429, unexpected status, and network failures", async () => {
    const sleeps: number[] = [];
    const sleep = async (ms: number) => {
      sleeps.push(ms);
    };
    const missing = client(async () => jsonResponse(404, { message: "missing" }), { sleep });
    await assert.rejects(() => missing.getChannelMessages(CHANNEL), DiscordChannelNotFoundError);

    let attempts = 0;
    const limited = client(async () => {
      attempts++;
      return jsonResponse(429, { retry_after: 0.25 }, { "retry-after": "0.25" });
    }, { sleep, rateLimitRetryCap: 1 });
    await assert.rejects(
      () => limited.getChannelMessages(CHANNEL, { rateLimitRetryCap: 1 }),
      (error: unknown) => error instanceof DiscordRateLimitError && error.retryAfterMs === 250,
    );
    assert.equal(attempts, 2);
    assert.deepEqual(sleeps, [250]);

    const unexpected = client(async () => jsonResponse(418, { message: "teapot" }), { sleep });
    await assert.rejects(
      () => unexpected.postMessage(CHANNEL, "x"),
      (error: unknown) => error instanceof DiscordTransientError && error.status === 418,
    );

    const offline = client(async () => {
      throw new Error(`socket down ${TOKEN}`);
    }, { sleep });
    await assert.rejects(
      () => offline.getMe(),
      (error: unknown) => {
        assert.ok(error instanceof DiscordTransientError);
        assert.equal(error.status, 0);
        assert.match(error.message, /Network failure/);
        assert.doesNotMatch(error.message, /abcdefghij/);
        return true;
      },
    );

    const bare = client(async () => {
      throw "offline";
    }, { sleep });
    await assert.rejects(() => bare.getMe(), /Network failure on GET \/users\/@me: offline/);
  });

  it("retries rate limits and server errors, including header and body fallbacks", async () => {
    const sleeps: number[] = [];
    const responses = [
      jsonResponse(429, { retry_after: 1.5 }),
      jsonResponse(429, "nope", { "retry-after": "nope" }),
      jsonResponse(429, { retry_after: -1 }, { "retry-after": "-1" }),
      jsonResponse(200, [MESSAGE]),
    ];
    const discord = client(async () => responses.shift() ?? jsonResponse(200, [MESSAGE]), {
      sleep: async (ms) => {
        sleeps.push(ms);
      },
      rateLimitRetryCap: 3,
    });
    const page = await discord.getChannelMessages(CHANNEL);
    assert.equal(page.length, 1);
    assert.deepEqual(sleeps, [1500, 1000, 1000]);

    const serverSleeps: number[] = [];
    const serverResponses = [jsonResponse(503, {}), jsonResponse(200, BOT)];
    const recovered = client(async () => serverResponses.shift() ?? jsonResponse(200, BOT), {
      sleep: async (ms) => {
        serverSleeps.push(ms);
      },
    });
    assert.equal((await recovered.getMe()).username, "stfc-bot");
    assert.equal(serverSleeps.length, 1);
    assert.ok(serverSleeps[0]! >= 250 && serverSleeps[0]! <= 1000);

    const failed = client(async () => jsonResponse(599, {}), {
      sleep: async () => {},
    });
    await assert.rejects(
      () => failed.getMe(),
      (error: unknown) => error instanceof DiscordTransientError && error.status === 599,
    );
  });

  it("uses the default sleep and rejects malformed success bodies", async () => {
    const responses = [
      jsonResponse(429, { retry_after: 0 }, { "retry-after": "0" }),
      jsonResponse(200, BOT),
    ];
    const discord = client(async () => responses.shift() ?? jsonResponse(200, BOT));
    assert.equal((await discord.getMe()).bot, true);

    const text = client(async () => new Response("x".repeat(250), {
      status: 200,
      headers: { "content-type": "text/plain" },
    }));
    await assert.rejects(
      () => text.getMe(),
      (error: unknown) => error instanceof SchemaMismatchError && error.message.includes("…"),
    );

    const unreadable = client(async () => {
      const response = new Response("body", { status: 200, headers: { "content-type": "text/plain" } });
      response.text = async () => {
        throw new Error("unreadable");
      };
      return response;
    });
    await assert.rejects(() => unreadable.postMessage(CHANNEL, "x"), /could not read body/);

    const brokenJson = client(async () => new Response("{", {
      status: 200,
      headers: { "content-type": "application/json" },
    }));
    await assert.rejects(() => brokenJson.getChannelMessages(CHANNEL), /Failed to parse JSON/);

    const mismatch = client(async () => jsonResponse(200, { content: "missing ids" }));
    await assert.rejects(() => mismatch.postMessage(CHANNEL, "x"), SchemaMismatchError);
    await assert.rejects(() => mismatch.getChannelMessages(CHANNEL), SchemaMismatchError);
  });

  it("rejects non-bot identities and non-integer forbidden codes", async () => {
    const human = client(async () => jsonResponse(200, { ...BOT, bot: false }));
    await assert.rejects(() => human.getMe(), DiscordAuthError);

    const missingBot = client(async () => jsonResponse(200, { id: BOT.id, username: BOT.username }));
    await assert.rejects(() => missingBot.getMe(), SchemaMismatchError);

    const fractional = client(async () => jsonResponse(403, { code: 1.5 }));
    await assert.rejects(
      () => fractional.getChannelMessages(CHANNEL),
      (error: unknown) => error instanceof DiscordChannelAccessError && error.discordErrorCode === undefined,
    );

    const coded = client(async () => jsonResponse(403, { code: 0 }));
    await assert.rejects(
      () => coded.getChannelMessages(CHANNEL),
      (error: unknown) => error instanceof DiscordChannelAccessError && error.discordErrorCode === 0,
    );

    const empty = client(async () => new Response("null", {
      status: 403,
      headers: { "content-type": "application/json" },
    }));
    await assert.rejects(
      () => empty.getChannelMessages(CHANNEL),
      (error: unknown) => error instanceof DiscordChannelAccessError && error.discordErrorCode === undefined,
    );
  });
});
