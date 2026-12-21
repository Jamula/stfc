import * as fs from "node:fs";

function normalized(path) {
  return String(path).replaceAll("\\", "/");
}

function isContractOutput(path) {
  return normalized(path).includes("/shared/contracts/") && normalized(path).endsWith(".ts");
}

export function existsSync(path) {
  if (process.env.CONTRACT_FS_MODE === "missing" && isContractOutput(path)) return false;
  return fs.existsSync(path);
}

export function readFileSync(path, encoding) {
  if (process.env.CONTRACT_FS_MODE === "mismatch" && isContractOutput(path)) return "out of sync\n";
  return fs.readFileSync(path, encoding);
}
