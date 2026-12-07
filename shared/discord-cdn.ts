export const DISCORD_CDN_HOSTNAMES = [
  "cdn.discordapp.com",
  "media.discordapp.net",
] as const;

export type DiscordCdnHostname = (typeof DISCORD_CDN_HOSTNAMES)[number];

export const DISCORD_CDN_PREFIXES = DISCORD_CDN_HOSTNAMES.map(
  (hostname) => `https://${hostname}/`,
) as readonly string[];

export function validateDiscordCdnUrl(rawUrl: string): URL {
  if (
    rawUrl.includes("\\") ||
    rawUrl.includes("\u0000") ||
    rawUrl.includes("\r") ||
    rawUrl.includes("\n")
  ) {
    throw new Error("attachment.url must not contain URL separators or control characters");
  }
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error("attachment.url must be a valid URL");
  }

  if (parsed.protocol !== "https:") {
    throw new Error("attachment.url must use https");
  }
  if (parsed.username || parsed.password) {
    throw new Error("attachment.url must not include credentials");
  }
  const authorityMatch = rawUrl.match(/^https:\/\/([^/?#]+)(?:[/?#]|$)/i);
  if (!authorityMatch) {
    throw new Error("attachment.url must start with allowed Discord CDN prefix");
  }
  if (authorityMatch?.[1]?.includes(":")) {
    throw new Error("attachment.url must not include a port");
  }

  const hostname = parsed.hostname.toLowerCase();
  if (!(DISCORD_CDN_HOSTNAMES as readonly string[]).includes(hostname)) {
    throw new Error("attachment.url must use Discord CDN hostname");
  }
  if (!DISCORD_CDN_PREFIXES.some((prefix) => rawUrl.startsWith(prefix))) {
    throw new Error("attachment.url must start with allowed Discord CDN prefix");
  }
  if (!DISCORD_CDN_PREFIXES.some((prefix) => parsed.toString().startsWith(prefix))) {
    throw new Error("attachment.url must start with allowed Discord CDN prefix");
  }

  return parsed;
}
