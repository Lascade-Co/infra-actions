import { Response, type Request } from "miniflare";
import { describe, expect, it } from "vitest";
import providerFixture from "./fixtures/oneuptime.json" with { type: "json" };
import { compare } from "../../src/monitoring/shadow-report.js";
import { SETTLE_MINUTES } from "../src/edge.js";
import { upcoming, wakeTime, type Active, type Intent, type ShadowPage } from "../src/storage.js";
import { account, accountApi, blue, confirmed, engine, fixture, hash, heartbeat, host, key, min, node, read, red, root, runtime, start, switches, target, web, worker } from "./runtime.js";

type Client = Parameters<Parameters<typeof runtime>[1]>[0];

function sharedPair(mode: "live" | "shadow", mixed = false) {
  const first = target(mode);
  first.nodes[0]!.settings.checks.agent_silent = { enabled: true, severity: "critical", minutes: 2 };
  const second = { ...structuredClone(first), generation: 2 };
  if (mixed) {
    first.nodes.push(target(mode, 1, node).nodes[0]!);
    second.nodes.push(target(mode, 2, node).nodes[0]!);
  }
  const env = fixture([first, second]);
  env.MONITORING_VERIFIERS = env.MONITORING_VERIFIERS.replace(hash(key(root, 2)), hash(key()));
  return env;
}

it.each([false, true])("retains new shared failures, recovery clocks and the latest silence deadline through restore (mixed: %s)", async (mixed) => {
  await runtime({ bindings: sharedPair("shadow", mixed) }, async ({ activate, command, event, status, control, evict }) => {
    await activate(1, mixed ? [root, node] : [root]);
    const at = start + min;
    await control("advance", at - 1);
    expect((await command("prepare", 2)).status).toBe(200);
    await control("advance", at);
    expect((await event(heartbeat(root, 1, at))).status).toBe(200);
    if (mixed) expect((await event(heartbeat(node, 2, at), key(node, 2))).status).toBe(200);
    expect((await command("activate", 2, root, mixed ? switches(2, [node], at) : [])).status).toBe(200);
    expect(await control("wake", at)).toBe(at + 2 * min);
    const failure = host(at);
    expect((await event(failure)).status).toBe(200);
    await control("advance", at + min);
    expect((await event(heartbeat(root, 1, at + min))).status).toBe(200);
    expect((await command("restore", 2)).status).toBe(200);
    await evict();
    expect((await event(failure)).status).toBe(200);
    const restored = await status();
    expect(restored).toMatchObject({ generation: 1, highWater: 2, activeSeverity: "major", incidentGeneration: 1,
      heartbeats: { [root]: { at: at + min } }, shadow: { open: 0, page: 0 } });
    if (mixed) expect(restored.heartbeats[node]).toMatchObject({ at: start, bootId: "boot-1" });
    expect(await control("wake", at + min)).toBe(at + 3 * min);
    await control("alarm", at + 2 * min);
    expect((await status()).activeSeverity).toBe("major");
    expect((await event(host(at + 2 * min, false))).status).toBe(200);
    expect(await status()).toMatchObject({ activeSeverity: null, recoveredAt: at + 2 * min });
    await control("alarm", at + 3 * min);
    expect((await status()).activeSeverity).toBe("critical");
  });
});

it("moves unresolved live work back on a shared rollback instead of suspending or duplicating its incident", async () => {
  await runtime({ bindings: sharedPair("live") }, async ({ activate, command, event, control, status, calls }) => {
    await activate();
    expect((await command("prepare", 2)).status).toBe(200);
    await control("advance", start + min);
    expect((await event(heartbeat(root, 1, start + min))).status).toBe(200);
    expect((await command("activate", 2)).status).toBe(200);
    expect((await event(host(start + min))).status).toBe(200);
    expect((await command("restore", 2)).status).toBe(200);
    expect(await status()).toMatchObject({ generation: 1, activeSeverity: "major", suspended: false, queued: 2 });
    await control("alarm", start + min); await control("alarm", start + min);
    expect(calls.map((c) => c.kind)).toEqual(["open", "page"]);
  });
});

it("holds an indivisible incident instead of carrying a rotated node's failure across a partial switch", async () => {
  await runtime({ bindings: sharedPair("shadow", true) }, async ({ activate, command, event, control, status }) => {
    await activate(1, [root, node]);
    expect((await command("prepare", 2)).status).toBe(200);
    await control("advance", start + min);
    expect((await event(heartbeat(root, 1, start + min))).status).toBe(200);
    expect((await event(heartbeat(node, 2, start + min), key(node, 2))).status).toBe(200);
    expect((await event(host(start + min, true, node), key(node))).status).toBe(200);
    expect((await command("activate", 2, root, switches(2, [node], start + min))).status).toBe(409);
    expect(await status()).toMatchObject({ generation: 1, activeSeverity: "major", candidate: { generation: 2 } });
  });
});

function edge(at: number, ok: number, failed = 0, name = root) {
  return { v: 1, id: `edge:${at}`, kind: "edge", service: root, node: root, at,
    payload: { minute: at - min, quality: ok || failed ? "complete" : "unknown",
      hosts: ok || failed ? [root, blue, red].map((n) => ({ name: n, topRoutes: [], ok: n === name ? ok : 0,
        failed: n === name ? failed : 0, app4xx: 0, blocked: 0, rateLimited: 0, aborted: 0 })) : [] } };
}
const batch = (...recent: ReturnType<typeof edge>[]) => [1, 1, { recent, baseline: [], issues: [] }];
/** The cron that first judges the minute closing at `closed`: it runs SETTLE_MINUTES later. */
const settle = (closed: number) => closed + SETTLE_MINUTES * min;
function pulse(at: number) {
  return { ...host(at, false), payload: { active: false, signal: "container_restart", workload: "app/web", taskId: "loss", exitCode: 137 } };
}

it("concurrent_first_failure: persists one create and page across eviction, lost response, overlap and duplicate alarms", async () => {
  const t = web(target("live"));
  t.nodes[0]!.settings.checks.http_unavailable!.severity = "major";
  await runtime({ bindings: fixture([t]), provider: async ({ effect, key, context }) => {
    if (effect?.kind === "open") return { disposition: "uncertain" };
    if (!key && context.incidentId !== "incident-1") return { disposition: "rejected" };
    return { ...confirmed, pageId: "page-1" };
  } }, async ({ activate, event, control, calls, lookups, evict, status }) => {
    await activate();
    const brand = (name: string) => control("edge", start, batch(edge(start, 0, 20, name)));
    await Promise.all([brand(red), brand(blue), event(host())]);
    expect(await control("wake")).toBe(start);
    const retry = await control("alarm");
    expect(retry).toBeGreaterThan(start);
    await evict();
    await Promise.all([brand(red), brand(blue), event(host()), control("alarm")]);
    expect(calls.map((c) => c.kind)).toEqual(["open"]);
    await Promise.all([control("alarm", retry!), control("alarm", retry!)]);
    for (let i = 0; i < 5; i++) await control("alarm", retry!);
    expect(lookups).toEqual([calls[0]!.id]);
    expect(calls.filter((c) => c.kind === "open")).toHaveLength(1);
    expect(calls.filter((c) => c.kind === "page")).toHaveLength(1);
    expect(await status()).toMatchObject({ incidentGeneration: 1, outboundPages: 1, queued: 0 });
  });
});

it("holds an ambiguous create on missing lookup, never retrying the write blindly", async () => {
  await runtime({ bindings: fixture([target("live")]), provider: async ({ key }) => key ? null : { disposition: "uncertain" } },
    async ({ activate, control, event, calls, lookups, status }) => {
      await activate(); await event(host());
      let at = start;
      for (let i = 0; i < 5; i++) at = (await control("alarm", at))!;
      expect(calls.map((e) => e.kind)).toEqual(["open"]);
      expect(lookups.length).toBe(4);
      expect((await status()).queued).toBeGreaterThan(0);
    });
});

async function enteredInTime(promise: Promise<void>) {
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([promise, new Promise<never>((_, reject) => {
      timeout = setTimeout(() => reject(new Error("provider never invoked")), 3000);
    })]);
  } finally { clearTimeout(timeout); }
}

it("reconciles an expired claim and fences the late original result", async () => {
  const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  await runtime({ bindings: fixture([target("live")]), provider: async ({ effect, context }) => {
    if (effect?.kind === "open") {
      entered.resolve(); await release.promise;
      return { ...confirmed, resolved: true };
    }
    if (effect && context.incidentId !== "incident-1") return null;
    return confirmed;
  } }, async ({ activate, control, event, calls, lookups, status }) => {
    await activate(); await event(host());
    const pending = control("alarm");
    try {
      await enteredInTime(entered.promise);
      expect(await control("wake")).toBe(start + 30_000);
      await control("alarm", start + 30_000);
    } finally { release.resolve(); await pending; }
    await control("alarm", start + min);
    expect(lookups).toEqual([calls[0]!.id]);
    expect(calls.map((c) => c.kind)).toEqual(["open", "page"]);
    expect((await status()).outboundPages).toBe(1);
  });
});

it("does not deliver a definitively absent page after recovery during lookup", async () => {
  await runtime({ bindings: fixture([target("live")]), provider: async ({ effect, key }) => {
    if (effect?.kind === "page") return { disposition: "uncertain" };
    if (key) return { disposition: "rejected" };
    return confirmed;
  } }, async ({ activate, control, event, calls, lookups, status }) => {
    await activate(); await event(host()); await control("alarm"); await control("alarm");
    await control("advance", start + min); await event(host(start + min, false));
    await control("alarm", start + min);
    for (let i = 2; i < 6; i++) await control("alarm", start + i * min);
    expect(lookups).toEqual([calls[1]!.id]);
    expect(calls.map((c) => c.kind)).toEqual(["open", "page", "note"]);
    expect((await status()).queued).toBe(0);
  });
});

it("does not let a generation-one resolution acknowledge or close generation two", async () => {
  await runtime({ bindings: fixture([target("live")]), provider: async ({ effect }) => {
    if (effect?.generation === 1) return { ...confirmed, resolved: true, ack: { severity: "major" } };
    return { ...confirmed, incidentId: "incident-2" };
  } }, async ({ activate, control, event, calls, status }) => {
    await activate(); await event(host()); await control("advance", start + min); await event(host(start + min, false));
    const at = start + 32 * min;
    await control("advance", at); await event(host(at));
    for (let i = 0; i < 4; i++) await control("alarm", at);
    expect(calls.map((e) => [e.generation, e.kind])).toEqual([[1, "open"], [2, "open"], [2, "page"]]);
    expect(await status()).toMatchObject({ incidentGeneration: 2, activeSeverity: "major", pendingSeverity: "major" });
  });
});

it("never replays historical outages or buffered host failures at cohort activation", async () => {
  await runtime({ bindings: fixture([web()]) }, async ({ prepare, command, event, control, status }) => {
    await prepare(); await event(heartbeat());
    await control("advance", start + min);
    expect((await command("activate", 1, root, switches())).status).toBe(200);
    await control("edge", settle(start + 2 * min), batch(edge(start, 0, 10), edge(start + 2 * min, 10)));
    expect((await status()).shadow.open).toBe(0);
    expect((await event(host(start + 500))).status).toBe(409);
  });
});

it("freezes delivery on an emergency revoke during I/O; a late receipt cannot authorize another write", async () => {
  // Emergency: the serving writer's slot no longer matches an installed version, so the revoke suspends it at once.
  const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  await runtime({ bindings: fixture([target("live")]), provider: async () => {
    entered.resolve(); await release.promise; return confirmed;
  } }, async ({ activate, control, event, command, calls, status }) => {
    await activate(); await event(host());
    const send = control("alarm");
    try {
      await enteredInTime(entered.promise);
      await control("mismatch", start, ["active"]);
      expect((await command("revoke", 9)).status).toBe(200);
    } finally { release.resolve(); await send; }
    await control("alarm", start + min);
    expect((await status()).generation).toBeNull();
    expect(calls.map((c) => c.kind)).toEqual(["open"]);
  });
});

it("fails closed without a live adapter", async () => {
  await runtime({ bindings: fixture([target("live")]), unavailable: true }, async ({ command, prepare, event }) => {
    await prepare();
    await event(heartbeat());
    expect((await command("activate", 1, root, switches())).status).toBe(503);
  });
});

it("tracks each node's own silence check, including across root events with silence disabled", async () => {
  const t = target(), linked = target("shadow", 1, node).nodes[0]!;
  linked.settings.checks.agent_silent = { enabled: true, minutes: 2, severity: "critical" };
  linked.settings.checks.memory_high!.severity = "minor";
  t.nodes.push(linked);
  await runtime({ bindings: fixture([t]) }, async ({ activate, event, control, status }) => {
    await activate(1, [node, root]);
    await event(host(start, true, node), key(node));
    expect((await status()).activeSeverity).toBe("minor");
    await control("advance", start + min);
    await event(heartbeat(root, 1, start + min));
    expect(await control("wake")).toBe(start + 2 * min);
    await control("alarm", start + 2 * min);
    expect((await status()).activeSeverity).toBe("critical");
    await event(heartbeat(node, 1, start + 2 * min), key(node));
    expect((await status()).activeSeverity).toBe("minor");
    expect(await control("wake")).toBe(start + 4 * min);
  });
});

