import { expect, it } from "vitest";
import { encodeWorkerBindings } from "../../src/monitoring/worker-bindings.js";
import type { RunsPayload } from "../../src/monitoring/types.js";
import { MAX_CLOCK_SKEW_MS } from "../../src/monitoring/worker-contract.js";
import { observation, trust } from "../src/auth.js";
import { fixture, hash, heartbeat, host, key, min, node, read, root, runtime, stage, start, switches, target, write } from "./runtime.js";

it("bounds and authenticates before routing; no arbitrary node/service, internal event or operator authority", async () => {
  const t = target();
  t.nodes.push(target("shadow", 1, node).nodes[0]!);
  await runtime({ bindings: fixture([t, target("shadow", 1, stage)]) }, async ({ event, send, mf }) => {
    const crossNode = await event(heartbeat(node));
    expect(crossNode.status).toBe(403);
    expect((await event(heartbeat(), key(stage))).status).toBe(403);
    expect((await event({ ...heartbeat(), service: "invented.example.test" })).status).toBe(403);
    expect((await event(heartbeat(), read)).status).toBe(403);
    const oversize = await event({ ...heartbeat(), extra: "x".repeat(64 * 1024) });
    expect(oversize.status).toBe(413);
    // Valid for the Coordinator, so only its kind can be why it is refused.
    const payload: RunsPayload = { since: start - 60 * min, records: { from: start - 30 * min, canary: [start - 5 * min],
      rows: [{ cron: "*/5 * * * *", at: start - 5 * min, status: "success" }] }, schedules: [{ cron: "*/5 * * * *", modifiedAt: start - 60 * min }] };
    for (const body of [null, { ...host(), kind: "tick" }, { ...host(), kind: "runs", payload }, { ...host(), kind: "edge" }, { ...host(), v: 2 },
      { ...host(), payload: { ...host().payload, command: "whoami" } }, { ...host(), payload: { ...host().payload, route: "/users/123?x=y" } },
      { ...heartbeat(), payload: { ...heartbeat().payload, features: ["bogus"] } }, host(start - 5 * min - 1), host(start + 6 * min)]) {
      expect((await event(body)).status).toBe(400);
    }
    expect((await event({ ...host(), payload: { ...host().payload, workload: "other/app" } })).status).toBe(403);
    for (const token of [key(), key(stage), write]) expect((await send(`/v1/status?service=${root}`, "GET", token)).status).toBe(403);
    expect((await send("/v1/config", "PUT", read, { v: 1, action: "prepare", generation: 1, service: root })).status).toBe(403);
    expect((await send("/v1/config", "PUT", write, { v: 1, action: "prepare", generation: 1, service: root, url: "https://bad.invalid" })).status).toBe(400);
    expect(await mf.listDurableObjectIds("Coordinator")).toEqual([]);
  });
});

it("requires distinct verifier scopes and allowlisted settings even in deployed configuration", async () => {
  const a = fixture(); a.OPERATOR_WRITE_SHA256 = hash(key());
  const b = fixture(); b.MONITORING_CONFIG = b.MONITORING_CONFIG.replace('"checks":{', '"checks":{"shell":"whoami",');
  for (const bindings of [a, b]) await runtime({ bindings }, async ({ command, mf }) => {
    expect((await command("prepare")).status).toBe(503);
    expect(await mf.listDurableObjectIds("Coordinator")).toEqual([]);
  });
});

it("trusts a Worker service only with its account, one node of its own name and no agent", () => {
  const name = "mail-engine.worker.internal";
  const bindings = (change: (t: ReturnType<typeof target>) => void = () => {}, account: string | undefined = "a".repeat(32)) => {
    const t = target("shadow", 1, name);
    delete t.nodes[0]!.version;
    change(t);
    const b = fixture([t]);
    return { ...b, MONITORING_CONFIG: JSON.stringify({ ...JSON.parse(b.MONITORING_CONFIG), account }) };
  };
  expect(trust(bindings()).account).toBe("a".repeat(32));
  expect(trust(bindings()).deployments[0]!.service).toBe(name);
  const refused = [
    bindings(() => {}, ""), bindings(() => {}, "a".repeat(31)), bindings(() => {}, "A".repeat(32)),
    bindings((t) => t.nodes.push({ ...t.nodes[0]!, node: "peer.example.test" })),
    bindings((t) => { t.nodes[0]!.version = "1.2.3"; }),
  ];
  const without = bindings();
  without.MONITORING_CONFIG = JSON.stringify({ ...JSON.parse(without.MONITORING_CONFIG), account: undefined });
  for (const bad of [without, ...refused]) expect(() => trust(bad)).toThrow(/^invalid deployment$/);
  // A config without Worker services needs no account, as before.
  expect(trust(fixture()).account).toBeUndefined();
});

