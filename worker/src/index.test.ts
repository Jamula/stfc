import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import * as ed from "@noble/ed25519";
import { createHash } from "node:crypto";
import worker, { type Env } from "./index.js";
import { DISPATCH_UNCONFIRMED_PREFIX } from "../../shared/discord-interaction";

const handler = await import("../../scripts/discord-handler.ts");

// ── test-key setup ─────────────────────────────────────────────────────────

function toHex(bytes: Uint8Array): string {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

let privateKey: Uint8Array;
let testEnv: Env;
let gameStateEnv: Env;

beforeAll(async () => {
  privateKey = ed.utils.randomSecretKey();
  const publicKey = await ed.getPublicKeyAsync(privateKey);
  testEnv = {
    DISCORD_PUBLIC_KEY: toHex(publicKey),
    GH_DISPATCH_TOKEN: "test-gh-token",
    GH_REPO: "Jamula/stfc",
  };
  gameStateEnv = {
    ...testEnv,
    ALLOWED_GUILD_IDS: "guild-789",
  };
});

// ── helpers ────────────────────────────────────────────────────────────────

function makeMockCtx() {
  return {
    waitUntil: vi.fn(),
    passThroughOnException: vi.fn(),
  };
}

function rejectWhenAborted(init: RequestInit): Promise<Response> {
  return new Promise((_resolve, reject) => {
    const signal = init.signal;
    if (!signal) {
      reject(new Error("missing abort signal"));
      return;
    }
    signal.addEventListener(
      "abort",
      () => reject(new DOMException("request aborted", "AbortError")),
      { once: true },
    );
  });
}

async function buildRequest(
  body: unknown,
  opts: {
    skewSeconds?: number;
    corruptSig?: boolean;
    signatureOverride?: string;
    missingSignature?: boolean;
    missingTimestamp?: boolean;
    method?: string;
  } = {}
): Promise<Request> {
  const timestamp = String(
    Math.floor(Date.now() / 1000) + (opts.skewSeconds ?? 0)
  );
  const bodyStr = JSON.stringify(body);
  const message = new TextEncoder().encode(timestamp + bodyStr);
  const sigBytes = await ed.signAsync(message, privateKey);

  let sigHex = toHex(sigBytes);
  if (opts.corruptSig) {
    // Flip the first nibble to produce an invalid but parseable hex signature
    const first = parseInt(sigHex[0], 16);
    sigHex = ((first + 1) % 16).toString(16) + sigHex.slice(1);
  }
  if (opts.signatureOverride !== undefined) {
    sigHex = opts.signatureOverride;
  }

  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (!opts.missingSignature) headers["X-Signature-Ed25519"] = sigHex;
  if (!opts.missingTimestamp) headers["X-Signature-Timestamp"] = timestamp;

  return new Request("http://localhost/", {
    method: opts.method ?? "POST",
    headers,
    body: bodyStr,
  });
}

// ── tests ──────────────────────────────────────────────────────────────────

describe("stfc-discord-bridge worker", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("rejects non-POST requests with 405", async () => {
    const req = new Request("http://localhost/", { method: "GET" });
    const ctx = makeMockCtx();
    const res = await worker.fetch(req, testEnv, ctx as unknown as ExecutionContext);
    expect(res.status).toBe(405);
  });

  it("rejects missing X-Signature-Ed25519 header with 401", async () => {
    const req = await buildRequest({ type: 1 }, { missingSignature: true });
    const ctx = makeMockCtx();
    const res = await worker.fetch(req, testEnv, ctx as unknown as ExecutionContext);
    expect(res.status).toBe(401);
    expect(await res.text()).toBe("Missing signature headers");
  });

  it("rejects missing X-Signature-Timestamp header with 401", async () => {
    const req = await buildRequest({ type: 1 }, { missingTimestamp: true });
    const ctx = makeMockCtx();
    const res = await worker.fetch(req, testEnv, ctx as unknown as ExecutionContext);
    expect(res.status).toBe(401);
    expect(await res.text()).toBe("Missing signature headers");
  });

  it("rejects stale timestamp (>5 min skew) with 401", async () => {
    const req = await buildRequest({ type: 1 }, { skewSeconds: -301 });
    const ctx = makeMockCtx();
    const res = await worker.fetch(req, testEnv, ctx as unknown as ExecutionContext);
    expect(res.status).toBe(401);
    expect(await res.text()).toBe("Timestamp too skewed");
  });

  it("rejects future timestamp beyond 5 min skew with 401", async () => {
    const now = 1_700_000_000_000;
    const nowSpy = vi.spyOn(Date, "now").mockReturnValue(now);
    try {
      const req = await buildRequest({ type: 1 }, { skewSeconds: 301 });
      const ctx = makeMockCtx();
      const res = await worker.fetch(req, testEnv, ctx as unknown as ExecutionContext);
      expect(res.status).toBe(401);
      expect(await res.text()).toBe("Timestamp too skewed");
    } finally {
      nowSpy.mockRestore();
    }
  });

  it("rejects corrupted Ed25519 signature with 401", async () => {
    const req = await buildRequest({ type: 1 }, { corruptSig: true });
    const ctx = makeMockCtx();
    const res = await worker.fetch(req, testEnv, ctx as unknown as ExecutionContext);
    expect(res.status).toBe(401);
    expect(await res.text()).toBe("Invalid signature");
  });

  it("rejects odd-length signature hex with 401", async () => {
    const req = await buildRequest({ type: 1 }, { signatureOverride: "abc" });
    const ctx = makeMockCtx();
    const res = await worker.fetch(req, testEnv, ctx as unknown as ExecutionContext);
    expect(res.status).toBe(401);
    expect(await res.text()).toBe("Invalid signature");
  });

  it("rejects non-hex signature values with 401", async () => {
    const req = await buildRequest(
      { type: 1 },
      { signatureOverride: "hello world there!!!!!".padEnd(128, "!") }
    );
    const ctx = makeMockCtx();
    const res = await worker.fetch(req, testEnv, ctx as unknown as ExecutionContext);
    expect(res.status).toBe(401);
    expect(await res.text()).toBe("Invalid signature");
  });

  it("rejects short signature values with 401", async () => {
    const req = await buildRequest({ type: 1 }, { signatureOverride: "deadbeef" });
    const ctx = makeMockCtx();
    const res = await worker.fetch(req, testEnv, ctx as unknown as ExecutionContext);
    expect(res.status).toBe(401);
    expect(await res.text()).toBe("Invalid signature");
  });

  it("rejects long signature values with 401", async () => {
    const req = await buildRequest(
      { type: 1 },
      { signatureOverride: "ab".repeat(100) }
    );
    const ctx = makeMockCtx();
    const res = await worker.fetch(req, testEnv, ctx as unknown as ExecutionContext);
    expect(res.status).toBe(401);
    expect(await res.text()).toBe("Invalid signature");
  });

  it("returns 500 when DISCORD_PUBLIC_KEY is malformed", async () => {
    const malformedEnv: Env = {
      ...testEnv,
      DISCORD_PUBLIC_KEY: "abcd",
    };
    const req = await buildRequest({ type: 1 });
    const ctx = makeMockCtx();
    const res = await worker.fetch(req, malformedEnv, ctx as unknown as ExecutionContext);
    expect(res.status).toBe(500);
    expect(await res.text()).toBe("Server misconfiguration");
  });

  it("PING (type 1) returns PONG {type:1}", async () => {
    const req = await buildRequest({ type: 1 });
    const ctx = makeMockCtx();
    const res = await worker.fetch(req, testEnv, ctx as unknown as ExecutionContext);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ type: 1 });
    // PING must NOT trigger a GH dispatch
    expect(ctx.waitUntil).not.toHaveBeenCalled();
  });

  it("APPLICATION_COMMAND (type 2) returns deferred {type:5} and dispatches correct GH payload", async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(null, { status: 204 }));
    vi.stubGlobal("fetch", fetchMock);

    const interaction = {
      type: 2,
      token: "interaction-token-abc",
      application_id: "app-id-123",
      channel_id: "ch-456",
      guild_id: "guild-789",
      member: { user: { id: "user-001" } },
      data: { name: "crew", options: [{ name: "name", value: "Spock" }] },
    };
    const req = await buildRequest(interaction);
    const ctx = makeMockCtx();

    const res = await worker.fetch(req, testEnv, ctx as unknown as ExecutionContext);
    // Must respond within the 3-second window before awaiting dispatch
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ type: 5 });

    // waitUntil must be called with the dispatch promise
    expect(ctx.waitUntil).toHaveBeenCalledOnce();

    // Settle the dispatch promise so the fetch mock fires
    await (ctx.waitUntil as ReturnType<typeof vi.fn>).mock.calls[0][0];

    expect(fetchMock).toHaveBeenCalledOnce();
    const [url, init] = (fetchMock as ReturnType<typeof vi.fn>).mock.calls[0] as [string, RequestInit];
    expect(url).toBe("https://api.github.com/repos/Jamula/stfc/dispatches");
    expect(init.method).toBe("POST");
    expect(init.signal).toBeInstanceOf(AbortSignal);
    expect((init.headers as Record<string, string>)["Authorization"]).toBe("Bearer test-gh-token");
    expect((init.headers as Record<string, string>)["User-Agent"]).toBe("stfc-discord-bridge");

    const payload = JSON.parse(init.body as string);
    expect(payload.event_type).toBe("discord-command");
    expect(payload.client_payload).toMatchObject({
      command: "crew",
      options: [{ name: "name", value: "Spock" }],
      channel_id: "ch-456",
      guild_id: "guild-789",
      member: "user-001",
      interaction_token: "interaction-token-abc",
      application_id: "app-id-123",
    });
  });

  it("rejects trigger-redeem outside the trusted guild allowlist", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);

    const req = await buildRequest({
      type: 2,
      token: "interaction-token-abc",
      application_id: "app-id-123",
      guild_id: "attacker-guild",
      data: { name: "trigger-redeem", options: [] },
    });
    const ctx = makeMockCtx();
    const res = await worker.fetch(req, gameStateEnv, ctx as unknown as ExecutionContext);

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      type: 4,
      data: { content: "This command isn't enabled in this server.", flags: 64 },
    });
    expect(ctx.waitUntil).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("posts a separate follow-up when a GH 5xx dispatch is ambiguous", async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response(null, { status: 503 }))
      .mockResolvedValueOnce(new Response(null, { status: 204 }));
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.stubGlobal("fetch", fetchMock);

    const req = await buildRequest({
      type: 2,
      token: "interaction-token-xyz",
      application_id: "app-id-123",
      data: { name: "crew", options: [] },
    });
    const ctx = makeMockCtx();
    const res = await worker.fetch(req, testEnv, ctx as unknown as ExecutionContext);

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ type: 5 });
    expect(ctx.waitUntil).toHaveBeenCalledOnce();

    await (ctx.waitUntil as ReturnType<typeof vi.fn>).mock.calls[0][0];
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const [followupUrl, followupInit] = fetchMock.mock.calls[1] as [string, RequestInit];
    expect(followupUrl).toBe(
      "https://discord.com/api/v10/webhooks/app-id-123/interaction-token-xyz",
    );
    expect(followupInit.method).toBe("POST");
    expect(JSON.parse(followupInit.body as string)).toMatchObject({
      content: expect.stringContaining("GitHub dispatch could not be confirmed"),
      allowed_mentions: { parse: [] },
    });
    expect(warnSpy).toHaveBeenCalledWith("gh dispatch failed: 503");
    warnSpy.mockRestore();
  });

  it("posts a separate follow-up when GH dispatch throws", async () => {
    const fetchMock = vi.fn()
      .mockRejectedValueOnce(new TypeError("network unavailable"))
      .mockResolvedValueOnce(new Response(null, { status: 204 }));
    vi.stubGlobal("fetch", fetchMock);

    const req = await buildRequest({
      type: 2,
      token: "interaction-token-network",
      application_id: "app-id-123",
      data: { name: "crew", options: [] },
    });
    const ctx = makeMockCtx();
    const response = await worker.fetch(req, testEnv, ctx as unknown as ExecutionContext);

    expect(response.status).toBe(200);
    await (ctx.waitUntil as ReturnType<typeof vi.fn>).mock.calls[0][0];
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock.mock.calls[1]?.[0]).toBe(
      "https://discord.com/api/v10/webhooks/app-id-123/interaction-token-network",
    );
    expect((fetchMock.mock.calls[1]?.[1] as RequestInit).method).toBe("POST");
  });

  it("updates the original interaction after a confirmed GH 4xx rejection", async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response(null, { status: 422 }))
      .mockResolvedValueOnce(new Response(null, { status: 204 }));
    vi.stubGlobal("fetch", fetchMock);

    const req = await buildRequest({
      type: 2,
      token: "interaction-token-rejected",
      application_id: "app-id-123",
      data: { name: "crew", options: [] },
    });
    const ctx = makeMockCtx();
    const response = await worker.fetch(req, testEnv, ctx as unknown as ExecutionContext);

    expect(response.status).toBe(200);
    await (ctx.waitUntil as ReturnType<typeof vi.fn>).mock.calls[0][0];
    expect(fetchMock.mock.calls[1]?.[0]).toBe(
      "https://discord.com/api/v10/webhooks/app-id-123/interaction-token-rejected/messages/@original",
    );
    expect((fetchMock.mock.calls[1]?.[1] as RequestInit).method).toBe("PATCH");
    expect(JSON.parse(
      (fetchMock.mock.calls[1]?.[1] as RequestInit).body as string,
    ).content).toContain("GitHub dispatch was rejected (HTTP 422)");
  });

  it("retries an original-interaction update that races acknowledgement", async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response(null, { status: 422 }))
      .mockResolvedValueOnce(new Response(null, { status: 404 }))
      .mockResolvedValueOnce(new Response(null, { status: 204 }));
    vi.stubGlobal("fetch", fetchMock);

    const req = await buildRequest({
      type: 2,
      token: "interaction-token-ack-race",
      application_id: "app-id-123",
      data: { name: "crew", options: [] },
    });
    const ctx = makeMockCtx();
    await worker.fetch(req, testEnv, ctx as unknown as ExecutionContext);
    await (ctx.waitUntil as ReturnType<typeof vi.fn>).mock.calls[0][0];

    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(fetchMock.mock.calls[1]?.[0]).toBe(fetchMock.mock.calls[2]?.[0]);
    expect((fetchMock.mock.calls[2]?.[1] as RequestInit).method).toBe("PATCH");
  });

  it.each(["generic", "game-state"] as const)(
    "aborts a stalled %s GitHub dispatch and reports the ambiguity",
    async (route) => {
      vi.useFakeTimers();
      const dispatchSignals: AbortSignal[] = [];
      const fetchMock = vi.fn((url: string, init: RequestInit) => {
        if (new URL(url).hostname === "api.github.com") {
          dispatchSignals.push(init.signal as AbortSignal);
          return rejectWhenAborted(init);
        }
        return Promise.resolve(new Response(null, { status: 204 }));
      });
      vi.stubGlobal("fetch", fetchMock);

      const body = route === "game-state"
        ? makeGameStateBody()
        : {
            type: 2,
            token: "timeout-token",
            application_id: "app-id-123",
            data: { name: "crew", options: [] },
          };
      const env = route === "game-state" ? gameStateEnv : testEnv;
      const req = await buildRequest(body);
      const ctx = makeMockCtx();
      const response = await worker.fetch(req, env, ctx as unknown as ExecutionContext);
      const pending = (ctx.waitUntil as ReturnType<typeof vi.fn>).mock.calls[0]?.[0] as Promise<void>;

      expect(await response.json()).toEqual({ type: 5 });
      expect(dispatchSignals).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(7_999);
      expect(dispatchSignals[0]?.aborted).toBe(false);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1);
      await expect(pending).resolves.toBeUndefined();

      expect(dispatchSignals[0]?.aborted).toBe(true);
      expect(fetchMock).toHaveBeenCalledTimes(2);
      const reportInit = fetchMock.mock.calls[1]?.[1] as RequestInit;
      expect(reportInit.method).toBe("POST");
      expect(fetchMock.mock.calls[1]?.[0]).toBe(
        `https://discord.com/api/v10/webhooks/app-id-123/${
          route === "game-state" ? "gs-token" : "timeout-token"
        }`,
      );
      expect(JSON.parse(reportInit.body as string).content).toContain(
        DISPATCH_UNCONFIRMED_PREFIX,
      );
      expect(JSON.parse(reportInit.body as string).content).toContain(
        "The handler may have started",
      );
    },
  );

  it.each([
    ["PATCH", 422],
    ["POST", 503],
  ] as const)(
    "bounds a stalled Discord %s report",
    async (method, dispatchStatus) => {
      vi.useFakeTimers();
      const reportSignals: AbortSignal[] = [];
      const fetchMock = vi.fn((url: string, init: RequestInit) => {
        if (new URL(url).hostname === "api.github.com") {
          return Promise.resolve(new Response(null, { status: dispatchStatus }));
        }
        reportSignals.push(init.signal as AbortSignal);
        return rejectWhenAborted(init);
      });
      const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
      vi.stubGlobal("fetch", fetchMock);

      const req = await buildRequest({
        type: 2,
        token: `report-timeout-${method}`,
        application_id: "app-id-123",
        data: { name: "crew", options: [] },
      });
      const ctx = makeMockCtx();
      await worker.fetch(req, testEnv, ctx as unknown as ExecutionContext);
      const pending = (ctx.waitUntil as ReturnType<typeof vi.fn>).mock.calls[0]?.[0] as Promise<void>;

      await vi.advanceTimersByTimeAsync(0);
      expect(reportSignals).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(1_999);
      expect(reportSignals[0]?.aborted).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      await expect(pending).resolves.toBeUndefined();

      expect(fetchMock.mock.calls[1]?.[0]).toBe(
        `https://discord.com/api/v10/webhooks/app-id-123/report-timeout-${method}${
          method === "PATCH" ? "/messages/@original" : ""
        }`,
      );
      expect((fetchMock.mock.calls[1]?.[1] as RequestInit).method).toBe(method);
      expect(reportSignals[0]?.aborted).toBe(true);
      expect(fetchMock).toHaveBeenCalledTimes(2);
      warnSpy.mockRestore();
    },
  );

  it("retries an ambiguous follow-up after an acknowledgement 404", async () => {
    vi.useFakeTimers();
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response(null, { status: 503 }))
      .mockResolvedValueOnce(new Response(null, { status: 404 }))
      .mockResolvedValueOnce(new Response(null, { status: 204 }));
    vi.stubGlobal("fetch", fetchMock);

    const req = await buildRequest({
      type: 2,
      token: "follow-up-ack-race",
      application_id: "app-id-123",
      data: { name: "crew", options: [] },
    });
    const ctx = makeMockCtx();
    await worker.fetch(req, testEnv, ctx as unknown as ExecutionContext);
    const pending = (ctx.waitUntil as ReturnType<typeof vi.fn>).mock.calls[0]?.[0] as Promise<void>;
    await vi.runAllTimersAsync();
    await expect(pending).resolves.toBeUndefined();

    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(fetchMock.mock.calls[1]?.[0]).toBe(fetchMock.mock.calls[2]?.[0]);
    expect((fetchMock.mock.calls[2]?.[1] as RequestInit).method).toBe("POST");
    expect((fetchMock.mock.calls[2]?.[1] as RequestInit).body).toBe(
      (fetchMock.mock.calls[1]?.[1] as RequestInit).body,
    );
  });

  it.each([
    ["PATCH", 422],
    ["POST", 503],
  ] as const)(
    "stops a repeated-404 Discord %s after three reports",
    async (method, dispatchStatus) => {
      vi.useFakeTimers();
      const fetchMock = vi.fn()
        .mockResolvedValueOnce(new Response(null, { status: dispatchStatus }))
        .mockResolvedValue(new Response(null, { status: 404 }));
      const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
      vi.stubGlobal("fetch", fetchMock);

      const req = await buildRequest({
        type: 2,
        token: `repeated-404-${method}`,
        application_id: "app-id-123",
        data: { name: "crew", options: [] },
      });
      const ctx = makeMockCtx();
      await worker.fetch(req, testEnv, ctx as unknown as ExecutionContext);
      const pending = (ctx.waitUntil as ReturnType<typeof vi.fn>).mock.calls[0]?.[0] as Promise<void>;

      await vi.runAllTimersAsync();
      await expect(pending).resolves.toBeUndefined();

      expect(fetchMock).toHaveBeenCalledTimes(4);
      const reportCalls = fetchMock.mock.calls.slice(1);
      expect(reportCalls).toHaveLength(3);
      expect(reportCalls.every((call) =>
        (call[1] as RequestInit).method === method,
      )).toBe(true);
      expect(new Set(reportCalls.map((call) => call[0])).size).toBe(1);
      expect(new Set(reportCalls.map((call) =>
        (call[1] as RequestInit).body,
      )).size).toBe(1);
      warnSpy.mockRestore();
    },
  );

  it.each([
    ["PATCH", 422],
    ["POST", 503],
  ] as const)(
    "settles after a non-404 Discord %s failure",
    async (method, dispatchStatus) => {
      const fetchMock = vi.fn()
        .mockResolvedValueOnce(new Response(null, { status: dispatchStatus }))
        .mockResolvedValueOnce(new Response(null, { status: 500 }));
      const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
      vi.stubGlobal("fetch", fetchMock);

      const req = await buildRequest({
        type: 2,
        token: `report-500-${method}`,
        application_id: "app-id-123",
        data: { name: "crew", options: [] },
      });
      const ctx = makeMockCtx();
      await worker.fetch(req, testEnv, ctx as unknown as ExecutionContext);
      await expect(
        (ctx.waitUntil as ReturnType<typeof vi.fn>).mock.calls[0][0],
      ).resolves.toBeUndefined();

      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect((fetchMock.mock.calls[1]?.[1] as RequestInit).method).toBe(method);
      warnSpy.mockRestore();
    },
  );

  it("unknown interaction type returns 400", async () => {
    const req = await buildRequest({ type: 99 });
    const ctx = makeMockCtx();
    const res = await worker.fetch(req, testEnv, ctx as unknown as ExecutionContext);
    expect(res.status).toBe(400);
    expect(await res.text()).toBe("Unsupported interaction type");
  });
});

