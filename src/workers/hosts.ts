// Pure: matching a hostname against a pattern of Cloudflare's.

/**
 * `pattern` is the host, or a wildcard that covers it: `*` stands for any characters, dots too.
 * The host part of a route pattern and of an Access destination are both read this way (a route may
 * have a `*` where an Access wildcard may not, as in *example.com; it means the same).
 */
export const coversHost = (pattern: string, host: string): boolean =>
  new RegExp(`^${pattern.split("*").map((s) => s.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join(".*")}$`).test(host);
