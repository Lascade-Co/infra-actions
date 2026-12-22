/** Compact JSON with lexical key order at every depth. The v1 schema uses ASCII
 * keys and strings, and finite numbers with ECMAScript's shortest encoding, as
 * in the agent's Go encoding/json. Never silently coerce a bad value to null. */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value === "boolean" || typeof value === "string" || Number.isFinite(value)) return JSON.stringify(value);
  if (Array.isArray(value)) return `[${Array.from(value, canonicalJson).join(",")}]`;
  if (typeof value === "object" && (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null)) {
    const fields = Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonicalJson((value as Record<string, unknown>)[key])}`);
    return `{${fields.join(",")}}`;
  }
  throw new TypeError("Expected plain JSON data with finite numbers");
}
