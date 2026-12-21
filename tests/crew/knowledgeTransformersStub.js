export async function pipeline(_task, _modelId) {
  return async (_text, _options) => ({ data: new Float32Array([0.25, 0.5, 0.75]) });
}
