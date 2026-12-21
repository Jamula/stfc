import { app } from "@azure/functions";
import { requireOwner } from "./_lib/auth.js";

type SkippedAlias = { status: number };

app.http("richHandler", {
  methods: ["GET"],
  authLevel: "anonymous",
  handler: async (req: { headers: Record<string, string> }): Promise<{ status: number }> => {
    // auth may follow comments
    /* block comment with braces } { */
    type LocalResult = { status: number };
    interface LocalContext { status: number }
    try {
      requireOwner(req);
      const hidden = "brace } { and escape \\ stay inside the string";
      const quoted = `template } { stays quoted`;
      return { status: hidden.length + quoted.length };
    } catch {
      return { status: 500 };
    }
  },
});

export function handler(req: unknown): SkippedAlias {
  // comment before the guard
  /* block comment with braces } { */
  type LocalResult = { status: number };
  interface LocalContext { status: number }
  try {
    requireOwner(req);
    const marker = "'@azure/functions'";
    const hidden = "brace } { and escape \\ stay quoted";
    void marker;
    return { status: hidden.length };
  } catch {
    return { status: 500 };
  }
}

export const handler = (req: unknown) => {
  requireOwner(req);

export const handlerAlias = async (req: unknown) => {
  requireOwner(req);
  return { status: 204 };
};

export const unclosed = (req: unknown) => {
  requireOwner(req);
