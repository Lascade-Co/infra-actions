import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

// Only the range forms used by this lock file: caret, >=, and ||. Anything else fails loudly.
function accepts(range: string, version: string): boolean {
  const [major = 0, minor = 0, patch = 0] = version.split(".").map(Number);
  const at = (m: number, n: number, p: number) => major > m || (major === m && (minor > n || (minor === n && patch >= p)));
  return range.split("||").some((part) => {
    const text = part.trim();
    const match = /^(\^|>=)(\d+)(?:\.(\d+))?(?:\.(\d+))?$/.exec(text);
    if (!match) throw new Error(`unsupported range: ${text}`);
    const [, op, a, b = "0", c = "0"] = match;
    return at(Number(a), Number(b), Number(c)) && (op === ">=" || major === Number(a));
  });
}

const read = (name: string) => JSON.parse(readFileSync(new URL(`../${name}`, import.meta.url), "utf8")) as {
  engines?: { node?: string };
  packages?: Record<string, { engines?: { node?: string } }>;
};

describe("package engines", () => {
  it("accepts only Node releases that every locked build tool accepts", () => {
    const declared = read("package.json").engines?.node;
    const lock = read("package-lock.json").packages!;
    const tools = ["vitest", "vite", "wrangler", "typescript"].map((name) => lock[`node_modules/${name}`]?.engines?.node);
    expect(declared).toBeTruthy();
    expect(tools.every(Boolean)).toBe(true);
    const sample = ["20.19.0", "22.11.0", "22.12.0", "22.18.0", "23.0.0", "24.0.0", "25.0.0", "26.0.0"];
    for (const version of sample.filter((v) => accepts(declared!, v))) {
      for (const range of tools) expect(accepts(range!, version), `${version} against ${range}`).toBe(true);
    }
    expect(sample.filter((v) => accepts(declared!, v))).toEqual(["22.12.0", "22.18.0", "24.0.0", "26.0.0"]);
    expect(read("package-lock.json").packages![""]?.engines?.node).toBe(declared);
  });
});