it("counts a switched agent's beats in the next generation as alive while the rest of its service is still switching", async () => {
  // An upgrade restarts one server's agent at a time. The first ones beat only the prepared generation until the last has
  // switched, which can take longer than the silence limit. That used to raise an incident, which then refused the switch.
  const old = target("live"), next = target("live", 2);
  for (const t of [old, next]) {
    const linked = target("live", t.generation, node).nodes[0]!;
    t.nodes.push(linked);
    for (const n of t.nodes) n.settings.checks.agent_silent = { enabled: true, minutes: 2, severity: "major" };
  }
  await runtime({ bindings: fixture([old, next]) }, async ({ activate, command, event, control, status, calls }) => {
    await activate(1, [root, node]);
    const at = start + min;
    await control("advance", at);
    expect((await event(heartbeat(root, 1, at))).status).toBe(200);
    expect((await event(heartbeat(node, 1, at), key(node))).status).toBe(200);
    expect((await command("prepare", 2)).status).toBe(200);
    let now = at;
    for (let i = 1; i <= 6; i++) {
      now = at + i * min;
      await control("advance", now);
      expect((await event(heartbeat(root, 1, now))).status).toBe(200); // Not switched yet.
      expect((await event(heartbeat(node, 2, now), key(node, 2))).status).toBe(200); // Switched six minutes ago.
      await control("alarm", now);
    }
    expect(await status()).toMatchObject({ generation: 1, activeSeverity: null, openIncident: false, queued: 0, candidate: { generation: 2 } });
    expect(calls).toEqual([]);
    // An agent that beats neither generation is still silent.
    for (let i = 1; i <= 3; i++) {
      now += min;
      await control("advance", now);
      expect((await event(heartbeat(root, 1, now))).status).toBe(200);
      await control("alarm", now);
    }
    expect(await status()).toMatchObject({ activeSeverity: "major", openIncident: true });
  });
});

it("uses root flapping policy for linked host starts", async () => {
  const t = target(), linked = target("shadow", 1, node).nodes[0]!;
  t.nodes[0]!.settings.checks.flapping = { enabled: true, severity: "critical", failures: 2, window_minutes: 10 };
  t.nodes.push(linked);
  await runtime({ bindings: fixture([t]) }, async ({ activate, event, control, status }) => {
    await activate(1, [node, root]);
    await control("advance", start + 2 * min);
    await event(host(start, true, node), key(node));
    await event(host(start + min, false, node), key(node));
    await event(host(start + 2 * min, true, node), key(node));
    expect((await status()).activeSeverity).toBe("critical");
  });
});

it("does not recover a stall from an earlier sparse web sample", async () => {
  await runtime({ bindings: fixture([web()]) }, async ({ activate, event, control, status }) => {
    await activate(); await event(host());
    // The sparse minute before the stall is judged at its settled cron; the stall follows in wall time.
    const t0 = settle(start + min);
    await control("edge", t0, batch(edge(start + min, 1)));
    const stall = (at: number, active: boolean) => event({ ...host(at, active), payload: { signal: "request_stalled", active, workload: "app/web" } });
    await control("advance", t0 + 18_000);
    await stall(t0 + 6_000, true); await event(host(t0 + 12_000, false)); await stall(t0 + 18_000, false);
    expect((await status()).recoveredAt).toBeNull();
    // A sufficient minute that closed before the stall began cannot recover it either.
    await control("edge", settle(start + 2 * min), batch(edge(start + 2 * min, 3)));
    expect((await status()).recoveredAt).toBeNull();
    await control("edge", settle(start + 4 * min), batch(edge(start + 3 * min, 3), edge(start + 4 * min, 3)));
    expect((await status()).recoveredAt).toBe(start + 4 * min);
  });
});

it.each([false, true])("a covered Critical restart pulse preserves renewed sustained Major after a gap (alarm first=%s)", async (first) => {
  const t = web();
  // Silence falls due one minute after the settled cron, as the evidence of that cron is still fresh.
  t.nodes[0]!.settings.checks.agent_silent = { enabled: true, minutes: 3 + SETTLE_MINUTES, severity: "major" };
  t.nodes[0]!.settings.checks.container_restart = { enabled: true, severity: "critical" };
  await runtime({ bindings: fixture([t]) }, async ({ activate, control, event, status }) => {
    await activate();
    await control("edge", settle(start + 2 * min), batch(edge(start + min, 0, 10), edge(start + 2 * min, 0)));
    const at = settle(start + 3 * min);
    await control("advance", at);
    if (first) await control("alarm", at);
    await event(pulse(at)); await control("alarm", at);
    expect(await status()).toMatchObject({ activeSeverity: "major", pendingSeverity: "major", shadow: { page: 2, cancel: 1 } });
  });
});

it("prioritizes a confirmed Major cancellation ahead of an uncertain timeline note", async () => {
  let canceledPage: string | undefined;
  await runtime({ bindings: fixture([target("live")]), provider: async ({ effect, context }) => {
    if (effect?.kind === "page") return { ...confirmed, pageId: "confirmed-major" };
    if (!effect || effect.kind === "note") return null;
    if (effect.kind === "cancel") canceledPage = context.pageId;
    return confirmed;
  } }, async ({ activate, event, control, calls, lookups, status, evict }) => {
    await activate(); await event(host()); await control("alarm"); await control("alarm");
    await control("advance", start + min);
    const extra = (active: boolean) => ({ ...host(start + min, active), id: `workload:${Number(active)}`,
      payload: { ...host().payload, workload: "app/web", active } });
    await event(extra(true)); await control("alarm", start + min);
    await event(extra(false)); await event(host(start + min, false));
    await evict();
    expect(await control("wake", start + min)).toBe(start + min);
    await control("alarm", start + min);
    expect(canceledPage).toBe("confirmed-major");
    expect(calls.map((e) => e.kind)).toEqual(["open", "page", "note", "cancel"]);
    await control("alarm", start + 2 * min);
    expect(lookups).toEqual([calls[2]!.id]);
    expect((await status()).queued).toBeGreaterThan(0);
  });
});

const workload = (at: number, active: boolean) => ({ ...host(at, active), id: `web:${at}:${Number(active)}`,
  payload: { ...host().payload, workload: "app/web", active } });

it("fences human resolution through repeats, then opens a fresh generation on a genuine recurrence", async () => {
  await runtime({ bindings: fixture([target("live")]), provider: async ({ effect }) => {
    if (effect?.generation === 1) return effect.at > start ? { ...confirmed, resolved: true } : confirmed;
    return { ...confirmed, incidentId: "incident-2" };
  } }, async ({ activate, event, control, status, calls, evict }) => {
    await activate(); await event(host()); await event(workload(start, true));
    for (let i = 0; i < 3; i++) await control("alarm");
    // The person closed the incident after seeing both symptoms; a plain note learns it.
    await control("advance", start + min); await event(workload(start + min, false)); await control("alarm", start + min);
    await evict();
    await control("advance", start + 2 * min); await event(host(start + 2 * min)); await control("alarm", start + 2 * min);
    expect(calls.map((e) => [e.generation, e.kind])).toEqual([[1, "open"], [1, "page"], [1, "note"], [1, "note"]]);
    await control("advance", start + 3 * min); await event(host(start + 3 * min, false));
    await control("advance", start + 4 * min); await event(host(start + 4 * min));
    await control("alarm", start + 4 * min); await control("alarm", start + 4 * min);
    expect(calls.slice(4).map((e) => [e.generation, e.kind])).toEqual([[2, "open"], [2, "page"]]);
    expect(await status()).toMatchObject({ incidentGeneration: 2, pendingSeverity: "major" });
  });
});

it("opens a fresh generation when a closure is first learned from a recurrence note", async () => {
  await runtime({ bindings: fixture([target("live")]), provider: async ({ effect }) => {
    if (!effect) return null;
    if (effect.generation === 1) return effect.at >= start + 5 * min ? { ...confirmed, resolved: true } : { ...confirmed, pageId: "major" };
    return { ...confirmed, incidentId: "incident-2" };
  } }, async ({ activate, event, control, calls, status }) => {
    await activate(); await event(host()); await control("alarm"); await control("alarm");
    await control("advance", start + min); await event(host(start + min, false));
    await control("alarm", start + min); await control("alarm", start + min);
    await control("advance", start + 5 * min); await event(host(start + 5 * min));
    for (let i = 0; i < 3; i++) await control("alarm", start + 5 * min);
    expect(calls.map((e) => [e.generation, e.kind])).toEqual([[1, "open"], [1, "page"], [1, "cancel"], [1, "note"], [1, "note"],
      [2, "open"], [2, "page"]]);
    expect(await status()).toMatchObject({ incidentGeneration: 2, activeSeverity: "major", pendingSeverity: "major" });
  });
});

it("opens a fresh Critical generation when the promotion's cancel learns of a closure", async () => {
  const t = target("live");
  t.nodes[0]!.settings.checks.container_restart = { enabled: true, severity: "critical" };
  await runtime({ bindings: fixture([t]), provider: async ({ effect }) => {
    if (!effect) return null;
    if (effect.generation === 1) return effect.at > start ? { ...confirmed, resolved: true } : confirmed;
    return { ...confirmed, incidentId: "incident-2" };
  } }, async ({ activate, event, control, calls, status }) => {
    await activate(); await event(host()); await control("alarm"); await control("alarm");
    await control("advance", start + min);
    await event({ ...pulse(start + min), payload: { ...pulse(start + min).payload, active: true } });
    for (let i = 0; i < 3; i++) await control("alarm", start + min);
    expect(calls.map((e) => [e.generation, e.kind, "severity" in e ? e.severity : null])).toEqual([[1, "open", "major"],
      [1, "page", "major"], [1, "cancel", null], [2, "open", "critical"], [2, "page", "critical"]]);
    expect(await status()).toMatchObject({ incidentGeneration: 2, activeSeverity: "critical" });
  });
});

it("a seen Major symptom does not hold the carried Critical generation open", async () => {
  const t = target("live");
  t.nodes[0]!.settings.checks.container_restart = { enabled: true, severity: "critical" };
  await runtime({ bindings: fixture([t]), provider: async ({ effect }) => {
    if (!effect) return null;
    if (effect.generation === 1) return effect.at > start ? { ...confirmed, resolved: true } : confirmed;
    return { ...confirmed, incidentId: "incident-2" };
  } }, async ({ activate, event, control, status }) => {
    await activate(); await event(host()); await control("alarm"); await control("alarm");
    await control("advance", start + min);
    await event({ ...pulse(start + min), payload: { ...pulse(start + min).payload, active: true } });
    for (let i = 0; i < 3; i++) await control("alarm", start + min);
    await control("advance", start + 2 * min); await event({ ...pulse(start + 2 * min), id: "loss-cleared" });
    expect(await status()).toMatchObject({ incidentGeneration: 2, activeSeverity: null, recoveredAt: start + 2 * min });
  });
});

it("applies a 429-delayed clear for a carried symptom after the closure", async () => {
  const t = target("live"), linked = target("live", 1, node).nodes[0]!;
  linked.settings.checks.container_restart = { enabled: true, severity: "critical" };
  t.nodes.push(linked);
  await runtime({ bindings: fixture([t]), provider: async ({ effect }) => {
    if (!effect) return null;
    if (effect.generation === 1) return effect.at > start ? { ...confirmed, resolved: true } : confirmed;
    return { ...confirmed, incidentId: "incident-2" };
  } }, async ({ activate, event, control, calls, status }) => {
    await activate(1, [node, root]); await event(host()); await control("alarm"); await control("alarm");
    const crash = (at: number, active: boolean) => ({ ...pulse(at), node, id: `crash:${at}:${Number(active)}`,
      payload: { ...pulse(at).payload, taskId: "x", active } });
    await control("advance", start + min + 1000);
    expect((await event(crash(start + min, true), key(node))).status).toBe(200);
    expect((await event(heartbeat(root, 1, start + min + 1000))).status).toBe(200);
    for (let i = 0; i < 3; i++) await control("alarm", start + min + 1000);
    expect(calls.map((e) => [e.generation, e.kind])).toEqual([[1, "open"], [1, "page"], [1, "cancel"], [2, "open"], [2, "page"]]);
    // The clear was generated before the heartbeat but delayed by agent backpressure.
    expect((await event(crash(start + min + 500, false), key(node))).status).toBe(200);
    expect(await status()).toMatchObject({ incidentGeneration: 2, activeSeverity: null });
  });
});

