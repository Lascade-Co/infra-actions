import { createHash } from "node:crypto";
import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { reconstructAgentIntent, type TrustedAgentTarget } from "../../src/monitoring/agent-intent.js";
import { createAgentApplier, type AgentApplyDeps, type ApplyEnrollment } from "../../src/monitoring/apply-agents.js";
import type { Remote, RemoteStatus } from "../../src/monitoring/installer.js";
import { canonicalJson, configHash } from "../../src/monitoring/canonical.js";
import { planAgents, type AgentIdentity, type AgentState } from "../../src/monitoring/plan.js";
import { AGENT_REPOSITORY, createReleaseVerifier } from "../../src/monitoring/release.js";
import { createSshRemote, type ProcessRunner } from "../../src/monitoring/remote.js";
import { REMOTE_SCRIPT } from "../../src/monitoring/remote-script.js";
import { openRolloutJournal, type RolloutStorage } from "../../src/monitoring/rollout-journal.js";
import { encodeWorkerBindings } from "../../src/monitoring/worker-bindings.js";
import { workerConfig, workerConfigJson } from "../../src/monitoring/worker-config.js";
import { trust } from "../../src/monitoring/worker-contract.js";
import { createWorkerDeployer, rolloutInputs, type DeployDeps, type DeployResult, type ServingWorker } from "../../src/monitoring/worker-deploy.js";
import { access, config, desiredOf, sha, shop, workerName } from "./fake-transport.js";

// Exercise the real Worker wire without importing Cloudflare ambient types into this package.
interface Beat extends AgentIdentity { bootId: string; at: number }
interface Slot {
  installed: boolean;
  generation: number | null;
  highWater: number;
  activeHash: string | null;
  candidate: { generation: number; hash: string; preparedAt: number; heartbeats: Record<string, Beat> } | null;
  heartbeats: Record<string, Beat>;
}
interface Client {
  mf: { dispatchFetch: DeployDeps["operator"]["fetch"] };
  event(data: unknown, token: string): Promise<Response>;
  status(service: string): Promise<Slot>;
  control(action: string, at: number, data: undefined, service: string): Promise<unknown>;
  calls: unknown[];
}
const harness = fileURLToPath(new URL("../../monitoring-worker/test/runtime.ts", import.meta.url));
const { runtime, start, read, write, key } = await import(harness) as {
  start: number; read: string; write: string; key(node: string, generation: number): string;
  runtime(options: { bindings: Record<string, string>; unavailable: boolean }, run: (c: Client) => Promise<void>): Promise<void>;
};
const origin = "https://operator.example.test", source = "b".repeat(40), generation = 1;
const hash = (s: string) => createHash("sha256").update(s).digest("hex");
const identity = ({ version, configHash }: AgentIdentity): AgentIdentity => ({ version, configHash });

