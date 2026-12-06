/**
 * MCP Stdio transport (newline-delimited JSON-RPC 2.0 over stdin/stdout).
 *
 * Compatible with local GitHub Copilot CLI and VS Code Copilot MCP configs.
 * Security invariants:
 *   - Authenticates upfront via `McpAuthenticator.authenticateStdio(token)`
 *     (fail-closed; refuses to serve if token or allowlist is missing/invalid).
 *   - All audit events and diagnostics go strictly to stderr; stdout carries
 *     ONLY newline-delimited JSON-RPC 2.0 responses.
 *   - Caps individual incoming line size (`maxLineBytes`) to avoid memory DoS.
 */

import { createInterface } from "node:readline";
import type { Readable, Writable } from "node:stream";
import type { McpAuthenticator } from "./auth.ts";
import { JSON_RPC_ERRORS, StfcCompanionMcpServer } from "./server.ts";

export const DEFAULT_MAX_STDIO_LINE_BYTES = 64 * 1024;

export interface StdioMcpTransportOptions {
  mcpServer: StfcCompanionMcpServer;
  authenticator: McpAuthenticator;
  authToken: string | undefined;
  input?: Readable;
  output?: Writable;
  maxLineBytes?: number;
}

export async function runStdioMcpTransport(opts: StdioMcpTransportOptions): Promise<void> {
  // Fail closed before accepting any JSON-RPC messages on stdin.
  const principal = opts.authenticator.authenticateStdio(opts.authToken);
  const input = opts.input ?? process.stdin;
  const output = opts.output ?? process.stdout;
  const maxLineBytes = opts.maxLineBytes ?? DEFAULT_MAX_STDIO_LINE_BYTES;

  const rl = createInterface({
    input,
    crlfDelay: Infinity,
  });

  for await (const rawLine of rl) {
    const trimmed = rawLine.trim();
    if (trimmed.length === 0) continue;

    if (Buffer.byteLength(trimmed, "utf8") > maxLineBytes) {
      output.write(
        `${JSON.stringify({
          jsonrpc: "2.0",
          id: null,
          error: {
            code: JSON_RPC_ERRORS.INVALID_REQUEST,
            message: `Input line exceeds ${maxLineBytes}-byte limit.`,
          },
        })}\n`,
      );
      continue;
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      output.write(
        `${JSON.stringify({
          jsonrpc: "2.0",
          id: null,
          error: {
            code: JSON_RPC_ERRORS.PARSE_ERROR,
            message: "Invalid JSON-RPC line.",
          },
        })}\n`,
      );
      continue;
    }

    if (Array.isArray(parsed)) {
      output.write(
        `${JSON.stringify({
          jsonrpc: "2.0",
          id: null,
          error: {
            code: JSON_RPC_ERRORS.INVALID_REQUEST,
            message: "Batch arrays are not supported over stdio transport.",
          },
        })}\n`,
      );
      continue;
    }

    const result = await opts.mcpServer.handleRequest(parsed, {
      principal,
      transport: "stdio",
    });

    if (result.response !== null) {
      output.write(`${JSON.stringify(result.response)}\n`);
    }
  }
}
