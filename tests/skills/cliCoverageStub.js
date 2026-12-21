export class AccountsConfigError extends Error {
  constructor(message) {
    super(message);
    this.name = "AccountsConfigError";
  }
}

export function loadAccounts() {
  const mode = process.env.CLI_COVERAGE_ACCOUNTS ?? "ok";
  if (mode === "config-error") throw new AccountsConfigError("bad accounts config");
  if (mode === "boom") throw new Error("accounts exploded");
  return [{ name: "main", token: "not-a-real-token" }];
}

function finish(name) {
  if (process.env.CLI_COVERAGE_FAIL === name) {
    throw new Error(`skill ${name} failed`);
  }
  return { result: { skill: name }, exitCode: Number(process.env.CLI_COVERAGE_EXIT ?? "0") };
}

export const runAll = () => finish("run-all");
export const checkAuth = () => finish("check-auth");
export const listGifts = () => finish("list-gifts");
export const claimGifts = () => finish("claim-gifts");
export const redeemCodes = () => finish("redeem-codes");
export const discordMonitor = () => finish("discord-monitor");
export const redditDiscover = () => finish("reddit-discover");
export const roster = () => finish("roster");
export const optimizeCrew = () => finish("optimize-crew");
export const progression = () => finish("progression");
export const bootstrapRoster = () => finish("bootstrap-roster");
export const rosterSync = () => finish("roster-sync");