it("mutes a Critical the person saw when a lost page's lookup reports the closure", async () => {
  const t = target("live");
  t.nodes[0]!.settings.checks.memory_high!.severity = "critical";
  await runtime({ bindings: fixture([t]), provider: async ({ effect }) => {
    if (!effect) return { ...confirmed, resolved: true };
    return effect.kind === "page" ? null : confirmed;
  } }, async ({ activate, event, control, calls, lookups, status }) => {
    await activate(); await event(host());
    for (let i = 0; i < 6; i++) await control("alarm", start + i * min);
    expect(calls.map((e) => [e.generation, e.kind])).toEqual([[1, "open"], [1, "page"]]);
    expect(lookups).toEqual([calls[1]!.id]);
    expect(await status()).toMatchObject({ incidentGeneration: 1, activeSeverity: null, queued: 0 });
  });
});

it("reopens at most once per newly announced symptom when every first page reports a closure", async () => {
  await runtime({ bindings: fixture([target("live")]), provider: async ({ effect }) => {
    if (!effect) return null;
    const incidentId = `incident-${effect.generation}`;
    return effect.kind === "page" ? { ...confirmed, incidentId, resolved: true } : { ...confirmed, incidentId };
  } }, async ({ activate, event, control, calls, status }) => {
    await activate(); await event(host()); await event(workload(start, true));
    for (let i = 0; i < 8; i++) await control("alarm", start + i * min);
    expect(calls.map((e) => [e.generation, e.kind])).toEqual([[1, "open"], [1, "page"], [2, "open"], [2, "page"]]);
    expect(await status()).toMatchObject({ incidentGeneration: 2, activeSeverity: null, queued: 0 });
  });
});

it("treats a closure reported on the create as seen, muting its repeats", async () => {
  await runtime({ bindings: fixture([target("live")]), provider: async ({ effect }) => effect?.kind === "open"
    ? { ...confirmed, resolved: true } : confirmed }, async ({ activate, event, control, calls, status }) => {
    await activate(); await event(host());
    for (let i = 0; i < 3; i++) await control("alarm");
    await control("advance", start + min); await event(host(start + min)); await control("alarm", start + min);
    expect(calls.map((e) => [e.generation, e.kind])).toEqual([[1, "open"]]);
    expect(await status()).toMatchObject({ incidentGeneration: 1, activeSeverity: null, queued: 0 });
  });
});

it("records a closure at the state limit instead of losing the receipt", async () => {
  await runtime({ bindings: fixture([target("live")]), provider: async ({ effect }) => {
    if (!effect) return { ...confirmed, resolved: true };
    return effect.kind === "note" ? null : confirmed;
  } }, async ({ activate, event, control, calls, lookups, status }) => {
    await activate(); await event(host()); await control("alarm"); await control("alarm");
    await control("advance", start + min); await event(workload(start + min, true)); await control("alarm", start + min);
    // Room for the claim only: carrying the unseen symptom into a new generation cannot fit.
    await control("limit", start + min, [(await control("size", start + min))! + 100]);
    for (let i = 2; i < 6; i++) await control("alarm", start + i * min);
    expect(calls.map((e) => e.kind)).toEqual(["open", "page", "note"]);
    expect(lookups).toEqual([calls[2]!.id]);
    expect(await status()).toMatchObject({ incidentGeneration: 1, skippedReopens: 1, queued: 0 });
    await control("limit", start + 6 * min, [1_500_000]);
    await event(host(start + 6 * min)); // the person saw this one; it must remain muted
    expect((await status()).queued).toBe(0);
    await event(workload(start + 6 * min, true));
    await control("alarm", start + 6 * min); await control("alarm", start + 6 * min);
    expect(calls.slice(3).map((e) => [e.generation, e.kind])).toEqual([[2, "open"], [2, "page"]]);
  });
});

it("allows a dropped restart to be reported again at the same task after pressure clears", async () => {
  const t = target("live");
  t.nodes[0]!.settings.checks.container_restart = { enabled: true, severity: "major" };
  await runtime({ bindings: fixture([t]), provider: async ({ effect }) => {
    if (!effect) return { ...confirmed, resolved: true };
    return effect.kind === "note" ? null : confirmed;
  } }, async ({ activate, event, control, calls, status }) => {
    const crash = (at: number) => ({ ...pulse(at), id: `loss:${at}`, payload: { ...pulse(at).payload, active: true } });
    await activate(); await event(host()); await control("alarm"); await control("alarm");
    await control("advance", start + min); await event(crash(start + min)); await control("alarm", start + min);
    await control("limit", start + min, [(await control("size", start + min))! + 100]);
    await control("alarm", start + 2 * min);
    expect((await status()).skippedReopens).toBe(1);
    await control("limit", start + 3 * min, [1_500_000]);
    expect((await event(crash(start + 3 * min))).status).toBe(200);
    await control("alarm", start + 3 * min); await control("alarm", start + 3 * min);
    expect(calls.slice(3).map((e) => [e.generation, e.kind])).toEqual([[2, "open"], [2, "page"]]);
  });
});

it("pins a renewed episode after a closure even when a fresh mute excludes it from flapping starts", async () => {
  const t = target("live");
  t.nodes[0]!.settings.diagnostics.local_recording = { enabled: true, max_mb: 10 };
  await runtime({ bindings: fixture([t]), provider: async ({ effect }) => effect?.generation === 1 ? { ...confirmed, resolved: true } : confirmed },
    async ({ activate, event, control }) => {
      await activate(); await event(host()); await control("alarm");
      const onset = start + 10 * min;
      await control("advance", onset); await event(heartbeat(root, 1, onset - 1000)); await event(workload(onset, true));
      const beat = heartbeat(root, 1, onset);
      beat.payload.features.push("local_recording");
      expect(await (await event(beat)).json()).toEqual({ accepted: true, pinWindow: { from: onset - 5 * min, to: onset + 2 * min } });
    });
});

it("keeps a capacity-blocked deadline armed at its fixed retry time", () => {
  const active = { wakeAt: start, tickRetryAt: start + min, outbox: [] } as unknown as Active;
  expect(wakeTime({ active }, start + 30_000)).toBe(start + min);
  expect(wakeTime({ active: { ...active, tickRetryAt: undefined } }, start + 1000)).toBe(start);
  expect(wakeTime({}, start)).toBeNull();
});

it("drains a full outbox despite a simultaneous silence deadline, preserving the uncertain create", async () => {
  const t = target("live");
  t.nodes[0]!.settings.checks.agent_silent = { enabled: true, minutes: 1, severity: "major" };
  await runtime({ bindings: fixture([t]), provider: async ({ effect }) => effect?.kind === "open" ? null : confirmed },
    async ({ activate, event, control, status, lookups, calls }) => {
      await activate(); await event(host()); await control("alarm");
      const statuses: number[] = [];
      for (let i = 0; i < 260; i++) {
        const body = { ...host(), id: `task-${i}`, payload: { ...host().payload, workload: "app/web", taskId: `id-${i}` } };
        statuses.push((await event(body)).status);
      }
      // Agents get retryable backpressure before deadlines lose their reserved room.
      expect(statuses.slice(0, 222).every((s) => s === 200)).toBe(true);
      expect(new Set(statuses.slice(222))).toEqual(new Set([429]));
      expect((await status()).queued).toBe(224);
      await control("alarm", start + min);
      expect((await status()).activeSeverity).toBe("major");
      expect(lookups).toEqual([calls[0]!.id]);
      await control("alarm", start + min);
      expect(calls.map((e) => e.kind)).toEqual(["open", "page"]);
      expect((await status()).queued).toBeLessThan(256);
    });
}, 30_000);

it.each([0, 15_000])("requires a complete post-activation and post-restore minute (offset=%s)", async (offset) => {
  const at = start + offset;
  await runtime({ bindings: fixture([web(), web(target("shadow", 2))]) }, async ({ activate, control, command, status }) => {
    await control("advance", at); await activate(1, [root], at);
    const closed = start + (offset ? min : 0);
    await control("edge", settle(closed), batch(edge(closed, 0, 10)));
    expect((await status()).shadow.open).toBe(0);
    await control("advance", settle(start + 2 * min)); await activate(2, [root], settle(start + 2 * min));
    await control("advance", settle(at + 3 * min)); expect((await command("restore", 2)).status).toBe(200);
    const restored = settle(closed + 3 * min);
    await control("edge", settle(restored), [1, 3, { recent: [edge(restored, 0, 10)], baseline: [], issues: [] }]);
    expect((await status()).shadow.open).toBe(0);
    await control("edge", settle(restored + min), [1, 3, { recent: [edge(restored + min, 0, 10)], baseline: [], issues: [] }]);
    expect((await status()).shadow.open).toBe(1);
  });
});

it("retains the longest service restart ledger when a short-window node reports", async () => {
  const t = target(), linked = target("shadow", 1, node).nodes[0]!;
  t.nodes.push(linked);
  for (const n of t.nodes) {
    n.settings.checks.container_restart = { enabled: true, severity: "minor" };
    n.settings.checks.restart_loop = { enabled: true, restarts: 4, severity: "major", window_minutes: n.node === node ? 5 : 60 };
  }
  await runtime({ bindings: fixture([t]) }, async ({ activate, control, event, status }) => {
    await activate(1, [node, root]);
    for (const [i, name] of [[0, root], [1, root], [10, node], [12, root]] as const) {
      const at = start + i * min;
      await control("advance", at);
      expect((await event({ ...pulse(at), node: name, payload: { ...pulse(at).payload, taskId: `loss-${i}`, active: true } }, key(name))).status).toBe(200);
      expect((await status()).activeSeverity).toBe(i === 12 ? "major" : "minor");
    }
  });
});

it("continues healthy service collection after a peer rejects collection but withholds pipeline heartbeat", async () => {
  const peer = "peer.example.test";
  await runtime({ bindings: fixture([web(), target("shadow", 1, peer)]), broken: peer,
    analytics: async () => Response.json({ data: { viewer: { z0: [{ httpRequestsAdaptiveGroups: [] }] } } }) },
  async ({ activate, control, status, heartbeatResponses }) => {
    await activate(); await control("cron", settle(start + min));
    expect((await status()).lastProcessedMinute).toBe(start);
    expect(heartbeatResponses).toEqual([]);
  });
});

it("collects chronologically on cron, pings only on success and persists Retry-After across eviction", async () => {
  let count = 0;
  await runtime({ bindings: fixture([web()]), analytics: async (req) => {
    if ((await req.clone().text()).includes("EdgeDetails")) return new Response(null, { status: 503 }); // Optional: never counted as a fault.
    if (++count === 2) return new Response(null, { status: 429, headers: { "retry-after": "180" } });
    if (count > 2) return new Response("error", { status: 503 });
    const body = await req.text();
    if (!body.includes("eyeball")) throw new Error("missing analytics scope");
    const groups = [2, 1].map((m) => ({ count: 20, avg: { sampleInterval: 1 }, dimensions: { clientRequestHTTPHost: root,
      datetimeMinute: new Date(start + (m - 1) * min).toISOString(), edgeResponseStatus: m === 1 ? 503 : 200, originResponseStatus: 200 } }));
    return Response.json({ data: { viewer: { z0: [{ httpRequestsAdaptiveGroups: groups }] } } });
  } }, async ({ activate, control, status, evict, heartbeatResponses }) => {
    await activate();
    await control("cron", settle(start + 2 * min));
    expect(await status()).toMatchObject({ shadow: { open: 1 }, recoveredAt: start + 2 * min, lastProcessedMinute: start + min });
    expect(heartbeatResponses).toEqual([204]);
    await control("cron", settle(start + 3 * min));
    await evict();
    await control("cron", settle(start + 4 * min));
    expect(count).toBe(2);
    await control("cron", settle(start + 6 * min));
    expect(count).toBe(3);
    expect(heartbeatResponses).toEqual([204]);
    expect(await status()).toMatchObject({ shadow: { open: 1, resolve: 0 }, pipeline: { healthy: false } });
  });
});

type Groups = Array<[status: number, count: number]>;
const iso = (at: number) => new Date(at).toISOString().replace(".000Z", "Z");
/** Synthetic analytics with ingestion lag: a minute shows `early` until `lag` after it closes, then `settled`.
 * Hosts listed in `sampled` report extrapolated rows (sample interval 10). Rows never cross zones. */
function lagging(clock: { now: number }, settled: (minute: number, host: string) => Groups, early: (minute: number) => Groups,
    lag: (minute: number) => number, sampled: readonly string[] = []) {
  return async (req: Request) => {
    const { variables } = await req.json() as { variables: Record<string, { datetime_geq: string; datetime_lt: string;
      OR: { clientRequestHTTPHost: string }[] }> };
    const viewer: Record<string, unknown> = {};
    for (const name of Object.keys(variables)) {
      const index = /^zone(\d+)$/.exec(name)?.[1];
      if (index === undefined) continue;
      const scope = variables[`scope${index}`]!;
      const groups = [];
      for (let m = Date.parse(scope.datetime_geq); m < Date.parse(scope.datetime_lt); m += min) {
        for (const { clientRequestHTTPHost: host } of scope.OR) {
          const visible = clock.now >= m + min + lag(m) ? settled(m, host) : host === root ? early(m) : [];
          for (const [status, count] of visible) groups.push({ count, avg: { sampleInterval: sampled.includes(host) ? 10 : 1 },
            dimensions: { clientRequestHTTPHost: host, datetimeMinute: iso(m), edgeResponseStatus: status, originResponseStatus: status } });
        }
      }
      viewer[`z${index}`] = [{ httpRequestsAdaptiveGroups: groups }];
    }
    return Response.json({ data: { viewer } });
  };
}

