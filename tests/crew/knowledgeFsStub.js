import * as path from "node:path";
import { promises as realPromises } from "node:fs";

function remap(target) {
  const redirect = process.env.KNOWLEDGE_COVERAGE_REDIRECT;
  const text = String(target);
  if (redirect && text.includes("knowledge-embeddings.json")) {
    return path.join(redirect, "knowledge-embeddings.json");
  }
  return target;
}

export const promises = {
  ...realPromises,
  readFile(target, encoding) {
    return realPromises.readFile(remap(target), encoding);
  },
  writeFile(target, data, encoding) {
    return realPromises.writeFile(remap(target), data, encoding);
  },
  mkdir(target, options) {
    return realPromises.mkdir(remap(target), options);
  },
};