// SQLite only supplies durable transactions; the receipt, inventory and fences belong to openRolloutJournal.
function store(db: DatabaseSync): RolloutStorage {
  db.exec("CREATE TABLE IF NOT EXISTS kv (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
  const read = db.prepare("SELECT value FROM kv WHERE key = ?");
  const put = db.prepare("INSERT OR REPLACE INTO kv VALUES (?, ?)");
  return { async transaction(body) {
    db.exec("BEGIN IMMEDIATE");
    try {
      const result = await body({
        get: async (name) => { const row = read.get(name); return row && JSON.parse(String(row.value)); },
        put: async (name, value) => { put.run(name, JSON.stringify(value)); },
      });
      db.exec("COMMIT");
      return result;
    } catch (error) { db.exec("ROLLBACK"); throw error; }
  } };
}

function approvedCohort(releaseDigest?: string, { allowlistGenerations = new Map<string, number>() } = {}) {
  const infra = config(2);
  if (releaseDigest) infra.agentReleases!["1.2.3"]!.sha256["linux-amd64"] = releaseDigest;
  const desired = desiredOf(infra);
  const names = desired.droplets.map((d) => d.name);
  // The single trusted source: rolloutInputs over the (empty) journal inventory feeds both the Worker
  // manifest and the intent reconstruction.
  const { credentialGenerations } = rolloutInputs(desired, { inventory: new Map() });
  const trusted = { arch: "linux-amd64", access: access.derived } as const;
  // These synthetic approvals are independent of the checkout and observed instance IDs. Normally the
  // allowlist confirms the same generation; allowlistGenerations simulates a roster fed from another map.
  const target = (node: string, instanceId: number): TrustedAgentTarget =>
    ({ ...trusted, instanceId, credentialGeneration: allowlistGenerations.get(node) ?? credentialGenerations.get(node) });
  const targets = new Map<string, TrustedAgentTarget>([[shop, target(shop, 1)], [workerName(1), target(workerName(1), 2)]]);
  const manifest = workerConfig(desired, { monitoringIds: () => undefined }, {
    zones: [{ id: "a".repeat(32), name: "example.com" }], generations: new Map([[shop, generation]]), credentialGenerations,
  });
  const [service] = manifest.services;
  if (!service) throw new Error("expected one synthetic shadow service");
  const base = structuredClone(infra);
  for (const { file } of base.droplets) delete file.monitoring;
  const rosterIds = new Map([...targets].map(([node, target]) => [node, target.instanceId]));
  const reconstruct = (entries: ReadonlyMap<string, ApplyEnrollment>, instanceIds: ReadonlyMap<string, number>,
      pendingServices: ReadonlySet<string>) => reconstructAgentIntent({ approvedSha: sha, base, head: { sha, config: infra }, desired,
    inventory: { complete: true, entries, instanceIds }, allowlist: new Map([[shop, targets]]), frozen: new Set(), pendingServices,
    credentialGenerations });
  const initial = reconstruct(new Map(), new Map(), new Set());
  if (!allowlistGenerations.size) expect(initial.ops.map((op) => op.key)).toEqual(names);
  const approve = async (session: Awaited<ReturnType<typeof openRolloutJournal>>) => {
    const pending = await session.journal.pending();
    const result = reconstruct(session.observed, session.instanceIds, new Set(pending.map((row) => row.service)));
    return result.status === "ready" ? result.approvedPlan : undefined;
  };
  const openJournal = (storage: RolloutStorage) => openRolloutJournal(sha,
    [{ service: shop, nodes: names, storage, instanceIds: rosterIds }]);
  return { desired, names, manifest, service, openJournal, approve, ops: initial.ops, initial, credentialGenerations };
}

// A node clock ahead of the runner's and the Worker's (within the shared skew allowance) must not stop a rollout.
it.each([[false, 0], [true, 0], [false, 30_000], [true, 30_000]])(
    "commits one prepared cohort without duplicate work (lost activation reply: %s, node clock ahead: %i ms)", async (loseActivation, ahead) => {
  const { desired, names, manifest, service, openJournal, approve, ops } = approvedCohort();
  const verifiers = service.nodes.map(({ node }) => ({ node, service: shop, generation, sha256: hash(key(node, generation)) }));
  const staged: ServingWorker = { versionId: "example-staged", source, config: manifest, verifiers };
  const bindings = { ...encodeWorkerBindings(workerConfigJson(manifest), JSON.stringify(verifiers), 7),
    OPERATOR_READ_SHA256: hash(read), OPERATOR_WRITE_SHA256: hash(write) };
  const folder = await mkdtemp(join(tmpdir(), "rollout-e2e-"));
  let db: DatabaseSync | undefined;
  const connect = () => {
    db?.close(); db = undefined;
    db = new DatabaseSync(join(folder, "rollout.sqlite"));
    return store(db);
  };
  try {
    let storage = connect();
    const open = () => openJournal(storage);
    await runtime({ bindings, unavailable: true }, async (c) => {
      let now = start, hideReadback = false;
      const transcript: string[] = [], unexpected: string[] = [];
      const hosts = new Map<string, { ready: AgentState; switchedAt: number }>();
      const switched = new WeakMap<RemoteStatus, { switchedAt: number }>();
      const forbid = (what: string) => async (): Promise<never> => { unexpected.push(what); throw new Error(what); };
      const readSlot = () => c.status(shop);
      const advance = () => c.control("advance", ++now, undefined, shop);
      const fetch: DeployDeps["operator"]["fetch"] = async (url, init) => {
        if (init?.method === "GET") {
          if (hideReadback) throw new Error("simulated operator readback unavailable");
          return c.mf.dispatchFetch(url, init);
        }
        const command = JSON.parse(String(init?.body));
        transcript.push(command.action);
        if (command.action !== "prepare" && command.action !== "activate") return forbid(`unexpected Worker ${command.action}`)();
        if (command.action === "activate") {
          expect(command.proofs).toEqual([...hosts].map(([node, { ready, switchedAt }]) => ({ node, bootId: ready.bootId, switchedAt })));
          const [intent] = await (await open()).journal.pending();
          expect(intent).toMatchObject({ service: shop, generation, hash: (await readSlot()).candidate?.hash, previous: null });
        }
        const response = await c.mf.dispatchFetch(url, init);
        if (command.action === "activate" && loseActivation) {
          expect(response.status).toBe(200); // The failure is at the response boundary, not the Worker.
          await response.body?.cancel();
          hideReadback = true;
          throw new Error("simulated lost activation response");
        }
        return response;
      };
      const deploy = (session: Awaited<ReturnType<typeof open>>) => createWorkerDeployer({
        mode: "apply", approval: { sha, head: async () => sha }, now: () => now, declaredHostnames: [],
        pinnedOrigin: origin, operator: { origin, readToken: read, writeToken: write, fetch },
        journal: session.journal, committed: session.committed, preflight: (encoded) => trust(encoded).deployments.length === 1,
        credentials: { verifier: forbid("unexpected verifier lookup") },
        uploader: { serving: async () => structuredClone(staged), compatible: forbid("unexpected migration check"),
          upload: forbid("unexpected upload"), staged: forbid("unexpected staged lookup"), promote: forbid("unexpected promotion") },
      }).deployWorker(source, manifest);
      const remote: Remote = { async run(node, operation, payload) {
        transcript.push(`${operation}:${node}`);
        if (operation === "status") return { ok: true, current: hosts.get(node)?.ready };
        if (operation !== "install") return forbid(`unexpected ${operation}`)();
        const { version, configHash } = payload;
        if (typeof version !== "string" || typeof configHash !== "string") throw new Error("install payload is missing its identity");
        const installed = { version, configHash };
        const desired = service.nodes.find((n) => n.node === node)!;
        expect(payload).toMatchObject({ version: desired.version, configHash: desired.configHash, arch: "linux-amd64" });
        const slot = await readSlot();
        const entry = (await open()).observed.get(node);
        expect(slot).toMatchObject({ generation: null, candidate: { generation } });
        expect(entry).toMatchObject({ transition: { generation, candidate: installed } });
        await advance();
        const ready = { ...installed, bootId: `switched:${node}`, active: true };
        const reply = { ok: true, current: ready } as const;
        hosts.set(node, { ready, switchedAt: now + ahead });
        switched.set(reply, { switchedAt: now + ahead });
        return reply;
      } };
      async function acceptedBeat(node: string) {
        const { ready } = hosts.get(node)!;
        await advance();
        const response = await c.event({ v: 1, id: `ready:${now}`, service: shop, node, at: now + ahead, kind: "heartbeat",
          payload: { ...identity(ready), bootId: ready.bootId, features: ["host_metrics"], telemetryDrops: 0, recordingBytes: 0 },
        }, key(node, generation));
        expect(response.status).toBe(200);
        const slot = await readSlot();
        const beat = (slot.candidate?.heartbeats ?? slot.heartbeats)[node]!;
        expect(beat).toMatchObject({ ...identity(ready), bootId: ready.bootId, at: now + ahead });
        return { ...identity(beat), bootId: beat.bootId, at: beat.at, authenticated: true as const };
      }
      const apply = (session: Awaited<ReturnType<typeof open>>, worker: DeployResult) => {
        const deps: AgentApplyDeps = {
          mode: "apply", now: () => now, worker, inventory: session.inventory,
          approvedPlan: () => approve(session),
          recheck: async (requested) => ({ head: sha, rolloutAllowed: true, frozen: new Set(),
            access: new Map(requested.map((node) => [node, { ...access.derived, revision: "example-access" }])) }),
          transportEvidence: (reply) => switched.get(reply),
          heartbeat: async ({ node, service }) => ({ node, service, ...await acceptedBeat(node) }),
          cleanup: { quiesce: forbid("unexpected quiesce"), revokeNode: forbid("unexpected revoke"), reconcileDerived: forbid("unexpected grant write") },
        };
        return createAgentApplier(deps).applyAgents(ops, remote);
      };

      const initial = await open();
      const proposed = await deploy(initial);
      expect(proposed.services.get(shop)).toMatchObject({ state: "prepared", generation, cohort: ops.map((op) => op.key) });
      expect(transcript).toEqual(["prepare"]);
      const result = await apply(initial, proposed);
      const forward = ["prepare", ...ops.flatMap(({ key }) => [`status:${key}`, `install:${key}`]), "activate"];
      expect(transcript).toEqual(forward); // Neither restore nor host rollback may run on uncertainty.
      storage = connect(); // Close the SQLite connection and discard the original journal and adapters.
      const restarted = await open();
      // The same hostname cannot inherit either an active or an interrupted installation.
      expect(restarted.instanceIds).toEqual(new Map([[shop, 1], [workerName(1), 2]]));
      await expect(openRolloutJournal(sha, [{ service: shop, nodes: names, storage,
        instanceIds: new Map([[shop, 1], [workerName(1), 3]]) }])).rejects.toThrow();

      if (loseActivation) {
        expect(result.applied).toEqual([]);
        expect(result.failed.map(({ error }) => error)).toEqual(names.map(() => expect.stringContaining("activation is pending")));
        const pending = await restarted.journal.pending();
        expect(pending).toMatchObject([{ service: shop, approvedSha: sha, generation, previous: null }]);
        expect([...restarted.committed]).toEqual([]);
        const unverified = await deploy(restarted);
        expect(unverified).toMatchObject({ outcome: "failed", reason: "activation-pending" });
        expect(unverified.services.get(shop)?.state).toBe("activation-pending");
        expect((await apply(restarted, unverified)).applied).toEqual([]);
        expect(await restarted.journal.pending()).toEqual(pending);
        expect(transcript).toEqual(forward);

        // Recover only after independent Worker readback and fresh status/heartbeat proofs from every host.
        hideReadback = false;
        expect((await deploy(restarted)).services.get(shop)).toMatchObject({ state: "activated", generation });
        const [intent] = pending;
        expect(await readSlot()).toMatchObject({ installed: true, generation, highWater: generation, candidate: null, activeHash: intent!.hash });
        expect(await restarted.journal.pending()).toEqual(pending); // Worker readback alone does not commit the cohort.
        const members = [];
        for (const node of names) {
          const expected = restarted.observed.get(node)?.transition;
          const reply = await remote.run(node, "status", {});
          expect(reply).toMatchObject({ ok: true, current: { active: true } });
          const ready = reply.current!;
          expect(expected?.candidate).toEqual(identity(ready));
          const heartbeat = await acceptedBeat(node);
          expect(heartbeat).toMatchObject({ ...identity(ready), bootId: ready.bootId });
          expect(heartbeat.at).toBeGreaterThan(hosts.get(node)!.switchedAt);
          members.push({ node, expected: expected!, entry: { managed: true, service: shop, credentialGeneration: 0,
            deployed: identity(ready), ready, heartbeat } });
        }
        expect(await restarted.resumeCohort(intent!, { service: shop, generation, approvedSha: sha, members })).toBe("committed");
      } else {
        expect(result.failed).toEqual([]);
        expect(result.applied.map((op) => op.key)).toEqual(ops.map((op) => op.key));
      }

      const settled = await open();
      const slot = await readSlot();
      expect(slot).toMatchObject({ installed: true, generation, highWater: generation, candidate: null });
      expect([...settled.committed]).toEqual([[shop, slot.activeHash]]);
      expect(await settled.journal.pending()).toEqual([]);
      for (const [node, { ready, switchedAt }] of hosts) {
        const entry = settled.observed.get(node)!;
        expect(entry).toMatchObject({ deployed: identity(ready), ready,
          heartbeat: { ...identity(ready), bootId: ready.bootId, at: slot.heartbeats[node]?.at, authenticated: true } });
        expect(entry.heartbeat!.at).toBeGreaterThan(switchedAt);
        expect(entry.transition).toBeUndefined();
      }
      const before = [...transcript];
      const latest = await deploy(settled);
      expect(latest.services.get(shop)).toMatchObject({ state: "unchanged", generation, cohort: [] });
      expect(planAgents(desired, { at: now, inventory: settled.observed, access: new Map(names.map((node) => [node, access.derived])) }))
        .toMatchObject({ ops: [], unchanged: names.length });
      expect(await apply(settled, latest)).toMatchObject({ applied: [], failed: [expect.anything()] }); // Replaying old approved ops is inert.
      expect(transcript).toEqual(before);
      expect(unexpected).toEqual([]);
      expect(c.calls).toEqual([]);
    });
  } finally {
    try { db?.close(); } finally { await rm(folder, { recursive: true, force: true }); }
  }
});

it("holds every cohort journal after an authenticated no-op follows a sibling switch", async () => {
  const bytes = Buffer.alloc(128, "not an executable; synthetic agent release bytes");
  const digest = createHash("sha256").update(bytes).digest("hex");
  const { service, names, openJournal, approve, ops } = approvedCohort(digest);
  const first = service.nodes[0]!.node, second = service.nodes[1]!.node;
  const folder = await mkdtemp(join(tmpdir(), "rollout-proof-e2e-"));
  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(":memory:");
    const storage = store(db);
    const open = () => openJournal(storage);
    const session = await open();
    const binary = join(folder, "agent"), bundle = join(folder, "bundle.json");
    await writeFile(binary, bytes, { mode: 0o600 });
    await writeFile(bundle, "{}", { mode: 0o600 });
    let attested = 0, now = start;
    const verify = createReleaseVerifier(async (input) => {
      expect(input).toMatchObject({ path: binary, bundlePath: bundle, sourceRef: "refs/tags/v1.2.3", sourceDigest: source });
      attested++;
      return true;
    });
    const targets = new Map(service.nodes.map(({ node, version, configHash }) => [node, {
      version: version!, configHash, active: true, bootId: node === first ? "switched-by-us" : "already-ready",
    }]));
    const calls: string[] = [], forbidden: string[] = [], proofs: string[] = [];
    const forbid = (what: string) => async (): Promise<never> => { forbidden.push(what); throw new Error(what); };
    const out = (...lines: string[]) => ({ code: 0, stdout: ["IAR-BEGIN", ...lines].join("\n") + "\n", stderr: "", timedOut: false });
    let switchedAt: number | undefined;
    let siblingAlreadyReady = false;
    const runner: ProcessRunner = async ({ args, input }) => {
      const node = args.find((arg) => arg.startsWith("HostKeyAlias="))?.slice("HostKeyAlias=".length);
      if (!node || !targets.has(node)) return forbid("unrecognized pinned host")();
      const chunks = [];
      for await (const chunk of input) chunks.push(Buffer.from(chunk));
      const frame = Buffer.concat(chunks), at = REMOTE_SCRIPT.length;
      const headerSize = Number(frame.toString("latin1", at, at + 4));
      const header = new Map(frame.toString("latin1", at + 4, at + 4 + headerSize).trim().split("\n").map((line) => line.split("=") as [string, string]));
      const op = header.get("op");
      const previousProbe = calls.includes(`status:${node}`);
      calls.push(`${op}:${node}`);
      const { version, configHash, bootId } = targets.get(node)!;
      const pair = `${version} ${configHash} ${bootId}`;
      if (op === "status") {
        if (node === second && previousProbe) siblingAlreadyReady = true; // Another actor won between baseline and transfer.
        const ready = node === first ? switchedAt !== undefined : siblingAlreadyReady;
        return ready ? out(`IAR-STATE ${pair}`, `IAR-INSTALLED ${digest} ${pair}`, "IAR-RESULT ok") : out("IAR-RESULT absent");
      }
      if (op !== "install") return forbid(`unexpected host ${op}`)();
      expect(header.get("config")).toBe(configHash);
      expect(header.get("sha256")).toBe(digest);
      expect(frame.subarray(-bytes.length)).toEqual(bytes);
      if (node === first) {
        switchedAt = ++now;
        return out(`IAR-STATE ${pair}`, `IAR-SWITCH ${switchedAt} ${pair}`, "IAR-RESULT ok");
      }
      expect(siblingAlreadyReady).toBe(true);
      return out(`IAR-STATE ${pair}`, "IAR-UNCHANGED", "IAR-RESULT ok");
    };
    const keyType = "ssh-ed25519";
    const publicBlob = Buffer.concat([Buffer.from([0, 0, 0, keyType.length]), Buffer.from(keyType), Buffer.alloc(36)]).toString("base64");
    const remote = createSshRemote({ runner, now: () => now, sleep: forbid("unexpected SSH retry"), tmpRoot: folder,
      sshPath: join(folder, "no-ssh-executable"), cloudflaredPath: join(folder, "no-proxy-executable"),
      targets: new Map(names.map((node) => [node, `ssh-${node}`])),
      knownHosts: names.map((node) => `${node} ${keyType} ${publicBlob}`).join("\n"), user: "root",
      sshKey: `-----BEGIN OPENSSH PRIVATE KEY-----\n${Buffer.from("not a private key").toString("base64")}\n-----END OPENSSH PRIVATE KEY-----\n`,
      accessClientId: "synthetic-id-not-a-credential", accessClientSecret: "synthetic-secret-not-a-credential",
      enrollment: async () => ({ credentialGeneration: 0, coordinatorOrigin: "https://coordinator.example.test",
        otlpOrigin: "https://otlp.example.test", coordinatorToken: "synthetic-ingest-token-not-a-credential",
        otlpToken: "synthetic-otlp-token-not-a-credential", receiverToken: "synthetic-receiver-token-not-a-credential" }),
      withVerifiedAgent: async (pin, arch, use) => use(await verify({ repo: AGENT_REPOSITORY,
        tag: `v${pin.version}`, releaseCommit: source, immutable: true, arch, path: binary, bundlePath: bundle }, pin, arch)),
    });
    let commitAttempts = 0;
    const result = await createAgentApplier({
      mode: "apply", now: () => now, transportEvidence: remote.transportEvidence,
      inventory: { ...session.inventory, commitCohort(commit) {
        commitAttempts++;
        return session.inventory.commitCohort(commit);
      } },
      approvedPlan: () => approve(session),
      recheck: async () => ({ head: sha, rolloutAllowed: true, frozen: new Set(), access: new Map(names.map((node) =>
        [node, { ...access.derived, revision: "synthetic" }])) }),
      heartbeat: async ({ node, service, after }) => {
        proofs.push(node);
        expect(after).toBe(switchedAt);
        return { node, service, ...targets.get(node)!, at: ++now, authenticated: true };
      },
      worker: { services: new Map([[shop, { service: shop, generation, state: "prepared", cohort: [first, second], heldOut: [] }]]),
        prepared: () => true, activate: forbid("unexpected Worker activation"), restore: forbid("unexpected Worker restore") },
      cleanup: { quiesce: forbid("unexpected quiesce"), revokeNode: forbid("unexpected revoke"), reconcileDerived: forbid("unexpected grant write") },
    }).applyAgents(ops, remote);

    expect(attested).toBe(2);
    expect(proofs).toEqual([first]);
    expect(calls).toEqual([first, second].flatMap((node) => [`status:${node}`, `status:${node}`, `install:${node}`]));
    expect(forbidden).toEqual([]);
    expect(commitAttempts).toBe(0);
    expect(result.applied).toEqual([]);
    expect(result.failed.map(({ error }) => error)).toEqual(names.map(() => expect.stringContaining("transport reported unchanged")));
    const reopened = await open();
    expect(reopened.instanceIds).toEqual(new Map([[shop, 1], [workerName(1), 2]]));
    expect([...reopened.observed.keys()].sort()).toEqual([...names].sort());
    for (const node of names) {
      const entry = reopened.observed.get(node)!;
      expect(entry.transition).toMatchObject({ generation, candidate: identity(targets.get(node)!) });
      expect(entry.deployed).toBeUndefined();
      expect(entry.unknown).toBeUndefined();
    }
    expect(await reopened.journal.pending()).toEqual([]); // No activation intent was started.
    expect([...reopened.committed]).toEqual([]);
    expect((await readdir(folder)).sort()).toEqual(["agent", "bundle.json"]); // Per-operation SSH scratch is already gone.
  } finally {
    try { db?.close(); } finally { await rm(folder, { recursive: true, force: true }); }
  }
});