function flappingWeb() {
  const t = web(target("live"));
  const checks = t.nodes[0]!.settings.checks;
  checks.http_unavailable = { enabled: true, severity: "major", duration_minutes: 1 };
  checks.flapping = { enabled: true, severity: "critical", failures: 2, window_minutes: 30 };
  return t;
}

async function minuteByMinute(c: Parameters<Parameters<typeof runtime>[1]>[0], clock: { now: number }, from: number, to: number) {
  for (let i = from; i <= to; i++) {
    clock.now = start + i * min;
    await c.control("cron", clock.now);
    // An agent heartbeat and any due alarm move the coordinator's wall clock ahead of the settled edge minutes.
    await c.control("advance", clock.now + 30_000);
    expect((await c.event(heartbeat(root, 1, clock.now + 30_000))).status).toBe(200);
    let wake = await c.control("wake", clock.now + 30_000);
    for (let n = 0; wake !== null && wake <= clock.now + 30_000 && n < 12; n++) wake = await c.control("alarm", clock.now + 30_000);
  }
}

const reasons = (calls: { kind: string; reason?: string }[]) => calls.flatMap((e) => e.kind === "note" ? [e.reason] : []);

it("retiring a live edge-only service closes its open incident first: cancel, note, resolve, then the revoke lands unsuspended", async () => {
  // What apply's retirement of an edge-only service relies on: the reviewed revoke closes out the still-serving writer.
  const clock = { now: start };
  const t = flappingWeb();
  delete t.nodes[0]!.version;
  const failing = (_m: number, host: string): Groups => host !== root ? [] : [[503, 20], [200, 1]];
  await runtime({ bindings: fixture([t]), analytics: lagging(clock, failing, () => [], () => 0) }, async (c) => {
    await c.prepare();
    expect((await c.command("activate", 1, root, [])).status).toBe(200);
    const minutes = async (from: number, to: number) => {
      for (let i = from; i <= to; i++) {
        clock.now = start + i * min;
        await c.control("cron", clock.now);
        let wake = await c.control("wake", clock.now);
        for (let n = 0; wake !== null && wake <= clock.now && n < 12; n++) wake = await c.control("alarm", clock.now);
      }
    };
    await minutes(1, 8);
    expect(c.calls.map((e) => e.kind)).toContain("open");
    expect(await c.status()).toMatchObject({ generation: 1, mode: "live", activeSeverity: expect.any(String) });
    const sent = c.calls.length;
    const revoke = async () => { const res = await c.command("revoke", 9); return { status: res.status, body: await res.json() }; };
    expect(await revoke()).toEqual({ status: 409, body: { ok: false, reason: "closing-out" } });
    // Still serving while it drains: the close-out is queued on the live writer, and a resent revoke waits too.
    expect(await c.status()).toMatchObject({ generation: 1, mode: "live", highWater: 1, closingOut: { generation: 9 } });
    expect(await revoke()).toEqual({ status: 409, body: { ok: false, reason: "closing-out" } });
    for (let i = 0; i < 4; i++) await c.control("alarm", clock.now);
    expect(c.calls.slice(sent).map((e) => [e.kind, "reason" in e ? e.reason : null])).toEqual([
      ["cancel", null], ["note", "monitoring_removed"], ["resolve", "monitoring_removed"]]);
    expect(await revoke()).toEqual({ status: 200, body: { ok: true } });
    expect(await c.status()).toMatchObject({ generation: null, candidate: null, highWater: 9, suspended: false, closingOut: null });
    // Nothing calls OneUptime for it any more, although its hosts still fail.
    await minutes(9, 20);
    expect(c.calls).toHaveLength(sent + 3);
    // Nothing was left suspended: the same service re-added live activates.
    const again = { ...flappingWeb(), generation: 10 };
    delete again.nodes[0]!.version;
    await c.rebind(fixture([again]));
    await c.prepare(10, clock.now);
    expect((await c.command("activate", 10, root, [])).status).toBe(200);
    expect(await c.status()).toMatchObject({ generation: 10, mode: "live", suspended: false });
  });
});

it("withdraws a retirement still closing out when the same service is prepared again", async () => {
  await runtime({ bindings: fixture([target("live")]) }, async (c) => {
    await c.activate(); await c.event(host()); await c.control("alarm"); await c.control("alarm");
    expect(c.calls.map((e) => e.kind)).toEqual(["open", "page"]);
    const res = await c.command("revoke", 9);
    expect([res.status, await res.json()]).toEqual([409, { ok: false, reason: "closing-out" }]);
    expect(await c.status()).toMatchObject({ generation: 1, closingOut: { generation: 9 } });
    // Re-added before the revoke landed: the live writer keeps the service and its incident.
    await c.rebind(fixture([target("live"), target("live", 10)]));
    await c.prepare(10, start + min);
    expect(await c.status()).toMatchObject({ generation: 1, mode: "live", highWater: 10, closingOut: null, candidate: { generation: 10 } });
  });
});

it("withdraws a retirement still closing out once its tombstone is no longer published (abandoned), not for a higher one (resumed)", async () => {
  const withTombstone = (generation?: number) => {
    const b = fixture([target("live")]);
    const config = JSON.parse(b.MONITORING_CONFIG) as { tombstones: unknown[] };
    config.tombstones = generation ? [{ service: root, generation }] : [];
    return { ...b, MONITORING_CONFIG: JSON.stringify(config) };
  };
  await runtime({ bindings: fixture([target("live")]) }, async (c) => {
    await c.activate(); await c.event(host()); await c.control("alarm"); await c.control("alarm");
    expect((await c.command("revoke", 9)).status).toBe(409);
    // The next apply resumes it under a higher tombstone: still closing out, and that revoke lands once drained.
    await c.rebind(withTombstone(10));
    await c.control("alarm", start + min);
    expect(await c.status()).toMatchObject({ generation: 1, closingOut: { generation: 9 } });
    // The service was re-added unchanged instead: apply stops publishing the tombstone and the writer evaluates again.
    await c.rebind(withTombstone());
    await c.control("alarm", start + min);
    expect(await c.status()).toMatchObject({ generation: 1, mode: "live", closingOut: null });
  });
});

it.each(["empty", "partial"] as const)("judges a lagging newest minute only once it settles (%s on its first read)", async (first) => {
  const clock = { now: start };
  // Every other minute is %s at the first cron after it closes and complete at the next one.
  const lag = (m: number) => ((m - start) / min) % 2 ? min : 0;
  const settled = (m: number, host: string): Groups => host !== root ? [] : m < start + 6 * min ? [[503, 20], [200, 1]] : [[200, 20]];
  const early = (): Groups => first === "empty" ? [] : [[200, 3]];
  await runtime({ bindings: fixture([flappingWeb()]), analytics: lagging(clock, settled, early, lag) }, async (c) => {
    await c.activate();
    await minuteByMinute(c, clock, 1, 8);
    // The failing minutes are judged once settled: one open, no idle or unknown gap, no false recovery.
    expect(c.calls.map((e) => e.kind)).toEqual(["open", "page"]);
    expect(await c.status()).toMatchObject({ activeSeverity: "major", recoveredAt: null, pipeline: { healthy: true } });
    await minuteByMinute(c, clock, 9, 14);
    // The genuine recovery at start + 6 min is reported once, with no extra start, promotion or gap.
    expect(c.calls.filter((e) => e.kind === "open" || e.kind === "page" || e.kind === "resolve")).toHaveLength(2);
    expect(reasons(c.calls)).toEqual(["recovered"]);
    expect(await c.status()).toMatchObject({ activeSeverity: null, pendingSeverity: null });
    expect((await c.status()).recoveredAt).not.toBeNull();
    expect(c.heartbeatResponses.every((r) => r === 204)).toBe(true);
  });
});

it.each([1, 3])("still sees a %s-minute recurrence just after an edge recovery while agent heartbeats lead edge time", async (length) => {
  const clock = { now: start };
  // Fails, recovers for exactly one minute (start + 4), then fails again from start + 5.
  const failing = (m: number) => m < start + 4 * min || (m >= start + 5 * min && m < start + (5 + length) * min);
  const settled = (m: number, host: string): Groups => host !== root ? [] : failing(m) ? [[503, 20], [200, 1]] : [[200, 20]];
  await runtime({ bindings: fixture([flappingWeb()]), analytics: lagging(clock, settled, () => [], () => 0) }, async (c) => {
    await c.activate();
    await minuteByMinute(c, clock, 1, 14);
    expect(reasons(c.calls)).toEqual(["recovered", "recurrence", "recovered"]);
    expect(await c.status()).toMatchObject({ activeSeverity: null, recoveredAt: expect.any(Number) });
  });
});

const peer = "peer.example.test";
function peerWeb() {
  const other = web(target("shadow", 1, peer));
  other.hosts = [{ name: peer, zoneTag: "b".repeat(32) }];
  return other;
}
async function activatePeer(c: Parameters<Parameters<typeof runtime>[1]>[0]) {
  await c.prepare(1, start, peer);
  expect((await c.event({ ...heartbeat(peer), service: peer }, key(peer))).status).toBe(200);
  expect((await c.command("activate", 1, peer, switches(1, [peer]))).status).toBe(200);
}

it("keeps sampled minutes unknown for that service only, without withholding the Worker heartbeat", async () => {
  const clock = { now: start };
  const settled = (_m: number, host: string): Groups => host === root || host === peer ? [[200, 20]] : [];
  await runtime({ bindings: fixture([web(), peerWeb()]), analytics: lagging(clock, settled, () => [], () => 0, [peer]) }, async (c) => {
    await c.activate();
    await activatePeer(c);
    for (const at of [start + 4 * min, start + 5 * min]) { clock.now = at; await c.control("cron", at); }
    expect(c.heartbeatResponses).toEqual([204, 204]);
    expect((await c.status()).pipeline).toMatchObject({ healthy: true, issues: [] });
    // Another service's sampled data is its own data-quality state, not a pipeline failure.
    expect((await c.status(peer)).pipeline).toMatchObject({ healthy: true, issues: ["sampled"] });
  });
});

it("still withholds the Worker heartbeat when a real collection issue accompanies sampled data", async () => {
  const clock = { now: start };
  const rows = lagging(clock, (_m, host) => host === root ? [[200, 20]] : [], () => [], () => 0, [root]);
  await runtime({ bindings: fixture([web(), peerWeb()]), analytics: async (req) => {
    const body = await (await rows(req)).json() as { data: { viewer: Record<string, unknown> } };
    delete body.data.viewer["z1"]; // the peer's zone is missing from an otherwise valid response
    return Response.json(body);
  } }, async (c) => {
    await c.activate();
    await activatePeer(c);
    clock.now = start + 4 * min;
    await c.control("cron", clock.now);
    expect(c.heartbeatResponses).toEqual([]);
    expect((await c.status()).pipeline).toMatchObject({ healthy: false });
    expect((await c.status(peer)).pipeline).toMatchObject({ healthy: false });
  });
});

it("opens a new incident for a one-minute failure just after an edge resolution while heartbeats lead edge time", async () => {
  const t = flappingWeb();
  t.nodes[0]!.settings.incident.recovery_minutes = 3;
  const clock = { now: start };
  // Fails, recovers at start + 3 and resolves after three settled healthy minutes, then fails for one minute.
  const failing = (m: number) => m < start + 3 * min || m === start + 7 * min;
  const settled = (m: number, host: string): Groups => host !== root ? [] : failing(m) ? [[503, 20], [200, 1]] : [[200, 20]];
  await runtime({ bindings: fixture([t]), analytics: lagging(clock, settled, () => [], () => 0) }, async (c) => {
    await c.activate();
    await minuteByMinute(c, clock, 1, 12);
    expect(c.calls.filter((e) => e.kind !== "note").map((e) => [e.kind, e.generation])).toEqual([
      ["open", 1], ["page", 1], ["cancel", 1], ["resolve", 1], ["open", 2], ["page", 2], ["cancel", 2],
    ]);
  });
});

