import { expect, it } from "vitest";
import providerFixture from "./fixtures/oneuptime.json" with { type: "json" };
import { confirmed, fixture, heartbeat, host, key, min, root, runtime, start, switches, target } from "./runtime.js";

type Client = Parameters<Parameters<typeof runtime>[1]>[0];
const live = () => fixture([target("live")]);
const linked = { ...confirmed, pageId: "alert-1" };
const held = { code: "hold_unreliable", effectId: "private-value", kind: "sync", status: 500, body: "not for status" };

async function page(r: Client) {
  await r.activate();
  expect((await r.event(host())).status).toBe(200);
  await r.control("alarm");
  await r.control("alarm");
}

// Bound even a failed assertion waiting on an alarm the coordinator never sent.
function barrier() {
  const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  return {
    async wait() { entered.resolve(); await release.promise; },
    async during(request: Promise<unknown>, action: () => Promise<void>) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([entered.promise, new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error("provider not reached")), 3000);
        })]);
        await action();
      } finally { clearTimeout(timer); release.resolve(); await request; }
    },
  };
}

it.each(["major", "critical"] as const)("syncs only a confirmed %s once per minute, including beyond +15 and after eviction", async (severity) => {
  const config = target("live");
  config.nodes[0]!.settings.checks.memory_high!.severity = severity;
  const syncs: unknown[] = [];
  await runtime({ bindings: fixture([config]), provider: async ({ effect, sync, context }) => {
    if (sync) syncs.push({ sync, context });
    return effect?.kind === "page" ? linked : confirmed;
  } }, async (r) => {
    await page(r);
    expect(await r.control("wake")).toBe(start + min);
    expect(await r.control("alarm", start + min - 1)).toBe(start + min);
    expect(syncs).toEqual([]);
    await r.evict();
    await Promise.all([r.control("alarm", start + min), r.control("alarm", start + min)]);
    expect(syncs).toMatchObject([{ sync: { service: root, generation: 1, mode: "live" },
      context: { effect: null, incidentId: "incident-1", pageId: "alert-1", notificationId: r.calls[1]!.id, routing: config.routing } }]);
    await r.evict();
    expect(await r.control("alarm", start + min)).toBe(start + 2 * min);
    expect(await r.control("alarm", start + 16 * min)).toBe(start + 17 * min);
    expect(syncs).toHaveLength(2); // no burst of catch-up calls
    expect(r.calls.map((e) => e.kind)).toEqual(["open", "page"]);
    expect(await r.status()).toMatchObject({ pendingSeverity: severity, queued: 0, outboundPages: 1 });
  });
});

it.each(["idle", "shadow", "minor", "unlinked", "uncertain"] as const)("does not poll a service that is %s", async (mode) => {
  const config = target(mode === "shadow" ? "shadow" : "live");
  if (mode === "minor") config.nodes[0]!.settings.checks.memory_high!.severity = "minor";
  let requests = 0;
  await runtime({ bindings: fixture([config]), provider: async ({ effect }) => {
    requests++;
    if (effect?.kind === "page") return mode === "uncertain" ? { disposition: "uncertain", retryAfterMs: 5 * min } : mode === "unlinked" ? confirmed : linked;
    return confirmed;
  } }, async (r) => {
    if (mode === "idle") await r.activate(); else await page(r);
    for (let i = 1; i <= 3; i++) expect(await r.control("alarm", start + i * min)).toBe(mode === "uncertain" ? start + 5 * min : null);
    expect(requests).toBe(mode === "shadow" || mode === "idle" ? 0 : 2);
  });
});

it("does not activate the production provider on complete synthetic bindings without capability proof", async () => {
  await runtime({ bindings: { ...live(), ...providerFixture.env }, unavailable: true }, async (r) => {
    await r.prepare();
    expect((await r.event(heartbeat())).status).toBe(200);
    expect((await r.command("activate", 1, root, switches())).status).toBe(503);
    expect((await r.status()).generation).toBeNull();
    expect(await r.control("alarm", start + min)).toBeNull();
  });
});

