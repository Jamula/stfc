import assert from "node:assert/strict";

class HTMLElement {
  constructor() {}
  addEventListener() {}
  removeEventListener() {}
  dispatchEvent() { return true; }
  setAttribute() {}
  removeAttribute() {}
  getAttribute() { return null; }
  hasAttribute() { return false; }
  attachShadow() { return { append() {}, adoptedStyleSheets: [] }; }
}
globalThis.HTMLElement = HTMLElement;
globalThis.Element = class Element extends HTMLElement {};
globalThis.customElements = {
  defined: [],
  define(name) { this.defined.push(name); },
  get() { return undefined; },
};

const listeners = new Map();
let confirmAnswer = true;
globalThis.window = {
  addEventListener(type, fn) {
    const list = listeners.get(type) ?? [];
    list.push(fn);
    listeners.set(type, list);
  },
  removeEventListener(type, fn) {
    listeners.set(type, (listeners.get(type) ?? []).filter((item) => item !== fn));
  },
  confirm() { return confirmAnswer; },
};
globalThis.location = { hash: "" };
Object.defineProperty(globalThis, "navigator", {
  configurable: true,
  value: {
    serviceWorker: {
      async register(script, options) {
        registered.push({ script, options });
        throw new Error("service worker unavailable");
      },
    },
  },
});
const registered = [];

let fetchHandler = async () => { throw new Error("unexpected fetch"); };
globalThis.fetch = (input, init) => fetchHandler(String(input), init);

const lit = await import("../../web/node_modules/lit/index.js");
lit.LitElement.prototype.scheduleUpdate = function scheduleUpdate() {};
lit.LitElement.prototype.performUpdate = function performUpdate() {};

await import("../../web/src/main.ts");
assert.deepEqual(globalThis.customElements.defined.sort(), [
  "stfc-app",
  "stfc-crew-tab",
  "stfc-digests-tab",
  "stfc-discord-tab",
  "stfc-redeems-tab",
  "stfc-runs-tab",
  "stfc-telemetry-tab",
  "stfc-token-update-tab",
].sort());
const loadListeners = listeners.get("load") ?? [];
assert.equal(loadListeners.length, 1);
await loadListeners[0]();
assert.deepEqual(registered, [{ script: "/sw.js", options: { scope: "/" } }]);

const { StfcApp } = await import("../../web/src/app.ts");
const { StfcCrewTab } = await import("../../web/src/components/stfc-crew-tab.ts");
const { StfcDigestsTab } = await import("../../web/src/components/stfc-digests-tab.ts");
const { StfcDiscordTab } = await import("../../web/src/components/stfc-discord-tab.ts");
const { StfcRedeemsTab } = await import("../../web/src/components/stfc-redeems-tab.ts");
const { StfcRunsTab } = await import("../../web/src/components/stfc-runs-tab.ts");
const { StfcTelemetryTab } = await import("../../web/src/components/stfc-telemetry-tab.ts");
const { StfcTokenUpdateTab } = await import("../../web/src/components/stfc-token-update-tab.ts");

function texts(value) {
  if (value == null || typeof value === "function" || typeof value === "boolean") return "";
  if (typeof value === "string" || typeof value === "number") return String(value);
  if (Array.isArray(value)) return value.map(texts).join("");
  if (typeof value === "object" && Array.isArray(value.strings)) {
    return value.strings.map((part, index) => `${part}${texts(value.values?.[index])}`).join("");
  }
  return "";
}

function functions(value, out = []) {
  if (typeof value === "function") out.push(value);
  else if (Array.isArray(value)) for (const item of value) functions(item, out);
  else if (value && typeof value === "object" && Array.isArray(value.values)) functions(value.values, out);
  return out;
}

function jsonResponse(body, status = 200, contentType = "application/json") {
  return new Response(JSON.stringify(body), {
    status,
    headers: contentType ? { "content-type": contentType } : {},
  });
}

const document = {
  available: true,
  message: null,
  documents: [{ path: "docs/redeem-history.md", ref: "automation-state", content: "claimed" }],
  runs: [],
};
fetchHandler = async (url) => {
  assert.match(url, /^\/api\/data\/crew$/);
  return jsonResponse(document);
};
const crew = new StfcCrewTab();
assert.equal(crew.tab, "crew");
crew.connectedCallback();
await new Promise((resolve) => setTimeout(resolve, 0));
assert.equal(crew.data.documents[0].path, "docs/redeem-history.md");
assert.ok(texts(crew.render()).includes("docs/redeem-history.md"));
crew.disconnectedCallback();
assert.equal(crew.request.signal.aborted, true);

