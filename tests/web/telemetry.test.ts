import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { once } from "node:events";
import { resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { it } from "node:test";

it("exports local Vite traces and metrics without request URLs or headers", { timeout: 20_000 }, async () => {
  const received: { path: string; body: string }[] = [];
  const collector = createServer((request, response) => {
    let body = "";
    request.setEncoding("utf8");
    request.on("data", chunk => { body += chunk; });
    request.on("end", () => {
      received.push({ path: request.url ?? "", body });
      response.writeHead(200, { "content-type": "application/json" });
      response.end("{}");
    });
  });
  collector.listen(0, "127.0.0.1");
  await once(collector, "listening");
  const address = collector.address();
  assert.ok(address && typeof address === "object");

  const script = `
    import { createServer } from "vite";
    const server = await createServer({ logLevel: "silent", server: { host: "127.0.0.1", port: 0 } });
    await server.listen();
    console.log("TEST_PORT=" + server.httpServer.address().port);
  `;
  const child = spawn(process.execPath, ["--input-type=module", "-e", script], {
    cwd: resolve(import.meta.dirname, "../../web"),
    env: {
      ...process.env,
      STFC_LOCAL_OTEL: "1",
      OTEL_SERVICE_NAME: "stfc-web-test",
      OTEL_EXPORTER_OTLP_ENDPOINT: `http://127.0.0.1:${address.port}`,
      OTEL_EXPORTER_OTLP_PROTOCOL: "http/json",
      OTEL_TRACES_EXPORTER: "otlp",
      OTEL_METRICS_EXPORTER: "otlp",
      OTEL_LOGS_EXPORTER: "none",
      OTEL_BSP_SCHEDULE_DELAY: "100",
      OTEL_METRIC_EXPORT_INTERVAL: "200",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  let errors = "";
  child.stdout.setEncoding("utf8").on("data", chunk => { output += chunk; });
  child.stderr.setEncoding("utf8").on("data", chunk => { errors += chunk; });

  try {
    const deadline = Date.now() + 12_000;
    while (!output.includes("TEST_PORT=") && child.exitCode === null && Date.now() < deadline) await delay(50);
    const port = /TEST_PORT=(\d+)/.exec(output)?.[1];
    assert.ok(port, `Vite did not start: ${errors}`);
    const response = await fetch(`http://127.0.0.1:${port}/?private-query-value`, {
      headers: { authorization: "private-header-value" },
    });
    assert.equal(response.status, 200);
    while ((!received.some(r => r.path === "/v1/traces" && r.body.includes("web.request"))
      || !received.some(r => r.path === "/v1/metrics" && r.body.includes("stfc.web.requests")))
      && Date.now() < deadline) await delay(100);
    assert.ok(received.some(r => r.path === "/v1/traces" && r.body.includes("web.request")), "missing trace");
    assert.ok(received.some(r => r.path === "/v1/metrics" && r.body.includes("stfc.web.requests")), "missing metric");
    assert.ok(received.every(r => !r.body.includes("private-query-value") && !r.body.includes("private-header-value")));
  } finally {
    child.kill();
    if (child.exitCode === null) await once(child, "exit");
    await new Promise<void>((resolveClose, reject) => collector.close(error => error ? reject(error) : resolveClose()));
  }
});
