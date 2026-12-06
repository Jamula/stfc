/**
 * CLI entrypoint for the strictly read-only STFC companion MCP server.
 *
 * Usage:
 *   npm run mcp:stdio   # Local stdio transport for GitHub Copilot CLI / VS Code
 *   npm run mcp:http    # Streamable HTTP transport for ChatGPT / remote Copilot
 *
 * Environment variables:
 *   STFC_MCP_TOKENS               JSON array of bearer token definitions (required unless SWA trusted)
 *   STFC_ALLOWED_USERS            Comma-separated allowlisted GitHub logins (required)
 *   STFC_OWNER                    Owner GitHub login (optional; grants wildcard account scope if configured)
 *   STFC_MCP_AUTH_TOKEN           Bearer token used by stdio transport (required for --transport=stdio)
 *   STFC_MCP_TRUST_SWA_PRINCIPAL  "true" only when running behind Azure SWA / trusted gateway
 *   STFC_MCP_DATA_SOURCE          "local" (default) or "github"
 *   STFC_MCP_REPO_ROOT            Local repo root (default: process.cwd())
 *   STFC_MCP_STATE_ROOT           Optional automation-state checkout/worktree directory
 *   STFC_MCP_HOST                 HTTP bind host (default: 127.0.0.1)
 *   STFC_MCP_PORT                 HTTP bind port (default: 8787)
 *   STFC_MCP_ALLOWED_ORIGINS      Optional comma-separated CORS Origin allowlist
 *   STFC_MCP_RATE_LIMIT_PER_MIN   Per-principal limit per minute (default: 30)
 *   GITHUB_TOKEN                  Optional read-only GitHub token when STFC_MCP_DATA_SOURCE=github
 */

import { fileURLToPath } from "node:url";
import { McpAuthenticator, loadAuthConfigFromEnv } from "./auth.ts";
import { McpAuditLogger } from "./audit.ts";
import {
  GitHubReadOnlyDataSource,
  LocalFilesystemDataSource,
  type McpDataSource,
} from "./dataSource.ts";
import { createMcpHttpServer } from "./httpTransport.ts";
import { McpRateLimiter } from "./rateLimit.ts";
import { StfcCompanionMcpServer } from "./server.ts";
import { runStdioMcpTransport } from "./stdioTransport.ts";

function parseTransportArg(argv: string[]): "stdio" | "http" {
  const flag = argv.find((arg) => arg.startsWith("--transport="));
  const value = flag?.slice("--transport=".length).trim().toLowerCase();
  if (value === "http") return "http";
  return "stdio";
}

function createDataSourceFromEnv(env: NodeJS.ProcessEnv): McpDataSource {
  const mode = (env.STFC_MCP_DATA_SOURCE ?? "local").trim().toLowerCase();
  if (mode === "github") {
    return new GitHubReadOnlyDataSource({
      token: env.GITHUB_TOKEN?.trim() || undefined,
    });
  }
  return new LocalFilesystemDataSource({
    repoRoot: env.STFC_MCP_REPO_ROOT?.trim() || process.cwd(),
    stateRoot: env.STFC_MCP_STATE_ROOT?.trim() || undefined,
  });
}

async function main(): Promise<void> {
  const transport = parseTransportArg(process.argv.slice(2));
  const authConfig = loadAuthConfigFromEnv(process.env);
  const authenticator = new McpAuthenticator(authConfig);
  const auditLogger = new McpAuditLogger();
  const maxPerPrincipal = Number.parseInt(process.env.STFC_MCP_RATE_LIMIT_PER_MIN ?? "30", 10);
  const rateLimiter = new McpRateLimiter({
    maxPerPrincipal: Number.isFinite(maxPerPrincipal) && maxPerPrincipal > 0 ? maxPerPrincipal : 30,
  });
  const dataSource = createDataSourceFromEnv(process.env);
  const mcpServer = new StfcCompanionMcpServer({
    dataSource,
    rateLimiter,
    auditLogger,
  });

  if (transport === "stdio") {
    await runStdioMcpTransport({
      mcpServer,
      authenticator,
      authToken: process.env.STFC_MCP_AUTH_TOKEN,
    });
    return;
  }

  const host = process.env.STFC_MCP_HOST?.trim() || "127.0.0.1";
  const port = Number.parseInt(process.env.STFC_MCP_PORT ?? "8787", 10);
  const allowedOrigins = process.env.STFC_MCP_ALLOWED_ORIGINS
    ? process.env.STFC_MCP_ALLOWED_ORIGINS.split(",").map((s) => s.trim()).filter(Boolean)
    : undefined;

  const httpServer = createMcpHttpServer({
    mcpServer,
    authenticator,
    auditLogger,
    allowedOrigins,
  });

  await new Promise<void>((resolve) => {
    httpServer.listen(port, host, () => {
      process.stderr.write(
        `[stfc-companion-mcp] Read-only Streamable HTTP MCP listening on http://${host}:${port}/mcp\n`,
      );
      resolve();
    });
  });
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main().catch((err: unknown) => {
    const name = err instanceof Error ? err.name : "Error";
    process.stderr.write(`[stfc-companion-mcp] fatal startup error: ${name}\n`);
    process.exit(1);
  });
}