for (const [Ctor, tab] of [
  [StfcDigestsTab, "digests"],
  [StfcRedeemsTab, "redeems"],
  [StfcTelemetryTab, "telemetry"],
]) {
  const element = new Ctor();
  assert.equal(element.tab, tab);
  element.error = null;
  element.data = null;
  assert.ok(texts(element.render()).includes(`Loading ${tab}...`));
  element.data = { available: false, message: null, documents: [], runs: [] };
  assert.ok(texts(element.render()).includes("Data unavailable."));
  element.data = { available: false, message: "offline", documents: [], runs: [] };
  assert.ok(texts(element.render()).includes("offline"));
  element.data = { available: true, message: null, documents: [], runs: [] };
  assert.ok(texts(element.render()).includes(`No ${tab} data available.`));
}

const runs = new StfcRunsTab();
assert.equal(runs.tab, "runs");
runs.data = { available: true, message: null, documents: [], runs: [] };
assert.ok(texts(runs.render()).includes("No runs available."));
runs.data = {
  available: true,
  message: null,
  documents: [],
  runs: [
    {
      correlation_id: "cron-1",
      workflow: "redeem",
      actor: "schedule",
      trigger: "schedule",
      created_at: "2026-12-20T00:00:00.000Z",
      started_at: "2026-12-20T00:00:01.000Z",
      conclusion: "success",
      status: "completed",
      run_id: 1,
      business_result: { claimed: 1 },
    },
    {
      correlation_id: null,
      workflow: "discord-monitor",
      actor: "tester",
      trigger: "workflow_dispatch",
      created_at: "2026-12-20T00:00:00.000Z",
      started_at: null,
      conclusion: null,
      status: "in_progress",
      run_id: null,
      business_result: null,
    },
    {
      correlation_id: null,
      workflow: "refresh-token",
      actor: "tester",
      trigger: "workflow_dispatch",
      created_at: "2026-12-20T00:00:00.000Z",
      started_at: null,
      conclusion: null,
      status: "queued",
      run_id: null,
      business_result: null,
    },
  ],
};
const renderedRuns = texts(runs.render());
assert.ok(renderedRuns.includes("2026-12-20T00:00:01.000Z"));
assert.ok(renderedRuns.includes("Start time unavailable"));
assert.ok(renderedRuns.includes("Not started"));
assert.ok(renderedRuns.includes("Not correlated"));
assert.ok(renderedRuns.includes("Not emitted"));
assert.ok(renderedRuns.includes("success"));
assert.ok(renderedRuns.includes("in_progress"));

let releaseFetch;
fetchHandler = () => new Promise((resolve) => { releaseFetch = resolve; });
const abortedLoad = new StfcCrewTab();
abortedLoad.connectedCallback();
await new Promise((resolve) => setTimeout(resolve, 0));
abortedLoad.disconnectedCallback();
releaseFetch(jsonResponse(document));
await new Promise((resolve) => setTimeout(resolve, 0));
assert.equal(abortedLoad.data, null);
assert.equal(abortedLoad.error, null);

fetchHandler = async () => new Response("{}", { status: 200, headers: { "content-type": "text/html" } });
const expired = new StfcCrewTab();
expired.connectedCallback();
await new Promise((resolve) => setTimeout(resolve, 0));
assert.match(expired.error, /sign-in may have expired/);
expired.disconnectedCallback();

fetchHandler = async () => jsonResponse({ available: "yes" });
const invalid = new StfcDigestsTab();
invalid.connectedCallback();
await new Promise((resolve) => setTimeout(resolve, 0));
assert.equal(invalid.error, "Invalid dashboard response.");
invalid.disconnectedCallback();

fetchHandler = async () => { throw new Error("dashboard down"); };
const failed = new StfcCrewTab();
failed.connectedCallback();
await new Promise((resolve) => setTimeout(resolve, 0));
assert.equal(failed.error, "dashboard down");
assert.ok(texts(failed.render()).includes("dashboard down"));
failed.disconnectedCallback();

fetchHandler = async () => { throw "nope"; };
const unknown = new StfcDigestsTab();
unknown.connectedCallback();
await new Promise((resolve) => setTimeout(resolve, 0));
assert.equal(unknown.error, "Dashboard read failed.");

