// The browser shims against the real Node modules. "crypto" (no "node:" prefix) is not aliased,
// so it is Node's own.
import * as real from "crypto";
import { describe, expect, it } from "vitest";
import * as shim from "../src/shims/node-crypto";

describe("node:crypto shim", () => {
  it("sha256 shim matches node:crypto", () => {
    for (const x of ["", "a", "admins\nops@example.com", "é😀"]) {
      expect(shim.createHash("sha256").update(x).digest("hex")).toBe(real.createHash("sha256").update(x).digest("hex"));
    }
  });
});
