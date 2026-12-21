import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { registerHooks } from "node:module";
import {
  ClassifierIntegrityError,
  ClassifierLoadError,
  createDefaultClassifier,
  createHeuristicClassifier,
  createTier2Classifier,
  type Classifier,
} from "../../src/discord/classifier.ts";

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (
      specifier === "@huggingface/transformers" &&
      process.env["STFC_CLASSIFIER_TRANSFORMERS_STUB"] === "1"
    ) {
      return {
        shortCircuit: true,
        url: new URL(`./transformersStub.js?nonce=${Date.now()}-${Math.random()}`, import.meta.url).href,
      };
    }
    return nextResolve(specifier, context);
  },
});

const globalState = globalThis as typeof globalThis & {
  __stfcTransformersPipeline?: unknown;
  __stfcTransformersImportError?: unknown;
};

let root = "";
let previousHome: string | undefined;
let previousFetch: typeof globalThis.fetch;
let previousStub: string | undefined;

function modelConfig(id: string, weightSha256: string): string {
  return JSON.stringify({
    id,
    revision: "rev",
    weightSha256,
    task: "zero-shot-classification",
    labels: ["tip", "chatter"],
    confidenceFloor: 0.55,
  });
}

beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), "classifier-coverage-"));
  previousHome = process.env["HF_HOME"];
  previousStub = process.env["STFC_CLASSIFIER_TRANSFORMERS_STUB"];
  previousFetch = globalThis.fetch;
  process.env["HF_HOME"] = path.join(root, "hf");
  delete globalState.__stfcTransformersPipeline;
  delete globalState.__stfcTransformersImportError;
});

afterEach(async () => {
  if (previousHome === undefined) delete process.env["HF_HOME"];
  else process.env["HF_HOME"] = previousHome;
  if (previousStub === undefined) delete process.env["STFC_CLASSIFIER_TRANSFORMERS_STUB"];
  else process.env["STFC_CLASSIFIER_TRANSFORMERS_STUB"] = previousStub;
  globalThis.fetch = previousFetch;
  delete globalState.__stfcTransformersPipeline;
  delete globalState.__stfcTransformersImportError;
  await rm(root, { recursive: true, force: true });
});