fetchHandler = () => new Promise((_resolve, reject) => {
  setTimeout(() => reject(new Error("late")), 10);
});
const abortedError = new StfcTelemetryTab();
abortedError.connectedCallback();
await new Promise((resolve) => setTimeout(resolve, 0));
abortedError.disconnectedCallback();
await new Promise((resolve) => setTimeout(resolve, 20));
assert.equal(abortedError.error, null);

location.hash = "#discord";
const appFromHash = new StfcApp();
assert.equal(appFromHash._tab, "discord");
location.hash = "#nope";
appFromHash._onHashChange();
assert.equal(appFromHash._tab, "redeems");
for (const tab of ["redeems", "digests", "telemetry", "crew", "runs", "discord", "token-update"]) {
  location.hash = `#${tab}`;
  appFromHash._onHashChange();
  assert.equal(appFromHash._tab, tab);
}
appFromHash.connectedCallback();
assert.equal((listeners.get("hashchange") ?? []).length, 1);
appFromHash.disconnectedCallback();
assert.equal((listeners.get("hashchange") ?? []).length, 0);

location.hash = "";
const app = new StfcApp();
assert.equal(app._tokenTabOpened, false);
const clicks = functions(app.render()).filter((fn) => fn !== app._onHashChange);
assert.equal(clicks.length >= 7, true);
for (const click of clicks) click();
assert.equal(location.hash, "token-update");
assert.equal(app._tokenTabOpened, true);
assert.ok(texts(app.render()).includes("Token update"));
for (const tab of ["redeems", "digests", "telemetry", "crew", "runs", "discord", "token-update"]) {
  app._tab = tab;
  texts(app._renderTab());
  texts(app.render());
}
location.hash = "#token-update";
const tokenApp = new StfcApp();
assert.equal(tokenApp._tokenTabOpened, true);

const discordDocument = {
  available: true,
  message: "Digest data unavailable.",
  documents: [{ path: "docs/digest.md", ref: "main", content: "digest body" }],
  runs: [],
};
const discordRuns = {
  available: true,
  message: null,
  documents: [],
  runs: [{
    correlation_id: null,
    workflow: "discord-monitor",
    actor: "tester",
    trigger: "schedule",
    created_at: "2026-12-20T00:00:00.000Z",
    started_at: null,
    conclusion: null,
    status: "queued",
    run_id: null,
    business_result: { digests_added: 1 },
  }, {
    correlation_id: "cron-2",
    workflow: "discord-monitor",
    actor: "tester",
    trigger: "schedule",
    created_at: "2026-12-20T00:00:00.000Z",
    started_at: "2026-12-20T00:01:00.000Z",
    conclusion: "success",
    status: "completed",
    run_id: 2,
    business_result: null,
  }],
};
let discordMode = "ok";
fetchHandler = async (url) => {
  if (discordMode === "throw-error") throw new Error("Discord status could not be loaded.");
  if (discordMode === "throw-string") throw "offline";
  if (discordMode === "hang") return new Promise(() => {});
  if (url.includes("/api/data/digests")) {
    if (discordMode === "unavailable") return jsonResponse({ ...discordDocument, available: false, documents: [], message: null });
    if (discordMode === "empty") return jsonResponse({ ...discordDocument, documents: [] });
    return jsonResponse(discordDocument);
  }
  if (discordMode === "no-runs") return jsonResponse({ ...discordRuns, runs: [] });
  return jsonResponse(discordRuns);
};
const discord = new StfcDiscordTab();
discord.connectedCallback();
await new Promise((resolve) => setTimeout(resolve, 0));
let view = texts(discord.render());
assert.ok(view.includes("2026-12-20T00:00:00.000Z"));
assert.ok(view.includes("queued"));
assert.ok(view.includes("docs/digest.md"));
assert.ok(view.includes("digest body"));

discordMode = "no-runs";
await discord._refresh();
assert.ok(texts(discord.render()).includes("No Discord-monitor runs available."));
discordMode = "unavailable";
await discord._refresh();
assert.ok(texts(discord.render()).includes("Digest data unavailable."));
discordMode = "empty";
await discord._refresh();
assert.ok(texts(discord.render()).includes("No committed digests available."));

confirmAnswer = false;
let actionCalls = 0;
fetchHandler = async (url) => {
  if (url.includes("/api/discord-command/trigger-redeem")) {
    actionCalls++;
    return jsonResponse({ accepted: true });
  }
  return jsonResponse(discordRuns);
};
await discord._triggerRedeem();
assert.equal(actionCalls, 0);

confirmAnswer = true;
await discord._triggerRedeem();
assert.equal(discord._message, "Redemption run accepted. Refresh Runs to check its status.");
assert.equal(discord._busy, false);