it("accepts only a confirmed correlated ACK, stops polling and retains coverage across recurrence", async () => {
  let reads = 0;
  await runtime({ bindings: live(), provider: async ({ sync, context, effect }) => {
    if (!sync) return effect?.kind === "page" ? linked : confirmed;
    const ack = { severity: "major", notificationId: context.notificationId };
    switch (++reads) {
      case 1: return { ...confirmed, disposition: "uncertain", ack };
      case 2: return { ...confirmed, incidentId: "foreign", ack };
      case 3: return { ...confirmed, ack: { ...ack, notificationId: "foreign" } };
      default: return { ...confirmed, ack };
    }
  } }, async (r) => {
    await page(r);
    for (let i = 1; i <= 3; i++) {
      expect(await r.control("alarm", start + i * min)).toBe(start + (i + 1) * min);
      expect((await r.status()).pendingSeverity).toBe("major");
    }
    await r.control("alarm", start + 4 * min);
    expect(await r.status()).toMatchObject({ pendingSeverity: null, activeSeverity: "major", queued: 1 });
    expect(await r.control("alarm", start + 4 * min)).toBeNull();
    await r.evict();
    for (const i of [5, 6]) {
      await r.control("advance", start + i * min);
      expect((await r.event(host(start + i * min, i === 6))).status).toBe(200);
      await r.control("alarm", start + i * min);
    }
    expect(reads).toBe(4);
    expect(r.calls.map((e) => e.kind)).toEqual(["open", "page", "cancel", "note", "note"]);
    expect(await r.status()).toMatchObject({ pendingSeverity: null, activeSeverity: "major", queued: 0 });
  });
});

it("persists sync Retry-After and only the latest redacted hold; cancellation outranks the cooldown", async () => {
  let reads = 0;
  await runtime({ bindings: live(), provider: async ({ sync, effect }) => {
    if (!sync) return effect?.kind === "page" ? linked : confirmed;
    reads++;
    return { disposition: "uncertain", retryAfterMs: 3 * min, events: [held,
      { ...held, code: reads === 1 ? "hold_ambiguous" : "states_unusable" }, { ...held, code: "request_failed" }] };
  } }, async (r) => {
    await page(r);
    expect(await r.control("alarm", start + min)).toBe(start + 4 * min);
    await r.evict();
    expect((await r.status()).delivery).toEqual({ code: "hold_ambiguous", kind: "sync", at: start + min, attempts: 1 });
    expect(await r.control("alarm", start + 3 * min)).toBe(start + 4 * min);
    expect(await r.control("alarm", start + 4 * min)).toBe(start + 7 * min);
    expect((await r.status()).delivery).toEqual({ code: "states_unusable", kind: "sync", at: start + 4 * min, attempts: 2 });
    await r.event(host(start + 4 * min, false));
    await r.control("alarm", start + 4 * min);
    expect(r.calls.at(-1)?.kind).toBe("cancel");
    expect(await r.control("alarm", start + 4 * min)).toBe(start + 34 * min);
    expect(reads).toBe(2);
  });
});

it("reports holds on an ordinary delivery and does not bypass its Retry-After with a sync", async () => {
  let reads = 0;
  await runtime({ bindings: live(), provider: async ({ sync, effect }) => {
    if (sync) reads++;
    if (effect?.kind === "note") return { disposition: "rejected", retryAfterMs: 3 * min, events: [{ ...held, kind: "note" }] };
    return effect?.kind === "page" ? linked : confirmed;
  } }, async (r) => {
    await page(r);
    const extra = { ...host(), id: "extra", payload: { ...host().payload, workload: "app/web" } };
    await r.event(extra);
    expect(await r.control("alarm")).toBe(start + 3 * min);
    expect((await r.status()).delivery).toEqual({ code: "hold_unreliable", kind: "note", at: start, attempts: 1 });
    expect(await r.control("alarm", start + min)).toBe(start + 3 * min);
    expect(reads).toBe(0);
  });
});

