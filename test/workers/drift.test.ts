import { describe, expect, it } from "vitest";
import type { AccessApp, AccessPolicy, AccessRule } from "../../src/cloudflare/types.js";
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

  describe("the policies of the most specific app decide", () => {
    const policy = (decision: AccessPolicy["decision"], ...include: AccessRule[]): AccessPolicy => ({ name: "p", decision, include });
    const staff = policy("allow", { email_domain: { domain: "example.com" } });
    const bypassAll = policy("bypass", { everyone: {} });
    const exact = [{ type: "public", uri: "alpha.team.workers.dev" }];
    const wild = [{ type: "public", uri: "*.team.workers.dev" }];
    const narrower = [{ type: "public", uri: "alpha*.team.workers.dev" }];
    const byWorker = [{ type: "worker", worker_id: "id-alpha" }];
    const guarded = (destinations: object[], ...policies: AccessPolicy[]): AccessApp => ({ ...app(destinations), policies });
    /** Whether alpha, with its workers.dev name on, is warned about. */
    const warned = (...apps: AccessApp[]) => !!open(apps)?.message.includes("alpha");

    it.each([
      ["a bypass for everyone on the exact host", true, [guarded(exact, bypassAll)]],
      ["a bypass for everyone beside a login", true, [guarded(exact, staff, bypassAll)]],
      ["such a bypass under a wildcard login", true, [guarded(wild, staff), guarded(exact, bypassAll)]],
      ["such a bypass under a wildcard login, on a longer wildcard", true, [guarded(wild, staff), guarded(narrower, bypassAll)]],
      ["such a bypass over a Worker destination's login", true, [guarded(byWorker, staff), guarded(wild, bypassAll)]],
      ["such a bypass on the Worker's destination alone", true, [guarded(byWorker, bypassAll)]],
      ["one open app of two equally specific ones", true, [guarded(exact, staff), guarded(exact, bypassAll)]],
      ["a login over a wildcard's bypass", false, [guarded(wild, bypassAll), guarded(exact, staff)]],
      ["a public login over a Worker destination's bypass", false, [guarded(byWorker, bypassAll), guarded(wild, staff)]],
      ["a bypass for an IP range only", false, [guarded(exact, policy("bypass", { ip: { ip: "192.0.2.0/24" } }), staff)]],
      ["everyone let in by a login, not a bypass", false, [guarded(exact, policy("allow", { everyone: {} }))]],
      ["no policies, which lets nobody in", false, [guarded(exact)]],
    ])("%s: warns %s", (_, expected, apps) => {
      expect(warned(...apps)).toBe(expected);
    });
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