const actionCases = [
  [{ status: 500, json: false, body: "down" }, /HTTP 500/],
  [{ status: 400, json: true, body: { error: "not allowed" } }, /not allowed/],
  [{ status: 400, json: true, body: { accepted: false } }, /HTTP 400/],
  [{ status: 200, json: true, body: null }, /HTTP 200/],
];
for (const [spec, expected] of actionCases) {
  fetchHandler = async (url) => {
    if (!url.includes("trigger-redeem")) return jsonResponse(discordRuns);
    if (!spec.json) return new Response(spec.body, { status: spec.status, headers: { "content-type": "text/plain" } });
    return jsonResponse(spec.body, spec.status);
  };
  await discord._triggerRedeem();
  assert.match(discord._actionError, expected);
}
fetchHandler = async () => { throw new Error("network"); };
await discord._triggerRedeem();
assert.equal(discord._actionError, "network");
fetchHandler = async () => { throw "network"; };
await discord._triggerRedeem();
assert.equal(discord._actionError, "Redemption could not be started.");
discord.disconnectedCallback();

discordMode = "throw-error";
fetchHandler = async () => { throw new Error("Discord status could not be loaded."); };
const discordError = new StfcDiscordTab();
discordError.connectedCallback();
await new Promise((resolve) => setTimeout(resolve, 0));
assert.equal(discordError._loadError, "Discord status could not be loaded.");
assert.ok(texts(discordError.render()).includes("Discord status could not be loaded."));
discordError.disconnectedCallback();

fetchHandler = async () => { throw "offline"; };
const discordUnknown = new StfcDiscordTab();
discordUnknown.connectedCallback();
await new Promise((resolve) => setTimeout(resolve, 0));
assert.equal(discordUnknown._loadError, "Discord status could not be loaded.");
discordUnknown.disconnectedCallback();

fetchHandler = () => new Promise(() => {});
const discordAbort = new StfcDiscordTab();
discordAbort.connectedCallback();
await new Promise((resolve) => setTimeout(resolve, 0));
discordAbort.disconnectedCallback();
assert.equal(discordAbort._loadError, "");

let tokenMode = "many";
fetchHandler = async (url, init) => {
  if (tokenMode === "redirect") {
    return { redirected: true, url: "https://panel.test/.auth/login/aad", status: 302, ok: false, headers: { get: () => "application/json" }, json: async () => ({}) };
  }
  if (tokenMode === "html-500") return new Response("<html>", { status: 503, headers: { "content-type": "text/html" } });
  if (tokenMode === "html-400") return new Response("<html>", { status: 404, headers: { "content-type": "text/html" } });
  if (tokenMode === "bad-json") return { redirected: false, url: "", status: 200, ok: true, headers: { get: () => "application/json" }, json: async () => { throw new SyntaxError("bad"); } };
  if (tokenMode === "error-string") return jsonResponse({ error: "Account label is invalid." }, 400);
  if (tokenMode === "error-object") return jsonResponse({ error: 1 }, 500);
  if (tokenMode === "throw-error") throw new Error("socket closed");
  if (tokenMode === "throw-string") throw "socket";
  if (url.endsWith("/accounts") && (!init || init.method === "GET")) {
    if (tokenMode === "one") return jsonResponse({ accounts: ["only"] });
    if (tokenMode === "none") return jsonResponse({ accounts: [] });
    return jsonResponse({ accounts: ["zeta", "alpha"] });
  }
  if (url.endsWith("/start")) return jsonResponse({ id: "session-id", screenshot: "cG5n" });
  if (url.endsWith("/verify")) {
    if (tokenMode === "added") return jsonResponse({ accountName: "new", added: true, updatedAt: "2026-12-20T00:00:00.000Z" });
    if (tokenMode === "keep-422") return jsonResponse({ error: "The verification code was not accepted." }, 422);
    if (tokenMode === "drop-422") return jsonResponse({ error: "STFC rejected the login token." }, 422);
    if (tokenMode === "keep-429") return jsonResponse({ error: "The verification code was not accepted." }, 429);
    if (tokenMode === "drop-429") return jsonResponse({ error: "limit" }, 429);
    return jsonResponse({ accountName: "alpha", added: false, updatedAt: "2026-12-20T00:00:00.000Z" });
  }
  if (url.endsWith("/cancel")) {
    if (tokenMode === "cancel-fail") throw new Error("cancel failed");
    return jsonResponse({ cancelled: true });
  }
  throw new Error(`unexpected ${url}`);
};