it("drops a late sync after lease expiry without racing a second sync, then records a closure with no invented note", async () => {
  const pause = barrier();
  let reads = 0;
  await runtime({ bindings: live(), provider: async ({ sync, effect }) => {
    if (!sync) return effect?.kind === "page" ? linked : confirmed;
    if (++reads === 1) { await pause.wait(); return { ...confirmed, ack: { severity: "major" }, events: [held] }; }
    return { ...confirmed, resolved: true };
  } }, async (r) => {
    await page(r);
    await pause.during(r.control("alarm", start + min), async () => {
      await r.control("alarm", start + min + 1);
      expect(await r.control("alarm", start + min + 30_000)).toBe(start + 2 * min);
      expect(reads).toBe(1);
    });
    expect(await r.status()).toMatchObject({ pendingSeverity: "major", delivery: null });
    expect(await r.control("alarm", start + 2 * min)).toBeNull();
    await r.evict();
    await r.control("advance", start + 3 * min); await r.event(host(start + 3 * min));
    expect(await r.status()).toMatchObject({ incidentGeneration: 1, pendingSeverity: null, activeSeverity: null, queued: 0 });
    expect(r.calls.map((e) => e.kind)).toEqual(["open", "page"]);
  });
});

it("carries only unseen evidence into a new generation when a sync learns of human closure", async () => {
  const pause = barrier();
  await runtime({ bindings: live(), provider: async ({ sync, effect }) => {
    if (sync) { await pause.wait(); return { ...confirmed, resolved: true }; }
    return { ...(effect?.kind === "page" ? linked : confirmed), incidentId: `incident-${effect?.generation}` };
  } }, async (r) => {
    await page(r);
    await pause.during(r.control("alarm", start + min), async () => {
      const extra = { ...host(start + min), id: "extra", payload: { ...host().payload, workload: "app/web" } };
      expect((await r.event(extra)).status).toBe(200);
      await r.control("alarm", start + min);
      expect(r.calls).toHaveLength(2);
    });
    await r.control("alarm", start + min); await r.control("alarm", start + min);
    expect(r.calls.map((e) => [e.generation, e.kind])).toEqual([[1, "open"], [1, "page"], [2, "open"], [2, "page"]]);
    expect(await r.status()).toMatchObject({ incidentGeneration: 2, pendingSeverity: "major", queued: 0 });
  });
});

it.each(["recovery", "generation"] as const)("fences a sync racing %s and releases its lease for explicit work", async (race) => {
  const pause = barrier();
  await runtime({ bindings: live(), provider: async ({ sync, effect }) => {
    if (sync) { await pause.wait(); return { ...confirmed, resolved: true, events: [held] }; }
    return { ...(effect?.kind === "page" ? linked : confirmed), incidentId: `incident-${effect?.generation}` };
  } }, async (r) => {
    await page(r);
    const at = start + min;
    await pause.during(r.control("alarm", at), async () => {
      expect((await r.event(host(at, false))).status).toBe(200);
      if (race === "generation") {
        await r.control("advance", at + 31 * min);
        expect((await r.event(host(at + 31 * min))).status).toBe(200);
      }
    });
    expect((await r.status()).delivery).toBeNull();
    const now = race === "generation" ? at + 31 * min : at;
    await r.control("alarm", now);
    expect(r.calls[2]?.kind).toBe("cancel");
    if (race === "generation") {
      for (let i = 0; i < 4; i++) await r.control("alarm", now);
      expect(r.calls.slice(-2).map((e) => [e.generation, e.kind])).toEqual([[2, "open"], [2, "page"]]);
      expect(await r.status()).toMatchObject({ incidentGeneration: 2, pendingSeverity: "major" });
    } else expect((await r.status()).recoveredAt).toBe(at);
  });
});

it("does not apply an old sync to a replacement page in the same incident", async () => {
  const pause = barrier();
  await runtime({ bindings: live(), provider: async ({ sync, effect }) => {
    if (sync) { await pause.wait(); return { ...confirmed, resolved: true, events: [held] }; }
    return effect?.kind === "page" ? { ...confirmed, pageId: `alert-${effect.at}` } : confirmed;
  } }, async (r) => {
    await page(r);
    const at = start + min;
    await pause.during(r.control("alarm", at), async () => {
      await r.control("advance", at + 1);
      expect((await r.event(host(at, false))).status).toBe(200);
      expect((await r.event(host(at + 1))).status).toBe(200);
      expect(await r.control("alarm", at + 1)).toBe(at + 30_000);
      expect(r.calls).toHaveLength(2);
    });
    for (let i = 0; i < 4; i++) await r.control("alarm", at + 1);
    expect(r.calls.map((e) => e.kind)).toEqual(["open", "page", "cancel", "note", "note", "page"]);
    expect(await r.status()).toMatchObject({ incidentGeneration: 1, pendingSeverity: "major", delivery: null, outboundPages: 2 });
  });
});

