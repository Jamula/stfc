import { registerHooks } from "node:module";

const transformersStub = new URL("./knowledgeTransformersStub.js", import.meta.url).href;
const fsStub = new URL("./knowledgeFsStub.js", import.meta.url).href;

registerHooks({
  resolve(specifier, context, nextResolve) {
    const parent = context.parentURL ?? "";
    if (!parent.includes("/src/crew/knowledge.ts")) return nextResolve(specifier, context);
    if (specifier === "@huggingface/transformers") {
      return { url: transformersStub, shortCircuit: true };
    }
    if (specifier === "node:fs" && process.env.KNOWLEDGE_COVERAGE_REDIRECT) {
      return { url: fsStub, shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
});
