import { registerHooks } from "node:module";

const stubUrl = new URL("./cliCoverageStub.js", import.meta.url).href;
const stubbed = new Set([
  "./lib/accounts.ts",
  "./skills/runAll.ts",
  "./skills/checkAuth.ts",
  "./skills/listGifts.ts",
  "./skills/claimGifts.ts",
  "./skills/redeemCodes.ts",
  "./skills/discordMonitor.ts",
  "./skills/redditDiscover.ts",
  "./skills/roster.ts",
  "./skills/optimizeCrew.ts",
  "./skills/progression.ts",
  "./skills/bootstrapRoster.ts",
  "./skills/rosterSync.ts",
]);

registerHooks({
  resolve(specifier, context, nextResolve) {
    const parent = context.parentURL ?? "";
    if (parent.includes("/src/cli.ts") && stubbed.has(specifier)) {
      return { url: stubUrl, shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
});
