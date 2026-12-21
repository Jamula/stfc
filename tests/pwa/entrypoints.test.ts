import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createServer } from "node:http";
import { resolve } from "node:path";

const REPO = resolve(import.meta.dirname, "../..");
const KEY = "k".repeat(32);

function freePort(): Promise<number> {
  return new Promise((resolvePort, reject) => {
    const server = createServer();
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address === "string") {
        reject(new Error("no port"));
        return;
      }
      server.close(() => resolvePort(address.port));
    });
  });
}

function runNode(args: string[], env: NodeJS.ProcessEnv, timeout = 20_000) {
  return spawnSync(process.execPath, ["--import", "tsx", ...args], {
    cwd: REPO,
    encoding: "utf8",
    env: { ...process.env, ...env },
    timeout,
  });
}

async function startAndStop(args: string[], env: NodeJS.ProcessEnv, ready: (child: ReturnType<typeof spawn>) => Promise<void>) {
  const child = spawn(process.execPath, ["--import", "tsx", ...args], {
    cwd: REPO,
    env: { ...process.env, ...env },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stderr = "";
  child.stderr?.on("data", (chunk) => { stderr += String(chunk); });
  try {
    await ready(child);
  } finally {
    child.kill();
    await new Promise((resolveExit) => child.once("exit", resolveExit));
  }
  return stderr;
}

describe("PWA process entrypoints", () => {
  it("refuses to start the token API without complete configuration", () => {
    const cases = [
      [{}, /Token API configuration is incomplete/],
      [{ PWA_TOKEN_API_KEY: "short", PWA_BROWSER_KEY: KEY, PWA_BROWSER_URL: "https://browser.test" }, /incomplete/],
      [{ PWA_TOKEN_API_KEY: KEY, PWA_BROWSER_KEY: "short", PWA_BROWSER_URL: "https://browser.test" }, /incomplete/],
      [{ PWA_TOKEN_API_KEY: KEY, PWA_BROWSER_KEY: KEY }, /incomplete/],
      [{ PWA_TOKEN_API_KEY: KEY, PWA_BROWSER_KEY: KEY, PWA_BROWSER_URL: "https://browser.test", PORT: "0" }, /PORT is invalid/],
      [{ PWA_TOKEN_API_KEY: KEY, PWA_BROWSER_KEY: KEY, PWA_BROWSER_URL: "https://browser.test", PORT: "65536" }, /PORT is invalid/],
      [{ PWA_TOKEN_API_KEY: KEY, PWA_BROWSER_KEY: KEY, PWA_BROWSER_URL: "https://browser.test", PORT: "1.5" }, /PORT is invalid/],
      [{
        PWA_TOKEN_API_KEY: KEY,
        PWA_BROWSER_KEY: KEY,
        PWA_BROWSER_URL: "http://browser.test",
        STFC_TOKEN_STORAGE_ACCOUNT: "stfctokens",
        STFC_TOKEN_STORAGE_CONTAINER: "token-store",
        PORT: "8080",
      }, /HTTPS/],
    ] as const;
    for (const [env, expected] of cases) {
      const result = runNode(["pwa-token-api/src/main.ts"], env);
      assert.notEqual(result.status, 0, result.stderr);
      assert.match(`${result.stderr}\n${result.stdout}`, expected);
    }
  });

  it("listens when the token API configuration is complete", async () => {
    const port = await freePort();
    await startAndStop(["pwa-token-api/src/main.ts"], {
      PWA_TOKEN_API_KEY: KEY,
      PWA_BROWSER_KEY: KEY,
      PWA_BROWSER_URL: "https://browser.test",
      STFC_TOKEN_STORAGE_ACCOUNT: "stfctokens",
      STFC_TOKEN_STORAGE_CONTAINER: "token-store",
      PORT: String(port),
    }, async () => {
      const health = await waitForHealth(port);
      assert.equal(health.status, 200);
    });
  });

  it("refuses to start the browser relay with a short key or invalid port", () => {
    const missing = runNode(["pwa-browser/src/main.ts"], { PWA_BROWSER_KEY: "" });
    assert.match(`${missing.stderr}`, /at least 32 characters/);
    const badPort = runNode(["pwa-browser/src/main.ts"], { PWA_BROWSER_KEY: KEY, PORT: "nope" });
    assert.match(`${badPort.stderr}`, /PORT is invalid/);
  });

  it("listens when the browser relay key and port are valid", async () => {
    const port = await freePort();
    await startAndStop(["pwa-browser/src/main.ts"], {
      PWA_BROWSER_KEY: KEY,
      PORT: String(port),
    }, async () => {
      const health = await waitForHealth(port);
      assert.deepEqual(await health.json(), { status: "ok" });
    });
  });
});

describe("MCP process entrypoint", () => {
  const auth = {
    STFC_ALLOWED_USERS: "tester",
    STFC_OWNER: "tester",
    STFC_MCP_TOKENS: JSON.stringify([{
      token: "stdio-token-value",
      principal: "tester",
      scopes: ["mcp:read"],
      allowedAccounts: "*",
    }]),
    STFC_MCP_AUTH_TOKEN: "stdio-token-value",
  };

  it("does not start a server when imported as a module", async () => {
    const imported = await import("../../src/mcp/main.ts");
    assert.equal(Object.keys(imported).length, 0);
  });

  it("reports a fatal startup error without echoing the token", () => {
    const result = runNode(["src/mcp/main.ts"], {
      STFC_MCP_TOKENS: "{",
      STFC_ALLOWED_USERS: "tester",
    });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /fatal startup error: McpAuthError/);
    assert.equal(result.stderr.includes("stdio-token-value"), false);
  });

  it("serves stdio for local and GitHub data sources", () => {
    const cases: NodeJS.ProcessEnv[] = [
      {},
      { STFC_MCP_DATA_SOURCE: " github ", GITHUB_TOKEN: " ghp_test " },
      { STFC_MCP_DATA_SOURCE: "github", GITHUB_TOKEN: "   " },
      {
        STFC_MCP_REPO_ROOT: "  ",
        STFC_MCP_STATE_ROOT: REPO,
        STFC_MCP_RATE_LIMIT_PER_MIN: "0",
      },
      { STFC_MCP_RATE_LIMIT_PER_MIN: "15" },
      { STFC_MCP_RATE_LIMIT_PER_MIN: "nope" },
    ];
    for (const extra of cases) {
      const result = runNode(["src/mcp/main.ts", "--transport=stdio"], { ...auth, ...extra });
      assert.equal(result.status, 0, result.stderr);
    }
    const other = runNode(["src/mcp/main.ts", "--transport=file"], auth);
    assert.equal(other.status, 0, other.stderr);
  });

  it("serves HTTP and rejects an origin outside the allowlist", async () => {
    const port = await freePort();
    const checked = runNode(["tests/pwa/mcp-http-runner.ts"], {
      ...auth,
      STFC_MCP_HOST: " 127.0.0.1 ",
      STFC_MCP_PORT: String(port),
      STFC_MCP_ALLOWED_ORIGINS: "https://allowed.test, ,https://also.test",
      MCP_HTTP_CHECK: "origin",
    });
    assert.equal(checked.status, 0, `${checked.stderr}\n${checked.stdout}`);

    const plainPort = await freePort();
    const plain = runNode(["tests/pwa/mcp-http-runner.ts"], {
      ...auth,
      STFC_MCP_HOST: "   ",
      STFC_MCP_PORT: String(plainPort),
    });
    assert.equal(plain.status, 0, `${plain.stderr}\n${plain.stdout}`);
  });
});

async function waitForHealth(port: number): Promise<Response> {
  let last = "";
  for (let attempt = 0; attempt < 80; attempt++) {
    try {
      return await fetch(`http://127.0.0.1:${port}/healthz`);
    } catch (error) {
      last = error instanceof Error ? error.name : "Error";
      await new Promise((resolveWait) => setTimeout(resolveWait, 100));
    }
  }
  throw new Error(`health check failed: ${last}`);
}

