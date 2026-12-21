const mode = process.env["COVERAGE_FETCH_MODE"] ?? "ok";

globalThis.fetch = async (input: RequestInfo | URL): Promise<Response> => {
  const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
  if (mode === "throw") throw new Error(`network down ${url}`);
  if (mode === "throw-string") throw "network down";
  if (mode === "non-string") {
    return { ok: false, status: 500, text: async () => 123 } as unknown as Response;
  }
  if (mode === "long") {
    return new Response("x".repeat(500), { status: 502, headers: { "content-type": "text/plain" } });
  }
  if (mode === "code") {
    return new Response(JSON.stringify({ code: 50001, message: "rate limited" }), {
      status: 429,
      headers: { "content-type": "application/json" },
    });
  }
  if (mode === "no-message") {
    return new Response(JSON.stringify({ code: "nope" }), {
      status: 400,
      headers: { "content-type": "application/json" },
    });
  }
  const status = Number(process.env["STUB_STATUS"] ?? "200");
  const body = process.env["STUB_BODY"] ?? "{}";
  return new Response(body, { status, headers: { "content-type": "application/json" } });
};
