// An open incident moves to a new live generation (a new agent version, new settings) instead of holding it back.
import { describe, expect, it } from "vitest";
import { SETTLE_MINUTES } from "../src/edge.js";
import { accountApi, blue, confirmed, engine, fixture, heartbeat, host, key, min, node, red, root, runtime, start, switches, target, web, worker } from "./runtime.js";

type Client = Parameters<Parameters<typeof runtime>[1]>[0];
type Service = ReturnType<typeof target>;

/** Generation 2 of `t`: every agent rotated, as for a new agent version, and whatever `change` changes. */
function next(t: Service, change: (t: Service) => void = () => {}): Service {
  const n = structuredClone(t);
  n.generation = 2;
  for (const x of n.nodes) if (x.version) x.configHash = heartbeat(x.node, 2).payload.configHash;
  change(n);
  return n;
}
const live = (change: (t: Service) => void = () => {}) => {
  const t = target("live");
  t.nodes[0]!.settings.incident.recovery_minutes = 2;
  t.nodes[0]!.settings.checks.container_restart = { enabled: true, severity: "major" };
  change(t);
  return t;
};
const linked = (t: Service) => { t.nodes.push({ ...structuredClone(t.nodes[0]!), node, configHash: heartbeat(node).payload.configHash }); };
/** The new agents are installed and beat; the old generation still serves. */
async function install({ prepare, event }: Client, at: number, names = [root]) {
  await prepare(2, at);
  for (const n of names) expect((await event(heartbeat(n, 2, at), key(n, 2))).status).toBe(200);
}
async function activate({ command }: Client, at: number, names = [root]) {
  return (await command("activate", 2, root, switches(2, names, at))).status;
}
const drain = async ({ control }: Client, at: number, n = 6) => { for (let i = 0; i < n; i++) await control("alarm", at); };
const kinds = ({ calls }: Client) => calls.map((e) => [e.generation, e.kind]);
const lost = (at: number, active: boolean, task = "loss", name = root) => ({ ...host(at, active, name), id: `restart:${task}:${at}:${active}`,
  payload: { signal: "container_restart", active, workload: "app/web", taskId: task, ...(active ? { exitCode: 137 } : {}) } });
function edge(at: number, failed: boolean, names = [root, blue, red]) {
  return { v: 1, id: `edge:${at}`, kind: "edge", service: root, node: root, at, payload: { minute: at - min, quality: "complete",
    hosts: names.map((name) => ({ name, topRoutes: [], ok: failed ? 0 : 20, failed: failed ? 20 : 0, app4xx: 0, blocked: 0, rateLimited: 0, aborted: 0 })) } };
}
/** The cron that judges the minutes closing at `closed`. */
const collect = async ({ control, status }: Client, closed: number[], failed: boolean) => {
  const { generation, revision } = await status();
  return control("edge", closed.at(-1)! + SETTLE_MINUTES * min, [generation, revision, { recent: closed.map((at) => edge(at, failed)), baseline: [], issues: [] }]);
};