it("fences a page whose provider lookup overlapped recovery; the next episode can still page", async () => {
  const pause = barrier();
  await runtime({ bindings: { ...live(), TEST_PAGE_LOOKUP: "yes" }, provider: async ({ lookupBeforePage, effect }) => {
    if (lookupBeforePage) await pause.wait();
    return effect?.kind === "page" ? linked : confirmed;
  } }, async (r) => {
    await r.activate(); await r.event(host()); await r.control("alarm");
    await pause.during(r.control("alarm"), async () => {
      await r.control("advance", start + 1);
      expect((await r.event(host(start + 1, false))).status).toBe(200);
    });
    expect(r.calls.map((e) => e.kind)).toEqual(["open"]);
    await r.control("advance", start + min); await r.event(host(start + min));
    for (let i = 0; i < 3; i++) await r.control("alarm", start + min);
    expect(r.calls.map((e) => e.kind)).toEqual(["open", "note", "note", "page"]);
    expect(r.calls.at(-1)?.at).toBe(start + min);
  });
});

it.each(["retirement", "emergency revoke", "recovery", "expired"] as const)("blocks a sync mutation after %s during lookup", async (race) => {
  const pause = barrier(), writes: string[] = [];
  await runtime({ bindings: live(), provider: async ({ sync, effect, mutation, context }) => {
    if (mutation) writes.push(context.effect?.kind ?? "sync");
    if (sync) { await pause.wait(); return { ...confirmed, resolved: true, mutate: true }; }
    if (effect?.kind === "cancel") return { ...confirmed, mutate: true };
    return effect?.kind === "page" ? linked : confirmed;
  } }, async (r) => {
    await page(r);
    const at = start + min;
    await pause.during(r.control("alarm", at), async () => {
      // A reviewed retirement first closes the live writer out, which cancels the ladder the sync was polling.
      if (race === "retirement") expect((await r.command("revoke", 9)).status).toBe(409);
      // An emergency revoke (the slot no longer matches an installed version) suspends the writer at once.
      if (race === "emergency revoke") {
        await r.control("mismatch", at, ["active"]);
        expect((await r.command("revoke", 9)).status).toBe(200);
      }
      if (race === "expired") await r.control("advance", at + 30_000);
      if (race === "recovery") expect((await r.event(host(at, false))).status).toBe(200);
    });
    expect(writes).toEqual([]);
    if (race === "recovery") {
      await r.control("alarm", at);
      expect(writes).toEqual(["cancel"]); // an explicit stop still owns a lease after recovery
    }
  });
});

// A live-to-shadow switch over an open incident first closes it out on the still-serving live writer
// (409 closing-out). The former "replace" and "shadow" races above can no longer happen; these pin what replaces them.
async function closingOutSwitch(r: Client, at: number) {
  await r.prepare(2, at);
  expect((await r.event(heartbeat(root, 2, at), key(root, 2))).status).toBe(200);
  const res = await r.command("activate", 2, root, switches(2, [root], at));
  expect([res.status, await res.json()]).toEqual([409, { ok: false, reason: "closing-out" }]);
}

