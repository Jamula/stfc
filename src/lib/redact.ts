// Redaction helpers. The fetch client and orchestrator funnel any string
// destined for stdout/stderr/summary through these so a runaway log line
// can never leak a Bearer, Basic, or Bot credential.

const JWT_RE = /\b[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g;
const AUTH_HEADER_RE =
  /(authorization\s*["']?\s*[:=]\s*["']?)(?:(?:Bearer|Basic|Bot)\s+)?(?!["']?\[REDACTED\])[^"',\s}]+/gi;
const IDENTIFIER_KEY_PATTERN =
  "(?:account[_-]?id|player[_-]?id|user[_-]?id|alliance[_-]?id|scopely[_-]?id|identity[_-]?id|order[_-]?id|transaction[_-]?id)";
const CREDENTIAL_KEY_PATTERN =
  "(?:access[_-]?token|refresh[_-]?token|id[_-]?token|player[_-]?token|session[_-]?token|bearer[_-]?token|api[_-]?key|auth(?:entication|orization)?(?:[_-]?(?:header|code|token))?|bearer|client[_-]?secret|session(?:[_-]?(?:id|cookie))?|email(?:[_-]?address)?|cookie(?:[_-]?header)?|receipt(?:[_-]?data)?|private[_-]?key|user[_-]?name|request[_-]?sig(?:nature)?|credential|password|secret|sig(?:nature)?|token)";
const ESCAPED_DOUBLE_QUOTED_IDENTIFIER_RE = new RegExp(
  `(\\b${IDENTIFIER_KEY_PATTERN}\\b["']?)(\\s*[:=]\\s*)\\\\\"(?:(?!\\\\\").)*\\\\\"`,
  "gi",
);
const ESCAPED_SINGLE_QUOTED_IDENTIFIER_RE = new RegExp(
  `(\\b${IDENTIFIER_KEY_PATTERN}\\b["']?)(\\s*[:=]\\s*)\\\\'(?:(?!\\\\').)*\\\\'`,
  "gi",
);
const DOUBLE_QUOTED_IDENTIFIER_RE = new RegExp(
  `(\\b${IDENTIFIER_KEY_PATTERN}\\b["']?)(\\s*[:=]\\s*)"(?:(?:\\\\.)|[^"\\\\])*"`,
  "gi",
);
const SINGLE_QUOTED_IDENTIFIER_RE = new RegExp(
  `(\\b${IDENTIFIER_KEY_PATTERN}\\b["']?)(\\s*[:=]\\s*)'(?:(?:\\\\.)|[^'\\\\])*'`,
  "gi",
);
const UNQUOTED_IDENTIFIER_RE = new RegExp(
  `(\\b${IDENTIFIER_KEY_PATTERN}\\b["']?)(\\s*[:=]\\s*)((?!\\\\)[^"'\\s&#)}\\[\\],]+)`,
  "gi",
);
const ESCAPED_DOUBLE_QUOTED_CREDENTIAL_RE = new RegExp(
  `(\\b${CREDENTIAL_KEY_PATTERN}\\b["']?)(\\s*[:=]\\s*)\\\\\"(?:(?!\\\\\").)*\\\\\"`,
  "gi",
);
const ESCAPED_SINGLE_QUOTED_CREDENTIAL_RE = new RegExp(
  `(\\b${CREDENTIAL_KEY_PATTERN}\\b["']?)(\\s*[:=]\\s*)\\\\'(?:(?!\\\\').)*\\\\'`,
  "gi",
);
const DOUBLE_QUOTED_CREDENTIAL_RE = new RegExp(
  `(\\b${CREDENTIAL_KEY_PATTERN}\\b["']?)(\\s*[:=]\\s*)"(?:(?:\\\\.)|[^"\\\\])*"`,
  "gi",
);
const SINGLE_QUOTED_CREDENTIAL_RE = new RegExp(
  `(\\b${CREDENTIAL_KEY_PATTERN}\\b["']?)(\\s*[:=]\\s*)'(?:(?:\\\\.)|[^'\\\\])*'`,
  "gi",
);
const UNQUOTED_CREDENTIAL_RE = new RegExp(
  `(\\b${CREDENTIAL_KEY_PATTERN}\\b["']?)(\\s*[:=]\\s*)((?!\\\\)[^"'\\s&#)}\\[\\],]+)`,
  "gi",
);
const QUERY_CODE_RE = /([?&])(code)(["']?\s*[:=]\s*)([^&#\s"'<>},\]]+)/gi;

function isSensitiveKey(key: string): boolean {
  const normalized = key.replace(/[^a-z0-9]/gi, "").toLowerCase();
  if (
    normalized === "authorization" ||
    normalized === "auth" ||
    normalized === "user" ||
    normalized.startsWith("authorization") ||
    normalized.startsWith("authentication") ||
    /^auth(?:header|token|code|secret|credential|key)$/.test(normalized) ||
    normalized === "cookie" ||
    normalized === "setcookie" ||
    normalized.includes("email") ||
    normalized.includes("identity") ||
    normalized.includes("receipt") ||
    normalized === "sig" ||
    normalized.includes("signature") ||
    normalized.includes("privatekey") ||
    normalized.includes("username")
  ) {
    return true;
  }
  return /(?:token|secret|apikey|password|credential|bearer|session|cookie|player|account|userid|allianceid|scopelyid|orderid|transactionid)/.test(
    normalized,
  );
}

export function redactString(input: string): string {
  return input
    .replace(ESCAPED_DOUBLE_QUOTED_IDENTIFIER_RE, (_match, key: string, separator: string) =>
      `${key}${separator}\\"[REDACTED-ID]\\"`,
    )
    .replace(ESCAPED_SINGLE_QUOTED_IDENTIFIER_RE, (_match, key: string, separator: string) =>
      `${key}${separator}\\'[REDACTED-ID]\\'`,
    )
    .replace(DOUBLE_QUOTED_IDENTIFIER_RE, (_match, key: string, separator: string) =>
      `${key}${separator}"[REDACTED-ID]"`,
    )
    .replace(SINGLE_QUOTED_IDENTIFIER_RE, (_match, key: string, separator: string) =>
      `${key}${separator}'[REDACTED-ID]'`,
    )
    .replace(UNQUOTED_IDENTIFIER_RE, (_match, key: string, separator: string) =>
      `${key}${separator}[REDACTED-ID]`,
    )
    .replace(ESCAPED_DOUBLE_QUOTED_CREDENTIAL_RE, (_match, key: string, separator: string) =>
      `${key}${separator}\\"[REDACTED]\\"`,
    )
    .replace(ESCAPED_SINGLE_QUOTED_CREDENTIAL_RE, (_match, key: string, separator: string) =>
      `${key}${separator}\\'[REDACTED]\\'`,
    )
    .replace(DOUBLE_QUOTED_CREDENTIAL_RE, (_match, key: string, separator: string) =>
      `${key}${separator}"[REDACTED]"`,
    )
    .replace(SINGLE_QUOTED_CREDENTIAL_RE, (_match, key: string, separator: string) =>
      `${key}${separator}'[REDACTED]'`,
    )
    .replace(AUTH_HEADER_RE, "$1[REDACTED]")
    .replace(QUERY_CODE_RE, (_match, prefix: string, key: string, separator: string) =>
      `${prefix}${key}${separator}[REDACTED]`,
    )
    .replace(UNQUOTED_CREDENTIAL_RE, (_match, key: string, separator: string) =>
      `${key}${separator}[REDACTED]`,
    )
    .replace(JWT_RE, "[REDACTED-JWT]");
}

export function redactValue(value: unknown): unknown {
  if (value == null) return value;
  if (typeof value === "string") return redactString(value);
  if (Array.isArray(value)) return value.map(redactValue);
  if (typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (isSensitiveKey(k)) {
        out[k] = "[REDACTED]";
      } else {
        out[k] = redactValue(v);
      }
    }
    return out;
  }
  return value;
}

// For Errors and unknowns: redact deeply, then stringify, then redact again
// (catches anything the structural pass missed).
export function redactForLog(value: unknown): string {
  let raw: string;
  if (value instanceof Error) {
    raw = `${value.name}: ${value.message}`;
  } else if (typeof value === "string") {
    raw = value;
  } else {
    try { raw = JSON.stringify(redactValue(value)); } catch { raw = String(value); }
  }
  return redactString(raw);
}
