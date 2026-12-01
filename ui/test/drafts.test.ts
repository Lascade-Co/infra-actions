import { describe, expect, it } from "vitest";
import { clearDraft, draftAction, loadDraft, pendingDraft, saveDraft } from "../src/editor/drafts";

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

  it("a stored draft is pending only while its text differs from the file shown", () => {
    const s = memory();
    expect(pendingDraft(s, "droplets/a.yaml", "a", "name: b\n")).toBeNull();
    saveDraft(s, "droplets/a.yaml", d);
    expect(pendingDraft(s, "droplets/a.yaml", "a", "name: b\n")).toEqual({ draft: d, stale: false });
    expect(pendingDraft(s, "droplets/a.yaml", "b", "name: b\n")!.stale).toBe(true);
    expect(pendingDraft(s, "droplets/a.yaml", "a", d.text)).toBeNull();
  });
});

describe("draftAction", () => {
  const opened = "name: a\n";
  it("does nothing until the text moves off what the page opened with", () => {
    expect(draftAction({ text: opened, opened, touched: false, held: false })).toBe("skip");
    expect(draftAction({ text: "name: b\n", opened, touched: false, held: false })).toBe("save");
    expect(draftAction({ text: opened, opened, touched: true, held: false })).toBe("clear");
  });
  it("never saves over or clears an unresolved stored draft", () => {
    expect(draftAction({ text: "name: b\n", opened, touched: false, held: true })).toBe("skip");
    expect(draftAction({ text: "name: b\n", opened, touched: true, held: true })).toBe("skip");
    expect(draftAction({ text: opened, opened, touched: true, held: true })).toBe("skip");
  });
  it("saving resumes once the draft is restored or discarded", () => {
    expect(draftAction({ text: "name: b\n", opened, touched: true, held: false })).toBe("save");
  });
});