it("fences a sync that races a closing-out switch; the close-out drains and the switch then completes", async () => {
  const pause = barrier();
  await runtime({ bindings: fixture([target("live"), target("shadow", 2)]), provider: async ({ sync, effect }) => {
    if (sync) { await pause.wait(); return { ...confirmed, resolved: true, events: [held] }; }
    return { ...(effect?.kind === "page" ? linked : confirmed), incidentId: `incident-${effect?.generation}` };
  } }, async (r) => {
    await page(r);
    const at = start + min;
    await pause.during(r.control("alarm", at), () => closingOutSwitch(r, at));
    // The close-out canceled the ladder the sync was polling: its late result is dropped.
    // The held next-generation announcement (still failing) is not drained by the switch.
    expect(await r.status()).toMatchObject({ generation: 1, mode: "live", revision: 1, queued: 5, delivery: null,
      closingOut: { generation: 2, since: at, draining: 3 } });
    for (let i = 0; i < 3; i++) await r.control("alarm", at);
    expect(r.calls.slice(2).map((e) => e.kind)).toEqual(["cancel", "note", "resolve"]);
    expect((await r.command("activate", 2, root, switches(2, [root], at))).status).toBe(200);
    expect(await r.status()).toMatchObject({ generation: 2, mode: "shadow" });
  });
});

it("blocks a sync mutation once a closing-out switch canceled its ladder during the lookup", async () => {
  const pause = barrier(), writes: string[] = [];
  await runtime({ bindings: fixture([target("live"), target("shadow", 2)]), provider: async ({ sync, effect, mutation, context }) => {
    if (mutation) writes.push(context.effect?.kind ?? "sync");
    if (sync) { await pause.wait(); return { ...confirmed, resolved: true, mutate: true }; }
    return effect?.kind === "page" ? linked : confirmed;
  } }, async (r) => {
    await page(r);
    const at = start + min;
    await pause.during(r.control("alarm", at), () => closingOutSwitch(r, at));
    expect(writes).toEqual([]);
    expect(await r.status()).toMatchObject({ generation: 1, mode: "live", closingOut: { draining: 3 } });
  });
});

it.each(["seen", "absent", "canceled"] as const)("reconciles an ambiguous note before carrying a symptom after verified closure (%s)", async (outcome) => {
  let reads = 0;
  await runtime({ bindings: live(), provider: async ({ sync, effect, key }) => {
    if (key) return ++reads === 1 ? null : outcome === "absent" ? { disposition: "rejected" } : confirmed;
    if (sync || effect?.kind === "cancel") return { ...confirmed, resolved: true };
    if (effect?.kind === "note") return { disposition: "uncertain", retryAfterMs: min };
    return { ...(effect?.kind === "page" ? linked : confirmed), incidentId: `incident-${effect?.generation}` };
  } }, async (r) => {
    const at = await closeWithLostNote(r, outcome === "canceled");
    const retry = await r.control("wake", at);
    if (outcome === "canceled") {
      expect(r.calls.at(-1)?.kind).toBe("cancel");
      expect(await r.status()).toMatchObject({ incidentGeneration: 1, queued: 0, pendingSeverity: null });
      expect(retry).toBeNull(); // no active symptom remains whose visibility needs proof
      await r.evict();
      await r.control("advance", at + 1);
      expect((await r.event(host(at + 1))).status).toBe(200);
      await r.control("alarm", at + 1); await r.control("alarm", at + 1);
      expect(r.calls.slice(-2).map((e) => [e.generation, e.kind])).toEqual([[2, "open"], [2, "page"]]);
      return;
    }
    expect(await r.status()).toMatchObject({ incidentGeneration: 1, queued: 1 });
    expect(retry).toBe(at + 4000);
    await r.evict();
    await r.control("advance", at + 1000);
    expect((await r.event(secondary(at + 1000, true))).status).toBe(200);
    expect(await r.control("alarm", at + 1000)).toBe(retry);
    for (let i = 0; i < 3; i++) await r.control("alarm", retry!);
    expect((await r.event(secondary(retry!, true))).status).toBe(200);
    await r.control("alarm", retry!);
    expect(r.lookups).toEqual([r.calls[2]!.id, r.calls[2]!.id]);
    expect(r.calls.map((e) => e.kind)).toEqual(["open", "page", "note", ...(outcome === "absent" ? ["open", "page"] : [])]);
    expect(await r.status()).toMatchObject({ incidentGeneration: outcome === "absent" ? 2 : 1, queued: 0,
      pendingSeverity: outcome === "absent" ? "major" : null });
  });
});

const secondary = (at: number, active: boolean) => ({ ...host(at, active), id: `secondary:${at}`,
  payload: { ...host(at, active).payload, workload: "app/web" } });

