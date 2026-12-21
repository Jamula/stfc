import { createHash } from "node:crypto";

export function writeFileSync(path, data) {
  const hash = createHash("sha256").update(String(data)).digest("hex");
  console.error(`CONTRACT_WRITE ${String(path).replaceAll("\\", "/")} ${hash}`);
}