it("holds a cohort whose allowlist generation is not the Worker manifest's, with no host, journal or activation write", async () => {
  // The Worker manifest is built from rolloutInputs (first install: generation 0). The roster was fed from
  // another map that claims generation 1 for the linked node: a rotation or a second, divergent source.
  const linked = workerName(1);
  const mismatched = approvedCohort(undefined, { allowlistGenerations: new Map([[linked, 1]]) });
  const { initial, manifest, service, names, openJournal, approve, credentialGenerations } = mismatched;
  if (initial.status !== "ready") throw new Error(`unexpected global hold: ${initial.reason}`);
  expect(initial.ops).toEqual([]);
  expect(initial.holds.get(linked)).toMatch(/credential generation/);
  expect(initial.heldServices.has(shop)).toBe(true); // The whole cohort, not only the mismatched node.
  expect(initial.approvedPlan.changes.size).toBe(0);
  // Why: the node would be configured with the roster's hash, which the Worker candidate never expects.
  const member = service.nodes.find((n) => n.node === linked)!;
  const hashWith = (credentialGeneration: number) => configHash({ v: 1, version: member.version!, mode: service.mode, service: shop,
    node: linked, credentialGeneration, workloads: member.workloads, settings: member.settings });
  expect(hashWith(credentialGenerations.get(linked)!)).toBe(member.configHash);
  expect(hashWith(1)).not.toBe(member.configHash);
  // Ops approved when both sides agreed must not survive a reconstruction from divergent inputs.
  const agreed = approvedCohort().ops;
  expect(agreed.map((op) => op.key)).toEqual(names);

  const verifiers = service.nodes.map(({ node }) => ({ node, service: shop, generation, sha256: hash(key(node, generation)) }));
  const staged: ServingWorker = { versionId: "example-staged", source, config: manifest, verifiers };
  const bindings = { ...encodeWorkerBindings(workerConfigJson(manifest), JSON.stringify(verifiers), 7),
    OPERATOR_READ_SHA256: hash(read), OPERATOR_WRITE_SHA256: hash(write) };
  const db = new DatabaseSync(":memory:");
  try {
    const storage = store(db);
    await runtime({ bindings, unavailable: true }, async (c) => {
      const now = start;
      const transcript: string[] = [], unexpected: string[] = [];
      const forbid = (what: string) => async (): Promise<never> => { unexpected.push(what); throw new Error(what); };
      const fetch: DeployDeps["operator"]["fetch"] = async (url, init) => {
        if (init?.method !== "GET") transcript.push(JSON.parse(String(init?.body)).action);
        return c.mf.dispatchFetch(url, init);
      };
      const session = await openJournal(storage);
      const worker = await createWorkerDeployer({
        mode: "apply", approval: { sha, head: async () => sha }, now: () => now, declaredHostnames: [],
        pinnedOrigin: origin, operator: { origin, readToken: read, writeToken: write, fetch },
        journal: session.journal, committed: session.committed, preflight: (encoded) => trust(encoded).deployments.length === 1,
        credentials: { verifier: forbid("unexpected verifier lookup") },
        uploader: { serving: async () => structuredClone(staged), compatible: forbid("unexpected migration check"),
          upload: forbid("unexpected upload"), staged: forbid("unexpected staged lookup"), promote: forbid("unexpected promotion") },
      }).deployWorker(source, manifest);
      // The Worker side alone may prepare its candidate; nothing installs or activates it.
      expect(worker.services.get(shop)).toMatchObject({ state: "prepared", generation, cohort: names });
      const remote: Remote = { run: forbid("unexpected host operation") };
      const rechecked: string[] = [];
      const applier = createAgentApplier({
        mode: "apply", now: () => now, worker, inventory: session.inventory, approvedPlan: () => approve(session),
        // Read-only approval rechecks are allowed, but never for a node: no access is requested for a host.
        recheck: async (requested) => { rechecked.push(...requested); return { head: sha, rolloutAllowed: true, frozen: new Set(), access: new Map() }; },
        transportEvidence: () => undefined, heartbeat: forbid("unexpected heartbeat"),
        cleanup: { quiesce: forbid("unexpected quiesce"), revokeNode: forbid("unexpected revoke"), reconcileDerived: forbid("unexpected grant write") },
      });
      expect(await applier.applyAgents(initial.ops, remote)).toMatchObject({ applied: [], failed: [] });
      const replayed = await applier.applyAgents(agreed, remote);
      expect(replayed.applied).toEqual([]);
      expect(replayed.failed).toHaveLength(1); // Refused before any host contact.

      const reopened = await openJournal(storage);
      expect([...reopened.observed]).toEqual([]);
      expect([...reopened.committed]).toEqual([]);
      expect(await reopened.journal.pending()).toEqual([]);
      expect(await c.status(shop)).toMatchObject({ generation: null, highWater: generation, candidate: { generation } });
      expect(transcript).toEqual(["prepare"]);
      expect(rechecked).toEqual([]);
      expect(unexpected).toEqual([]);
      expect(c.calls).toEqual([]);
    });
  } finally { db.close(); }
});