async function closeWithLostNote(r: Client, recover: boolean) {
  await page(r);
  await r.control("advance", start + 1);
  expect((await r.event(secondary(start + 1, true))).status).toBe(200);
  const at = start + min + 1;
  expect(await r.control("alarm", start + 1)).toBe(at);
  await r.control("alarm", at); // lost note's first lookup is inconclusive
  if (recover) {
    expect((await r.event(host(at, false))).status).toBe(200);
    expect((await r.event(secondary(at, false))).status).toBe(200);
  }
  await r.control("alarm", at); // cancel or sync confirms the human closure
  return at;
}

it.each([
  ["critical", "recovered"], ["minor", "recovered"], ["major", "confirmed"], ["critical", "absent"],
  ["minor", "absent"], ["major", "in-flight"],
] as const)("delivers a fresh %s during closed-note backoff without replay on %s marker settlement", async (severity, outcome) => {
  const cfg = target("live"), pause = barrier();
  cfg.nodes[0]!.settings.checks.container_restart = { enabled: true, severity };
  const markers: (string | undefined)[] = [], opens: (string | undefined)[] = [];
  let forbiddenWrites = 0;
  await runtime({ bindings: fixture([cfg]), provider: async ({ sync, effect, key, context, mutation }) => {
    if (mutation) { forbiddenWrites++; return null; }
    if (key) {
      markers.push(context.incidentId);
      if (markers.length === 1) return null;
      if (outcome === "in-flight") await pause.wait();
      return outcome === "absent" ? { disposition: "rejected", mutate: true } : { ...confirmed, mutate: true };
    }
    if (sync || effect?.kind === "cancel") return { ...confirmed, resolved: true };
    if (effect?.kind === "note" && effect.generation === 1) return { disposition: "uncertain", retryAfterMs: min };
    if (effect?.kind === "open") opens.push(context.incidentId);
    return { ...(effect?.kind === "page" ? linked : confirmed), incidentId: `incident-${effect?.generation}` };
  } }, async (r) => {
    const at = await closeWithLostNote(r, outcome === "recovered");
    await r.evict();
    const fresh = async (time: number) => {
      await r.control("advance", time);
      const incident = { ...host(time), id: "new-task", payload: { signal: "container_restart", workload: "app/web",
        taskId: "fresh", exitCode: 137, active: severity !== "minor" } };
      expect((await r.event(incident)).status).toBe(200);
      for (let i = 0; i < 3; i++) await r.control("alarm", time);
      expect(r.calls.filter((e) => e.generation === 2).map((e) => e.kind))
        .toEqual(severity === "minor" ? ["open", "page", "note"] : ["open", "page"]);
      expect(opens).toEqual([undefined, undefined]);
    };
    if (outcome === "in-flight") await pause.during(r.control("alarm", at + 4000), () => fresh(at + 4001));
    else {
      await fresh(at + 1);
      await r.evict();
      await r.control("alarm", at + 4000);
    }
    await r.control("alarm", at + 5000);
    expect(forbiddenWrites).toBe(0);
    expect(markers).toEqual(outcome === "recovered" ? ["incident-1"] : ["incident-1", "incident-1"]);
    expect(r.calls.filter((e) => e.kind === "page").map((e) => [e.generation, e.severity])).toEqual([[1, "major"], [2, severity]]);
    expect(await r.status()).toMatchObject({ incidentGeneration: 2, queued: 0, pendingSeverity: severity === "minor" ? null : severity });
  });
});