describe("an open incident and a new live generation", () => {
  it("moves with its call, and the new generation stops the call and resolves the same incident", async () => {
    const t = live();
    await runtime({ bindings: fixture([t, next(t)]) }, async (c) => {
      await c.activate(); await c.event(host()); await drain(c, start);
      expect(kinds(c)).toEqual([[1, "open"], [1, "page"]]);
      const at = start + min;
      await install(c, at);
      expect(await activate(c, at)).toBe(200);
      await c.evict();
      expect(await c.status()).toMatchObject({ generation: 2, incidentGeneration: 1, activeSeverity: "major", pendingSeverity: "major",
        openIncident: true, suspended: false, queued: 0, outboundPages: 1 });
      // Still failing: neither a second incident nor a second call.
      expect((await c.event(host(at + 1), key(root, 2))).status).toBe(200);
      await drain(c, at + 1);
      expect(kinds(c)).toEqual([[1, "open"], [1, "page"]]);
      await c.control("advance", at + min);
      expect((await c.event(host(at + min, false), key(root, 2))).status).toBe(200);
      await drain(c, at + min); await drain(c, at + 4 * min);
      expect(kinds(c)).toEqual([[1, "open"], [1, "page"], [1, "cancel"], [1, "note"], [1, "resolve"]]);
      expect(await c.status()).toMatchObject({ openIncident: false, activeSeverity: null, queued: 0 });
      // The next failure is a new incident.
      await c.control("advance", at + 5 * min);
      expect((await c.event(host(at + 5 * min), key(root, 2))).status).toBe(200);
      await drain(c, at + 5 * min);
      expect(kinds(c).slice(5)).toEqual([[2, "open"], [2, "page"]]);
    });
  });

  it("moves an incident that a person closed unnoticed; the next change finds the closure", async () => {
    let closed = false;
    const t = live();
    await runtime({ bindings: fixture([t, next(t)]), provider: async ({ effect }) => closed ? { ...confirmed, resolved: true }
      : { ...confirmed, pageId: "page-1", ...(effect?.kind === "page" ? { ack: { severity: "major", notificationId: effect.id } } : {}) } }, async (c) => {
      await c.activate(); await c.event(host()); await drain(c, start);
      expect(await c.status()).toMatchObject({ pendingSeverity: null, openIncident: true });
      closed = true;
      const at = start + min;
      await install(c, at);
      expect(await activate(c, at)).toBe(200);
      expect(await c.status()).toMatchObject({ generation: 2, openIncident: true });
      const sent = c.calls.length;
      expect((await c.event(lost(at + 1, true), key(root, 2))).status).toBe(200);
      await drain(c, at + 1, 1);
      expect(c.calls.slice(sent).map((e) => [e.generation, e.kind])).toEqual([[1, "note"]]);
      closed = false;
      // What the person saw stays quiet. The lost container is new to them, so it opens an incident of its own.
      await drain(c, at + 1);
      expect(kinds(c).slice(sent + 1, sent + 3)).toEqual([[2, "open"], [2, "page"]]);
      expect(JSON.stringify(c.calls.slice(sent + 1))).not.toContain("memory_high");
    });
  });

  it("sends what was still queued once, from the new generation", async () => {
    const t = live();
    await runtime({ bindings: fixture([t, next(t)]) }, async (c) => {
      await c.activate(); await c.event(host());
      const at = start + min;
      await install(c, at);
      expect(await activate(c, at)).toBe(200);
      expect(await c.status()).toMatchObject({ generation: 2, queued: 2 });
      expect(await c.control("wake", at)).not.toBeNull();
      await drain(c, at);
      expect(kinds(c)).toEqual([[1, "open"], [1, "page"]]);
    });
  });

  it("looks up a create whose answer was lost, and never repeats it", async () => {
    const t = live();
    await runtime({ bindings: fixture([t, next(t)]), provider: async ({ effect }) => effect?.kind === "open" ? { disposition: "uncertain" }
      : { ...confirmed, pageId: "page-1" } }, async (c) => {
      await c.activate(); await c.event(host()); await c.control("alarm");
      const at = start + min;
      await install(c, at);
      expect(await activate(c, at)).toBe(200);
      await drain(c, at);
      expect(kinds(c)).toEqual([[1, "open"], [1, "page"]]);
      expect(c.lookups).toEqual([c.calls[0]!.id]);
    });
  });

  it("drops the answer to a send that was in flight during the switch, then looks it up", async () => {
    const t = live();
    let sending = () => {}, answer = () => {};
    const sent = new Promise<void>((done) => { sending = done; }), held = new Promise<void>((done) => { answer = done; });
    await runtime({ bindings: fixture([t, next(t)]), provider: async ({ effect }) => {
      if (effect?.kind === "open") { sending(); await held; }
      return { ...confirmed, pageId: "page-1" };
    } }, async (c) => {
      const at = start + min;
      await c.activate(); await c.event(host());
      await install(c, at);
      const flight = c.control("alarm", at);
      await sent;
      expect(await activate(c, at)).toBe(200);
      answer(); await flight;
      expect(await c.status()).toMatchObject({ generation: 2, queued: 2 });
      await drain(c, at + min);
      expect(kinds(c)).toEqual([[1, "open"], [1, "page"]]);
      expect(c.lookups).toEqual([c.calls[0]!.id]);
    });
  });

  it("hears a recovery that a switched agent reports before the activation, and one from before it that arrives after", async () => {
    const t = live();
    await runtime({ bindings: fixture([t, next(t)]) }, async (c) => {
      await c.activate(); await c.event(host()); await c.event(lost(start, true)); await drain(c, start);
      const at = start + min;
      await install(c, at);
      expect((await c.event(host(at, false), key(root, 2))).status).toBe(200);
      await c.control("advance", at + min);
      expect((await c.event(heartbeat(root, 2, at + min), key(root, 2))).status).toBe(200);
      expect(await activate(c, at)).toBe(200);
      expect(await c.status()).toMatchObject({ generation: 2, activeSeverity: "major", recoveredAt: null });
      expect((await c.event(lost(at + 1, false), key(root, 2))).status).toBe(200);
      expect(await c.status()).toMatchObject({ activeSeverity: null, recoveredAt: at + min });
      await drain(c, at + min); await drain(c, at + 4 * min);
      expect(kinds(c).at(-1)).toEqual([1, "resolve"]);
    });
  });

  it("ends an agent's raised silence with its first beat on the new generation", async () => {
    const t = live((t) => { linked(t); for (const n of t.nodes) n.settings.checks.agent_silent = { enabled: true, severity: "major", minutes: 2 }; });
    await runtime({ bindings: fixture([t, next(t)]) }, async (c) => {
      await c.activate(1, [root, node]);
      await c.control("advance", start + 2 * min - 1);
      expect((await c.event(heartbeat(root, 1, start + 2 * min - 1))).status).toBe(200);
      await drain(c, start + 2 * min);
      expect(await c.status()).toMatchObject({ activeSeverity: "major" });
      const at = start + 3 * min;
      await install(c, at, [root, node]);
      expect(await activate(c, at, [root, node])).toBe(200);
      await c.control("advance", at + min);
      for (const n of [root, node]) expect((await c.event(heartbeat(n, 2, at + min), key(n, 2))).status).toBe(200);
      expect(await c.status()).toMatchObject({ generation: 2, activeSeverity: null });
      // Silence is watched as before.
      await c.control("alarm", at + 3 * min + 1);
      expect(await c.status()).toMatchObject({ activeSeverity: "major" });
    });
  });

  it("ends silence raised on the new generation with the old agent's first beat after a restore", async () => {
    const t = live((t) => { linked(t); for (const n of t.nodes) n.settings.checks.agent_silent = { enabled: true, severity: "major", minutes: 2 }; });
    await runtime({ bindings: fixture([t, next(t)]) }, async (c) => {
      await c.activate(1, [root, node]);
      const at = start + min;
      await install(c, at, [root, node]);
      expect(await activate(c, at, [root, node])).toBe(200);
      await c.control("advance", at + 2 * min - 1);
      expect((await c.event(heartbeat(root, 2, at + 2 * min - 1), key(root, 2))).status).toBe(200);
      await drain(c, at + 2 * min);
      expect((await c.command("restore", 2)).status).toBe(200);
      expect(await c.status()).toMatchObject({ generation: 1, activeSeverity: "major", openIncident: true });
      await c.control("advance", at + 3 * min);
      for (const n of [root, node]) expect((await c.event(heartbeat(n, 1, at + 3 * min), key(n))).status).toBe(200);
      expect(await c.status()).toMatchObject({ activeSeverity: null });
    });
  });

  it("judges the settled minutes the old generation had not reached yet", async () => {
    const t = web(live());
    await runtime({ bindings: fixture([t, next(t)]) }, async (c) => {
      await c.activate();
      expect(await collect(c, [start + min], true)).toBe(true);
      const at = start + (SETTLE_MINUTES + 1) * min;
      await drain(c, at);
      expect(await c.status()).toMatchObject({ activeSeverity: "critical" });
      await install(c, at);
      expect(await activate(c, at)).toBe(200);
      // Both minutes closed before the activation.
      expect(await collect(c, [start + min, start + 2 * min], false)).toBe(true);
      expect(await c.status()).toMatchObject({ generation: 2, activeSeverity: null, recoveredAt: start + 2 * min });
      await drain(c, at + min);
      expect(await collect(c, [3, 4].map((n) => start + n * min), false)).toBe(true);
      await drain(c, at + 2 * min);
      expect(kinds(c).at(-1)).toEqual([1, "resolve"]);
      expect(c.calls.filter((e) => e.kind === "open")).toHaveLength(1);
    });
  });

  it("moves a Worker's failing job, whose next success ends it", async () => {
    const clock = { now: start }, api = accountApi(clock);
    const t = worker("live"), at = start + 20 * min;
    api.status = (minute) => minute < 20 ? "scriptThrewException" : "success";
    await runtime({ bindings: fixture([t, { ...structuredClone(t), generation: 2 }]), analytics: (r) => api.analytics(r), schedules: (w) => api.schedules(w) }, async (c) => {
      const cron = async (now: number) => { clock.now = now; await c.control("cron", now, undefined, engine); };
      const fire = async (now: number) => { for (let i = 0; i < 6; i++) await c.control("alarm", now, undefined, engine); };
      await c.activateWorker();
      for (let n = 0; n <= 19; n++) await cron(start + n * min);
      await fire(at);
      expect(await c.status(engine)).toMatchObject({ activeSeverity: "major", openIncident: true });
      await c.activateWorker(2, at);
      expect(await c.status(engine)).toMatchObject({ generation: 2, incidentGeneration: 1, activeSeverity: "major", openIncident: true });
      for (let n = 21; n <= 70; n++) await cron(start + n * min);
      await fire(start + 71 * min);
      expect(kinds(c).filter(([, kind]) => kind === "open" || kind === "page" || kind === "resolve")).toEqual([[1, "open"], [1, "page"], [1, "resolve"]]);
    });
  });

  it("pages the new people for what comes next, on the same incident", async () => {
    const policies: unknown[] = [];
    const t = live((t) => { t.nodes[0]!.settings.checks.container_restart!.severity = "critical"; });
    const n = next(t, (n) => { n.routing!.critical.policyId = "policy-new"; n.owners = ["user-1"]; });
    await runtime({ bindings: fixture([t, n]), provider: async ({ effect, context }) => {
      if (effect?.kind === "page") policies.push([effect.severity, context.routing[effect.severity].policyId]);
      return { ...confirmed, pageId: `page-${policies.length}` };
    } }, async (c) => {
      await c.activate(); await c.event(host()); await drain(c, start);
      const at = start + min;
      await install(c, at);
      expect(await activate(c, at)).toBe(200);
      expect((await c.event(lost(at, true), key(root, 2))).status).toBe(200);
      await drain(c, at);
      expect(kinds(c)).toEqual([[1, "open"], [1, "page"], [1, "cancel"], [1, "note"], [1, "page"]]);
      expect(policies).toEqual([["major", "policy-major"], ["critical", "policy-new"]]);
    });
  });

  it.each<[string, (t: Service) => void, (n: Service) => void, "host" | "edge" | "node"]>([
    ["the check is off", () => {}, (n) => { n.nodes[0]!.settings.checks.memory_high!.enabled = false; }, "host"],
    ["the check is gone", () => {}, (n) => { delete n.nodes[0]!.settings.checks.memory_high; }, "host"],
    ["a source is off", (t) => { t.nodes[0]!.settings.diagnostics.docker_events = true; }, (n) => { n.nodes[0]!.settings.diagnostics.docker_events = false; }, "host"],
    ["the server left", linked, (n) => { n.nodes.pop(); }, "node"],
    ["a hostname left", web, (n) => { n.hosts.pop(); }, "edge"],
    ["the site check is off", web, (n) => { n.nodes[0]!.settings.checks.http_unavailable!.enabled = false; }, "edge"],
    ["severities have other ids", () => {}, (n) => { n.routing!.major.alertSeverityId = "alert-other"; }, "host"],
  ])("refuses the switch and keeps the incident where it is when %s", async (_, before, after, failure) => {
    const t = live(before), n = next(t, after), names = n.nodes.map((x) => x.node);
    await runtime({ bindings: fixture([t, n]) }, async (c) => {
      await c.activate(1, t.nodes.map((x) => x.node));
      if (failure === "edge") expect(await collect(c, [start + min], true)).toBe(true);
      else expect((await c.event(host(start, true, failure === "node" ? node : root), key(failure === "node" ? node : root))).status).toBe(200);
      const at = start + (SETTLE_MINUTES + 1) * min;
      await drain(c, at);
      await install(c, at, names);
      const sent = c.calls.length;
      expect(await activate(c, at, names)).toBe(409);
      await drain(c, at);
      expect(c.calls).toHaveLength(sent);
      expect(await c.status()).toMatchObject({ generation: 1, openIncident: true, suspended: false, candidate: { generation: 2 } });
    });
  });

  it("refuses when the workload is no longer followed, and allows hostnames to change under a server's incident", async () => {
    const t = web(live());
    await runtime({ bindings: fixture([t, next(t, (n) => { n.nodes[0]!.workloads = ["app/other"]; })]) }, async (c) => {
      await c.activate(); await c.event(lost(start, true)); await drain(c, start);
      await install(c, start + min);
      expect(await activate(c, start + min)).toBe(409);
    });
    await runtime({ bindings: fixture([t, next(t, (n) => { n.hosts.pop(); })]) }, async (c) => {
      await c.activate(); await c.event(lost(start, true)); await drain(c, start);
      await install(c, start + min);
      expect(await activate(c, start + min)).toBe(200);
      expect(await c.status()).toMatchObject({ generation: 2, openIncident: true });
    });
  });

  it("goes back with a restore, and resolves there", async () => {
    const t = live();
    await runtime({ bindings: fixture([t, next(t)]) }, async (c) => {
      await c.activate(); await c.event(host()); await drain(c, start);
      const at = start + min;
      await install(c, at);
      expect(await activate(c, at)).toBe(200);
      expect((await c.command("restore", 2)).status).toBe(200);
      expect(await c.status()).toMatchObject({ generation: 1, incidentGeneration: 1, activeSeverity: "major", openIncident: true, suspended: false, queued: 0 });
      await c.control("advance", at + min);
      expect((await c.event(host(at + min, false))).status).toBe(200);
      await drain(c, at + min); await drain(c, at + 4 * min);
      expect(kinds(c)).toEqual([[1, "open"], [1, "page"], [1, "cancel"], [1, "note"], [1, "resolve"]]);
    });
  });
});