it.each([false, true])("waits for settled edge minutes covering a host outage before recovering a web service (edge also fails: %s)", async (edgeFails) => {
  const clock = { now: start };
  const hostOn = start + 3 * min + 40_000, hostOff = start + 5 * min + 40_000;
  // When the site also fails, the overlapping edge minutes settle only after the host clear.
  const settled = (m: number, host: string): Groups => host !== root ? [] :
    edgeFails && m >= start + 3 * min && m < start + 6 * min ? [[503, 20], [200, 1]] : [[200, 20]];
  await runtime({ bindings: fixture([flappingWeb()]), analytics: lagging(clock, settled, () => [], () => 0) }, async (c) => {
    await c.activate();
    for (let i = 1; i <= 14; i++) {
      await minuteByMinute(c, clock, i, i);
      for (const [at, active] of [[hostOn, true], [hostOff, false]] as const) {
        if (at > clock.now + 30_000 && at < clock.now + min) {
          await c.control("advance", at);
          expect((await c.event(host(at, active))).status).toBe(200);
        }
      }
      // Never recovered before the settled minute that contains the host clear.
      const { recoveredAt } = await c.status();
      if (recoveredAt !== null) expect(recoveredAt).toBeGreaterThan(hostOff);
    }
    // One outage: one open and page, one recovery, no recurrence or flapping promotion.
    expect(reasons(c.calls).filter((r) => r !== "symptoms" && r !== "unknown")).toEqual(["recovered"]);
    expect(c.calls.filter((e) => e.kind === "open").map((e) => e.severity)).toEqual(["major"]);
    expect(c.calls.some((e) => e.kind === "page" && e.severity === "critical")).toBe(false);
    expect(await c.status()).toMatchObject({ activeSeverity: null });
    expect((await c.status()).recoveredAt).toBeGreaterThan(hostOff);
  });
});

describe("paging order behind a held timeline note", () => {
  const effect = (kind: string, id: string, extra: object = {}) =>
    ({ kind, id, generation: 1, service: root, mode: "live", at: start, ...extra }) as unknown as Intent["effect"];
  const intent = (e: Intent["effect"], attempts = 0, due = 0): Intent => ({ effect: e, attempts, reconcile: attempts > 0, due });
  const next = (...outbox: Intent[]) => upcoming({ outbox } as unknown as Active)?.effect.id;
  const held = intent(effect("note", "note", { reason: "promotion" }), 1, start + 3 * min);
  const fresh = intent(effect("note", "fresh", { reason: "symptoms" }));
  const page = intent(effect("page", "critical", { severity: "critical", callAt: start }));
  const cancel = intent(effect("cancel", "cancel", { notificationId: "major" }));
  const resolve = intent(effect("resolve", "resolve", { reason: "healthy" }));
  const open = intent(effect("open", "open", { severity: "major", signals: [] }));

  it("lets a page, cancel or resolve overtake a held note, keeping FIFO among paging actions", () => {
    expect(next(held, page)).toBe("critical");
    expect(next(held, resolve)).toBe("resolve");
    expect(next(held, cancel, page)).toBe("cancel");
    expect(next(held, fresh, page)).toBe("critical");
    // A confirmed page's cancel still goes ahead of an unattempted note, as before.
    expect(next(fresh, cancel)).toBe("cancel");
  });

  it("never lets a paging action overtake another, an open, or a note before its first attempt", () => {
    expect(next(fresh, page)).toBe("fresh");
    expect(next(held, open, page)).toBe("note");
    const retrying = intent(effect("page", "minor", { severity: "minor", callAt: null }), 2, start + min);
    expect(next(retrying, cancel)).toBe("minor");
    expect(next(held, retrying, cancel)).toBe("minor");
    // A retry due before the paging action keeps its turn; the leased item always comes first.
    expect(next({ ...held, due: start }, { ...page, due: start + min })).toBe("note");
    expect(next(page, { ...held, claim: "lease" })).toBe("note");
  });
});

it("pages a Critical promotion while its promotion note is held", async () => {
  const t = target("live");
  t.nodes[0]!.settings.checks.container_restart = { enabled: true, severity: "critical" };
  const holdFor = 3 * 60 * min;
  await runtime({ bindings: fixture([t]), provider: async ({ effect }) => {
    if (!effect) return null;
    if (effect.kind === "note") return { disposition: "uncertain", retryAfterMs: holdFor,
      events: [{ code: "hold_ambiguous", kind: "note" }] };
    return { ...confirmed, pageId: effect.kind === "page" ? effect.id : undefined };
  } }, async ({ activate, event, control, calls, status }) => {
    await activate(); await event(host()); await control("alarm"); await control("alarm");
    const at = start + min;
    await control("advance", at);
    await event({ ...pulse(at), payload: { ...pulse(at).payload, active: true } });
    for (let i = 0; i < 4; i++) await control("alarm", at);
    expect(calls.map((e) => [e.kind, e.kind === "note" ? e.reason : "severity" in e ? e.severity : null])).toEqual([
      ["open", "major"], ["page", "major"], ["cancel", null], ["note", "promotion"], ["page", "critical"]]);
    expect(await status()).toMatchObject({ delivery: { code: "hold_ambiguous", kind: "note" }, pendingSeverity: "critical", queued: 1 });
  });
});

it("resolves past a held note and drops the note with its closed incident", async () => {
  const t = target("live");
  t.nodes[0]!.settings.incident.recovery_minutes = 2;
  await runtime({ bindings: fixture([t]), provider: async ({ effect }) => {
    if (!effect) return null;
    if (effect.kind === "note") return { disposition: "uncertain", retryAfterMs: 3 * 60 * min };
    return { ...confirmed, pageId: effect.kind === "page" ? effect.id : undefined };
  } }, async ({ activate, event, control, calls, status, lookups }) => {
    await activate(); await event(host()); await control("alarm"); await control("alarm");
    await control("advance", start + min);
    await event(workload(start + min, true)); await control("alarm", start + min);
    await control("advance", start + 2 * min);
    await event(workload(start + 2 * min, false)); await event(host(start + 2 * min, false));
    for (let i = 0; i < 2; i++) await control("alarm", start + 2 * min);
    expect(calls.map((e) => e.kind)).toEqual(["open", "page", "note", "cancel"]);
    for (let i = 0; i < 3; i++) await control("alarm", start + 5 * min);
    expect(calls.map((e) => e.kind)).toEqual(["open", "page", "note", "cancel", "resolve"]);
    expect(await status()).toMatchObject({ queued: 0, activeSeverity: null });
    expect(await control("wake", start + 5 * min)).toBeNull();
    expect(lookups).toEqual([]);
  });
});

describe("switching away from a live writer with unresolved work", () => {
  // Different verifiers per generation: no shared node, so no handoff refuses the switch on its own.
  const quick = (t: ReturnType<typeof target>) => { t.nodes[0]!.settings.incident.recovery_minutes = 2; return t; };
  const prepared = async ({ prepare, event }: Client, at: number) => {
    await prepare(2, at);
    expect((await event(heartbeat(root, 2, at), key(root, 2))).status).toBe(200);
  };
  const switchTo = async ({ command }: Client, at: number) => {
    const res = await command("activate", 2, root, switches(2, [root], at));
    return { status: res.status, body: await res.json() };
  };
  const critical = () => {
    const t = target("live");
    t.nodes[0]!.settings.checks.container_restart = { enabled: true, severity: "critical" };
    return t;
  };
  const restart = (at: number) => ({ ...pulse(at), payload: { ...pulse(at).payload, active: true } });

  it("closes out an open Critical incident on the live writer before switching to shadow", async () => {
    await runtime({ bindings: fixture([critical(), target("shadow", 2)]) }, async (c) => {
      const { activate, event, control, calls, status } = c;
      await activate(); await event(restart(start)); await control("alarm"); await control("alarm");
      expect(calls.map((e) => [e.kind, "severity" in e ? e.severity : null])).toEqual([["open", "critical"], ["page", "critical"]]);
      const at = start + min;
      await prepared(c, at);
      expect(await switchTo(c, at)).toEqual({ status: 409, body: { ok: false, reason: "closing-out" } });
      // Still serving and still draining, but no longer opening or paging anything new.
      // Its state stays current (still failing); the next generation's announcements are held, never sent.
      expect(await status()).toMatchObject({ generation: 1, mode: "live", activeSeverity: "critical", queued: 5,
        closingOut: { generation: 2, since: at, draining: 3 } });
      expect((await event(host(at))).status).toBe(200);
      expect(await switchTo(c, at)).toEqual({ status: 409, body: { ok: false, reason: "closing-out" } });
      for (let i = 0; i < 4; i++) await control("alarm", at);
      expect(calls.slice(2).map((e) => [e.kind, "reason" in e ? e.reason : null])).toEqual([
        ["cancel", null], ["note", "switched_to_shadow"], ["resolve", "switched_to_shadow"]]);
      expect(await switchTo(c, at)).toEqual({ status: 200, body: { ok: true } });
      expect(await status()).toMatchObject({ generation: 2, mode: "shadow", suspended: false, queued: 0 });
      expect((await event(restart(at + min), key(root, 2))).status).toBe(200);
      for (let i = 0; i < 3; i++) await control("alarm", at + 2 * min);
      expect(calls).toHaveLength(5);
    });
  });

  it("moves an open incident with a live-to-live switch without closing it (more in carry.test.ts)", async () => {
    await runtime({ bindings: fixture([target("live"), target("live", 2)]) }, async (c) => {
      const { activate, event, control, calls, status } = c;
      await activate(); await event(host()); await control("alarm"); await control("alarm");
      await prepared(c, start + min);
      expect(await switchTo(c, start + min)).toEqual({ status: 200, body: { ok: true } });
      for (let i = 0; i < 2; i++) await control("alarm", start + min);
      expect(calls.map((e) => e.kind)).toEqual(["open", "page"]);
      expect(await status()).toMatchObject({ generation: 2, activeSeverity: "major", pendingSeverity: "major", queued: 0 });
    });
  });

  it("refuses a restore over an unresolved live writer until its incident resolves", async () => {
    await runtime({ bindings: fixture([target(), quick(target("live", 2))]) }, async (c) => {
      const { activate, event, control, calls, status, command } = c;
      await activate();
      await activate(2);
      expect((await event(host(), key(root, 2))).status).toBe(200);
      expect((await command("restore", 2)).status).toBe(409);
      expect(await status()).toMatchObject({ generation: 2, mode: "live", suspended: false, queued: 2 });
      await control("alarm"); await control("alarm");
      expect((await command("restore", 2)).status).toBe(409);
      await control("advance", start + min);
      expect((await event(host(start + min, false), key(root, 2))).status).toBe(200);
      await control("alarm", start + min);
      for (let i = 0; i < 3; i++) await control("alarm", start + 3 * min);
      expect(calls.map((e) => [e.generation, e.kind])).toEqual([[1, "open"], [1, "page"], [1, "cancel"], [1, "note"], [1, "resolve"]]);
      expect((await command("restore", 2)).status).toBe(200);
      expect(await status()).toMatchObject({ generation: 1, mode: "shadow", suspended: false });
    });
  });

  it("resumes live monitoring when a closing-out switch is withdrawn by discarding the candidate", async () => {
    await runtime({ bindings: fixture([target("live"), target("shadow", 2)]) }, async (c) => {
      const { activate, event, control, calls, status, command } = c;
      await activate(); await event(host()); await control("alarm"); await control("alarm");
      await prepared(c, start + min);
      expect((await switchTo(c, start + min)).body).toEqual({ ok: false, reason: "closing-out" });
      expect((await command("restore", 2)).status).toBe(200);
      expect(await status()).toMatchObject({ generation: 1, mode: "live", candidate: null, highWater: 2 });
      for (let i = 0; i < 6; i++) await control("alarm", start + min);
      // The held announcement of the still-failing service is released: it opens a new incident.
      expect(calls.map((e) => [e.generation, e.kind])).toEqual([[1, "open"], [1, "page"], [1, "cancel"], [1, "note"], [1, "resolve"],
        [2, "open"], [2, "page"]]);
      expect(await status()).toMatchObject({ closingOut: null, queued: 0, activeSeverity: "major" });
    });
  });
});

