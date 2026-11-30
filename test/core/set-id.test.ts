import { describe, expect, it } from "vitest";
import { sshAccessSetId } from "../../src/cloudflare/bodies.js";
import { peopleSetId } from "../../src/core/naming.js";

describe("people set ids (SSH access sets, owner sets)", () => {
  it("keeps the SSH access set ids the live apps and target tags carry (pinned)", () => {
    expect(sshAccessSetId(["b@example.com", "A@example.com"])).toBe("af57dada4e91");
    expect(sshAccessSetId(["a@example.com"], "Example.com")).toBe("94af70f822e0");
  });

  it("is order-, case- and duplicate-insensitive, and equals the SSH set id of the same people", () => {
    const id = peopleSetId(["b@example.com", "A@example.com", "a@example.com"]);
    expect(id).toBe("af57dada4e91");
    expect(peopleSetId(["a@example.com", "b@example.com"])).toBe(id);
    expect(peopleSetId(["a@example.com"])).not.toBe(id);
  });
});