it("trusts the checks of a Worker service only as the contract describes them", () => {
  const rule = { enabled: true, severity: "major" as const }, crash = { ...rule, window_minutes: 15, min_ratio: 0.05, min_errors: 3 };
  const good = { scheduled_job: { ...rule, failures: 3 }, worker_crash: crash, schedule_removed: { enabled: true, severity: "minor" as const } };
  const read = (checks: object) => () => {
    const t = target("shadow", 1, "mail-engine.worker.internal");
    delete t.nodes[0]!.version;
    t.nodes[0]!.settings.checks = checks;
    const b = fixture([t]);
    return trust({ ...b, MONITORING_CONFIG: JSON.stringify({ ...JSON.parse(b.MONITORING_CONFIG), account: "a".repeat(32) }) });
  };
  expect(read(good)().deployments[0]!.nodes[0]!.settings.checks).toEqual(good);
  expect(read({ ...good, scheduled_job: rule })).not.toThrow(); // `failures` is optional
  expect(read({ ...good, worker_crash: { ...crash, window_minutes: 60 } })).not.toThrow();
  const { min_errors: _, ...short } = crash;
  for (const bad of [{ scheduled_job: { ...rule, failures: 0 } }, { scheduled_job: { ...rule, failures: 11 } }, { scheduled_job: { enabled: true } },
    { worker_crash: short }, { worker_crash: { ...crash, min_ratio: 0 } }, { worker_crash: { ...crash, window_minutes: 1.5 } }, { worker_crash: { ...crash, window_minutes: 61 } },
    { schedule_removed: { ...rule, severity: "none" } }, { schedule_removed: { ...rule, failures: 1 } }]) {
    expect(read({ ...good, ...bad })).toThrow(/^invalid deployment$/);
  }
});

it("decodes both chunk families, refuses oversized legacy, mixed and missing parts, and hides parser errors", async () => {
  const t = target();
  for (let i = 0; i < 40; i++) t.nodes.push(target("shadow", 1, `peer-${i}.example.test`).nodes[0]!);
  const legacy = fixture([t]);
  const { MONITORING_CONFIG, MONITORING_VERIFIERS, ...fixed } = legacy;
  const chunks = encodeWorkerBindings(MONITORING_CONFIG, MONITORING_VERIFIERS, 5);
  expect(chunks.MONITORING_CONFIG_CHUNKS && chunks.MONITORING_VERIFIERS_CHUNKS).toBeDefined();
  await runtime({ bindings: { ...fixed, ...chunks } }, async ({ command, event }) => {
    expect((await command("prepare")).status).toBe(200);
    expect((await event(heartbeat())).status).toBe(200);
  });
  const missing = { ...fixed, ...chunks } as Record<string, string>;
  delete missing.MONITORING_VERIFIERS_01;
  for (const bad of [legacy, missing, { ...fixed, ...chunks, MONITORING_CONFIG: "{}" },
    { ...fixture(), MONITORING_VERIFIERS: "private-synthetic-invalid" }]) {
    expect(() => trust(bad)).toThrow(/^invalid deployment$/);
  }
});

it("requires live triples, refuses legacy pairs, and leaves live blocked without a provider", async () => {
  const live = target("live");
  expect(trust(fixture([live])).deployments[0]!.routing).toEqual(live.routing);
  const pairs = structuredClone(live);
  for (const pair of Object.values(pairs.routing!)) Reflect.deleteProperty(pair, "alertSeverityId");
  expect(() => trust(fixture([pairs]))).toThrow();
  await runtime({ bindings: fixture([target(), target("live", 2)]), unavailable: true }, async ({ activate, prepare, command, event, status, calls }) => {
    await activate();
    await prepare(2);
    expect((await event(heartbeat(root, 2), key(root, 2))).status).toBe(200);
    expect((await command("activate", 2, root, switches(2))).status).toBe(503);
    expect((await event(host())).status).toBe(200);
    expect(await status()).toMatchObject({ generation: 1, candidate: { generation: 2 }, shadow: { open: 1 }, outboundPages: 0 });
    expect(calls).toEqual([]);
  });
});

