import { describe, expect, it } from "vitest";
import { deleteFileUrl, editFileUrl, historyUrl, newFileUrl } from "../src/editor/links";

describe("github links", () => {
  it("newFileUrl encodes value", () => {
    const r = newFileUrl("example-org/infra", "droplets/a.example.com.yaml", "name: a.example.com\nrepo: https://github.com/example-org/app\nssh: [x]\n");
    expect(r.prefilled).toBe(true);
    expect(r.url).toContain("https://github.com/example-org/infra/new/main?filename=droplets%2Fa.example.com.yaml");
    expect(r.url).toContain("&value=");
    expect(r.url).toContain("%0A");
    expect(r.url).not.toContain("\n");
  });

  it("newFileUrl falls back when too long", () => {
    const r = newFileUrl("example-org/infra", "droplets/a.example.com.yaml", "x".repeat(9000));
    expect(r.prefilled).toBe(false);
    expect(r.url).not.toContain("value=");
    expect(r.url).toContain("filename=droplets%2Fa.example.com.yaml");
  });

  it("falls back when escaping makes the value too long", () => {
    expect(newFileUrl("o/r", "p.yaml", "\n".repeat(3000)).prefilled).toBe(false);
  });

  it("edit, delete and history urls", () => {
    const p = "droplets/a.example.com.yaml";
    expect(editFileUrl("example-org/infra", p)).toBe(`https://github.com/example-org/infra/edit/main/${p}`);
    expect(deleteFileUrl("example-org/infra", p)).toBe(`https://github.com/example-org/infra/delete/main/${p}`);
    expect(historyUrl("example-org/infra", p)).toBe(`https://github.com/example-org/infra/commits/main/${p}`);
  });
});
