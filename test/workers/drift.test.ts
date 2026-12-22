import { describe, expect, it } from "vitest";
import type { AccessApp } from "../../src/cloudflare/types.js";
import { workerDriftNotes } from "../../src/workers/drift.js";
import type { LiveWorker, WorkersObserved } from "../../src/workers/observe.js";
import { desiredWith, worker } from "./fake.js";

const live = (name: string, over: Partial<LiveWorker> = {}): LiveWorker => ({
  id: `id-${name}`,
  name,
  devHost: `${name}.team.workers.dev`,
  devOn: false,
  previewsOn: false,
  routes: [],
  ...over,
});
const observed = (over: Partial<WorkersObserved>): WorkersObserved => ({ zones: [], workers: [], domains: [], apps: [], records: {}, ...over });
const desired = desiredWith({ workers: [worker()] });
const notes = (over: Partial<WorkersObserved>) => workerDriftNotes(desired, observed(over));
const app = (destinations: object[], type = "self_hosted"): AccessApp => ({ id: "app-1", name: "hand made", type, destinations });

describe("workerDriftNotes", () => {
  it("is silent while every Worker has a file and there are no Pages projects", () => {
    expect(notes({ workers: [live("site-web", { devOn: true })] })).toEqual([]);
    expect(notes({ workers: [live("site-web")], pages: [] })).toEqual([]);
  });

  it("names every Worker with no file in one warning, sorted", () => {
    const d = notes({ workers: [live("zeta"), live("site-web"), live("alpha")] });
    expect(d).toEqual([{ level: "warning", code: "worker-no-file", message: expect.stringContaining("alpha, zeta") }]);
    expect(d[0]!.message).not.toContain("site-web");
  });

  it("counts a frozen file as a file", () => {
    const frozen = desiredWith({ workers: [worker({ frozen: true })] });
    expect(workerDriftNotes(frozen, observed({ workers: [live("site-web", { devOn: true })] }))).toEqual([]);
  });

  const open = (apps: AccessApp[], devOn = true) => notes({ workers: [live("zeta", { devOn }), live("alpha", { devOn })], apps }).find((d) => d.code === "worker-dev-open");

  it("names the Workers with an open workers.dev name in one warning, sorted", () => {
    expect(open([])).toMatchObject({ level: "warning", message: expect.stringContaining("alpha, zeta") });
    expect(open([], false)).toBeUndefined();
  });

  it.each([
    ["a public destination for the whole host", [{ type: "public", uri: "alpha.team.workers.dev" }]],
    ["a destination without a type", [{ uri: "Alpha.team.workers.dev/" }]],
    ["a destination for that Worker", [{ type: "worker", worker_id: "id-alpha" }]],
  ])("takes %s as a login on it", (_, destinations) => {
    expect(open([app(destinations)])!.message).not.toContain("alpha");
    expect(open([app(destinations)])!.message).toContain("zeta");
  });

  it("takes a wildcard as a login on every name it matches", () => {
    expect(open([app([{ type: "public", uri: "*.team.workers.dev" }])])).toBeUndefined();
  });

  it("takes the legacy domain fields as a login on it", () => {
    expect(open([{ id: "a", type: "self_hosted", domain: "alpha.team.workers.dev" }])!.message).not.toContain("alpha");
    expect(open([{ id: "a", type: "self_hosted", self_hosted_domains: ["alpha.team.workers.dev"] }])!.message).not.toContain("alpha");
  });

  it.each([
    ["only a path of the host", [app([{ type: "public", uri: "alpha.team.workers.dev/admin" }])]],
    ["a wildcard of another account", [app([{ type: "public", uri: "*.other.workers.dev" }])]],
    ["another Worker's destination", [app([{ type: "worker", worker_id: "id-zeta2" }])]],
    ["its previews only", [app([{ type: "preview_worker", worker_id: "id-alpha" }, { type: "all_preview_workers" }])]],
    ["a bookmark, which protects nothing", [app([{ type: "public", uri: "alpha.team.workers.dev" }], "bookmark")]],
  ])("does not take %s as a login on it", (_, apps) => {
    expect(open(apps)!.message).toContain("alpha");
  });

  it("names the Pages projects in one warning, sorted", () => {
    expect(notes({ pages: ["old-ui", "docs"] })).toEqual([{ level: "warning", code: "pages-project", message: expect.stringContaining("docs, old-ui") }]);
  });

  it("says when the Pages projects could not be read", () => {
    expect(notes({ pages: { error: "HTTP 403" } })).toEqual([{ level: "warning", code: "pages-unread", message: expect.stringContaining("HTTP 403") }]);
  });

  it("says nothing while the module isn't in use", () => {
    const off = desiredWith({ workers: [], base: [] });
    expect(workerDriftNotes(off, observed({ workers: [live("zeta", { devOn: true })], pages: ["docs"] }))).toEqual([]);
  });
});