it("rejects paired environment transitions, even without a reused digest, before dispatch", async () => {
  const prod = { ...target(), environment: "prod" as const };
  for (const environment of ["staging", undefined] as const) {
    const next = { ...target("shadow", 2), environment };
    expect(() => trust(fixture([prod, next]))).toThrow();
    const bindings = fixture([next, prod]);
    bindings.MONITORING_CONFIG = bindings.MONITORING_CONFIG.replace(heartbeat(root, 2).payload.configHash, heartbeat().payload.configHash);
    bindings.MONITORING_VERIFIERS = bindings.MONITORING_VERIFIERS.replace(hash(key(root, 2)), hash(key()));
    await runtime({ bindings }, async ({ command, mf }) => {
      expect((await command("prepare")).status).toBe(503);
      expect(await mf.listDurableObjectIds("Coordinator")).toEqual([]);
    });
  }
});

it("only accepts digest reuse for the same service/node, version and configuration", () => {
  const same = target(); same.generation = 2;
  const linked = target(); linked.nodes.push(target("shadow", 1, node).nodes[0]!);
  const pair = (services: ReturnType<typeof target>[]) => {
    const env = fixture(services);
    const keys = JSON.parse(env.MONITORING_VERIFIERS) as { sha256: string }[];
    keys[1]!.sha256 = keys[0]!.sha256;
    return { ...env, MONITORING_VERIFIERS: JSON.stringify(keys) };
  };
  expect(trust(pair([target(), same])).deployments).toHaveLength(2);
  const version = structuredClone(same); version.nodes[0]!.version = "1.2.4";
  for (const bindings of [pair([target(), version]), pair([target(), target("shadow", 2)]), pair([linked]),
    pair([target(), target("shadow", 1, stage)]), { ...pair([target(), same]), OPERATOR_READ_SHA256: hash(key()) },
    { ...fixture(), OPERATOR_WRITE_SHA256: hash(read) }]) expect(() => trust(bindings)).toThrow();
});

it("only counts reported, enabled inputs; host metrics are required if requested but idle traces are not", async () => {
  const t = target();
  t.nodes[0]!.settings.diagnostics.traces = { enabled: true, slow_request_seconds: 5 };
  await runtime({ bindings: fixture([t]) }, async ({ command, prepare, event }) => {
    await prepare();
    const beat = heartbeat();
    expect((await event({ ...beat, payload: { ...beat.payload, features: ["host_metrics", "docker_events"] } })).status).toBe(403);
    expect((await event({ ...beat, id: "incomplete", payload: { ...beat.payload, features: [] } })).status).toBe(200);
    expect((await command("activate", 1, root, switches())).status).toBe(409);
    expect((await event(beat)).status).toBe(200);
    expect((await command("activate", 1, root, switches())).status).toBe(200);
  });
});

it.each(["active", "candidate"])("hashes the durable %s slot and reports binding mismatch without rewriting its verifier", async (slot) => {
  await runtime({ bindings: fixture([target(), target("shadow", 2)]) }, async ({ activate, prepare, command, control, status, event }) => {
    expect(await status()).toMatchObject({ highWater: 0, installed: true, activeHash: null, candidate: null });
    await activate();
    await prepare(2);
    expect((await event(heartbeat(root, 2), key(root, 2))).status).toBe(200);
    const before = await status();
    expect(before).toMatchObject({ installed: true, highWater: 2, activeHash: expect.stringMatching(/^[0-9a-f]{64}$/),
      candidate: { hash: expect.stringMatching(/^[0-9a-f]{64}$/) } });
    await control("mismatch", start, [slot]);
    const after = await status();
    expect(after.installed).toBe(false);
    expect(after.activeHash === before.activeHash).toBe(slot !== "active");
    expect(after.candidate!.hash === before.candidate!.hash).toBe(slot !== "candidate");
    const gen = slot === "active" ? 1 : 2;
    expect((await event(heartbeat(root, gen), key(root, gen))).status).toBe(409);
    expect((await command("activate", 2, root, switches(2))).status).toBe(409); // never displace a mismatched rollback target
    expect(await status()).toEqual(after);
    expect(JSON.stringify(after)).not.toContain("f".repeat(64));
  });
});

