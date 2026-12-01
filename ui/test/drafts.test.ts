import { describe, expect, it } from "vitest";
import { clearDraft, loadDraft, saveDraft } from "../src/editor/drafts";

function memory(): Storage {
  const m = new Map<string, string>();
  return {
    getItem: (k) => m.get(k) ?? null,
    setItem: (k, v) => void m.set(k, v),
    removeItem: (k) => void m.delete(k),
    clear: () => m.clear(),
    key: (i) => [...m.keys()][i] ?? null,
    get length() {
      return m.size;
    },
  };
}
const throwing = (): Storage =>
  new Proxy({} as Storage, {
    get: () => () => {
      throw new Error("blocked");
    },
  });
const d = { text: "name: a\n", baseSha: "a", savedAt: "2026-01-01T00:00:00Z" };

describe("drafts", () => {
  it("drafts survive a throwing storage", () => {
    const s = throwing();
    expect(() => saveDraft(s, "droplets/a.yaml", d)).not.toThrow();
    expect(loadDraft(s, "droplets/a.yaml", "a")).toBeNull();
    expect(() => clearDraft(s, "droplets/a.yaml")).not.toThrow();
  });

  it("works without storage", () => {
    expect(() => saveDraft(undefined, "p", d)).not.toThrow();
    expect(loadDraft(undefined, "p", null)).toBeNull();
  });

  it("round-trips per path and clears", () => {
    const s = memory();
    saveDraft(s, "droplets/a.yaml", d);
    expect(loadDraft(s, "droplets/b.yaml", "a")).toBeNull();
    expect(loadDraft(s, "droplets/a.yaml", "a")).toEqual({ draft: d, stale: false });
    clearDraft(s, "droplets/a.yaml");
    expect(loadDraft(s, "droplets/a.yaml", "a")).toBeNull();
  });

  it("stale draft is flagged", () => {
    const s = memory();
    saveDraft(s, "p", d);
    expect(loadDraft(s, "p", "b")?.stale).toBe(true);
    expect(loadDraft(s, "p", null)?.stale).toBe(true);
  });

  it("ignores a malformed stored value", () => {
    const s = memory();
    s.setItem("infra-ui:draft:p", "{not json");
    expect(loadDraft(s, "p", "a")).toBeNull();
    s.setItem("infra-ui:draft:p", JSON.stringify({ text: 1 }));
    expect(loadDraft(s, "p", "a")).toBeNull();
  });
});