describe("classifier tier-2 coverage", () => {
  it("loads the default placeholder model without fetching and falls through to tier-2", async () => {
    const classifier = await createDefaultClassifier({
      modelConfigPath: path.join(root, "missing-default.json"),
    });
    await writeFile(
      path.join(root, "missing-default.json"),
      modelConfig("test/placeholder", "0".repeat(64)),
    );
    await classifier.load();
    await classifier.load();
    const output = await classifier.classify({
      contentNormalized: "a neutral sentence without game vocabulary",
      channelLabel: "chat",
    });
    assert.equal(output.label, "unclassified");
    assert.equal(output.method, "heuristic");
    await classifier.unload();
  });

  it("skips download when forced and when the cache root is not a directory", async () => {
    const configPath = path.join(root, "forced.json");
    await writeFile(configPath, modelConfig("test/forced", "a".repeat(64)));
    const forced = await createTier2Classifier({ modelConfigPath: configPath, forceSkipDownload: true });
    await forced.load();
    assert.deepEqual(
      await forced.classify({ contentNormalized: "synthetic", channelLabel: "chat" }),
      { label: "unclassified", confidence: 0, method: "heuristic", scores: {} },
    );

    const homeFile = path.join(root, "hf-file");
    await writeFile(homeFile, "not a directory");
    process.env["HF_HOME"] = homeFile;
    const blocked = await createTier2Classifier({ modelConfigPath: configPath, forceSkipDownload: true });
    await blocked.load();
    assert.equal((await blocked.classify({ contentNormalized: "synthetic", channelLabel: "chat" })).label, "unclassified");
  });

  it("downloads through the stub, classifies, and tolerates dispose failures", async () => {
    process.env["STFC_CLASSIFIER_TRANSFORMERS_STUB"] = "1";
    const bytes = Buffer.from("downloaded offline weights");
    const sha = createHash("sha256").update(bytes).digest("hex");
    const weightPath = path.join(root, "hf", "hub", "models--test--downloaded", "snapshots", "rev", "model.ONNX");
    const configPath = path.join(root, "download.json");
    await writeFile(configPath, modelConfig("test/downloaded", sha));
    let fetches = 0;
    globalThis.fetch = (() => {
      fetches++;
      throw new Error("classifier tier-2 inference must not fetch");
    }) as typeof fetch;

    globalState.__stfcTransformersPipeline = async () => {
      await mkdir(path.dirname(weightPath), { recursive: true });
      await writeFile(path.join(path.dirname(weightPath), "notes.txt"), "ignore");
      await writeFile(weightPath, bytes);
      const impl = async () => ({ labels: ["tip", "chatter"], scores: [0.91] });
      return Object.assign(impl, {
        dispose: async () => {
          throw new Error("dispose failed");
        },
      });
    };

    const downloaded = await createTier2Classifier({ modelConfigPath: configPath });
    await downloaded.load();
    const high = await downloaded.classify({ contentNormalized: "synthetic input", channelLabel: "chat" });
    assert.equal(high.label, "tip");
    assert.equal(high.method, "zero-shot-deberta-xsmall");
    assert.equal(high.confidence, 0.91);
    assert.equal(fetches, 0);
    await downloaded.unload();

    globalState.__stfcTransformersPipeline = async () => async () => ({
      labels: ["chatter", "tip"],
      scores: [0.2],
    });
    const lowConfig = path.join(root, "low.json");
    const lowWeight = path.join(root, "hf", "hub", "models--test--low", "weights.onnx");
    await writeFile(lowConfig, modelConfig("test/low", sha));
    globalState.__stfcTransformersPipeline = async () => {
      await mkdir(path.dirname(lowWeight), { recursive: true });
      await writeFile(lowWeight, bytes);
      return async () => ({ labels: ["chatter"], scores: [0.2] });
    };
    const low = await createTier2Classifier({ modelConfigPath: lowConfig });
    await low.load();
    const lowOutput = await low.classify({ contentNormalized: "synthetic input", channelLabel: "chat" });
    assert.equal(lowOutput.label, "unclassified");
    assert.equal(lowOutput.confidence, 0.2);
    await low.unload();
  });

  it("fails closed when the stub import or post-download weight is missing", async () => {
    process.env["STFC_CLASSIFIER_TRANSFORMERS_STUB"] = "1";
    const configPath = path.join(root, "missing-weight.json");
    await writeFile(configPath, modelConfig("test/missing", "b".repeat(64)));
    globalState.__stfcTransformersImportError = new Error("pipeline unavailable");
    const failedImport = await createTier2Classifier({ modelConfigPath: configPath });
    await assert.rejects(
      failedImport.load(),
      (error: unknown) => error instanceof ClassifierLoadError && /pipeline unavailable/.test(error.message),
    );

    globalState.__stfcTransformersImportError = "plain failure";
    const stringImport = await createTier2Classifier({ modelConfigPath: configPath });
    await assert.rejects(stringImport.load(), /undefined/);

    delete globalState.__stfcTransformersImportError;
    globalState.__stfcTransformersPipeline = async () => async () => ({ labels: ["tip"], scores: [0.9] });
    const absent = await createTier2Classifier({ modelConfigPath: configPath });
    await assert.rejects(
      absent.load(),
      (error: unknown) => error instanceof ClassifierLoadError && /not present after download/.test(error.message),
    );
  });

  it("deletes a mismatched download and still reports integrity failure when unlink fails", async () => {
    process.env["STFC_CLASSIFIER_TRANSFORMERS_STUB"] = "1";
    const bytes = Buffer.from("wrong downloaded weights");
    const actual = createHash("sha256").update(bytes).digest("hex");
    const expected = actual === "c".repeat(64) ? "d".repeat(64) : "c".repeat(64);
    const weightPath = path.join(root, "hf", "hub", "models--test--mismatch", "model.onnx");
    const configPath = path.join(root, "mismatch.json");
    await writeFile(configPath, modelConfig("test/mismatch", expected));
    globalState.__stfcTransformersPipeline = async () => {
      await mkdir(path.dirname(weightPath), { recursive: true });
      await writeFile(weightPath, bytes);
      return async () => ({ labels: ["tip"], scores: [0.9] });
    };
    let unlinkAttempts = 0;
    const mismatch = await createTier2Classifier({
      modelConfigPath: configPath,
      unlinkWeight: async () => {
        unlinkAttempts += 1;
        throw Object.assign(new Error("unlink denied"), { code: "EPERM" });
      },
    });
    await assert.rejects(mismatch.load(), ClassifierIntegrityError);
    assert.equal(unlinkAttempts, 1);
  });

  it("routes heuristic fall-through through an injected tier-2 classifier", async () => {
    const tier2: Classifier = {
      load: async () => {},
      classify: async () => ({
        label: "tip",
        confidence: 0.1,
        method: "zero-shot-deberta-xsmall",
        scores: { tip: 0.1 },
      }),
      unload: async () => {},
    };
    const classifier = createHeuristicClassifier({ tier2 });
    await classifier.load();
    assert.equal(
      (await classifier.classify({
        contentNormalized: undefined as unknown as string,
        channelLabel: "chat",
      })).label,
      "chatter",
    );
    const low = await classifier.classify({
      contentNormalized: "a neutral sentence without game vocabulary",
      channelLabel: "chat",
    });
    assert.equal(low.label, "unclassified");
    assert.equal(low.confidence, 0.1);

    tier2.classify = async () => ({
      label: "hack",
      confidence: 0.8,
      method: "zero-shot-deberta-xsmall",
      scores: { hack: 0.8 },
    });
    const high = await classifier.classify({
      contentNormalized: "a neutral sentence without game vocabulary",
      channelLabel: "chat",
    });
    assert.equal(high.label, "hack");
    assert.equal(high.confidence, 0.8);
    await classifier.unload();
  });
});