// ── game-state command tests ───────────────────────────────────────────────

/** Builds a well-formed /game-state interaction body. All fields are override-able. */
function makeGameStateBody(opts: {
  guildId?: string;
  attachmentUrl?: string;
  note?: string;
  missingFile?: boolean;
} = {}): object {
  const attachmentId = "123456789012345678";
  const options: object[] = [];

  if (!opts.missingFile) {
    options.push({ name: "file", value: attachmentId });
  }
  if (opts.note !== undefined) {
    options.push({ name: "note", value: opts.note });
  }

  const resolved: object = opts.missingFile
    ? {}
    : {
        attachments: {
          [attachmentId]: {
            url: opts.attachmentUrl ?? "https://cdn.discordapp.com/attachments/ch-456/123456789012345678/game.png",
            proxy_url: "https://media.discordapp.net/attachments/ch-456/123456789012345678/game.png",
            filename: "game.png",
            content_type: "image/png",
            size: 12345,
          },
        },
      };

  return {
    type: 2,
    token: "gs-token",
    application_id: "app-id-123",
    channel_id: "ch-456",
    guild_id: opts.guildId ?? "guild-789",
    member: { user: { id: "user-001", username: "cyrus" } },
    data: { name: "game-state", options, resolved },
  };
}

describe("/game-state command", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("local end-to-end contract carries dispatch through R2 metadata and Discord follow-up", async () => {
    const originalBytes = Buffer.alloc(12345, 0x5a);
    const r2Objects = new Map<string, Buffer>();
    const gitCalls: Array<{ args: string[]; stdin?: string }> = [];
    const files = new Map<string, Buffer | string>();
    const discordCalls: Array<{ url: string; method: string | undefined; body: string }> = [];
    let discordPatch = "";
    let dispatchedPayload: Record<string, unknown> | undefined;

    const workerFetch = vi.fn().mockImplementation(async (_url: string, init: RequestInit) => {
      dispatchedPayload = JSON.parse(init.body as string);
      return new Response(null, { status: 204 });
    });
    vi.stubGlobal("fetch", workerFetch);

    const body = makeGameStateBody({ note: "Fleet battle" });
    const req = await buildRequest(body);
    const ctx = makeMockCtx();

    const workerResponse = await worker.fetch(req, gameStateEnv, ctx as unknown as ExecutionContext);
    expect(workerResponse.status).toBe(200);
    await (ctx.waitUntil as ReturnType<typeof vi.fn>).mock.calls[0][0];

    expect(dispatchedPayload).toMatchObject({
      event_type: "discord-command",
      client_payload: {
        command: "game-state",
        guild_id: "guild-789",
        member: "user-001",
        uploader_handle: "cyrus",
        attachment: {
          filename: "game.png",
          content_type: "image/png",
          size: 12345,
        },
        note: "Fleet battle",
      },
    });

    const readFile = async (filePath: string): Promise<string> => {
      if (!files.has(filePath)) {
        throw Object.assign(new Error("missing"), { code: "ENOENT" });
      }
      const value = files.get(filePath)!;
      if (typeof value === "string") return value;
      if (Buffer.isBuffer(value)) return value.toString("utf8");
      throw new Error(`expected text file: ${filePath}`);
    };
    const writeFile = async (filePath: string, data: string | Buffer) => {
      files.set(filePath, Buffer.isBuffer(data) ? data : String(data));
    };
    const mkdir = async () => undefined;
    const rename = async (from: string, to: string) => {
      const value = files.get(from);
      if (value !== undefined) {
        files.set(to, value);
        files.delete(from);
      }
    };
    const rm = async (filePath: string) => {
      files.delete(filePath);
    };

    const handlerEnv = {
      DISCORD_BOT_TOKEN: "test-token",
      DISCORD_CLIENT_PAYLOAD: JSON.stringify(
        (dispatchedPayload as { client_payload: Record<string, unknown> }).client_payload,
      ),
      GITHUB_REPOSITORY: "Jamula/stfc",
      GITHUB_REF_NAME: "main",
      STFC_STATE_BRANCH: "automation-state",
      GITHUB_SERVER_URL: "https://github.com",
      ALLOWED_GUILD_IDS: "guild-789",
      CLOUDFLARE_ACCOUNT_ID: "account123",
      CLOUDFLARE_R2_ACCESS_KEY_ID: "r2-access-key",
      CLOUDFLARE_R2_SECRET_ACCESS_KEY: "r2-secret-key",
      STFC_GAME_STATE_R2_BUCKET: "stfc-game-state",
    };

    const code = await handler.runCli({
      env: handlerEnv,
      nowFn: () => new Date("2026-06-02T06:48:00Z"),
      readFileImpl: readFile,
      writeFileImpl: writeFile,
      mkdirImpl: mkdir,
      renameImpl: rename,
      rmImpl: rm,
      runGit: async (args, opts) => {
        gitCalls.push({ args, stdin: opts?.stdin });
        if (args[0] === "rev-parse") return "abc123\n";
        return "";
      },
      runArtifactHygieneImpl: async () => {},
      fetchImpl: async (url: string, init: { method?: string; body?: Buffer } = {}) => {
        const parsed = new URL(url);
        if (parsed.hostname === "cdn.discordapp.com" || parsed.hostname === "media.discordapp.net") {
          return {
            ok: true,
            status: 200,
            url,
            headers: new Headers({
              "content-length": String(originalBytes.byteLength),
              "content-type": "image/png",
            }),
            arrayBuffer: async () => originalBytes,
            text: async () => "",
          };
        }
        if (parsed.hostname === "account123.r2.cloudflarestorage.com") {
          if (init.method === "GET") {
            const stored = r2Objects.get(parsed.pathname.slice(1));
            if (!stored) {
              return { ok: false, status: 404, text: async () => "Not Found" };
            }
            return {
              ok: true,
              status: 200,
              headers: new Headers({
                "content-length": String(stored.byteLength),
                "content-type": "image/png",
                "x-amz-meta-sha256": createHash("sha256").update(stored).digest("hex"),
              }),
              arrayBuffer: async () => stored,
              text: async () => "",
            };
          }
          if (init.method === "PUT") {
            r2Objects.set(parsed.pathname.slice(1), init.body as Buffer);
          }
          return { ok: true, status: 200, text: async () => "" };
        }
        if (parsed.hostname === "discord.com") {
          discordPatch = typeof init.body === "string" ? init.body : "";
          discordCalls.push({ url, method: init.method, body: discordPatch });
          return { ok: true, status: 200, text: async () => "{}" };
        }
        throw new Error(`unexpected URL: ${url}`);
      },
      stdout: { write: () => {} },
      stderr: { write: () => {} },
    });

    expect(code).toBe(0);
    const clientPayload = (
      dispatchedPayload as { client_payload: Record<string, string> }
    ).client_payload;
    expect(discordCalls.map(({ method }) => method)).toEqual(["POST"]);
    expect(discordCalls.map(({ url }) => url)).toEqual([
      `https://discord.com/api/v10/webhooks/${clientPayload.application_id}/${clientPayload.interaction_token}`,
    ]);
    expect(r2Objects.size).toBe(1);

    const [r2Location, retrievedBytes] = [...r2Objects.entries()][0];
    expect(r2Location).toBe("stfc-game-state/2026-06-02/064800000-game.png");
    expect(Buffer.compare(retrievedBytes, originalBytes)).toBe(0);

    const sha256 = createHash("sha256").update(originalBytes).digest("hex");
    const manifest = JSON.parse(await readFile(
      "data/discord/game-state/2026-06-02/manifest.json",
    ));
    const lineage = JSON.parse(await readFile(
      "data/discord/game-state/2026-06-02/064800000-game.png.lineage.json",
    ));
    expect(manifest.files[0]).toMatchObject({
      r2_bucket: "stfc-game-state",
      r2_key: "2026-06-02/064800000-game.png",
      sha256,
      size_bytes: originalBytes.byteLength,
    });
    expect(lineage).toMatchObject({
      uploader_handle: "cyrus",
      r2_bucket: "stfc-game-state",
      r2_key: "2026-06-02/064800000-game.png",
      sha256,
    });
    expect(files.has("data/discord/game-state/2026-06-02/064800000-game.png")).toBe(false);
    expect(gitCalls.filter(call => call.args[0] === "add").map(call => call.args[2]).sort()).toEqual(
      [
        "data/discord/game-state/2026-06-02/064800000-game.png.lineage.json",
        "data/discord/game-state/2026-06-02/_index.json",
        "data/discord/game-state/2026-06-02/manifest.json",
      ].sort(),
    );
    expect(gitCalls.some(call => call.args[0] === "push")).toBe(true);
    expect(discordPatch).toContain(
      "https://github.com/Jamula/stfc/blob/abc123/data/discord/game-state/2026-06-02/manifest.json",
    );
    expect(discordPatch).toContain("R2 key: 2026-06-02/064800000-game.png");
  }, 20_000);

  it("allowed guild + valid CDN attachment → type:5 + dispatch with full payload shape", async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(null, { status: 204 }));
    vi.stubGlobal("fetch", fetchMock);

    const body = makeGameStateBody({ note: "Fleet battle" });
    const req = await buildRequest(body);
    const ctx = makeMockCtx();

    const res = await worker.fetch(req, gameStateEnv, ctx as unknown as ExecutionContext);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ type: 5 });
    expect(ctx.waitUntil).toHaveBeenCalledOnce();

    await (ctx.waitUntil as ReturnType<typeof vi.fn>).mock.calls[0][0];
    expect(fetchMock).toHaveBeenCalledOnce();

    const [url, init] = (fetchMock as ReturnType<typeof vi.fn>).mock.calls[0] as [string, RequestInit];
    expect(url).toBe("https://api.github.com/repos/Jamula/stfc/dispatches");

    const payload = JSON.parse(init.body as string);
    expect(payload.event_type).toBe("discord-command");
    expect(Object.keys(payload.client_payload)).toHaveLength(10);
    expect(payload.client_payload).toMatchObject({
      command: "game-state",
      channel_id: "ch-456",
      guild_id: "guild-789",
      member: "user-001",
      uploader_handle: "cyrus",
      interaction_token: "gs-token",
      application_id: "app-id-123",
      attachment: {
        url: "https://cdn.discordapp.com/attachments/ch-456/123456789012345678/game.png",
        filename: "game.png",
        content_type: "image/png",
        size: 12345,
      },
      note: "Fleet battle",
    });
  });

  it("posts a separate follow-up when /game-state dispatch is ambiguous", async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response(null, { status: 503 }))
      .mockResolvedValueOnce(new Response(null, { status: 204 }));
    vi.stubGlobal("fetch", fetchMock);

    const req = await buildRequest(makeGameStateBody());
    const ctx = makeMockCtx();
    const response = await worker.fetch(req, gameStateEnv, ctx as unknown as ExecutionContext);

    expect(await response.json()).toEqual({ type: 5 });
    await (ctx.waitUntil as ReturnType<typeof vi.fn>).mock.calls[0][0];

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock.mock.calls[1]?.[0]).toBe(
      "https://discord.com/api/v10/webhooks/app-id-123/gs-token",
    );
    expect((fetchMock.mock.calls[1]?.[1] as RequestInit).method).toBe("POST");
    expect(JSON.parse((fetchMock.mock.calls[1]?.[1] as RequestInit).body as string)).toMatchObject({
      content: expect.stringContaining("GitHub dispatch could not be confirmed"),
      allowed_mentions: { parse: [] },
    });
  });

  it("non-allowed guild → ephemeral error (type:4, flags:64), no dispatch fired", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);

    const body = makeGameStateBody({ guildId: "attacker-guild-999" });
    const req = await buildRequest(body);
    const ctx = makeMockCtx();

    const res = await worker.fetch(req, gameStateEnv, ctx as unknown as ExecutionContext);
    expect(res.status).toBe(200);
    const json = await res.json() as { type: number; data: { flags: number } };
    expect(json.type).toBe(4);
    expect(json.data.flags).toBe(64); // EPHEMERAL
    expect(ctx.waitUntil).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("no ALLOWED_GUILD_IDS env → ephemeral error (fail-closed), no dispatch fired", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);

    const envNoAllowlist: Env = { ...testEnv }; // ALLOWED_GUILD_IDS omitted
    const body = makeGameStateBody();
    const req = await buildRequest(body);
    const ctx = makeMockCtx();

    const res = await worker.fetch(req, envNoAllowlist, ctx as unknown as ExecutionContext);
    expect(res.status).toBe(200);
    const json = await res.json() as { type: number; data: { flags: number } };
    expect(json.type).toBe(4);
    expect(json.data.flags).toBe(64);
    expect(ctx.waitUntil).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("missing file option → ephemeral error, no dispatch fired", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);

    const body = makeGameStateBody({ missingFile: true });
    const req = await buildRequest(body);
    const ctx = makeMockCtx();

    const res = await worker.fetch(req, gameStateEnv, ctx as unknown as ExecutionContext);
    expect(res.status).toBe(200);
    const json = await res.json() as { type: number; data: { flags: number } };
    expect(json.type).toBe(4);
    expect(json.data.flags).toBe(64);
    expect(ctx.waitUntil).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("rejects non-CDN and lookalike attachment hosts without dispatch", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);

    for (const attachmentUrl of [
      "https://evil.example.com/payload.exe",
      "https://cdn.discordapp.com.evil.example/attachments/ch-456/payload.exe",
    ]) {
      const body = makeGameStateBody({ attachmentUrl });
      const req = await buildRequest(body);
      const ctx = makeMockCtx();

      const res = await worker.fetch(req, gameStateEnv, ctx as unknown as ExecutionContext);
      expect(res.status).toBe(200);
      const json = await res.json() as { type: number; data: { flags: number } };
      expect(json.type).toBe(4);
      expect(json.data.flags).toBe(64);
      expect(ctx.waitUntil).not.toHaveBeenCalled();
    }
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("note > 200 chars → note truncated to 200 in dispatch payload", async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(null, { status: 204 }));
    vi.stubGlobal("fetch", fetchMock);

    const body = makeGameStateBody({ note: "A".repeat(250) });
    const req = await buildRequest(body);
    const ctx = makeMockCtx();

    const res = await worker.fetch(req, gameStateEnv, ctx as unknown as ExecutionContext);
    expect(res.status).toBe(200);
    expect(ctx.waitUntil).toHaveBeenCalledOnce();
    await (ctx.waitUntil as ReturnType<typeof vi.fn>).mock.calls[0][0];

    const payload = JSON.parse(
      ((fetchMock as ReturnType<typeof vi.fn>).mock.calls[0] as [string, RequestInit])[1].body as string
    );
    expect(payload.client_payload.note).toBe("A".repeat(200));
  });

  it("note with \\n and NULL chars → control characters stripped in dispatch payload", async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(null, { status: 204 }));
    vi.stubGlobal("fetch", fetchMock);

    // \n (0x0A), \x00 (NUL), \t (0x09) are all stripped; printable chars survive
    const body = makeGameStateBody({ note: "line1\nline2\x00tab\there" });
    const req = await buildRequest(body);
    const ctx = makeMockCtx();

    const res = await worker.fetch(req, gameStateEnv, ctx as unknown as ExecutionContext);
    expect(res.status).toBe(200);
    expect(ctx.waitUntil).toHaveBeenCalledOnce();
    await (ctx.waitUntil as ReturnType<typeof vi.fn>).mock.calls[0][0];

    const payload = JSON.parse(
      ((fetchMock as ReturnType<typeof vi.fn>).mock.calls[0] as [string, RequestInit])[1].body as string
    );
    expect(payload.client_payload.note).toBe("line1line2tabhere");
  });

  it("media.discordapp.net CDN URL is also trusted", async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(null, { status: 204 }));
    vi.stubGlobal("fetch", fetchMock);

    const body = makeGameStateBody({
      attachmentUrl: "https://media.discordapp.net/attachments/ch-456/123456789012345678/game.png",
    });
    const req = await buildRequest(body);
    const ctx = makeMockCtx();

    const res = await worker.fetch(req, gameStateEnv, ctx as unknown as ExecutionContext);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ type: 5 });
    expect(ctx.waitUntil).toHaveBeenCalledOnce();
  });
});