describe("a switch in the middle of any sequence", () => {
  // The same evidence, with and without the switch, must tell a person exactly the same.
  const random = (seed: number) => () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648; };
  const t = web(live((t) => {
    linked(t);
    for (const n of t.nodes) {
      n.settings.checks.restart_loop = { enabled: true, severity: "critical", restarts: 3, window_minutes: 10 };
      n.settings.checks.flapping = { enabled: true, severity: "critical", failures: 3, window_minutes: 30 };
    }
  }));
  t.nodes[1]!.settings.incident.recovery_minutes = 2;
  const run = async (seed: number, switchAt: number | null) => {
    const told: unknown[] = [];
    await runtime({ bindings: fixture([t, next(t)]) }, async (c) => {
      const pick = random(seed);
      await c.activate(1, [root, node]);
      let generation = 1, task = 0, siteDown = false;
      const open = new Map<string, () => object>();
      for (let n = 1; n <= 16; n++) {
        const at = start + n * min;
        await c.control("advance", at);
        for (const name of [root, node]) expect((await c.event(heartbeat(name, generation, at), key(name, generation))).status).toBe(200);
        for (const name of [root, node]) {
          const roll = pick(), id = `${name}:memory`;
          if (roll < 0.25) {
            const down = !open.has(id);
            expect((await c.event(host(at + 1, down, name), key(name, generation))).status).toBe(200);
            if (down) open.set(id, () => ({})); else open.delete(id);
          } else if (roll < 0.5) {
            const tid = `task-${++task}`;
            expect((await c.event(lost(at + 2, true, tid, name), key(name, generation))).status).toBe(200);
            if (pick() < 0.7) expect((await c.event(lost(at + 3, false, tid, name), key(name, generation))).status).toBe(200);
          }
        }
        if (pick() < 0.25) siteDown = !siteDown;
        if (n > SETTLE_MINUTES) {
          const s = await c.status(), closed = at - SETTLE_MINUTES * min;
          expect(await c.control("edge", at, [s.generation, s.revision, { recent: [edge(closed, siteDown)], baseline: [], issues: [] }])).toBe(true);
        }
        if (pick() < 0.8) await drain(c, at + 4, 8);
        if (n === switchAt) {
          expect((await c.status()).openIncident).toBe(true);
          await c.control("advance", at + 5);
          expect((await c.command("prepare", 2)).status).toBe(200);
          await c.control("advance", at + 6);
          for (const name of [root, node]) expect((await c.event(heartbeat(name, 2, at + 6), key(name, 2))).status).toBe(200);
          expect((await c.command("activate", 2, root, switches(2, [root, node], at + 6))).status).toBe(200);
          generation = 2;
        }
      }
      await drain(c, start + 17 * min, 20);
      told.push(...c.calls.map(({ mode: _, ...e }) => e));
    });
    return told;
  };
  it.each([1, 2, 3, 4, 5, 6, 7, 8])("tells a person exactly the same (sequence %i)", async (seed) => {
    const plain = await run(seed, null);
    // Switch at the first minute from which an incident is open.
    let at: number | undefined;
    for (let n = 4 + seed % 5; n <= 12 && at === undefined; n++) {
      const switched = await run(seed, n).catch((e: Error) => { if (/openIncident|to be true/.test(e.message)) return undefined; throw e; });
      if (switched) { expect(switched).toEqual(plain); at = n; }
    }
    expect(at).toBeDefined();
  });
});
