import { rosterSync } from "./rosterSync.ts";

export async function bootstrapRoster(opts: {
  argv?: string[];
  writer?: {
    log: (...parts: unknown[]) => void;
    error: (...parts: unknown[]) => void;
  };
} = {}): Promise<{ result: unknown; exitCode: number }> {
  const argv = opts.argv ?? process.argv.slice(3);
  return rosterSync({
    argv: [...argv, "--open-pr=false"],
    writer: opts.writer,
  });
}