describe("state during a close-out", () => {
  const closing = { status: 409, body: { ok: false, reason: "closing-out" } };
  const switchTo = async ({ command }: Client, at: number, proofs = switches(2, [root], at)) => {
    const res = await command("activate", 2, root, proofs);
    return { status: res.status, body: await res.json() };
  };
  const ready = async ({ prepare, event }: Client, at: number) => {
    await prepare(2, at);
    expect((await event(heartbeat(root, 2, at), key(root, 2))).status).toBe(200);
  };

  it("keeps reducing events while closing out and announces them only when the switch is withdrawn", async () => {
    await runtime({ bindings: fixture([target("live"), target("shadow", 2)]) }, async (c) => {
      const { activate, event, control, calls, status, command } = c;
      await activate(); await event(host()); await control("alarm"); await control("alarm");
      const at = start + min;
      await ready(c, at);
      expect(await switchTo(c, at)).toEqual(closing);
      expect((await event(workload(at, true))).status).toBe(200);
      for (let i = 0; i < 4; i++) await control("alarm", at);
      expect(calls.map((e) => e.kind)).toEqual(["open", "page", "cancel", "note", "resolve"]);
      // Still failing in state, nothing new sent while closing out.
      expect(await status()).toMatchObject({ activeSeverity: "major", closingOut: { generation: 2, since: at, draining: 0 } });
      expect((await command("restore", 2)).status).toBe(200);
      expect((await status()).closingOut).toBeNull();
      for (let i = 0; i < 4; i++) await control("alarm", at);
      const reopened = calls.slice(5);
      expect(reopened.map((e) => [e.generation, e.kind])).toEqual([[2, "open"], [2, "page"], [2, "note"]]);
      expect(JSON.stringify(reopened)).toContain("app/web");
    });
  });

  it("shows a close-out that cannot drain in status and keeps refusing the switch", async () => {
    await runtime({ bindings: fixture([target("live"), target("shadow", 2)]), provider: async ({ effect }) =>
      effect?.kind === "resolve" || !effect ? null : { ...confirmed, pageId: "page-1" } }, async (c) => {
      const { activate, event, control, status } = c;
      await activate(); await event(host()); await control("alarm"); await control("alarm");
      const at = start + min;
      await ready(c, at);
      expect(await switchTo(c, at)).toEqual(closing);
      for (let i = 0; i < 4; i++) await control("alarm", at + 10 * min);
      expect(await status()).toMatchObject({ generation: 1, mode: "live", closingOut: { generation: 2, since: at, draining: 1 } });
      expect((await c.event(heartbeat(root, 2, at + 10 * min), key(root, 2))).status).toBe(200);
      expect(await switchTo(c, at + 10 * min)).toEqual(closing);
    });
  });

  // A mode change always needs fresh agent credentials (trust() binds the mode), so live-to-shadow never
  // hands state over. The closed-out writer keeps it as the rollback slot instead.
  it("keeps events received while closing out in the rollback slot, and announces them on fresh evidence after a restore", async () => {
    const t = target("live");
    t.nodes[0]!.settings.checks.container_restart = { enabled: true, severity: "critical" };
    await runtime({ bindings: fixture([t, target("shadow", 2)]) }, async (c) => {
      const { activate, event, control, calls, status, command } = c;
      await activate(); await event(host()); await control("alarm"); await control("alarm");
      const at = start + min;
      await ready(c, at);
      expect(await switchTo(c, at)).toEqual(closing);
      expect((await event({ ...pulse(at), payload: { ...pulse(at).payload, active: true } })).status).toBe(200);
      for (let i = 0; i < 4; i++) await control("alarm", at);
      expect(await switchTo(c, at)).toEqual({ status: 200, body: { ok: true } });
      expect(await status()).toMatchObject({ generation: 2, mode: "shadow", closingOut: null, suspended: false });
      expect(calls.map((e) => e.kind)).toEqual(["open", "page", "cancel", "note", "resolve"]);
      // Roll back to live. The restored writer kept the Critical restart but does not page on its stale copy:
      // the slot heard nothing after the switch, so only a fresh report re-announces it.
      await control("advance", at + min);
      expect((await command("restore", 2)).status).toBe(200);
      expect((await event(heartbeat(root, 1, at + min))).status).toBe(200);
      for (let i = 0; i < 2; i++) await control("alarm", at + min);
      expect(calls).toHaveLength(5);
      expect((await event({ ...pulse(at + min), payload: { ...pulse(at + min).payload, active: true } })).status).toBe(200);
      for (let i = 0; i < 2; i++) await control("alarm", at + min);
      expect(calls.slice(5).map((e) => [e.kind, "severity" in e ? e.severity : null])).toEqual([["open", "critical"], ["page", "critical"]]);
    });
  });

  it.each([
    ["stays silent", false, [["open", "critical"], ["page", "critical"]]],
    ["beats again", true, []],
  ])("re-arms agent silence from the restore when a node silent at the switch %s", async (_, beats, expected) => {
    const t = target("live");
    t.nodes[0]!.settings.checks.agent_silent = { enabled: true, severity: "critical", minutes: 2 };
    await runtime({ bindings: fixture([t, target("shadow", 2)]) }, async (c) => {
      const { activate, event, control, calls, command } = c;
      await activate(); await event(host()); await control("alarm"); await control("alarm");
      const at = start + min, silent = at + 3 * min;
      await ready(c, at);
      expect(await switchTo(c, at)).toEqual(closing);
      for (let i = 0; i < 4; i++) await control("alarm", at);
      // The host beats only generation 2, so the closing-out live writer raises (and holds) its silence.
      await control("advance", silent);
      expect((await event(heartbeat(root, 2, silent), key(root, 2))).status).toBe(200);
      for (let i = 0; i < 3; i++) await control("alarm", silent);
      expect(await switchTo(c, silent)).toEqual({ status: 200, body: { ok: true } });
      expect(calls.map((e) => e.kind)).toEqual(["open", "page", "cancel", "note", "resolve"]);
      const restored = silent + min;
      await control("advance", restored);
      expect((await command("restore", 2)).status).toBe(200);
      if (beats) {
        await control("advance", restored + min);
        expect((await event(heartbeat(root, 1, restored + min))).status).toBe(200);
      }
      // Within the window from the restore, nothing pages.
      for (let i = 0; i < 3; i++) await control("alarm", restored + 2 * min - 1);
      expect(calls).toHaveLength(5);
      for (let now = restored + 2 * min; now <= restored + 2.5 * min; now += 30_000) {
        await control("advance", now);
        for (let i = 0; i < 3; i++) await control("alarm", now);
      }
      expect(calls.slice(5).map((e) => [e.kind, "severity" in e ? e.severity : null])).toEqual(expected);
    });
  });

  it("never sends agent silence for hosts that beat only the candidate while the deployer retries the switch", async () => {
    const t = target("live");
    t.nodes[0]!.settings.checks.agent_silent = { enabled: true, severity: "critical", minutes: 2 };
    let drained = false; // the provider holds the resolve until the end
    await runtime({ bindings: fixture([t, target("shadow", 2)]), provider: async ({ effect, key: lookup }) =>
      (effect?.kind === "resolve" || lookup) && !drained ? null : { ...confirmed, pageId: "page-1" } }, async (c) => {
      const { activate, event, control, calls, status } = c;
      await activate(); await event(host()); await control("alarm"); await control("alarm");
      const at = start + min, end = at + 5 * min;
      await ready(c, at);
      expect(await switchTo(c, at)).toEqual(closing);
      // The switched host now beats only generation 2; the closing-out live writer hears nothing from it.
      for (let now = at; now <= end; now += 30_000) {
        if (now === end) drained = true;
        await control("advance", now);
        expect((await event(heartbeat(root, 2, now), key(root, 2))).status).toBe(200);
        for (let i = 0; i < 3; i++) await control("alarm", now);
        if (now < end) {
          expect(await switchTo(c, now)).toEqual(closing);
          // The candidate always holds a beat fresh enough for the final activation (< 2 min old).
          expect((await status()).candidate?.heartbeats[root]?.at).toBe(now);
        }
      }
      // Silence was detected in state but held: only the close-out was ever sent.
      expect(await status()).toMatchObject({ activeSeverity: "critical", closingOut: { generation: 2 } });
      expect(calls.map((e) => e.kind)).toEqual(["open", "page", "cancel", "note", "resolve"]);
      for (let i = 0; i < 3; i++) await control("alarm", end + 2 * min);
      await control("advance", end + 2 * min);
      expect((await event(heartbeat(root, 2, end + 2 * min), key(root, 2))).status).toBe(200);
      expect(await status()).toMatchObject({ closingOut: { draining: 0 } });
      expect(await switchTo(c, end + 2 * min)).toEqual({ status: 200, body: { ok: true } });
      for (let i = 0; i < 3; i++) await control("alarm", end + 2 * min);
      expect(calls.filter((e) => e.kind !== "resolve")).toHaveLength(4); // no open or page after the close-out
      expect(await status()).toMatchObject({ generation: 2, mode: "shadow", closingOut: null });
    });
  });

  it("does not re-page a stale host symptom when a closed-out writer is restored; fresh evidence still pages", async () => {
    await runtime({ bindings: fixture([target("live"), target("shadow", 2)]) }, async (c) => {
      const { activate, event, control, calls, status, command } = c;
      await activate(); await event(host()); await control("alarm"); await control("alarm");
      const at = start + min;
      await ready(c, at);
      expect(await switchTo(c, at)).toEqual(closing);
      for (let i = 0; i < 4; i++) await control("alarm", at);
      expect(await switchTo(c, at)).toEqual({ status: 200, body: { ok: true } });
      // The one-shot clear reaches only the shadow writer; the retired live slot never hears it.
      await control("advance", at + min);
      expect((await event(host(at + min, false), key(root, 2))).status).toBe(200);
      await control("advance", at + 2 * min);
      expect((await command("restore", 2)).status).toBe(200);
      expect((await event(heartbeat(root, 1, at + 2 * min))).status).toBe(200);
      for (let i = 0; i < 3; i++) await control("alarm", at + 2 * min);
      expect(calls.map((e) => e.kind)).toEqual(["open", "page", "cancel", "note", "resolve"]);
      expect(await status()).toMatchObject({ generation: 1, mode: "live", activeSeverity: null });
      // A fresh report of the same symptom is new evidence and pages.
      await control("advance", at + 3 * min);
      expect((await event(host(at + 3 * min))).status).toBe(200);
      for (let i = 0; i < 2; i++) await control("alarm", at + 3 * min);
      expect(calls.slice(5).map((e) => [e.kind, "severity" in e ? e.severity : null])).toEqual([["open", "major"], ["page", "major"]]);
    });
  });

  it("does not fence out settled edge minutes collected after the close-out", async () => {
    await runtime({ bindings: fixture([web(target("live")), web(target("shadow", 2))]) }, async (c) => {
      const { activate, event, control, status, command, calls } = c;
      await activate();
      const t0 = start + min;
      await control("advance", t0); await event(host(t0));
      for (let i = 0; i < 2; i++) await control("alarm", t0);
      await event(host(t0 + 1000, false)); await control("alarm", t0 + 1000);
      const ok = [2, 3, 4, 5, 6].map((m) => edge(start + m * min, 10));
      expect(await control("edge", settle(start + 6 * min), batch(...ok))).toBe(true);
      // Recovered: nothing is failing, but the incident stays open for the recovery period.
      expect(await status()).toMatchObject({ activeSeverity: null, incidentGeneration: 1 });
      expect((await status()).recoveredAt).not.toBeNull();
      const at = start + 9 * min;
      await ready(c, at);
      expect(await switchTo(c, at)).toEqual(closing);
      for (let i = 0; i < 4; i++) await control("alarm", at);
      // A lagging collector delivers a settled failing minute that closed before the close-out.
      expect(await control("edge", at + 30_000, batch(edge(start + 7 * min, 0, 20)))).toBe(true);
      expect((await status()).activeSeverity).toBe("critical");
      expect((await command("restore", 2)).status).toBe(200);
      for (let i = 0; i < 6; i++) await control("alarm", at + 30_000);
      expect(calls.filter((e) => e.generation > 1 && e.kind !== "note").map((e) => [e.kind, "severity" in e ? e.severity : null]))
        .toEqual([["open", "critical"], ["page", "critical"]]);
    });
  });
});

it.each(["uncertain", "rejected"] as const)("does not page Critical again after a person closes an incident whose promotion note was held (%s)", async (hold) => {
  const t = target("live");
  t.nodes[0]!.settings.checks.container_restart = { enabled: true, severity: "critical" };
  await runtime({ bindings: fixture([t]), provider: async ({ effect, sync, key }) => {
    if (sync) return { ...confirmed, resolved: true };
    if (key) return { disposition: "rejected" }; // the held note was never shown
    if (!effect) return null;
    if (effect.kind === "note") return { disposition: hold, retryAfterMs: 3 * 60 * min };
    return { ...confirmed, pageId: effect.kind === "page" ? effect.id : undefined };
  } }, async ({ activate, event, control, calls, status }) => {
    await activate(); await event(host()); await control("alarm"); await control("alarm");
    const at = start + min;
    await control("advance", at);
    await event({ ...pulse(at), payload: { ...pulse(at).payload, active: true } });
    for (let i = 0; i < 4; i++) await control("alarm", at);
    expect(calls.at(-1)).toMatchObject({ kind: "page", severity: "critical" });
    // The person saw the Critical page and closed the incident; the sync learns it.
    for (let i = 0; i < 6; i++) await control("alarm", at + 2 * min);
    for (let i = 0; i < 6; i++) await control("alarm", at + 4 * 60 * min);
    expect(calls.filter((e) => e.kind === "page" && e.severity === "critical")).toHaveLength(1);
    expect(calls.filter((e) => e.kind === "open")).toHaveLength(1);
    expect(await status()).toMatchObject({ incidentGeneration: 1 });
  });
});