it.each([false, true])("mirrors only new beats and never replays host failures between shared slots (reversed: %s)", async (reverse) => {
  const next = target(); next.generation = 2;
  const services = [target(), next];
  const env = fixture(reverse ? services.reverse() : services);
  env.MONITORING_VERIFIERS = env.MONITORING_VERIFIERS.replace(hash(key(root, 2)), hash(key()));
  await runtime({ bindings: env }, async ({ activate, command, control, status, event, evict }) => {
    await activate();
    const at = start + min;
    await control("advance", at);
    const replay = heartbeat(root, 1, at);
    expect((await event(replay)).status).toBe(200);
    expect((await command("prepare", 2)).status).toBe(200);
    expect((await event(replay)).status).toBe(200);
    expect((await event(heartbeat(root, 1, at - 1))).status).toBe(200); // late but still valid for active
    expect((await command("activate", 2)).status).toBe(409);
    expect((await status()).candidate!.heartbeats).toEqual({});
    const beat = { ...replay, id: "post-prepare" };
    expect((await event(beat)).status).toBe(200);
    const failure = host(at);
    expect((await event(failure)).status).toBe(200);
    const before = await status();
    expect(before).toMatchObject({ generation: 1, shadow: { open: 1 }, candidate: { generation: 2, heartbeats: before.heartbeats } });
    expect((await command("activate", 2)).status).toBe(200);
    await evict();
    expect((await event(failure)).status).toBe(200); // exact activation timestamp; receipt, not another failure
    expect(await status()).toMatchObject({ generation: 2, candidate: null, activeSeverity: "major", incidentGeneration: 1,
      shadow: { open: 0, page: 0 } });
    const recovery = host(at, false);
    expect((await event(recovery)).status).toBe(200);
    expect((await command("restore", 2)).status).toBe(200);
    expect((await event(recovery)).status).toBe(200);
    expect(await status()).toMatchObject({ generation: 1, highWater: 2, activeSeverity: null, recoveredAt: at, incidentGeneration: 1,
      shadow: { open: 1, page: 1 } });
    expect(await control("wake", at)).toBe(at + 30 * min);
    expect((await command("prepare", 2)).status).toBe(409);
    expect((await command("revoke", 9)).status).toBe(200);
    expect(await status()).toMatchObject({ generation: null, highWater: 9, installed: true, activeHash: null, candidate: null });
    expect((await event(beat)).status).toBe(409);
  });
});

it("requires a closed, bounded set of changed-node proofs matching the latest durable beats", async () => {
  const t = target();
  t.nodes.push(target("shadow", 1, node).nodes[0]!);
  await runtime({ bindings: fixture([t]) }, async ({ command, event, control, send, status }) => {
    expect((await command("prepare")).status).toBe(200);
    await control("advance", start + 1);
    for (const name of [root, node]) expect((await event(heartbeat(name, 1, start + 1), key(name))).status).toBe(200);
    const activate = (proofs?: unknown) => send("/v1/config", "PUT", write, { v: 1, service: root, generation: 1, action: "activate", proofs });
    const first = { node: root, bootId: "boot-1", switchedAt: start };
    const second = { ...first, node };
    for (const bad of [undefined, null, {}, [first, first], [{ ...first, extra: true }], [{ ...first, node: "?" }],
      [{ ...first, bootId: "a".repeat(129) }], [{ ...first, switchedAt: -1 }], [{ ...first, switchedAt: 0.1 }],
      Array.from({ length: 65 }, (_, i) => ({ ...first, node: `peer-${i}.example.test` }))]) {
      expect((await activate(bad)).status).toBe(400);
    }
    for (const wrong of [[], [first], [first, { ...second, node: stage }], [first, second, { ...first, node: stage }],
      [first, { ...second, bootId: "wrong" }], [first, { ...second, switchedAt: start - 1 }], [first, { ...second, switchedAt: start + 1 }]]) {
      expect((await activate(wrong)).status).toBe(409);
    }
    expect((await status()).generation).toBeNull();
    expect((await activate([second, first])).status).toBe(200);
    expect((await activate([first, second])).status).toBe(200); // idempotent with the same proofs
    expect((await activate([])).status).toBe(409);
    expect(JSON.stringify(await status())).not.toContain("switchedAt");
  });
});

it("rejects an unsustainable history budget before a candidate can replace the working generation", async () => {
  const next = target("shadow", 2);
  next.hosts = Array.from({ length: 12 }, (_, i) => ({ name: `brand-${i}.example.test`, zoneTag: "a".repeat(32) }));
  next.nodes[0]!.settings.checks.http_unavailable = { enabled: true, severity: "critical", duration_minutes: 1440 };
  await runtime({ bindings: fixture([target(), next]) }, async ({ activate, command, status, event }) => {
    await activate();
    expect((await command("prepare", 2)).status).toBe(409);
    expect(await status()).toMatchObject({ generation: 1, candidate: null });
    expect((await event(host())).status).toBe(200);
  });
});

