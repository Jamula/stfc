import { fileURLToPath } from "node:url";

const mainPath = fileURLToPath(new URL("../../src/mcp/main.ts", import.meta.url));
process.argv[1] = mainPath;
process.argv[2] = "--transport=http";
await import("../../src/mcp/main.ts");

const host = (process.env.STFC_MCP_HOST ?? "127.0.0.1").trim() || "127.0.0.1";
const port = process.env.STFC_MCP_PORT ?? "8787";
let healthy = false;
for (let attempt = 0; attempt < 50; attempt++) {
  try {
    const health = await fetch(`http://${host}:${port}/healthz`);
    if (health.ok) {
      healthy = true;
      break;
    }
  } catch {
    await new Promise((resolve) => setTimeout(resolve, 40));
  }
}
if (!healthy) {
  console.error("MCP HTTP listener did not become healthy");
  process.exit(2);
}

if (process.env.MCP_HTTP_CHECK === "origin") {
  const denied = await fetch(`http://${host}:${port}/mcp`, {
    method: "POST",
    headers: { Origin: "https://evil.test", "Content-Type": "application/json" },
    body: "{}",
  });
  if (denied.status !== 403) {
    console.error(`expected forbidden origin, got ${denied.status}`);
    process.exit(3);
  }
}

process.exit(0);
