// Pure: matching a hostname against a pattern of Cloudflare's.

/**
 * `pattern` is the host, or a wildcard that covers it: `*` stands for any characters, dots too.
 * The host part of a route pattern and of an Access destination are both read this way (a route may
 * have a `*` where an Access wildcard may not, as in *example.com; it means the same).
 */
export const coversHost = (pattern: string, host: string): boolean =>
  new RegExp(`^${pattern.split("*").map((s) => s.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join(".*")}$`).test(host);

/** The host of an Access destination or a route pattern, lowercase: any scheme and path are left out. */
export const hostPart = (s: string): string => s.toLowerCase().replace(/^[^/]*:\/\//, "").split("/")[0]!;

/** An Access destination or a route pattern applies to some path of the hostname. */
export const servesHost = (pattern: string, host: string): boolean => coversHost(hostPart(pattern), host);

/** The DNS wildcards over a name, the closest first: *.b.example.com, *.example.com, ... for a.b.example.com. */
export function wildcardsOver(host: string): string[] {
  const labels = host.split(".");
  return labels.slice(1).map((_, i) => `*.${labels.slice(i + 1).join(".")}`);
}
