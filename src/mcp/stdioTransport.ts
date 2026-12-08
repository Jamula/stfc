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

import { randomUUID } from "node:crypto";
import type { Readable, Writable } from "node:stream";
import type { McpAuthenticator } from "./auth.ts";
import {
  JSON_RPC_ERRORS,
  StfcCompanionMcpServer,
  isJsonRpcRequest,
} from "./server.ts";

export const DEFAULT_MAX_STDIO_LINE_BYTES = 64 * 1024;

export interface StdioMcpTransportOptions {
  mcpServer: StfcCompanionMcpServer;
  authenticator: McpAuthenticator;
  authToken: string | undefined;
  input?: Readable;
  output?: Writable;
  maxLineBytes?: number;
}

const NEWLINE_BYTE = 0x0a;
const CR_BYTE = 0x0d;

export async function runStdioMcpTransport(opts: StdioMcpTransportOptions): Promise<void> {
  // Fail closed before accepting any JSON-RPC messages on stdin.
  const principal = opts.authenticator.authenticateStdio(opts.authToken);
  const input = opts.input ?? process.stdin;
  const output = opts.output ?? process.stdout;
  const maxLineBytes = opts.maxLineBytes ?? DEFAULT_MAX_STDIO_LINE_BYTES;

  // Stream raw chunks and enforce `maxLineBytes` BEFORE buffering a full line
  // so a client cannot exhaust memory by omitting newlines or padding whitespace.
  let chunks: Buffer[] = [];
  let bufferedBytes = 0;
  let droppingOversizedLine = false;

  const writeResponse = (response: unknown): void => {
    output.write(`${JSON.stringify(response)}\n`);
  };

  const chargeLine = (
    action: string,
  ): {
    requestId: string;
    blocked: ReturnType<StfcCompanionMcpServer["checkRateLimit"]>;
  } => {
    const requestId = randomUUID();
    const blocked = opts.mcpServer.checkRateLimit(principal, "stdio", action, requestId);
    return { requestId, blocked };
  };

  const writeRateLimited = (
    blocked: NonNullable<ReturnType<StfcCompanionMcpServer["checkRateLimit"]>>,
    parsed?: unknown,
  ): void => {
    if (isJsonRpcRequest(parsed) && parsed.id === undefined) return;
    const response = blocked.response;
    if (!response) return;
    const id = isJsonRpcRequest(parsed) ? (parsed.id ?? null) : null;
    writeResponse({ ...response, id });
  };

  const processLine = async (rawBuf: Buffer): Promise<void> => {
    // Strip optional trailing CR from CRLF lines after raw size check.
    const lineBuf =
      rawBuf.length > 0 && rawBuf[rawBuf.length - 1] === CR_BYTE
        ? rawBuf.subarray(0, rawBuf.length - 1)
        : rawBuf;
    if (lineBuf.length === 0) return;

    const charge = chargeLine("mcp:stdio_request");

    const trimmed = lineBuf.toString("utf8").trim();
    if (trimmed.length === 0) {
      if (charge.blocked) {
        writeRateLimited(charge.blocked);
      } else {
        writeResponse({
          jsonrpc: "2.0",
          id: null,
          error: {
            code: JSON_RPC_ERRORS.PARSE_ERROR,
            message: "Invalid JSON-RPC line.",
          },
        });
      }
      return;
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      if (charge.blocked) {
        writeRateLimited(charge.blocked);
      } else {
        writeResponse({
          jsonrpc: "2.0",
          id: null,
          error: {
            code: JSON_RPC_ERRORS.PARSE_ERROR,
            message: "Invalid JSON-RPC line.",
          },
          });
      }
      return;
    }

    if (Array.isArray(parsed)) {
      if (charge.blocked) {
        writeRateLimited(charge.blocked);
      } else {
        writeResponse({
          jsonrpc: "2.0",
          id: null,
          error: {
            code: JSON_RPC_ERRORS.INVALID_REQUEST,
            message: "Batch arrays are not supported over stdio transport.",
          },
          });
      }
      return;
    }

    if (charge.blocked) {
      writeRateLimited(charge.blocked, parsed);
      return;
    }

    const result = await opts.mcpServer.handleRequest(parsed, {
      principal,
      transport: "stdio",
      requestId: charge.requestId,
      rateLimitAlreadyChecked: true,
    });

    if (result.response !== null) {
      writeResponse(result.response);
    }
  };

  const emitOversizedError = (): void => {
    const charge = chargeLine("mcp:stdio_oversized");
    if (charge.blocked) {
      writeRateLimited(charge.blocked);
    } else {
      writeResponse({
        jsonrpc: "2.0",
        id: null,
        error: {
          code: JSON_RPC_ERRORS.INVALID_REQUEST,
          message: `Input line exceeds ${maxLineBytes}-byte limit.`,
        },
        });
    }
  };

  for await (const rawChunk of input) {
    const buf = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(String(rawChunk), "utf8");
    let offset = 0;

    while (offset < buf.length) {
      const nlIdx = buf.indexOf(NEWLINE_BYTE, offset);
      if (nlIdx === -1) {
        if (!droppingOversizedLine) {
          const slice = buf.subarray(offset);
          if (bufferedBytes + slice.length > maxLineBytes) {
            chunks = [];
            bufferedBytes = 0;
            droppingOversizedLine = true;
            emitOversizedError();
          } else {
            chunks.push(slice);
            bufferedBytes += slice.length;
          }
        }
        break;
      }

      const segment = buf.subarray(offset, nlIdx);
      offset = nlIdx + 1;

      if (droppingOversizedLine) {
        droppingOversizedLine = false;
        continue;
      }

      if (bufferedBytes + segment.length > maxLineBytes) {
        chunks = [];
        bufferedBytes = 0;
        emitOversizedError();
        continue;
      }

      chunks.push(segment);
      const completeLine = Buffer.concat(chunks);
      chunks = [];
      bufferedBytes = 0;
      await processLine(completeLine);
    }
  }

  // Handle a final line without a trailing newline if it stayed within bounds.
  if (!droppingOversizedLine && bufferedBytes > 0) {
    await processLine(Buffer.concat(chunks));
  }
}
