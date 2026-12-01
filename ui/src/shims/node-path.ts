// Browser stand-in for node:path. Only src/core/loader.ts's readInfraDir uses join, and the UI
// never calls it.
export function join(..._parts: string[]): never {
  throw new Error("not available in the browser");
}
