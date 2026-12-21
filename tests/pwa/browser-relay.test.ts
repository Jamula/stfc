import { describe, it, mock } from "node:test";
import assert from "node:assert/strict";
import { ServerResponse, type Server } from "node:http";
import { request as httpRequest } from "node:http";
import { LoginSessionError, type LoginSessionManager } from "../../pwa-browser/src/login-sessions.js";
import { createBrowserRelayServer } from "../../pwa-browser/src/server.js";

const SECRET = "s".repeat(32);

function service(overrides: Partial<LoginSessionManager> = {}): LoginSessionManager {
  return {
    start: async () => ({ id: "session-1", screenshot: "cG5n" }),
    verify: async () => ({ accountName: "main", token: "header.payload.signature" }),
    cancel: async () => {},
    ...overrides,
  } as LoginSessionManager;
}

async function withServer(login: LoginSessionManager, run: (origin: string) => Promise<void>): Promise<void> {
  const server = createBrowserRelayServer(login, SECRET);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  try {
    await run(`http://127.0.0.1:${address.port}`);
  } finally {
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
}

describe("browser relay server", () => {
  it("requires the relay key and dispatches session commands", async () => {
    const seen: unknown[] = [];
    await withServer(service({
      start: async (accountName, email, signal) => {
        seen.push({ accountName, email, aborted: signal?.aborted ?? false });
        return { id: "session-1", screenshot: "cG5n" };
      },
      verify: async (id, otp) => {
        seen.push({ id, otp });
        return { accountName: "main", token: "header.payload.signature" };
      },
      cancel: async (id) => { seen.push({ cancelled: id }); },
    }), async (origin) => {
      const health = await fetch(`${origin}/healthz`);
      assert.equal(health.status, 200);
      assert.equal(health.headers.get("cache-control"), "no-store");
      assert.deepEqual(await health.json(), { status: "ok" });

      const denied = await fetch(`${origin}/sessions/start`, {
        method: "POST",
        headers: { Authorization: `Bearer ${"z".repeat(SECRET.length)}`, "Content-Type": "application/json" },
        body: "{}",
      });
      assert.equal(denied.status, 401);

      const wrongPrefix = await fetch(`${origin}/sessions/start`, { method: "POST" });
      assert.equal(wrongPrefix.status, 401);

      const headers = { Authorization: `Bearer ${SECRET}`, "Content-Type": "application/json" };
      const method = await fetch(`${origin}/sessions/start`, { method: "GET", headers });
      assert.equal(method.status, 405);

      const started = await fetch(`${origin}/sessions/start`, {
        method: "POST",
        headers,
        body: JSON.stringify({ accountName: "main", email: "owner@example.com" }),
      });
      assert.deepEqual(await started.json(), { id: "session-1", screenshot: "cG5n" });

      const verified = await fetch(`${origin}/sessions/verify`, {
        method: "POST",
        headers,
        body: JSON.stringify({ id: "session-1", otp: "123456" }),
      });
      assert.equal(verified.status, 200);

      const cancelled = await fetch(`${origin}/sessions/cancel`, {
        method: "POST",
        headers,
        body: JSON.stringify({ id: "session-1" }),
      });
      assert.deepEqual(await cancelled.json(), { cancelled: true });

      const missing = await fetch(`${origin}/sessions/other`, {
        method: "POST",
        headers,
        body: "{}",
      });
      assert.equal(missing.status, 404);
      assert.deepEqual(seen, [
        { accountName: "main", email: "owner@example.com", aborted: false },
        { id: "session-1", otp: "123456" },
        { cancelled: "session-1" },
      ]);
    });
  });

  it("rejects oversized and non-object bodies and maps login errors", async () => {
    const errorLog = mock.method(console, "error", () => {});
    await withServer(service({
      start: async () => { throw new LoginSessionError("A login is already in progress.", 429); },
      verify: async () => { throw new Error("playwright page closed"); },
      cancel: async () => { throw "string-failure"; },
    }), async (origin) => {
      const headers = { Authorization: `Bearer ${SECRET}`, "Content-Type": "application/json" };
      const oversized = await fetch(`${origin}/sessions/start`, {
        method: "POST",
        headers,
        body: "x".repeat(8 * 1024 + 1),
      });
      assert.equal(oversized.status, 400);
      assert.match((await oversized.json() as { error: string }).error, /too large/);

      for (const body of ["{", "[]", "null"]) {
        const response = await fetch(`${origin}/sessions/start`, { method: "POST", headers, body });
        assert.equal(response.status, 400);
      }

      const busy = await fetch(`${origin}/sessions/start`, {
        method: "POST",
        headers,
        body: JSON.stringify({ accountName: "main", email: "owner@example.com" }),
      });
      assert.equal(busy.status, 429);

      const failed = await fetch(`${origin}/sessions/verify`, {
        method: "POST",
        headers,
        body: JSON.stringify({ id: "session-1", otp: "123456" }),
      });
      assert.equal(failed.status, 500);
      assert.deepEqual(await failed.json(), { error: "Browser relay failed." });

      const unknown = await fetch(`${origin}/sessions/cancel`, {
        method: "POST",
        headers,
        body: JSON.stringify({ id: "session-1" }),
      });
      assert.equal(unknown.status, 500);
    });
    const logged = errorLog.mock.calls.map((call) => call.arguments.join(" ")).join("\n");
    assert.match(logged, /Browser relay request failed Error/);
    assert.match(logged, /UnknownError/);
    assert.equal(logged.includes("playwright page closed"), false);
    errorLog.mock.restore();
  });

  it("does not answer after the caller disconnects", async () => {
    let entered!: () => void;
    const ready = new Promise<void>((resolve) => { entered = resolve; });
    const server = createBrowserRelayServer(service({
      start: (_name, _email, signal) => new Promise((_resolve, reject) => {
        entered();
        signal?.addEventListener("abort", () => reject(new Error("aborted")));
      }),
    }), SECRET);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    const origin = `http://127.0.0.1:${address.port}`;
    try {
      const controller = new AbortController();
      const pending = fetch(`${origin}/sessions/start`, {
        method: "POST",
        headers: { Authorization: `Bearer ${SECRET}`, "Content-Type": "application/json" },
        body: JSON.stringify({ accountName: "main", email: "owner@example.com" }),
        signal: controller.signal,
      });
      await ready;
      controller.abort();
      await assert.rejects(pending);
      assert.equal((await fetch(`${origin}/healthz`)).status, 200);
    } finally {
      await new Promise<void>((resolve, reject) => {
        (server as Server).close((error) => error ? reject(error) : resolve());
      });
    }
  });

  it("skips a late write when the response is already closed", async () => {
    let entered!: () => void;
    const cancelEntered = new Promise<void>((resolve) => { entered = resolve; });
    let releaseCancel!: () => void;
    const cancelReleased = new Promise<void>((resolve) => { releaseCancel = resolve; });
    let finished!: () => void;
    const handlerFinished = new Promise<void>((resolve) => { finished = resolve; });
    const writes: number[] = [];
    const originalWriteHead = ServerResponse.prototype.writeHead;
    ServerResponse.prototype.writeHead = function (this: ServerResponse, statusCode: number, ...rest: unknown[]) {
      writes.push(statusCode);
      return originalWriteHead.apply(this, [statusCode, ...rest] as Parameters<ServerResponse["writeHead"]>);
    } as ServerResponse["writeHead"];
    const server = createBrowserRelayServer(service({
      cancel: async () => {
        entered();
        await cancelReleased;
        queueMicrotask(finished);
      },
    }), SECRET);
    const socketClosed = new Promise<void>((resolve) => {
      server.on("connection", (socket) => socket.on("close", () => resolve()));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    const payload = JSON.stringify({ id: "session-1" });
    const req = httpRequest({
      hostname: "127.0.0.1",
      port: address.port,
      path: "/sessions/cancel",
      method: "POST",
      headers: {
        Authorization: `Bearer ${SECRET}`,
        "Content-Type": "application/json",
        "Content-Length": Buffer.byteLength(payload),
      },
    });
    req.on("error", () => {});
    req.end(payload);
    try {
      await cancelEntered;
      const closed = new Promise<void>((resolve) => req.on("close", () => resolve()));
      req.destroy();
      await closed;
      await socketClosed;
      assert.equal(req.destroyed, true);
      releaseCancel();
      await handlerFinished;
      await new Promise<void>((resolve) => setImmediate(resolve));
      assert.equal(writes.length, 0);
      assert.equal((await fetch(`http://127.0.0.1:${address.port}/healthz`)).status, 200);
    } finally {
      ServerResponse.prototype.writeHead = originalWriteHead;
      server.closeAllConnections();
      await Promise.race([
        new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve())),
        new Promise<void>((resolve) => setTimeout(resolve, 500)),
      ]);
    }
  });
});
