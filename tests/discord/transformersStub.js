if (globalThis["__stfcTransformersImportError"] !== undefined) {
  throw globalThis["__stfcTransformersImportError"];
}

export async function pipeline(task, modelId, options) {
  const factory = globalThis["__stfcTransformersPipeline"];
  if (typeof factory !== "function") {
    throw new Error("missing classifier pipeline stub");
  }
  return factory(task, modelId, options);
}
