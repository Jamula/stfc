import { registerHooks } from "node:module";

const stubUrl = new URL("./contract-fs-stub.js", import.meta.url).href;
const writeStubUrl = new URL("./contract-write-stub.js", import.meta.url).href;

registerHooks({
  resolve(specifier, context, nextResolve) {
    const parent = context.parentURL ?? "";
    if (specifier === "node:fs" && parent.includes("check-contracts-types")) {
      return { url: stubUrl, shortCircuit: true };
    }
    if (specifier === "node:fs" && parent.includes("build-contracts.ts")) {
      return { url: writeStubUrl, shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
});
