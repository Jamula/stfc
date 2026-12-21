import { registerHooks } from "node:module";

const playwrightUrl = new URL("./playwright-stub.js", import.meta.url).href;
const captureUrl = new URL("./capture-token-stub.js", import.meta.url).href;

registerHooks({
  resolve(specifier, context, nextResolve) {
    const parent = context.parentURL ?? "";
    if (!parent.includes("playwright-login")) return nextResolve(specifier, context);
    if (specifier === "playwright") return { url: playwrightUrl, shortCircuit: true };
    if (specifier.includes("capture-token")) return { url: captureUrl, shortCircuit: true };
    return nextResolve(specifier, context);
  },
});