tokenMode = "many";
const token = new StfcTokenUpdateTab();
token.connectedCallback();
await new Promise((resolve) => setTimeout(resolve, 0));
assert.deepEqual(token._accountNames, ["zeta", "alpha"]);
assert.equal(token._accountName, "");
const startFns = functions(token._renderStart());
const inputFns = startFns.filter((fn) => fn !== token._start);
assert.equal(inputFns.length, 2);
inputFns[0]({ target: { value: "alpha" } });
inputFns[1]({ target: { value: "owner@example.com" } });
assert.equal(token._accountName, "alpha");
assert.equal(token._email, "owner@example.com");
await token._start({ preventDefault() {} });
assert.equal(token._sessionId, "session-id");
assert.equal(token._screenshot, "cG5n");
const otpFns = functions(token._renderOtp()).filter((fn) => fn !== token._verify && fn !== token._cancel);
assert.equal(otpFns.length, 1);
otpFns[0]({ target: { value: "123456" } });
assert.equal(token._otp, "123456");
tokenMode = "ok";
token._sessionId = "session-id";
token._otp = "123456";
await token._verify({ preventDefault() {} });
assert.equal(token._receipt.added, false);
assert.deepEqual(token._accountNames, ["zeta", "alpha"]);

tokenMode = "added";
token._sessionId = "session-id";
token._otp = "123456";
await token._verify({ preventDefault() {} });
assert.equal(token._receipt.accountName, "new");
assert.equal(token._receipt.added, true);
assert.deepEqual(token._accountNames, ["alpha", "new", "zeta"]);
assert.equal(token._otp, "");
assert.equal(token._sessionId, "");
assert.ok(texts(token.render()).includes("(new account)"));
token._reset();
assert.equal(token._receipt, undefined);

token._accountNames = ["alpha"];
token._sessionId = "session-id";
token._screenshot = "cG5n";
token._otp = "000000";
tokenMode = "keep-422";
await token._verify({ preventDefault() {} });
assert.equal(token._sessionId, "session-id");
assert.match(token._error, /not accepted/i);
assert.equal(token._otp, "");

token._otp = "000000";
tokenMode = "drop-422";
await token._verify({ preventDefault() {} });
assert.equal(token._sessionId, "");

token._sessionId = "session-id";
token._screenshot = "cG5n";
tokenMode = "keep-429";
await token._verify({ preventDefault() {} });
assert.equal(token._sessionId, "session-id");

tokenMode = "drop-429";
await token._verify({ preventDefault() {} });
assert.equal(token._sessionId, "");

token._sessionId = "session-id";
tokenMode = "throw-string";
await token._verify({ preventDefault() {} });
assert.equal(token._error, "The token update could not be completed.");
assert.equal(token._sessionId, "");

tokenMode = "one";
const single = new StfcTokenUpdateTab();
single.connectedCallback();
await new Promise((resolve) => setTimeout(resolve, 0));
assert.equal(single._accountName, "only");
tokenMode = "none";
await single._loadAccountNames();
assert.deepEqual(single._accountNames, []);

for (const [mode, expected] of [
  ["redirect", /expired/],
  ["html-500", /unavailable/],
  ["html-400", /invalid response/],
  ["bad-json", /invalid response/],
  ["error-string", /invalid/],
  ["error-object", /could not be completed/],
  ["throw-error", /socket closed/],
  ["throw-string", /could not be loaded/],
]) {
  tokenMode = mode;
  await single._loadAccountNames();
  assert.match(single._error, expected, mode);
}

tokenMode = "ok";
single._sessionId = "session-id";
single._error = "";
await single._cancel();
assert.equal(single._sessionId, "");
assert.equal(single._error, "");
single._sessionId = "session-id";
tokenMode = "cancel-fail";
await single._cancel();
assert.match(single._error, /expire automatically/);
assert.equal(single._sessionId, "");

tokenMode = "throw-error";
await single._start({ preventDefault() {} });
assert.equal(single._error, "socket closed");
single._receipt = { accountName: "only", added: false, updatedAt: "2026-12-20T00:00:00.000Z" };
assert.ok(texts(single.render()).includes("only"));
assert.equal(texts(single.render()).includes("(new account)"), false);
const reset = functions(single.render()).find((fn) => fn === single._reset);
assert.equal(typeof reset, "function");
reset();
assert.equal(single._receipt, undefined);

console.log("web component coverage runner ok");