it("upgrades a committed cohort with fresh credentials whose verifier the Worker candidate holds", async () => {
  const phase1 = approvedCohort();
  const { names, manifest, service, openJournal, approve, ops } = phase1;
  // The reviewed upgrade: a new appended release; same nodes and credential generation.
  const bytes = Buffer.alloc(96, "synthetic upgraded agent bytes, not an executable");
  const digest2 = createHash("sha256").update(bytes).digest("hex");
  const infra1 = config(2), infra2 = config(2);
  infra2.agentReleases["1.2.4"] = { version: "1.2.4", sha256: { "linux-amd64": digest2 } };
  infra2.account.monitoring = { agent: { version: "1.2.4" } };
  const desired2 = desiredOf(infra2);
  const sha2 = "e".repeat(40);

  // One trusted credential store, keyed by (service, node, credential generation, configHash): configHash binds
  // all four. The deployer asks for the verifier, the transport for the matching node credentials.
  const tokenOf = (node: string, hash: string) => `upgrade-${createHash("sha256").update(`${node}:${hash}`).digest("hex").slice(0, 40)}`;
  const verifierLookups: unknown[][] = [], enrollmentLookups: unknown[][] = [];
  const credentials = { verifier: async (...args: [string, string, number, string]) => {
    verifierLookups.push(args);
    return hash(tokenOf(args[1], args[3]));
  } };
  const enrollment = async (node: string, credentialGeneration: number, configHash: string) => {
    enrollmentLookups.push([node, credentialGeneration, configHash]);
    const token = tokenOf(node, configHash);
    return { credentialGeneration, coordinatorOrigin: "https://coordinator.example.test", otlpOrigin: "https://otlp.example.test",
      coordinatorToken: token, otlpToken: `otlp-${token}`, receiverToken: `receiver-${token}` };
  };

  const folder = await mkdtemp(join(tmpdir(), "rollout-upgrade-e2e-"));
  const db = new DatabaseSync(":memory:");
  try {
    const storage = store(db);
    // Static Worker bindings: the committed slot plus the one the deployer must compute and upload.
    let phase2: { manifest: ReturnType<typeof workerConfig>; credentialGenerations: ReadonlyMap<string, number> } | undefined;
    const first = await openJournal(storage);
    phase2 = { credentialGenerations: rolloutInputs(desired2, { inventory: first.observed }).credentialGenerations, manifest: undefined! };
    phase2.manifest = workerConfig(desired2, { monitoringIds: () => undefined }, {
      zones: [{ id: "a".repeat(32), name: "example.com" }], generations: new Map([[shop, 2]]), credentialGenerations: phase2.credentialGenerations,
    });
    const upgraded = phase2.manifest.services[0]!;
    expect(upgraded.generation).toBe(2);
    const keys1 = service.nodes.map(({ node }) => ({ service: shop, generation, node, sha256: hash(key(node, generation)) }));
    const keys2 = upgraded.nodes.map(({ node, configHash }) => ({ service: shop, generation: 2, node, sha256: hash(tokenOf(node, configHash)) }));
    const superset = { v: 1 as const, services: [service, upgraded], tombstones: [] };
    const staged1: ServingWorker = { versionId: "example-v1", source, config: manifest, verifiers: keys1 };
    const staged2: ServingWorker = { versionId: "example-v2", source, config: superset, verifiers: [...keys1, ...keys2] };
    const bindings = { ...encodeWorkerBindings(workerConfigJson(superset), JSON.stringify(staged2.verifiers), 7),
      OPERATOR_READ_SHA256: hash(read), OPERATOR_WRITE_SHA256: hash(write) };

    await runtime({ bindings, unavailable: true }, async (c) => {
      let now = start, serving = staged1;
      const unexpected: string[] = [], uploads: unknown[] = [], puts: string[] = [];
      const forbid = (what: string) => async (): Promise<never> => { unexpected.push(what); throw new Error(what); };
      const fetch: DeployDeps["operator"]["fetch"] = async (url, init) => {
        if (init?.method !== "GET") puts.push(JSON.parse(String(init?.body)).action);
        return c.mf.dispatchFetch(url, init);
      };
      const advance = () => c.control("advance", ++now, undefined, shop);
      const deploy = (approved: string, journal: DeployDeps["journal"], committed: ReadonlyMap<string, string>, desired: ReturnType<typeof workerConfig>) =>
        createWorkerDeployer({
          mode: "apply", approval: { sha: approved, head: async () => approved }, now: () => now, declaredHostnames: [],
          pinnedOrigin: origin, operator: { origin, readToken: read, writeToken: write, fetch }, journal, committed,
          preflight: (encoded) => !!trust(encoded), credentials,
          uploader: { serving: async () => structuredClone(serving), compatible: async () => true,
            upload: async (u) => { uploads.push(structuredClone(u)); return staged2.versionId; },
            staged: async (id) => { expect(id).toBe(staged2.versionId); return structuredClone(staged2); },
            promote: async (id, expected) => { expect([id, expected]).toEqual([staged2.versionId, staged1.versionId]); serving = staged2; } },
        }).deployWorker(source, desired);
      async function beat(node: string, ready: AgentState, token: string) {
        await advance();
        const response = await c.event({ v: 1, id: `ready:${node}:${now}`, service: shop, node, at: now, kind: "heartbeat",
          payload: { ...identity(ready), bootId: ready.bootId, features: ["host_metrics"], telemetryDrops: 0, recordingBytes: 0 } }, token);
        expect(response.status).toBe(200);
        return { node, service: shop, ...identity(ready), bootId: ready.bootId, at: now, authenticated: true as const };
      }

      // Phase 1: the committed first install (initial credentials key(node, 1)).
      const hosts = new Map<string, AgentState>();
      const switched = new WeakMap<RemoteStatus, { switchedAt: number }>();
      const installer: Remote = { async run(node, operation, payload) {
        if (operation === "status") return { ok: true, current: hosts.get(node) };
        if (operation !== "install") return forbid(`unexpected ${operation}`)();
        await advance();
        const ready = { version: String(payload.version), configHash: String(payload.configHash), bootId: `first:${node}`, active: true };
        hosts.set(node, ready);
        const reply = { ok: true, current: ready } as const;
        switched.set(reply, { switchedAt: now });
        return reply;
      } };
      const worker1 = await deploy(sha, first.journal, first.committed, manifest);
      const result1 = await createAgentApplier({
        mode: "apply", now: () => now, worker: worker1, inventory: first.inventory, approvedPlan: () => approve(first),
        recheck: async (requested) => ({ head: sha, rolloutAllowed: true, frozen: new Set(), access: new Map(requested.map((n) => [n, { ...access.derived, revision: "example" }])) }),
        transportEvidence: (reply) => switched.get(reply), heartbeat: async ({ node }) => beat(node, hosts.get(node)!, key(node, generation)),
        cleanup: { quiesce: forbid("quiesce"), revokeNode: forbid("revoke"), reconcileDerived: forbid("grant write") },
      }).applyAgents(ops, installer);
      expect(result1.failed).toEqual([]);
      expect(verifierLookups).toEqual([]);

      // Phase 2: the upgrade, through the real SSH transport and a fresh credential per node.
      const session = await openRolloutJournal(sha2, [{ service: shop, nodes: names, storage, instanceIds: new Map([[shop, 1], [workerName(1), 2]]) }]);
      expect([...session.committed]).toEqual([[shop, (await c.status(shop)).activeHash]]);
      const targets = new Map(names.map((node, i) => [node, { instanceId: i + 1, arch: "linux-amd64" as const, credentialGeneration: 0, access: access.derived }]));
      const approve2 = async () => {
        const pending = await session.journal.pending();
        const intent = reconstructAgentIntent({ approvedSha: sha2, base: infra1, head: { sha: sha2, config: infra2 }, desired: desired2,
          inventory: { complete: true, entries: session.observed, instanceIds: session.instanceIds }, allowlist: new Map([[shop, targets]]),
          frozen: new Set(), pendingServices: new Set(pending.map((row) => row.service)), credentialGenerations: phase2!.credentialGenerations });
        return intent.status === "ready" ? intent : undefined;
      };
      const intent = (await approve2())!;
      expect(intent.ops.map((op) => [op.key, (op.after as { step: string }).step])).toEqual(names.map((n) => [n, "upgrade"]));

      const worker2 = await deploy(sha2, session.journal, session.committed, phase2.manifest);
      expect(worker2.services.get(shop)).toMatchObject({ state: "prepared", generation: 2, cohort: names });
      // The deployer computed and uploaded exactly the bindings the Worker runs: fresh verifiers per changed node.
      expect(uploads).toEqual([{ source, config: workerConfigJson(superset), verifiers: staged2.verifiers }]);
      expect(verifierLookups).toEqual(upgraded.nodes.map(({ node, configHash }) => [shop, node, 2, configHash]));

      const binary = join(folder, "agent"), bundle = join(folder, "bundle.json");
      await writeFile(binary, bytes, { mode: 0o600 });
      await writeFile(bundle, "{}", { mode: 0o600 });
      const verify = createReleaseVerifier(async () => true);
      const sent = new Map<string, string>(), transcript: string[] = [], upgradedReady = new Map<string, AgentState>();
      const out = (...lines: string[]) => ({ code: 0, stdout: ["IAR-BEGIN", ...lines].join("\n") + "\n", stderr: "", timedOut: false });
      const pairOf = (s: AgentState) => `${s.version} ${s.configHash} ${s.bootId}`;
      const runner: ProcessRunner = async ({ args, input }) => {
        const node = args.find((arg) => arg.startsWith("HostKeyAlias="))?.slice("HostKeyAlias=".length) ?? "";
        const chunks = [];
        for await (const chunk of input) chunks.push(Buffer.from(chunk));
        const frame = Buffer.concat(chunks);
        let at = REMOTE_SCRIPT.length;
        const size = Number(frame.toString("latin1", at, at + 4)); at += 4;
        const header = new Map(frame.toString("latin1", at, at + size).trim().split("\n").map((l) => l.split("=") as [string, string])); at += size;
        const op = header.get("op")!;
        transcript.push(`${op}:${node}`);
        const current = upgradedReady.get(node) ?? hosts.get(node)!;
        if (op === "status") return out(`IAR-STATE ${pairOf(current)}`, `IAR-INSTALLED ${"c".repeat(64)} ${pairOf(current)}`, "IAR-RESULT ok");
        if (op !== "upgrade") return forbid(`unexpected host ${op}`)() as never;
        at += Number(header.get("config_bytes"));
        const credentialsText = frame.toString("utf8", at, at + Number(header.get("credentials_bytes")));
        sent.set(node, /^COORDINATOR_TOKEN=(.+)$/m.exec(credentialsText)?.[1] ?? "");
        expect(header.get("sha256")).toBe(digest2);
        const ready = { version: "1.2.4", configHash: header.get("config")!, bootId: `upgraded:${node}`, active: true };
        upgradedReady.set(node, ready);
        const switchedAt = ++now;
        return out(`IAR-STATE ${pairOf(ready)}`, `IAR-PREVIOUS ${current.version} ${current.configHash}`, `IAR-SWITCH ${switchedAt} ${pairOf(ready)}`, "IAR-RESULT ok");
      };
      const keyType = "ssh-ed25519";
      const publicBlob = Buffer.concat([Buffer.from([0, 0, 0, keyType.length]), Buffer.from(keyType), Buffer.alloc(36)]).toString("base64");
      const ssh = (withEnrollment: boolean) => createSshRemote({ runner, now: () => now, sleep: forbid("unexpected SSH retry"), tmpRoot: folder,
        sshPath: join(folder, "no-ssh-executable"), cloudflaredPath: join(folder, "no-proxy-executable"),
        targets: new Map(names.map((node) => [node, `ssh-${node}`])), user: "root",
        knownHosts: names.map((node) => `${node} ${keyType} ${publicBlob}`).join("\n"),
        sshKey: `-----BEGIN OPENSSH PRIVATE KEY-----\n${Buffer.from("not a private key").toString("base64")}\n-----END OPENSSH PRIVATE KEY-----\n`,
        accessClientId: "synthetic-id-not-a-credential", accessClientSecret: "synthetic-secret-not-a-credential",
        ...(withEnrollment ? { enrollment } : {}),
        withVerifiedAgent: async (pin, arch, use) => use(await verify({ repo: AGENT_REPOSITORY, tag: `v${pin.version}`,
          releaseCommit: source, immutable: true, arch, path: binary, bundlePath: bundle }, pin, arch)),
      });
      // Without fresh credentials an upgrade is refused before any connection, never sent with the old ones.
      const change = intent.approvedPlan.changes.get(shop)!;
      if (change.kind !== "deploy") throw new Error("expected a deploy change");
      const payload = { version: "1.2.4", configHash: configHash(change.config), arch: "linux-amd64" as const, sha256: digest2, config: canonicalJson(change.config) };
      expect(await ssh(false).run(shop, "upgrade", payload)).toEqual({ ok: false, code: "unverified" });
      expect(transcript).toEqual([]);

      const remote = ssh(true);
      const result2 = await createAgentApplier({
        mode: "apply", now: () => now, worker: worker2, inventory: session.inventory, approvedPlan: async () => (await approve2())?.approvedPlan,
        recheck: async (requested) => ({ head: sha2, rolloutAllowed: true, frozen: new Set(), access: new Map(requested.map((n) => [n, { ...access.derived, revision: "example" }])) }),
        transportEvidence: remote.transportEvidence,
        // The upgraded agent authenticates with the credentials the transport actually sent it.
        heartbeat: async ({ node }) => beat(node, upgradedReady.get(node)!, sent.get(node)!),
        cleanup: { quiesce: forbid("quiesce"), revokeNode: forbid("revoke"), reconcileDerived: forbid("grant write") },
      }).applyAgents(intent.ops, remote);
      expect(result2.failed).toEqual([]);
      expect(result2.applied.map((op) => op.key)).toEqual(names);

      expect(transcript).toEqual(names.flatMap((node) => [`status:${node}`, `status:${node}`, `upgrade:${node}`]));
      expect(enrollmentLookups).toEqual(upgraded.nodes.map(({ node, configHash }) => [node, 0, configHash]));
      for (const { node, sha256 } of keys2) {
        expect(hash(sent.get(node)!)).toBe(sha256); // The candidate's verifier is for exactly the credential sent.
        expect(sha256).not.toBe(keys1.find((k) => k.node === node)!.sha256);
      }
      const slot = await c.status(shop);
      expect(slot).toMatchObject({ installed: true, generation: 2, highWater: 2, candidate: null });
      const settled = await openRolloutJournal(sha2, [{ service: shop, nodes: names, storage, instanceIds: new Map([[shop, 1], [workerName(1), 2]]) }]);
      expect([...settled.committed]).toEqual([[shop, slot.activeHash]]);
      expect(await settled.journal.pending()).toEqual([]);
      for (const node of names) {
        expect(settled.observed.get(node)).toMatchObject({ deployed: identity(upgradedReady.get(node)!), credentialGeneration: 0 });
        expect(settled.observed.get(node)?.transition).toBeUndefined();
      }
      expect(puts).toEqual(["prepare", "activate", "prepare", "activate"]);
      expect(unexpected).toEqual([]);
      expect(c.calls).toEqual([]);
    });
  } finally {
    try { db.close(); } finally { await rm(folder, { recursive: true, force: true }); }
  }
});