it("cancels a carried Major when its delayed one-shot clear predates the heartbeat before closure", async () => {
  let reads = 0;
  await runtime({ bindings: live(), provider: async ({ sync, effect, key }) => {
    if (key) return ++reads === 1 ? null : { disposition: "rejected" };
    if (sync) return { ...confirmed, resolved: true };
    if (effect?.kind === "note" && effect.generation === 1) return { disposition: "uncertain", retryAfterMs: min };
    return { ...(effect?.kind === "page" ? linked : confirmed), incidentId: `incident-${effect?.generation}` };
  } }, async (r) => {
    await page(r);
    await r.control("advance", start + 1000);
    expect((await r.event(secondary(start + 1000, true))).status).toBe(200);
    const lookup = (await r.control("alarm", start + 1000))!;
    const clear = secondary(start + 10_000, false); // generated now but delivered after the new page
    await r.control("advance", start + 20_000);
    expect((await r.event(heartbeat(root, 1, start + 20_000))).status).toBe(200);
    await r.control("alarm", lookup);
    const retry = (await r.control("alarm", lookup))!;
    for (let i = 0; i < 3; i++) await r.control("alarm", retry);
    expect(await r.status()).toMatchObject({ incidentGeneration: 2, pendingSeverity: "major", outboundPages: 2 });
    await r.evict(); await r.control("advance", retry + 1);
    expect((await r.event(clear)).status).toBe(200);
    await r.control("alarm", retry + 1);
    expect(r.calls.at(-1)).toMatchObject({ generation: 2, kind: "cancel", notificationId: r.calls[4]!.id });
    expect(await r.control("alarm", retry + 1)).toBe(retry + 30 * min);
    expect(await r.status()).toMatchObject({ pendingSeverity: null, recoveredAt: retry, queued: 0 });
  });
});

it("retires the closed marker if its symptom clears before the retry, without muting a recurrence", async () => {
  await runtime({ bindings: live(), provider: async ({ sync, effect, key }) => {
    if (key) return null;
    if (sync) return { ...confirmed, resolved: true };
    if (effect?.kind === "note") return { disposition: "uncertain", retryAfterMs: min };
    return { ...(effect?.kind === "page" ? linked : confirmed), incidentId: `incident-${effect?.generation}` };
  } }, async (r) => {
    const at = await closeWithLostNote(r, false);
    await r.control("advance", at + 2);
    await r.event(secondary(at + 1, false));
    expect(await r.control("wake", at + 2)).toBeNull();
    await r.event(secondary(at + 2, true));
    for (let i = 0; i < 3; i++) await r.control("alarm", at + 5000);
    expect(r.lookups).toEqual([r.calls[2]!.id]);
    expect(r.calls.slice(-2).map((e) => [e.generation, e.kind])).toEqual([[2, "open"], [2, "page"]]);
  });
});

it("retains the possible write claim across expired and inconclusive lookups, renewing it only on a new write", async () => {
  const pause = barrier(), times: (number | undefined)[] = [];
  const claim = start + 5 * min;
  await runtime({ bindings: live(), provider: async ({ context }) => {
    times.push(context.lastWriteAt);
    if (times.length === 1) { await pause.wait(); return { ...confirmed, resolved: true }; }
    if (times.length === 2) return null;
    if (times.length === 3) return { disposition: "rejected" };
    return confirmed;
  } }, async (r) => {
    await r.activate(); await r.event(host());
    await pause.during(r.control("alarm", claim), async () => { await r.control("alarm", claim + 30_000); });
    await r.evict();
    const retry = await r.control("alarm", claim + min);
    expect(retry).toBeGreaterThan(claim + min);
    await r.control("alarm", retry!);
    expect(times).toEqual([claim, claim, claim, retry]);
    expect(r.lookups).toEqual([r.calls[0]!.id, r.calls[0]!.id]);
    expect(r.calls.map((e) => e.kind)).toEqual(["open", "open"]);
  });
});

it("hands each delivery the service's own owners and how often it was claimed", async () => {
  const config = { ...target("live"), owners: ["user-1", "user-2"] };
  const seen: unknown[] = [];
  let refused = false;
  await runtime({ bindings: fixture([config]), provider: async ({ effect, context }) => {
    if (effect) seen.push([effect.kind, context.owners, context.attempts]);
    if (effect?.kind === "open" && !refused) { refused = true; return { disposition: "rejected" }; }
    return effect?.kind === "page" ? linked : confirmed;
  } }, async (r) => {
    await page(r);
    for (let i = 1; i <= 3; i++) await r.control("alarm", start + i * 10_000);
    expect(seen).toEqual([["open", config.owners, 1], ["open", config.owners, 2], ["page", config.owners, 1]]);
  });
});
