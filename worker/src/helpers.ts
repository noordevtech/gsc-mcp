/** Small formatting helpers shared by the tools, matching the Python server's output. */

export function round(value: number, digits: number): number {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

/** "2024-01-02T15:04:05Z" -> "2024-01-02 15:04" (UTC), or the raw value if unparseable. */
export function formatDateTime(raw: string | undefined | null): string | null {
  if (!raw) return null;
  const parsed = new Date(raw);
  if (Number.isNaN(parsed.getTime())) return raw;
  const pad = (n: number) => String(n).padStart(2, "0");
  return (
    `${parsed.getUTCFullYear()}-${pad(parsed.getUTCMonth() + 1)}-${pad(parsed.getUTCDate())} ` +
    `${pad(parsed.getUTCHours())}:${pad(parsed.getUTCMinutes())}`
  );
}

/** "2024-01-02T15:04:05Z" -> "2024-01-02" (UTC), or the raw value if unparseable. */
export function formatDate(raw: string | undefined | null): string | null {
  if (!raw) return null;
  const parsed = new Date(raw);
  if (Number.isNaN(parsed.getTime())) return raw;
  return parsed.toISOString().slice(0, 10);
}

/** Today in UTC as YYYY-MM-DD. */
export function todayIso(): string {
  return new Date().toISOString().slice(0, 10);
}

/** `days` days before today, in UTC, as YYYY-MM-DD. */
export function daysAgoIso(days: number): string {
  return new Date(Date.now() - days * 86_400_000).toISOString().slice(0, 10);
}

/** GSC returns counts as strings on some fields; coerce them like Python's int(). */
export function toInt(value: string | number | undefined | null): number {
  if (value === undefined || value === null || value === "") return 0;
  const parsed = typeof value === "number" ? value : Number.parseInt(value, 10);
  return Number.isNaN(parsed) ? 0 : parsed;
}

export function clamp(value: number, min: number, max: number): number {
  return Math.min(Math.max(value, min), max);
}

/** Split a newline-separated list of URLs, dropping blanks. */
export function splitLines(raw: string): string[] {
  return raw
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** The 404 guidance the Python server returned for unknown properties. */
export function siteNotFoundError(siteUrl: string): string {
  const lines = [`Property '${siteUrl}' not found (404). Possible causes:\n`];
  lines.push(
    "1. The site_url doesn't exactly match what is in GSC. " +
      "Run list_properties to get the exact string to use.",
  );
  if (siteUrl.startsWith("sc-domain:")) {
    lines.push(
      "2. Domain properties require the service account to be explicitly added " +
        "under GSC Settings > Users and permissions for that specific domain property. " +
        "OAuth users must also have verified access to it.",
    );
  } else {
    lines.push(
      "2. If your property is a domain property (covers all subdomains), " +
        "the correct format is 'sc-domain:example.com', not a full URL.",
    );
  }
  lines.push("3. The authenticated account may not have access to this property.");
  return lines.join("\n");
}