it("prepares a silent cohort, fences stale version/hash/time, swaps atomically, restores and revokes", async () => {
  const next = target("shadow", 2); next.nodes.push(target("shadow", 2, node).nodes[0]!);
  await runtime({ bindings: fixture([target(), next]) }, async ({ event, control, status, activate, command, calls, evict }) => {
    expect((await event(heartbeat())).status).toBe(409);
    await activate();
    await control("advance", start + min - 1);
    expect((await command("prepare", 2)).status).toBe(200);
    await control("advance", start + min);
    const proofs = switches(2, [root, node], start + min);
    expect((await event(heartbeat(root, 2), key(root, 2))).status).toBe(409);
    expect((await event(heartbeat(root, 1, start + min), key(root, 2))).status).toBe(409);
    expect((await event(heartbeat(root, 2, start + min), key(root, 2))).status).toBe(200);
    expect((await command("activate", 2, root, proofs)).status).toBe(409);
    expect((await event(host(start + min), key(root, 2))).status).toBe(409);
    expect((await event(host(start + min))).status).toBe(200);
    const snapshot = await status();
    expect(snapshot).toMatchObject({ generation: 1, candidate: { generation: 2, heartbeats: { [root]: { bootId: "boot-2", at: start + min } } } });
    for (const secret of [key(), hash(key()), write, hash(read), "sha256", "routing"]) expect(JSON.stringify(snapshot)).not.toContain(secret);
    expect((await event(heartbeat(node, 2, start + min), key(node, 2))).status).toBe(200);
    expect((await command("activate", 2, root, proofs)).status).toBe(200);
    await evict();
    expect((await status()).activeSeverity).toBeNull(); // old agent's memory alarm did not follow the rotated identity
    expect((await event(host())).status).toBe(409);
    expect((await command("prepare", 1)).status).toBe(409);
    expect((await command("restore", 2)).status).toBe(200);
    expect((await event(host(start + min), key(root, 2))).status).toBe(409);
    expect((await status()).generation).toBe(1);
    expect((await command("activate", 2)).status).toBe(409);
    expect((await command("revoke", 9)).status).toBe(200);
    expect((await event(heartbeat())).status).toBe(409);
    expect((await command("prepare", 1)).status).toBe(409);
    expect(calls).toEqual([]);
  });
});

it("returns strict bounded receipts only after acceptance and never pages shadow", async () => {
  const t = target(); t.nodes[0]!.settings.diagnostics.local_recording = { enabled: true, max_mb: 10 };
  await runtime({ bindings: fixture([t]) }, async ({ event, status, activate, calls, evict, control }) => {
    await activate();
    const accepted = await event(host());
    expect(accepted.status).toBe(200);
    expect(await accepted.json()).toEqual({ accepted: true });
    await evict();
    await control("advance", start + min);
    const beat = heartbeat(root, 1, start + min);
    beat.payload.features.push("local_recording");
    const text = await (await event(beat)).text();
    expect(Buffer.byteLength(text)).toBeLessThanOrEqual(1024);
    expect(JSON.parse(text)).toEqual({ accepted: true, pinWindow: { from: start - 5 * min, to: start + 2 * min } });
    expect((await event(host())).status).toBe(200);
    const shadow = await status();
    expect(shadow).toMatchObject({ shadow: { open: 1, page: 1 }, heartbeats: { [root]: { at: start + min,
      configHash: beat.payload.configHash, version: "1.2.3", features: ["host_metrics", "local_recording"] } } });
    expect(shadow.outboundPages).toBe(0);
    expect(calls).toEqual([]);
  });
});

it("accepts an agent clock up to one minute ahead of the receiver and rejects anything further", () => {
  expect(MAX_CLOCK_SKEW_MS).toBe(60_000);
  const now = start + 10 * min;
  for (const at of [now + 60_000, now + 1, now, now - 5 * min]) {
    expect(observation(host(at), now)).toBe(true);
    expect(observation(heartbeat(root, 1, at), now)).toBe(true);
  }
  for (const at of [now + 60_001, now - 5 * min - 1]) {
    expect(observation(host(at), now)).toBe(false);
    expect(observation(heartbeat(root, 1, at), now)).toBe(false);
  }
});

it("ingests, and activates on, a heartbeat from a node clock 30 s ahead", async () => {
  await runtime({}, async ({ prepare, event, command, status }) => {
    await prepare();
    const ahead = start + 30_000;
    expect((await event(heartbeat(root, 1, ahead))).status).toBe(200);
    expect((await event(host(start + 61_000))).status).toBe(400);
    expect((await command("activate", 1, root, switches(1, [root], ahead))).status).toBe(200);
    expect(await status()).toMatchObject({ generation: 1, heartbeats: { [root]: { at: ahead } } });
  });
});
