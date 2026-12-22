// Pure: what a Worker file asks for. So far only the matching of access's host patterns.
// The UI runs this in the browser too, so it imports nothing Node-only.

/** A pattern is "*" (every name), *.<suffix> (names under the suffix, not the suffix itself) or a hostname. */
export function patternMatches(pattern: string, hostname: string): boolean {
  if (pattern === "*") return true;
  return pattern.startsWith("*.") ? hostname.endsWith(pattern.slice(1)) : pattern === hostname;
}

/** The most specific of the patterns that match: the hostname itself, then the longest suffix, then "*". */
export function bestPattern(patterns: readonly string[], hostname: string): string | undefined {
  const matching = patterns.filter((p) => patternMatches(p, hostname));
  // The suffixes that match one name are nested, so the longest pattern is the narrowest.
  return matching.find((p) => p === hostname) ?? matching.sort((a, b) => b.length - a.length)[0];
}