it("pages a correct-clock node's new failure inside a fast node's clock lead after its recovery", async () => {
  const t = target("live");
  t.nodes.push(target("live", 1, node).nodes[0]!);
  await runtime({ bindings: fixture([t]) }, async ({ activate, event, control, calls, status }) => {
    await activate(1, [root, node]);
    const lead = 50_000; // the root agent's clock runs 50 s ahead
    expect((await event(host(start + lead))).status).toBe(200);
    await control("alarm"); await control("alarm");
    await control("advance", start + min);
    expect((await event(host(start + min + lead, false))).status).toBe(200);
    await control("alarm", start + min);
    expect(await status()).toMatchObject({ activeSeverity: null, recoveredAt: start + min });
    // Real time 20 s after the root's clear, which its clock stamped 50 s ahead.
    await control("advance", start + min + 20_000);
    expect((await event(host(start + min + 20_000, true, node), key(node))).status).toBe(200);
    for (let i = 0; i < 3; i++) await control("alarm", start + min + 20_000);
    expect(calls.filter((e) => e.kind === "page").map((e) => [e.kind, e.severity])).toEqual([["page", "major"], ["page", "major"]]);
    expect(await status()).toMatchObject({ activeSeverity: "major", pendingSeverity: "major" });
  });
});

// ---------- a Worker's runs ----------

const at = (m: number) => start + m * min, FIVE = "*/5 * * * *", FAILED = "scriptThrewException";
/** A cron every minute, with the alarms that are due. */
async function crons(c: Client, clock: { now: number }, from: number, to: number) {
  for (let i = from; i <= to; i++) {
    clock.now = at(i);
    await c.control("cron", clock.now);
    let wake = await c.control("wake", clock.now, undefined, engine);
    for (let n = 0; wake !== null && wake <= clock.now && n < 12; n++) wake = await c.control("alarm", clock.now, undefined, engine);
  }
}
/** The shadow records of the Worker's service. */
async function records(c: Client): Promise<ShadowPage> {
  return (await c.send(`/v1/shadow?service=${engine}`, "GET", read)).json() as Promise<ShadowPage>;
}
type Bench = Client & { clock: { now: number }; api: ReturnType<typeof accountApi>; run: (from: number, to: number) => Promise<void> };
async function withWorker(services: ReturnType<typeof worker>[], test: (b: Bench) => Promise<void>) {
  const clock = { now: start }, api = accountApi(clock);
  await runtime({ bindings: fixture(services), analytics: (req) => api.analytics(req), schedules: (name) => api.schedules(name) },
    (c) => test({ ...c, clock, api, run: (from, to) => crons(c, clock, from, to) }));
}

it("a Worker service without hostnames is prepared, activated with no proofs, and collects runs", async () => {
  await withWorker([worker("live")], async ({ activateWorker, run, status, api, calls, heartbeatResponses }) => {
    await activateWorker();
    expect((await status(engine)).runs).toEqual({ through: null, readAt: null, unreadable: 0 });
    api.crons = [FIVE, "0 0 31W * *"]; // the second is one we don't understand
    await run(1, 12);
    // Each minute the two queries; the schedules at once, and again ten minutes later.
    expect(api.asked.filter((a) => a.startsWith("schedules"))).toEqual(["schedules of mail-engine", "schedules of mail-engine"]);
    expect(api.asked).toHaveLength(12 * 2 + 2);
    expect(await status(engine)).toMatchObject({ generation: 1, mode: "live", lastProcessedMinute: null, activeSeverity: null,
      runs: { through: at(9), readAt: at(11), unreadable: 1 }, pipeline: { at: at(12), healthy: true, issues: [] } });
    expect(heartbeatResponses).toHaveLength(12);
    expect(calls).toEqual([]);
  });
});

it("a failing job on it opens an incident through the provider double", async () => {
  await withWorker([worker("live")], async ({ activateWorker, run, status, api, calls, evict }) => {
    await activateWorker();
    api.status = (m) => m === 5 || m === 10 ? FAILED : "success";
    await run(1, 12);
    expect(calls).toEqual([]);
    await evict(engine);
    await run(13, 13);
    expect(calls.map((c) => [c.kind, c.service])).toEqual([["open", engine], ["page", engine]]);
    expect(calls[0]).toMatchObject({ severity: "major", signals: [{ key: `scheduled_job:${FIVE}`, evidence: { worker: "mail-engine", failed: 2, status: FAILED } }] });
    // Its next success ends it, and half an hour later the incident.
    await run(14, 49);
    expect(calls.map((c) => c.kind)).toEqual(["open", "page", "cancel", "note", "resolve"]);
    expect(await status(engine)).toMatchObject({ openIncident: false, queued: 0 });
  });
});

it("the production provider links a Worker's incident to its logs, in the account the configuration names", async () => {
  const clock = { now: start }, api = accountApi(clock), opened: { title: string; description: string }[] = [];
  await runtime({ bindings: { ...fixture([worker("live")]), ...providerFixture.env, ONEUPTIME_VERSION: "18.0.0" }, unavailable: true,
    analytics: (req) => api.analytics(req), schedules: (name) => api.schedules(name), oneuptime: async (req) => {
      const { pathname } = new URL(req.url);
      if (pathname.endsWith("/get-list")) return Response.json({ count: 0, data: [] });
      if (pathname !== "/api/incident") return new Response(null, { status: 500 });
      opened.push((await req.json() as { data: typeof opened[number] }).data);
      return Response.json({ _id: "incident-1" });
    } }, async (c) => {
    await c.activateWorker();
    api.status = (m) => m === 5 || m === 10 ? FAILED : "success";
    await crons(c, clock, 1, 13);
    expect(opened).toHaveLength(1);
    expect(opened[0]!.title).toMatch(/^mail-engine: job /);
    expect(opened[0]!.description.split("\n")[0]).toBe(`[Worker logs](https://dash.cloudflare.com/${account}/workers/services/view/mail-engine/production/observability)`);
  });
});

it("crashes open an incident too, and with hostnames both kinds of evidence are judged in one minute", async () => {
  const t = worker("live"), clock = { now: start }, api = accountApi(clock);
  t.hosts = [{ name: "mail.example.test", zoneTag: "a".repeat(32) }];
  t.nodes[0]!.settings.checks.http_5xx = { enabled: true, severity: "major", window_minutes: 5, min_errors: 3, min_ratio: 0.05 };
  const site = lagging(clock, () => [[200, 20]], () => [], () => 0);
  await runtime({ bindings: fixture([t]), schedules: (name) => api.schedules(name),
    analytics: async (req) => (await req.clone().text()).includes("workersInvocations") ? api.analytics(req) : site(req) }, async (c) => {
    await c.activateWorker();
    api.crashes = (m) => m >= 10 ? 2 : 0;
    await crons(c, clock, 1, 25);
    expect(c.calls.filter((e) => e.kind === "open")).toMatchObject([{ signals: [{ key: "worker_crash", evidence: { worker: "mail-engine" } }] }]);
    expect(await c.status(engine)).toMatchObject({ lastProcessedMinute: at(22), activeSeverity: "major" });
  });
});

it("a missing page of a Worker's site opens one incident, and new settings don't report it again", async () => {
  const clock = { now: start }, api = accountApi(clock), limits: (string | null)[] = [];
  const services = [1, 2].map((generation) => {
    const t = worker("live", generation);
    t.hosts = [{ name: "mail.example.test", zoneTag: "a".repeat(32) }];
    t.nodes[0]!.settings.checks.http_4xx_spike = { enabled: true, severity: "minor" };
    return t;
  });
  const site = lagging(clock, () => [[200, 20], [404, 15]], () => [], () => 0);
  const page = (extra: object) => [{ count: 1, dimensions: { clientRequestHTTPHost: "mail.example.test", clientRequestPath: "/help", ...extra } }];
  await runtime({ bindings: fixture(services), schedules: (name) => api.schedules(name), analytics: async (req) => {
    const body = await req.clone().text();
    if (body.includes("workersInvocations")) return api.analytics(req);
    const limit = req.headers.get("X-Rate-Limit-Type");
    if (!/query (?:MissingPages|WorkedBefore|OwnLinks)\(/.test(body)) { if (limit) throw new Error("the totals changed their limit"); return site(req); }
    limits.push(limit);
    return Response.json({ data: { viewer: { zones: [{ missing: page({ datetimeMinute: iso(clock.now - 4 * min) }), before: page({ date: "2026-01-01" }), lately: [], linked: [] }] } } });
  } }, async (c) => {
    await c.activateWorker();
    await crons(c, clock, 1, 45);
    expect(c.calls.filter((e) => e.kind === "open")).toMatchObject([{ severity: "minor", signals: [{ key: "missing_page", evidence: { missing: [{ route: "/help" }] } }] }]);
    expect(c.calls.map((e) => e.kind)).toContain("resolve");
    expect(new Set(limits)).toEqual(new Set(["account-based"]));
    await c.activateWorker(2, at(45) + 1000);
    await crons(c, clock, 46, 65);
    expect(limits.length).toBeGreaterThan(15);
    expect(c.calls.filter((e) => e.kind === "open")).toHaveLength(1);
  });
});

it("a broken link of a Worker's own site opens one incident, at its daily look", async () => {
  const clock = { now: start }, api = accountApi(clock), asked: string[] = [], DAILY = 18 * 60; // 04:00 UTC
  const t = worker("live");
  t.hosts = [{ name: "mail.example.test", zoneTag: "a".repeat(32) }];
  t.nodes[0]!.settings.checks.http_4xx_spike = { enabled: true, severity: "minor" };
  const site = lagging(clock, () => [[200, 20]], () => [], () => 0);
  const pages: Record<string, string> = { "/": `<base href="/en/"><a href="about">About</a><!-- <a href="/commented">x</a> --><a rel="nofollow" href="/buy">Buy</a><a href="/it&#39;s">x</a><a>none</a>`,
    "/en/about": `<p><a class=x href='/cookie-policy'>Cookies</a>` };
  await runtime({ bindings: fixture([t]), schedules: (name) => api.schedules(name), sites: (req) => {
    const { pathname } = new URL(req.url);
    expect(req.headers.get("user-agent")).toContain("link check");
    asked.push(pathname);
    return pages[pathname] ? new Response(pages[pathname], { headers: { "content-type": "text/html" } }) : new Response("no", { status: 404 });
  }, analytics: async (req) => {
    const body = await req.clone().text();
    if (body.includes("workersInvocations")) return api.analytics(req);
    return /query (?:MissingPages|WorkedBefore|OwnLinks)\(/.test(body) ? Response.json({ data: { viewer: { zones: [{}] } } }) : site(req);
  } }, async (c) => {
    await c.activateWorker(1, at(DAILY - 10));
    await crons(c, clock, DAILY - 9, DAILY + 45);
    expect(asked).toEqual(["/robots.txt", "/", "/en/about", "/cookie-policy", "/cookie-policy"]);
    expect(c.calls.filter((e) => e.kind === "open")).toMatchObject([{ severity: "minor",
      signals: [{ key: "missing_page", evidence: { missing: [{ host: "mail.example.test", route: "/cookie-policy", from: "/en/about" }], more: 0 } }] }]);
    expect(c.calls.map((e) => e.kind)).toContain("resolve");
  });
});

it("new settings keep the known schedules: one removed around the switch is still reported", async () => {
  await withWorker([worker(), worker("shadow", 2)], async (c) => {
    c.api.crons = [FIVE, "0 4 * * *"];
    await c.activateWorker();
    await c.run(1, 12);
    c.api.crons = [FIVE];
    await c.activateWorker(2, at(12) + 1000);
    // The outcomes start anew, and the schedules are read again at once.
    expect((await c.status(engine)).runs).toEqual({ through: null, readAt: null, unreadable: 0 });
    await c.run(13, 13);
    expect((await records(c)).records.filter((r) => r.wouldPage)).toMatchObject([{ start: at(13), checks: ["schedule_removed"], severity: "minor" }]);
    expect((await c.status(engine)).runs).toMatchObject({ readAt: at(13) });
  });
});

it("restore restarts `since`, so runs due while it was paused are not missed", async () => {
  await withWorker([worker(), worker("shadow", 2)], async (c) => {
    await c.activateWorker();
    await c.run(1, 12);
    await c.activateWorker(2, at(12) + 1000);
    // Failures that the first settings never judged, still among the records after the restore.
    c.api.status = (m) => m === 20 || m === 25 ? FAILED : "success";
    c.clock.now = at(26);
    await c.control("advance", at(26), undefined, engine);
    expect((await c.command("restore", 2, engine)).status).toBe(200);
    await c.run(27, 45);
    expect(c.api.from.slice(12)).toEqual([...Array.from({ length: 19 }, () => at(26))]);
    expect((await records(c)).records.filter((r) => r.wouldPage)).toEqual([]);
    expect(await c.status(engine)).toMatchObject({ generation: 1, activeSeverity: null, runs: { through: at(42) } });
  });
});

it("shadow without hostnames: a would-be incident is recorded and coverage advances while runs are read", async () => {
  await withWorker([worker()], async (c) => {
    await c.activateWorker();
    c.api.status = (m) => m === 5 || m === 10 ? FAILED : "success";
    await c.run(1, 20);
    const { records: found, coverage } = await records(c);
    expect(found.filter((r) => r.wouldPage)).toMatchObject([{ start: at(13), checks: ["scheduled_job"], pages: 1, evidenceQuality: "complete" }]);
    expect(coverage).toMatchObject({ from: start, through: at(20) });
    // Only the minute of the activation, before the first reading.
    expect(found.filter((r) => !r.wouldPage)).toMatchObject([{ start, end: at(1), evidenceQuality: "unknown" }]);
    expect(c.calls).toEqual([]);
  });
});

it("shadow without hostnames: coverage stops when runs can't be read", async () => {
  await withWorker([worker()], async (c) => {
    await c.activateWorker();
    await c.run(1, 5);
    c.api.runs = () => new Response(null, { status: 503 });
    await c.run(6, 9);
    const gaps = async () => (await records(c)).records.filter((r) => !r.wouldPage && r.start > start);
    expect(await gaps()).toMatchObject([{ start: at(6), end: null, evidenceQuality: "unknown" }]);
    expect((await c.status(engine)).pipeline).toMatchObject({ healthy: false, issues: ["runs"] });
    c.api.runs = undefined;
    await c.run(10, 12);
    expect(await gaps()).toMatchObject([{ start: at(6), end: at(10) }]);
    const page = await records(c);
    expect(compare(page.records, [], { coverage: [page.coverage] })).toMatchObject({ unknownMinutes: 1 + 4 });
  });
});

it("a rate limit on the runs is kept across eviction, and nothing is asked until it is over", async () => {
  await withWorker([worker()], async (c) => {
    await c.activateWorker();
    c.api.runs = () => new Response(null, { status: 429, headers: { "retry-after": "150" } });
    await c.run(1, 1);
    expect(c.api.asked).toEqual(["runs", "crashes"]);
    await c.evict(engine);
    c.api.runs = undefined;
    await c.run(2, 3);
    expect(c.api.asked).toHaveLength(2);
    expect((await c.status(engine)).pipeline).toMatchObject({ healthy: false, issues: ["rate_limited"] });
    expect(c.heartbeatResponses).toEqual([]);
    await c.run(4, 4);
    expect(c.api.asked).toHaveLength(5);
    expect(c.heartbeatResponses).toEqual([204]);
  });
});

it("a daily job that failed while nothing could be read for three hours is reported afterwards", async () => {
  await withWorker([worker()], async (c) => {
    c.api.crons = [FIVE, "0 11 * * *"];
    c.api.status = (_, cron) => cron === FIVE ? "success" : FAILED;
    await c.activateWorker();
    await c.run(1, 12);
    c.api.runs = c.api.refused = () => new Response(null, { status: 503 });
    await c.run(13, 192);
    expect((await records(c)).records.filter((r) => r.wouldPage)).toEqual([]);
    c.api.runs = c.api.refused = undefined;
    await c.run(193, 194);
    expect((await records(c)).records.filter((r) => r.wouldPage)).toMatchObject([{ start: at(193), checks: ["scheduled_job"] }]);
    // Caught up at once: the next query is a short one again.
    expect(c.api.from.at(-1)).toBe(at(190 - 30));
  });
}, 30_000);

it("a deleted Worker widens the shared query only in an outage and the first minute after it", async () => {
  const shop = "shop-engine.worker.internal";
  await withWorker([worker(), worker("shadow", 1, shop)], async (c) => {
    const reach = () => c.clock.now - c.api.from.at(-1)!, last = async () => (await c.status(shop)).pipeline!.issues;
    c.api.crons = [FIVE, "0 13 * * *"];
    c.api.status = (_, cron) => cron === FIVE ? "success" : FAILED;
    await c.activateWorker();
    await c.activateWorker(1, start, shop);
    await c.run(1, 12);
    c.api.gone.add("shop-engine");
    await c.run(13, 80);
    expect(await last()).toEqual(["worker_missing"]);
    expect(reach()).toBe(34 * min); // As far as the other Worker needs: its data is 4 minutes behind.
    c.api.runs = c.api.refused = () => new Response(null, { status: 503 });
    await c.run(81, 260);
    expect((await last()).sort()).toEqual(["runs", "schedules"]);
    c.api.runs = c.api.refused = undefined;
    await c.run(261, 261);
    expect(reach()).toBeGreaterThan(180 * min);
    expect(reach()).toBeLessThanOrEqual(360 * min);
    expect((await records(c)).records.filter((r) => r.wouldPage)).toMatchObject([{ start: at(261), checks: ["scheduled_job"] }]);
    for (let m = 262; m < 266; m++) {
      await c.run(m, m);
      expect(reach()).toBe(34 * min);
    }
    expect(await c.status(shop)).toMatchObject({ shadow: { open: 0 }, runs: { readAt: at(11) }, pipeline: { healthy: true, issues: ["worker_missing"] } });
  });
}, 30_000);

/** Crons with one daily job that is due at 11:00, minute 60, besides the five-minute one. */
const daily = (api: Bench["api"], status: string | null = FAILED) => {
  api.crons = [FIVE, "0 11 * * *"];
  api.status = (_, cron) => cron === FIVE ? "success" : status;
};
const would = async (c: Client) => (await records(c)).records.filter((r) => r.wouldPage);

it.each([["failed", FAILED, 63], ["never started", null, 70]] as const)("a daily job that %s just before new settings is reported by them", async (_, status, reported) => {
  await withWorker([worker(), worker("shadow", 2)], async (c) => {
    daily(c.api, status);
    await c.activateWorker();
    await c.run(1, 60);
    await c.activateWorker(2, at(61));
    await c.run(62, reported - 1);
    expect(await would(c)).toEqual([]);
    await c.run(reported, reported + 2);
    expect(await would(c)).toMatchObject([{ start: at(reported), checks: ["scheduled_job"], pages: 1 }]);
  });
});

it("a five-minute job's failure just before new settings counts with the next one", async () => {
  await withWorker([worker(), worker("shadow", 2)], async (c) => {
    c.api.status = (m) => m >= 60 ? FAILED : "success";
    await c.activateWorker();
    await c.run(1, 60);
    await c.activateWorker(2, at(61));
    await c.run(62, 68);
    expect(await would(c)).toMatchObject([{ start: at(68), checks: ["scheduled_job"] }]);
  });
});

it("a failure that the old settings reported isn't reported again by the new ones", async () => {
  await withWorker([worker(), worker("shadow", 2)], async (c) => {
    daily(c.api);
    await c.activateWorker();
    await c.run(1, 63);
    expect(await would(c)).toHaveLength(1);
    await c.activateWorker(2, at(64));
    await c.run(65, 80);
    expect(await would(c)).toEqual([]);
  });
});

it("a job that failed just before a service went live is paged", async () => {
  await withWorker([worker(), worker("live", 2)], async (c) => {
    daily(c.api);
    await c.activateWorker();
    await c.run(1, 60);
    await c.activateWorker(2, at(61));
    await c.run(62, 63);
    expect(c.calls.map((e) => e.kind)).toEqual(["open", "page"]);
  });
});

it("a restore judges from the restore, also for settings that had taken over from others", async () => {
  await withWorker([worker(), worker("shadow", 2)], async (c) => {
    daily(c.api);
    await c.activateWorker();
    await c.run(1, 40);
    await c.activateWorker(2, at(41));
    await c.run(42, 50);
    await c.rebind(fixture([worker("shadow", 2), worker("shadow", 3)]));
    await c.activateWorker(3, at(51));
    await c.run(52, 60);
    await c.control("advance", at(61), undefined, engine);
    expect((await c.command("restore", 3, engine)).status).toBe(200);
    await c.run(62, 75);
    expect(c.api.from.slice(-14)).toEqual(Array(14).fill(at(61)));
    expect(await c.status(engine)).toMatchObject({ generation: 2 });
    expect(await would(c)).toEqual([]);
  });
});

it("a restore doesn't report a removed schedule again, but does report one removed since", async () => {
  await withWorker([worker(), worker("shadow", 2)], async (c) => {
    c.api.crons = [FIVE, "0 4 * * *", "0 5 * * *"];
    await c.activateWorker();
    await c.run(1, 12);
    await c.activateWorker(2, at(12) + 1000);
    c.api.crons = [FIVE, "0 5 * * *"];
    await c.run(13, 14);
    expect(await would(c)).toMatchObject([{ start: at(13), checks: ["schedule_removed"] }]);
    c.api.crons = [FIVE];
    await c.control("advance", at(15), undefined, engine);
    expect((await c.command("restore", 2, engine)).status).toBe(200);
    await c.run(16, 17);
    expect(await would(c)).toMatchObject([{ start: at(16), checks: ["schedule_removed"] }]);
    c.clock.now = at(18);
    const { signals } = (await c.control("state", at(18), undefined, engine)) as unknown as { signals: string[] };
    expect(signals).toEqual(["schedule_removed:0 5 * * *"]);
  });
});

it("one failed schedules read before our own cron stopped doesn't shorten the catch-up", async () => {
  await withWorker([worker()], async (c) => {
    daily(c.api);
    await c.activateWorker();
    await c.run(1, 40);
    c.api.refused = () => new Response(null, { status: 503 });
    await c.run(41, 41);
    expect((await c.status(engine)).pipeline!.issues).toEqual(["schedules"]);
    c.api.refused = undefined;
    await c.run(180, 180);
    expect(await would(c)).toMatchObject([{ start: at(180), checks: ["scheduled_job"] }]);
  });
});

it("runs sent with a refused traffic batch change nothing", async () => {
  const t = worker("live");
  t.hosts = [{ name: "mail.example.test", zoneTag: "a".repeat(32) }];
  t.nodes[0]!.settings.checks.http_5xx = { enabled: true, severity: "major", window_minutes: 5, min_errors: 3, min_ratio: 0.05 };
  await runtime({ bindings: fixture([t]) }, async (c) => {
    await c.activateWorker();
    const { revision, runs: before } = await c.status(engine), now = at(10);
    const payload = { since: start, schedules: [{ cron: FIVE, modifiedAt: start - 600 * min }], records: { from: start, canary: [at(5)], rows: [{ cron: FIVE, at: at(5), status: FAILED }] } };
    const send = (recent: unknown[]) => c.control("edge", now, [1, revision, { recent, baseline: [], issues: [] }, now, 0, payload], engine);
    expect(await send(Array.from({ length: 6 }, (_, i) => ({ ...edge(at(i + 1), 1), service: engine, node: engine })))).toBe(false);
    expect((await c.status(engine)).runs).toEqual(before);
    expect(await send([])).toBe(true);
    expect((await c.status(engine)).runs).toEqual({ through: at(5), readAt: now, unreadable: 0 });
  });
});

it("runs that don't fit change nothing, and the next minute reads the same data", async () => {
  await withWorker([worker("live")], async (c) => {
    c.api.status = (m) => m === 5 || m === 10 ? FAILED : "success";
    await c.activateWorker();
    await c.run(1, 12);
    const { runs: before } = await c.status(engine);
    await c.control("limit", at(13), [64 * 1024 + 1], engine);
    await c.run(13, 13);
    expect((await c.status(engine)).runs).toEqual(before);
    expect(c.heartbeatResponses).toHaveLength(12);
    expect(c.calls).toEqual([]);
    await c.control("limit", at(14), [1_500_000], engine);
    await c.run(14, 14);
    expect(c.api.from.at(-1)).toBe(c.api.from.at(-2));
    expect(c.calls.map((e) => e.kind)).toEqual(["open", "page"]);
    expect(c.heartbeatResponses).toHaveLength(13);
  });
});

// Every minute at which new settings can take over: before the run, while it is undecided, and after it was reported.
it.each([["never started", null, 3], ["failed", FAILED, 3], ["failed, its record later than our own", FAILED, 6]] as const)(
  "a daily job that %s is reported exactly once, whenever new settings take over", async (_, status, lag) => {
    for (let to = 58; to <= 75; to++) await withWorker([worker(), worker("shadow", 2)], async (c) => {
      daily(c.api, status);
      c.api.lag = lag;
      await c.activateWorker();
      await c.run(40, to - 1);
      const before = await would(c);
      await c.activateWorker(2, at(to));
      await c.run(to + 1, 90);
      const all = [...before, ...await would(c)];
      expect(all, `switch at ${to}`).toHaveLength(1);
      expect(all).toMatchObject([{ checks: ["scheduled_job"], pages: 1 }]);
    });
  }, 60_000);

it.each([["never started", null, 62, 66], ["never started", null, 58, 69], ["failed", FAILED, 61, 62], ["failed", FAILED, 64, 66]] as const)(
  "a daily job that %s is reported once across two switches (%#)", async (_, status, first, second) => {
    await withWorker([worker(), worker("shadow", 2)], async (c) => {
      daily(c.api, status);
      await c.activateWorker();
      await c.run(40, first - 1);
      const all = await would(c);
      await c.activateWorker(2, at(first));
      await c.run(first + 1, second - 1);
      all.push(...await would(c));
      await c.rebind(fixture([worker("shadow", 2), worker("shadow", 3)]));
      await c.activateWorker(3, at(second));
      await c.run(second + 1, 90);
      all.push(...await would(c));
      expect(all).toHaveLength(1);
      expect(all).toMatchObject([{ checks: ["scheduled_job"], pages: 1 }]);
    });
  });
