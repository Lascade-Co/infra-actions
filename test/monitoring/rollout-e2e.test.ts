import { createHash } from "node:crypto";
import type { AccessApp, AccessPolicy } from "../../src/cloudflare/types.js";
import { SSH_LIST_POLICY } from "../../src/cloudflare/bodies.js";
import { InstallerReadShare, sshHost } from "../../src/cloudflare/installer-inventory.js";
import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { ACTIVATION_PENDING, REOPT_HELD, reconstructAgentIntent, type TrustedAgentTarget } from "../../src/monitoring/agent-intent.js";
import { createAgentApplier, type AgentApplyDeps, type ApplyEnrollment } from "../../src/monitoring/apply-agents.js";
import { buildDesired } from "../../src/core/desired.js";
import type { InfraConfig } from "../../src/core/model.js";
import type { Remote, RemoteStatus } from "../../src/monitoring/installer.js";
import { canonicalJson, configHash } from "../../src/monitoring/canonical.js";
import { coordinatorVerifier, deriveCoordinatorToken, openCredentialStore } from "../../src/monitoring/credentials.js";
import { installerFile, readInstallerRecords, type InstallerRecord } from "../../src/monitoring/installer-records.js";
import { resolveMonitoring } from "../../src/monitoring/resolve.js";
import {
  APPLIER_HELD, bumpBeforeRetire, CLEAR_SETUP, CODE_UNREAD, committedReceipts, createProductionMonitoringDeps, DUE, freshInstallerAccess, MONITORING_ENV, NOT_WANTED, removalCleanup, removalStorage,
  runServiceReset, WORKER_BUNDLE_INPUT, type ApplierSeams,
} from "../../src/monitoring/production.js";
import { CLEAR_REFUSED } from "../../src/monitoring/clear-switch.js";
import { createPropagation, PROPAGATION_POLL_MS, PROPAGATION_WAIT_MS } from "../../src/monitoring/worker-propagation.js";
import { freezeOps } from "../../src/engine.js";
import { createMonitoringProvider, NOT_DUE, OPEN_INCIDENT, notConfigured, RESTORED, RETIRE_FAILED, WITHDRAW_FAILED } from "../../src/monitoring/index.js";
import { previewMonitoring } from "../../src/monitoring/preview.js";
import { BOOTSTRAP_FILE } from "../../src/monitoring/bootstrap.js";
import { RunResults, type PlanOp, type RunContext } from "../../src/core/plan.js";
import { Secrets } from "../../src/core/secrets.js";
import type { RoutingIds } from "../../src/oneuptime/refs.js";
import type { SshRemote, SshRemoteOptions } from "../../src/monitoring/remote.js";
import type { StateBranch, StateTx } from "../../src/monitoring/state-branch.js";
import { AGENT_GUARD_REASON, planAgents, RETIRE_CLOSING_OUT, type AgentAccess, type AgentIdentity, type AgentState } from "../../src/monitoring/plan.js";
import { AGENT_REPOSITORY, createReleaseVerifier } from "../../src/monitoring/release.js";
import { createSshRemote, type ProcessRunner } from "../../src/monitoring/remote.js";
import { REMOTE_SCRIPT } from "../../src/monitoring/remote-script.js";
import { openRolloutJournal, type RolloutStorage } from "../../src/monitoring/rollout-journal.js";
import { encodeWorkerBindings } from "../../src/monitoring/worker-bindings.js";
import { workerConfig, workerConfigJson, type ServiceConfig, type VerifierMaterial } from "../../src/monitoring/worker-config.js";
import { trust, workerService } from "../../src/monitoring/worker-contract.js";
import { createWorkerDeployer, declaredHostnames, rolloutInputs, type DeployDeps, type DeployResult, type ServingWorker } from "../../src/monitoring/worker-deploy.js";
import { access, config, desiredOf, sha, shop, tokenId, workerName } from "./fake-transport.js";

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
  /** Promote: the Worker restarts on these bindings with its Durable Object storage kept. */
  rebind(bindings: Record<string, string>): Promise<void>;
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
      const deploy = (session: Awaited<ReturnType<typeof open>>) => createWorkerDeployer({ propagation: atOnce(),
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
      if (!node || !targets.has(node)) return forbid("unrecognized host")();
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
    const remote = createSshRemote({ runner, now: () => now, sleep: forbid("unexpected SSH retry"), tmpRoot: folder,
      sshPath: join(folder, "no-ssh-executable"), cloudflaredPath: join(folder, "no-proxy-executable"),
      targets: new Map(names.map((node) => [node, `ssh-${node}`])),
      user: "root",
      sshKey: `-----BEGIN OPENSSH PRIVATE KEY-----\n${Buffer.from("not a private key").toString("base64")}\n-----END OPENSSH PRIVATE KEY-----\n`,
      accessClientId: "synthetic-id-not-a-credential", accessClientSecret: "synthetic-secret-not-a-credential",
      enrollment: async () => ({ credentialGeneration: 0, coordinatorOrigin: "https://coordinator.example.test",
        otlpOrigin: "https://otlp.example.test", coordinatorToken: "synthetic-ingest-token-not-a-credential",
        otlpToken: "synthetic-otlp-token-not-a-credential" }),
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
      const worker = await createWorkerDeployer({ propagation: atOnce(),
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
      coordinatorToken: token, otlpToken: `otlp-${token}` };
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
        createWorkerDeployer({ propagation: atOnce(),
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
      const ssh = (withEnrollment: boolean) => createSshRemote({ runner, now: () => now, sleep: forbid("unexpected SSH retry"), tmpRoot: folder,
        sshPath: join(folder, "no-ssh-executable"), cloudflaredPath: join(folder, "no-proxy-executable"),
        targets: new Map(names.map((node) => [node, `ssh-${node}`])), user: "root",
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

// ---------- single-node removal: the real deployer, journal, applier, credential store and Worker ----------
// Fakes only at the network edges: the Worker version upload (an in-memory uploader), the SSH transport and the
// Cloudflare Access API. Monitoring state is one in-memory branch holding the rollout journal, the credential
// counters and the installer grant records, so a single commit can carry both a completion and a record delete.

/** The real window after a promotion, with no time passing between its reads. */
const atOnce = () => createPropagation(() => 0, async () => {});
const W1 = workerName(1), W2 = workerName(2);
const credentialKey = new Uint8Array(32).map((_, i) => (i * 29 + 7) & 0xff);
const POLICY_ID = "00000000-0000-4000-8000-0000000002aa";
const sha2 = "e".repeat(40);
const installerPolicy = (): AccessPolicy => ({ id: POLICY_ID, name: "shared agent access", decision: "non_identity", reusable: true,
  include: [{ service_token: { token_id: tokenId } }] });
const label = (node: string) => node.slice(0, -".example.com".length);
function sshApp(node: string, zones: readonly string[]): AccessApp {
  const host = sshHost(node, zones)!;
  return { id: `app-${label(node)}`, name: `infra-sync: ${host}`, type: "self_hosted", domain: host, destinations: [{ type: "public", uri: host }], app_launcher_visible: false,
    session_duration: "24h", allow_authenticate_via_warp: true,
    policies: [{ id: `admins-${label(node)}`, name: SSH_LIST_POLICY, decision: "allow", include: [{ email: { email: "admin@example.com" } }], precedence: 1 },
      { ...installerPolicy(), precedence: 2 }] };
}

/** In-memory Monitoring state: one commit per writing transaction, each logged with the paths it changed. */
class MemState implements StateBranch {
  readonly writable = true;
  files = new Map<string, string>();
  commits: string[][] = [];
  /** Called with every commit that touches more than the rollout journal (credentials, installer records). */
  log?: (paths: string[]) => void;
  /** Called with each staged commit before it lands; throwing drops it (the runner was cancelled there). */
  beforeCommit?: (staged: ReadonlyMap<string, string | null>) => void;
  async read(path: string) { const t = this.files.get(path); return t === undefined ? undefined : JSON.parse(t); }
  async list(prefix: string) { return [...this.files.keys()].filter((p) => p.startsWith(prefix) && p.endsWith(".json")).sort(); }
  async transaction<T>(body: (tx: StateTx) => Promise<T>): Promise<T> {
    const staged = new Map<string, string | null>();
    const tx: StateTx = {
      get: async (p) => { const t = staged.has(p) ? staged.get(p) : this.files.get(p); return t == null ? undefined : JSON.parse(t); },
      put: async (p, v) => void staged.set(p, JSON.stringify(v)),
      delete: async (p) => void staged.set(p, null),
    };
    const result = await body(tx);
    if (staged.size) this.beforeCommit?.(staged);
    if (staged.size) {
      for (const [p, t] of staged) t === null ? this.files.delete(p) : this.files.set(p, t);
      const paths = [...staged.keys()].sort();
      this.commits.push(paths);
      if (paths.some((x) => !x.startsWith("rollout/"))) this.log?.(paths);
    }
    return result;
  }
  json<T>(path: string) { return this.read(path) as Promise<T | undefined>; }
}

const bindingsOf = (config: string, verifiers: readonly VerifierMaterial[]) => ({ ...encodeWorkerBindings(config, JSON.stringify(verifiers), 7),
  OPERATOR_READ_SHA256: hash(read), OPERATOR_WRITE_SHA256: hash(write) });

/** The pilot: shop (root), W1 and W2, installed and committed at generation 1 through the real path. */
function removalWorld() {
  const infra1 = config(3);
  const desired1 = desiredOf(infra1);
  const names = desired1.droplets.map((d) => d.name);
  const credentialGenerations = rolloutInputs(desired1, { inventory: new Map() }).credentialGenerations;
  const manifest1 = workerConfig(desired1, { monitoringIds: () => undefined }, {
    zones: [{ id: "a".repeat(32), name: "example.com" }], generations: new Map([[shop, 1]]), credentialGenerations });
  const gen1 = manifest1.services[0]!;
  const tokenOf = (node: string, issue: number) => deriveCoordinatorToken(credentialKey, { service: shop, node, credentialGeneration: 0,
    configHash: gen1.nodes.find((n) => n.node === node)!.configHash, issue });
  const keysOf = (slot: ServiceConfig): VerifierMaterial[] => slot.nodes.map(({ node }) => ({ service: shop, generation: slot.generation, node, sha256: coordinatorVerifier(tokenOf(node, 0)) }));
  // The first Worker version: generation 1, each node with its issue-0 verifier. Each promote rebinds the Worker.
  const bindings = bindingsOf(workerConfigJson(manifest1), keysOf(gen1));
  const instanceIds = new Map(names.map((n, i) => [n, i + 1]));
  const allowlist = new Map([[shop, new Map(names.map((n, i) => [n, { instanceId: i + 1, arch: "linux-amd64" as const, credentialGeneration: 0, access: access.derived }]))]]);
  return { infra1, desired1, names, credentialGenerations, manifest1, gen1, tokenOf, keysOf, bindings, instanceIds, allowlist };
}

async function removalHarness(c: Client, world: ReturnType<typeof removalWorld>) {
  const { infra1, desired1, names, credentialGenerations, manifest1, gen1, tokenOf, keysOf, instanceIds, allowlist } = world;
  let now = start;
  const state = new MemState();
  const events: string[] = [], unexpected: string[] = [];
  const forbid = (what: string) => async (): Promise<never> => { unexpected.push(what); throw new Error(what); };
  const advance = () => c.control("advance", ++now, undefined, shop);
  const fetch: DeployDeps["operator"]["fetch"] = async (url, init) => {
    if (init?.method !== "GET") events.push(`worker ${JSON.parse(String(init?.body)).action}`);
    return c.mf.dispatchFetch(url, init);
  };
  // The uploader edge: versions in memory, the serving one switched by promote.
  let serving: ServingWorker = { versionId: "example-v1", source, config: { v: 1, services: [gen1], tombstones: [] }, verifiers: keysOf(gen1) };
  const versions = new Map<string, { worker: ServingWorker; config: string }>();
  const uploader: DeployDeps["uploader"] = {
    serving: async () => structuredClone(serving), compatible: async () => true,
    upload: async (u) => {
      const id = `example-v${versions.size + 2}`;
      versions.set(id, { worker: { versionId: id, source: u.source, config: JSON.parse(u.config), verifiers: u.verifiers }, config: u.config });
      events.push("worker upload");
      return id;
    },
    staged: async (id) => structuredClone(versions.get(id)!.worker),
    promote: async (id, expected) => {
      expect(expected).toBe(serving.versionId);
      const v = versions.get(id)!;
      await c.rebind(bindingsOf(v.config, v.worker.verifiers));
      serving = v.worker;
      events.push("worker promote");
    },
  };
  const storage = removalStorage(state, shop);
  const open = (approved: string) => openRolloutJournal(approved, [{ service: shop, nodes: names, storage, instanceIds }]);
  const deployer = (approved: string, session: Awaited<ReturnType<typeof open>>, committed: ReadonlyMap<string, string>, holdOut = new Set<string>()) =>
    createWorkerDeployer({ propagation: atOnce(), mode: "apply", approval: { sha: approved, head: async () => approved }, now: () => now, declaredHostnames: [],
      pinnedOrigin: origin, operator: { origin, readToken: read, writeToken: write, fetch }, journal: session.journal, committed,
      preflight: (encoded) => !!trust(encoded), credentials: { verifier: forbid("unexpected verifier lookup") }, uploader, holdOut });
  /** One authenticated heartbeat as the node's agent sends it (its pair and boot), with the given token. */
  const beat = async (node: string, token: string, features: string[] = ["host_metrics"]) => {
    await advance();
    const n = gen1.nodes.find((x) => x.node === node)!;
    return c.event({ v: 1, id: `beat:${node}:${now}`, service: shop, node, at: now, kind: "heartbeat",
      payload: { version: n.version, configHash: n.configHash, bootId: `boot:${node}`, features, telemetryDrops: 0, recordingBytes: 0 } }, token);
  };

  // Phase 1: the reviewed install of all three, committed at generation 1 (as the first scenario above).
  const base = structuredClone(infra1);
  for (const { file } of base.droplets) delete file.monitoring;
  const first = await open(sha);
  const intent1 = reconstructAgentIntent({ approvedSha: sha, base, head: { sha, config: infra1 }, desired: desired1,
    inventory: { complete: true, entries: first.observed, instanceIds: first.instanceIds }, allowlist, frozen: new Set(), pendingServices: new Set(),
    credentialGenerations });
  if (intent1.status !== "ready") throw new Error("phase 1 intent held");
  const worker1 = await deployer(sha, first, first.committed).deployWorker(source, manifest1);
  expect(worker1.services.get(shop)).toMatchObject({ state: "prepared", generation: 1 });
  const switched = new WeakMap<RemoteStatus, { switchedAt: number }>();
  const ready = new Map<string, AgentState>();
  const installer: Remote = { async run(node, operation, payload) {
    if (operation === "status") return { ok: true, current: ready.get(node) };
    if (operation !== "install") return forbid(`unexpected ${operation}`)();
    await advance();
    const state = { version: String(payload.version), configHash: String(payload.configHash), bootId: `boot:${node}`, active: true };
    ready.set(node, state);
    const reply = { ok: true, current: state } as const;
    switched.set(reply, { switchedAt: now });
    return reply;
  } };
  const result1 = await createAgentApplier({
    mode: "apply", now: () => now, worker: worker1, inventory: first.inventory, approvedPlan: async () => intent1.approvedPlan,
    recheck: async (requested) => ({ head: sha, rolloutAllowed: true, frozen: new Set(), access: new Map(requested.map((n) => [n, { ...access.derived, revision: "phase-1" }])) }),
    transportEvidence: (reply) => switched.get(reply),
    heartbeat: async ({ node, service }) => {
      expect((await beat(node, tokenOf(node, 0))).status).toBe(200);
      const s = ready.get(node)!;
      return { node, service, version: s.version, configHash: s.configHash, bootId: s.bootId, at: now, authenticated: true };
    },
    cleanup: { quiesce: forbid("quiesce"), revokeNode: forbid("revoke"), reconcileDerived: forbid("grant write") },
  }).applyAgents(intent1.ops, installer);
  expect(result1.failed).toEqual([]);
  expect(await c.status(shop)).toMatchObject({ generation: 1, candidate: null });
  // Apply attached and recorded each node's derived grant (Task 5c): the SSH route the removal uses, then revokes.
  const cfApps = names.map((n) => sshApp(n, desired1.account.cloudflare.zones));
  for (const node of names) {
    const record: InstallerRecord = { v: 1, node, appId: `app-${label(node)}`, policyId: POLICY_ID, principalId: tokenId, attached: true, revoked: false };
    await state.transaction(async (tx) => tx.put(installerFile(node), record));
  }
  const cf = {
    listAccessApps: async () => structuredClone(cfApps),
    listAccessPolicies: async () => [installerPolicy()],
    updateApp: async (id: string, body: unknown) => {
      events.push(`access detach ${id}`);
      const i = cfApps.findIndex((a) => a.id === id);
      cfApps[i] = { ...structuredClone(body as AccessApp), id };
      return structuredClone(cfApps[i]!);
    },
  };
  state.commits.length = 0;
  events.length = 0;
  state.log = (paths) => events.push(`commit ${paths.join(" + ")}`);
  return { state, events, unexpected, forbid, open, deployer, beat, cf, cfApps, uploader, fetch, now: () => now, serving: () => serving,
    tick: (ms: number) => { now += ms; } };
}
type Harness = Awaited<ReturnType<typeof removalHarness>>;

/** One removal run: the head drops `removed`; the approved plan, the run's own pass and the applier with production cleanup. */
async function removalRun(c: Client, world: ReturnType<typeof removalWorld>, h: Harness, removed: readonly string[], o: {
  remote: Remote; holdOut?: ReadonlySet<string>; rolloutAllowed?: boolean; beating?: () => readonly string[];
  /** Replaces the quiesce wait (default: every agent still running beats once). */
  sleep?: (ms: number) => Promise<void>;
  /** The trusted roster's access for the removed nodes (default: derived). */
  access?: AgentAccess;
  /** A person deleted these droplets (and their files). "renamed": the recorded instance still shows, under another
   * name, so its absence is not proven. */
  droplets?: { deleted?: readonly string[]; renamed?: readonly string[] };
}) {
  // The agents still beating: every node whose counter has not been bumped (a bumped node's agent is leaving).
  const beating = o.beating ?? (() => world.names.filter((n) => !h.events.includes(`bump ${n}`)));
  const infra2 = config(3);
  for (const { file } of infra2.droplets) if (removed.includes(file.name)) delete file.monitoring;
  const gone = [...o.droplets?.deleted ?? [], ...o.droplets?.renamed ?? []];
  const listed = infra2.droplets.flatMap(({ file }, i) => {
    const one = { id: i + 1, name: file.name, region: "nyc1", tags: [] as string[], status: "active" };
    return o.droplets?.renamed?.includes(file.name) ? [{ ...one, name: `renamed-${i}.example.com` }] : gone.includes(file.name) ? [] : [one];
  });
  infra2.droplets = infra2.droplets.filter(({ file }) => !gone.includes(file.name));
  const desired2 = o.droplets ? buildDesired(infra2, listed) : desiredOf(infra2);
  const session = await h.open(sha2);
  const pending = await session.journal.pending();
  const intent = reconstructAgentIntent({ approvedSha: sha2, base: world.infra1, head: { sha: sha2, config: infra2 }, desired: desired2,
    inventory: { complete: true, entries: session.observed, instanceIds: session.instanceIds }, allowlist: o.access
      ? new Map([...world.allowlist].map(([svc, m]) => [svc, new Map([...m].map(([n, t]) => [n, removed.includes(n) ? { ...t, access: o.access! } : t]))]))
      : world.allowlist, frozen: new Set(),
    pendingServices: new Set(pending.map((row) => row.service)), credentialGenerations: rolloutInputs(desired2, { inventory: session.observed }).credentialGenerations });
  if (intent.status !== "ready") throw new Error(`removal intent held: ${intent.reason}`);
  const store = await openCredentialStore({ state: h.state, key: credentialKey, otlpToken: `otlp-${"o".repeat(40)}`, coordinatorOrigin: origin,
    otlpOrigin: "https://otlp.example.test", credentialGenerations: world.credentialGenerations });
  const credentials = { revokeFirst: async (node: string) => { await store.revokeFirst(node); h.events.push(`bump ${node}`); } };
  // The run's own pass keeps the entry of every node whose removal has not quiesced (the contract; only quiesce drops
  // it). Here no other node changes, so that pass changes nothing.
  const generations = rolloutInputs(desired2, { inventory: session.observed }).credentialGenerations;
  const proposed = workerConfig(desired2, { monitoringIds: () => undefined }, {
    zones: [{ id: "a".repeat(32), name: "example.com" }], generations: new Map([[shop, 1]]), credentialGenerations: generations });
  const unquiesced = new Set(removed.filter((n) => [undefined, "quiescing"].includes(session.observed.get(n)?.cleanup)));
  const activeGeneration = (await c.status(shop)).generation;
  const activeNow = h.serving().config.services.find((x) => x.service === shop && x.generation === activeGeneration);
  const services = activeNow
    ? [{ ...proposed.services[0]!, nodes: activeNow.nodes.filter((n) => unquiesced.has(n.node) || proposed.services[0]!.nodes.some((p) => p.node === n.node)) }]
    : proposed.services;
  const main = await h.deployer(sha2, session, session.committed).deployWorker(source, { ...proposed, services });
  expect(["unchanged", undefined]).toContain(main.services.get(shop)?.state);
  const zoneNames = desired2.account.cloudflare.zones;
  const cleanup = removalCleanup({
    credentials,
    deploy: (config, committed) => h.deployer(sha2, session, committed, new Set(o.holdOut)).deployWorker(source, config),
    committed: () => committedReceipts(h.state), serving: () => h.uploader.serving(), held: new Set(o.holdOut),
    operator: { origin, readToken: read, fetch: h.fetch },
    rolloutEnabled: o.rolloutAllowed ?? true, transportAvailable: true, installer: { state: h.state, cf: h.cf, principalId: tokenId, zoneNames },
    now: h.now, sleep: o.sleep ?? (async () => { for (const node of beating()) expect((await h.beat(node, world.tokenOf(node, 0))).status).toBe(200); }),
  });
  const verified = { ...cleanup, revokeNode: async (node: string, entry: ApplyEnrollment) => { await cleanup.revokeNode(node, entry); h.events.push(`verified ${node}`); } };
  const access = freshInstallerAccess({ state: h.state, cf: h.cf, principalId: tokenId, zoneNames, droplets: desired2.droplets });
  const result = await createAgentApplier({
    mode: "apply", now: h.now, worker: main, inventory: session.inventory, approvedPlan: async () => intent.approvedPlan,
    recheck: async (nodes) => ({ head: sha2, rolloutAllowed: o.rolloutAllowed ?? true, frozen: new Set(), access: await access(nodes) }),
    transportEvidence: () => undefined, heartbeat: h.forbid("unexpected heartbeat"), cleanup: verified,
  }).applyAgents(intent.ops, o.remote);
  return { result, intent, store };
}

const retained = { ok: false, retention: "pending-manual" } as unknown as RemoteStatus;
/** The SSH edge for a removal: status shows the running pair; remove runs `onRemove` first (its throw is a failed remove). */
function removalRemote(world: ReturnType<typeof removalWorld>, h: Harness, onRemove: (node: string) => Promise<void> = async () => {}): Remote {
  return { async run(node, operation) {
    const n = world.gen1.nodes.find((x) => x.node === node)!;
    if (operation === "status") return { ok: true, current: { version: n.version!, configHash: n.configHash, bootId: `boot:${node}`, active: true } };
    if (operation !== "remove") return h.forbid(`unexpected ${operation}`)();
    await onRemove(node);
    h.events.push(`ssh remove ${node}`);
    return retained;
  } };
}
const entryOf = (w: ServingWorker, g: number, node: string) => ({
  entry: w.config.services.find((s) => s.service === shop && s.generation === g)?.nodes.find((n) => n.node === node),
  verifier: w.verifiers.find((k) => k.service === shop && k.generation === g && k.node === node)?.sha256,
});

it("removes one node in order: bump, generation without it active, SSH remove, verifier absent, grant detached, record deleted", async () => {
  const world = removalWorld();
  await runtime({ bindings: world.bindings, unavailable: true }, async (c) => {
    const h = await removalHarness(c, world);
    const zones = world.desired1.account.cloudflare.zones;
    let afterQuiesce: { status: number; beats: string[]; generation: number | null } | undefined;
    const remote = removalRemote(world, h, async (node) => {
      // Step 3 starts only after step 2: the Worker already rejects the removed node's old token.
      const rejected = await h.beat(node, world.tokenOf(node, 0));
      const slot = await c.status(shop);
      afterQuiesce = { status: rejected.status, beats: Object.keys(slot.heartbeats).filter((n) => slot.heartbeats[n]!.at === h.now()), generation: slot.generation };
    });
    const { result, store } = await removalRun(c, world, h, [W1], { remote, holdOut: new Set([W2]) });
    expect(result.failed).toEqual([]);
    expect(h.unexpected).toEqual([]);
    const W1_APP = `app-${label(W1)}`;
    expect(h.events).toEqual([
      `commit credentials/${W1}.json`, `bump ${W1}`,
      "worker upload", "worker promote", "worker prepare", "worker activate",
      `ssh remove ${W1}`,
      `verified ${W1}`,
      `commit ${installerFile(W1)}`, `access detach ${W1_APP}`,
      `commit ${installerFile(W1)} + rollout/${shop}.json`,
    ]);
    expect(afterQuiesce).toEqual({ status: 409, beats: [], generation: 2 });
    // The Worker: generation 2 is active without W1; nothing still accepts W1's token.
    const slot = await c.status(shop);
    expect(slot).toMatchObject({ generation: 2, candidate: null });
    const serving = h.serving();
    expect(entryOf(serving, 2, W1)).toEqual({ entry: undefined, verifier: undefined });
    // The held sibling's Worker entry and verifier are carried byte for byte.
    expect(canonicalJson(entryOf(serving, 2, W2))).toBe(canonicalJson(entryOf(serving, 1, W2)));
    expect(entryOf(serving, 2, W2).verifier).toBe(coordinatorVerifier(world.tokenOf(W2, 0)));
    // Monitoring state: the counter moved once, the record is gone, the journal keeps only the retained-data marker.
    expect(await h.state.read(`credentials/${W1}.json`)).toMatchObject({ issue: 1 });
    expect(await h.state.read(installerFile(W1))).toBeUndefined();
    expect(await h.state.read(installerFile(W2))).toMatchObject({ attached: true });
    const journal = await h.open(sha2);
    expect(journal.observed.get(W1)).toMatchObject({ cleanup: "retained", retained: true });
    expect([...(await committedReceipts(h.state))]).toEqual([[shop, slot.activeHash]]);
    // Access: only W1's installer link is gone; its people policy and W2's app are untouched.
    const app1 = h.cfApps.find((a) => a.id === W1_APP)!;
    expect(app1.policies!.map((p) => p.id)).toEqual([`admins-${label(W1)}`]);
    expect(h.cfApps.find((a) => a.id === `app-${label(W2)}`)).toEqual(sshApp(W2, zones));
    // A later opt-in derives a token the old one is not: the counter moved before the Worker change.
    const again = await store.enrollment(W1, 0, world.gen1.nodes.find((n) => n.node === W1)!.configHash, shop);
    expect(again?.coordinatorToken).toBeDefined();
    expect(again!.coordinatorToken).not.toBe(world.tokenOf(W1, 0));
    expect(again!.coordinatorToken).toBe(world.tokenOf(W1, 1));
  });
});

it("keeps the grant and its record when the SSH remove fails, and the next run resumes there without a second bump or Worker change", async () => {
  const world = removalWorld();
  await runtime({ bindings: world.bindings, unavailable: true }, async (c) => {
    const h = await removalHarness(c, world);
    const failing = removalRemote(world, h, async () => { throw new Error("synthetic SSH failure"); });
    const first = await removalRun(c, world, h, [W1], { remote: failing });
    expect(first.result.failed.map((f) => f.op.key)).toEqual([W1]);
    expect(h.events).toEqual([`commit credentials/${W1}.json`, `bump ${W1}`, "worker upload", "worker promote", "worker prepare", "worker activate"]);
    // Pending at step 3: the Worker already stopped expecting W1, but the grant and its record stay.
    expect((await h.open(sha2)).observed.get(W1)).toMatchObject({ tombstone: true, cleanup: "quiesced" });
    expect(await h.state.read(installerFile(W1))).toMatchObject({ attached: true, revoked: false });
    expect(h.cfApps.find((a) => a.id === `app-${label(W1)}`)!.policies!.some((p) => p.id === POLICY_ID)).toBe(true);

    const mark = h.events.length;
    const second = await removalRun(c, world, h, [W1], { remote: removalRemote(world, h) });
    expect(second.result.failed).toEqual([]);
    // The run's own pass releases the rollback slot (generation 1), the last binding that held W1's verifier. No bump,
    // prepare or activate: the removal resumes at step 3.
    expect(h.events.slice(mark)).toEqual([
      "worker upload", "worker promote",
      `ssh remove ${W1}`, `verified ${W1}`,
      `commit ${installerFile(W1)}`, `access detach app-${label(W1)}`,
      `commit ${installerFile(W1)} + rollout/${shop}.json`,
    ]);
    expect(await h.state.read(`credentials/${W1}.json`)).toMatchObject({ issue: 1 });
    expect(await h.state.read(installerFile(W1))).toBeUndefined();
    expect(h.serving().config.services.map((s) => s.generation)).toEqual([2]);
    expect(h.serving().verifiers.some((k) => k.node === W1)).toBe(false);
    expect(h.unexpected).toEqual([]);
  });
});

it("removes two nodes in one run, each quiesce passing the deployer the receipt the previous one committed", async () => {
  const world = removalWorld();
  await runtime({ bindings: world.bindings, unavailable: true }, async (c) => {
    const h = await removalHarness(c, world);
    const { result } = await removalRun(c, world, h, [W1, W2], { remote: removalRemote(world, h) });
    expect(result.failed).toEqual([]);
    const steps = (node: string) => [`commit credentials/${node}.json`, `bump ${node}`, "worker upload", "worker promote", "worker prepare", "worker activate",
      `ssh remove ${node}`, `verified ${node}`, `commit ${installerFile(node)}`, `access detach app-${label(node)}`, `commit ${installerFile(node)} + rollout/${shop}.json`];
    expect(h.events).toEqual([...steps(W1), ...steps(W2)]);
    const slot = await c.status(shop);
    expect(slot).toMatchObject({ generation: 3, candidate: null });
    expect(h.serving().config.services.find((s) => s.generation === 3)!.nodes.map((n) => n.node)).toEqual([shop]);
    expect([...(await committedReceipts(h.state))]).toEqual([[shop, slot.activeHash]]);
    expect(h.unexpected).toEqual([]);
  });
});

it("holds a removal while the rollout switch is off or the node is held: no bump, Worker change, SSH or Access write", async () => {
  const world = removalWorld();
  await runtime({ bindings: world.bindings, unavailable: true }, async (c) => {
    const h = await removalHarness(c, world);
    const before = await c.status(shop);
    const off = await removalRun(c, world, h, [W1], { remote: removalRemote(world, h), rolloutAllowed: false });
    expect(off.result.applied).toEqual([]);
    expect(off.result.failed.length).toBeGreaterThan(0);
    expect(h.events).toEqual([]);
    expect(h.state.commits).toEqual([]);

    const held = await removalRun(c, world, h, [W1], { remote: removalRemote(world, h), holdOut: new Set([W1]) });
    expect(held.result.failed.map((f) => f.op.key)).toEqual([W1]);
    // Only the removal's own pending marks were written: the node stays quiescing, its counter and Worker entry as they were.
    expect(h.events).toEqual([]);
    expect((await h.open(sha2)).observed.get(W1)).toMatchObject({ tombstone: true, cleanup: "quiescing" });
    expect(await h.state.read(`credentials/${W1}.json`)).toBeUndefined();
    expect(await c.status(shop)).toEqual(before);
    expect(await h.state.read(installerFile(W1))).toMatchObject({ attached: true });
    expect(h.unexpected).toEqual([]);
  });
});

it("retires a service only after every node's counter bump has committed, through the real deployer's revoke", async () => {
  for (const failing of [undefined, W1]) {
    const world = removalWorld();
    await runtime({ bindings: world.bindings, unavailable: true }, async (c) => {
      const h = await removalHarness(c, world);
      const store = await openCredentialStore({ state: h.state, key: credentialKey, otlpToken: `otlp-${"o".repeat(40)}`, coordinatorOrigin: origin,
        otlpOrigin: "https://otlp.example.test", credentialGenerations: world.credentialGenerations });
      const credentials = { revokeFirst: async (node: string) => {
        if (node === failing) throw new Error("synthetic state conflict");
        await store.revokeFirst(node);
        h.events.push(`bump ${node}`);
      } };
      const session = await h.open(sha2);
      const high = (await c.status(shop)).highWater;
      const result = await bumpBeforeRetire(credentials, new Map([[shop, world.names]]), (bumped) =>
        h.deployer(sha2, session, session.committed).deployWorker(source, bumped.has(shop)
          ? { v: 1, services: [], tombstones: [{ service: shop, generation: high + 1 }] }
          : world.manifest1));
      const bumps = world.names.map((n) => [`commit credentials/${n}.json`, `bump ${n}`]);
      if (failing) {
        // W1's bump failed: the service is not retired this run (the root's bump that did commit is harmless).
        expect(h.events).toEqual(bumps[0]);
        expect(result.services.get(shop)?.state).toBe("unchanged");
        expect(await c.status(shop)).toMatchObject({ generation: 1 });
      } else {
        expect(h.events).toEqual([...bumps.flat(), "worker upload", "worker promote", "worker revoke", "worker upload", "worker promote"]);
        expect(result.services.get(shop)?.state).toBe("revoked");
        expect(await c.status(shop)).toMatchObject({ generation: null, candidate: null, highWater: high + 1 });
        for (const n of world.names) expect((await h.beat(n, world.tokenOf(n, 0))).status).not.toBe(200);
        // Then each node's removal, the root's included: no slot holds them, so no Worker change; SSH remove, the
        // proof, and the grant detach and record delete for the nodes that have one.
        const mark = h.events.length;
        const { result: removed } = await removalRun(c, world, h, world.names, { remote: removalRemote(world, h) });
        expect(removed.failed).toEqual([]);
        expect(h.events.slice(mark).filter((e) => e.startsWith("worker"))).toEqual([]);
        for (const n of world.names) expect(h.events.slice(mark)).toEqual(expect.arrayContaining([`ssh remove ${n}`, `verified ${n}`]));
        expect(h.events.slice(mark).filter((e) => e.startsWith("access"))).toEqual(world.names.map((n) => `access detach app-${label(n)}`));
        for (const n of world.names) expect(await h.state.read(installerFile(n))).toBeUndefined();
      }
      expect(h.unexpected).toEqual([]);
    });
  }
});

it("a quiesce that times out leaves the node quiescing with no SSH remove; the next run withdraws the stale generation and completes", async () => {
  const world = removalWorld();
  await runtime({ bindings: world.bindings, unavailable: true }, async (c) => {
    const h = await removalHarness(c, world);
    // No agent beats into the prepared generation: the wait runs out.
    const first = await removalRun(c, world, h, [W1], { remote: removalRemote(world, h), sleep: async (ms) => h.tick(ms) });
    expect(first.result.failed.map((f) => f.op.key)).toEqual([W1]);
    // The cleanup step's own cause, not the applier's generic fallback.
    expect(first.result.failed[0]!.error).toContain("cleanup pending: the generation without the node did not activate in time");
    expect(h.events).toEqual([`commit credentials/${W1}.json`, `bump ${W1}`, "worker upload", "worker promote", "worker prepare"]);
    expect((await h.open(sha2)).observed.get(W1)).toMatchObject({ tombstone: true, cleanup: "quiescing" });
    expect(await c.status(shop)).toMatchObject({ generation: 1, candidate: { generation: 2 } });
    expect(await h.state.read(installerFile(W1))).toMatchObject({ attached: true });

    const mark = h.events.length;
    const second = await removalRun(c, world, h, [W1], { remote: removalRemote(world, h) });
    expect(second.result.failed).toEqual([]);
    // The run's own pass keeps W1 (not quiesced yet), so it withdraws the stale generation 2 and stages the version
    // without it; quiesce then prepares and activates generation 3 (the deployer numbers past the high-water mark).
    expect(h.events.slice(mark)).toEqual([
      "worker upload", "worker restore", "worker promote",
      `commit credentials/${W1}.json`, `bump ${W1}`, "worker upload", "worker promote", "worker prepare", "worker activate",
      `ssh remove ${W1}`, `verified ${W1}`, `commit ${installerFile(W1)}`, `access detach app-${label(W1)}`,
      `commit ${installerFile(W1)} + rollout/${shop}.json`,
    ]);
    expect(await c.status(shop)).toMatchObject({ generation: 3, candidate: null });
    expect(await h.state.read(`credentials/${W1}.json`)).toMatchObject({ issue: 2 });
    expect(h.unexpected).toEqual([]);
  });
});

it("a quiesce held up by remaining agents that lack the features their settings require says so, not that it timed out", async () => {
  const world = removalWorld();
  await runtime({ bindings: world.bindings, unavailable: true }, async (c) => {
    const h = await removalHarness(c, world);
    // The remaining agents beat into the prepared generation with the right pair, but without host metrics: the
    // deployer's activation needs them, so the generation without W1 never activates.
    const first = await removalRun(c, world, h, [W1], { remote: removalRemote(world, h), sleep: async (ms) => {
      for (const node of world.names.filter((n) => n !== W1)) expect((await h.beat(node, world.tokenOf(node, 0), [])).status).toBe(200);
      h.tick(ms);
    } });
    expect(first.result.failed).toEqual([{ op: expect.objectContaining({ key: W1 }),
      error: expect.stringContaining("cleanup pending: the generation without the node did not activate: a remaining agent does not report the features its settings require") }]);
    expect(first.result.failed[0]!.error).not.toMatch(/in time/);
    expect(h.events).toEqual([`commit credentials/${W1}.json`, `bump ${W1}`, "worker upload", "worker promote", "worker prepare"]);
    expect((await h.open(sha2)).observed.get(W1)).toMatchObject({ tombstone: true, cleanup: "quiescing" });
    expect(h.unexpected).toEqual([]);
  });
});

it("cuts off a node with no SSH route before the route is needed; restoring the route later finishes it without a second bump or generation", async () => {
  const world = removalWorld();
  await runtime({ bindings: world.bindings, unavailable: true }, async (c) => {
    const h = await removalHarness(c, world);
    // No SSH route: W1's app and grant are gone (an orphan whose app was deleted).
    const app = h.cfApps.splice(h.cfApps.findIndex((a) => a.id === `app-${label(W1)}`), 1)[0]!;
    const record = await h.state.read(installerFile(W1));
    await h.state.transaction(async (tx) => tx.delete(installerFile(W1)));
    h.events.length = 0;
    let remote = 0;
    const counting: Remote = { async run(node, operation, payload) { remote++; return removalRemote(world, h).run(node, operation, payload); } };
    const first = await removalRun(c, world, h, [W1], { remote: counting, access: access.none });
    expect(first.result.failed).toEqual([{ op: expect.objectContaining({ key: W1 }),
      error: expect.stringContaining("cleanup pending: no SSH route to the node; its token is revoked and the Worker no longer accepts it; a person must restore its SSH access or delete the droplet") }]);
    expect(h.events).toEqual([`commit credentials/${W1}.json`, `bump ${W1}`, "worker upload", "worker promote", "worker prepare", "worker activate"]);
    expect(remote).toBe(0);
    expect((await h.open(sha2)).observed.get(W1)).toMatchObject({ tombstone: true, cleanup: "quiesced" });
    expect(await c.status(shop)).toMatchObject({ generation: 2, candidate: null });
    expect((await h.beat(W1, world.tokenOf(W1, 0))).status).toBe(409);

    // A person restores the route (and the grant as apply recorded it): the removal resumes at the SSH remove.
    h.cfApps.push(app);
    await h.state.transaction(async (tx) => tx.put(installerFile(W1), record));
    const mark = h.events.length;
    const second = await removalRun(c, world, h, [W1], { remote: removalRemote(world, h) });
    expect(second.result.failed).toEqual([]);
    expect(h.events.slice(mark)).toEqual([
      "worker upload", "worker promote", // the run's own pass releases the rollback slot
      `ssh remove ${W1}`, `verified ${W1}`, `commit ${installerFile(W1)}`, `access detach app-${label(W1)}`,
      `commit ${installerFile(W1)} + rollout/${shop}.json`,
    ]);
    expect(await h.state.read(`credentials/${W1}.json`)).toMatchObject({ issue: 1 });
    expect(await c.status(shop)).toMatchObject({ generation: 2, candidate: null });
    expect(h.unexpected).toEqual([]);
  });
});

it("cuts off an emergency-revoked node, then stops for a person before the SSH remove", async () => {
  const world = removalWorld();
  await runtime({ bindings: world.bindings, unavailable: true }, async (c) => {
    const h = await removalHarness(c, world);
    // The grant was revoked in an emergency: the link is gone and the record says so.
    const app = h.cfApps.find((a) => a.id === `app-${label(W1)}`)!;
    app.policies = app.policies!.filter((p) => p.id !== POLICY_ID);
    await h.state.transaction(async (tx) => tx.put(installerFile(W1), { ...(await tx.get(installerFile(W1)) as InstallerRecord), revoked: true }));
    h.events.length = 0;
    const result = (await removalRun(c, world, h, [W1], { remote: removalRemote(world, h), access: { ...access.none, block: "revoked" } })).result;
    expect(result.failed).toEqual([{ op: expect.objectContaining({ key: W1 }), error: expect.stringContaining(
      "cleanup manual: installer access was explicitly revoked; its token is revoked and the Worker no longer accepts it; a person must uninstall the agent by hand") }]);
    expect(h.events).toEqual([`commit credentials/${W1}.json`, `bump ${W1}`, "worker upload", "worker promote", "worker prepare", "worker activate"]);
    expect((await h.open(sha2)).observed.get(W1)).toMatchObject({ tombstone: true, cleanup: "quiesced" });
    expect((await h.beat(W1, world.tokenOf(W1, 0))).status).toBe(409);
    expect(await h.state.read(installerFile(W1))).toMatchObject({ attached: true, revoked: true });
    expect(h.unexpected).toEqual([]);
  });
});

describe("a removal whose droplet is gone", () => {
  const steps = (node: string) => [`ssh remove ${node}`];
  it("deleted before the removal starts: cut off at the Worker, no SSH remove, then the proof, the grant detach and the record delete", async () => {
    const world = removalWorld();
    await runtime({ bindings: world.bindings, unavailable: true }, async (c) => {
      const h = await removalHarness(c, world);
      let calls = 0;
      const remote: Remote = { async run() { calls++; throw new Error("no SSH to a deleted droplet"); } };
      const { result, intent } = await removalRun(c, world, h, [W1], { remote, droplets: { deleted: [W1] } });
      expect(intent.status === "ready" && intent.approvedPlan.changes.get(W1)).toEqual({ kind: "remove", gone: true });
      expect(result.failed).toEqual([]);
      expect(calls).toBe(0);
      expect(h.events).toEqual([
        `commit credentials/${W1}.json`, `bump ${W1}`, "worker upload", "worker promote", "worker prepare", "worker activate",
        `verified ${W1}`, `commit ${installerFile(W1)}`, `access detach app-${label(W1)}`, `commit ${installerFile(W1)} + rollout/${shop}.json`,
      ]);
      expect(h.events).not.toEqual(expect.arrayContaining(steps(W1)));
      expect((await h.beat(W1, world.tokenOf(W1, 0))).status).toBe(409);
      // No retained-data marker: the recordings went with the droplet.
      expect((await h.open(sha2)).observed.has(W1)).toBe(false);
      expect(await h.state.read(installerFile(W1))).toBeUndefined();
      expect(h.unexpected).toEqual([]);
    });
  });

  it("deleted while the removal is parked after the cut-off: the next run finishes it without SSH, a second bump or a new generation", async () => {
    const world = removalWorld();
    await runtime({ bindings: world.bindings, unavailable: true }, async (c) => {
      const h = await removalHarness(c, world);
      const failing = removalRemote(world, h, async () => { throw new Error("synthetic SSH failure"); });
      const first = await removalRun(c, world, h, [W1], { remote: failing });
      expect(first.result.failed.map((f) => f.op.key)).toEqual([W1]);
      expect((await h.open(sha2)).observed.get(W1)).toMatchObject({ cleanup: "quiesced" });
      const mark = h.events.length;
      let calls = 0;
      const remote: Remote = { async run() { calls++; throw new Error("no SSH to a deleted droplet"); } };
      const second = await removalRun(c, world, h, [W1], { remote, droplets: { deleted: [W1] } });
      expect(second.result.failed).toEqual([]);
      expect(calls).toBe(0);
      expect(h.events.slice(mark)).toEqual([
        "worker upload", "worker promote", // the run's own pass releases the rollback slot
        `verified ${W1}`, `commit ${installerFile(W1)}`, `access detach app-${label(W1)}`, `commit ${installerFile(W1)} + rollout/${shop}.json`,
      ]);
      expect(await h.state.read(`credentials/${W1}.json`)).toMatchObject({ issue: 1 });
      expect(await c.status(shop)).toMatchObject({ generation: 2, candidate: null });
      expect(await h.state.read(installerFile(W1))).toBeUndefined();
      expect(h.unexpected).toEqual([]);
    });
  });

  it("holds when DigitalOcean's read does not prove the droplet gone (its instance still shows under another name)", async () => {
    const world = removalWorld();
    await runtime({ bindings: world.bindings, unavailable: true }, async (c) => {
      const h = await removalHarness(c, world);
      const failing = removalRemote(world, h, async () => { throw new Error("synthetic SSH failure"); });
      await removalRun(c, world, h, [W1], { remote: failing });
      const mark = h.events.length;
      const { result, intent } = await removalRun(c, world, h, [W1], { remote: removalRemote(world, h), droplets: { renamed: [W1] } });
      expect(intent.status === "ready" && intent.approvedPlan.changes.get(W1)).toEqual({ kind: "remove", held: true });
      expect(result.applied).toEqual([]);
      expect(h.events.slice(mark).filter((e) => !e.startsWith("worker upload") && !e.startsWith("worker promote"))).toEqual([]);
      expect((await h.open(sha2)).observed.get(W1)).toMatchObject({ cleanup: "quiesced" });
      expect(await h.state.read(installerFile(W1))).toMatchObject({ attached: true });
      expect(h.unexpected).toEqual([]);
    });
  });
});

it("an emergency revocation after the SSH remove does not stop the removal: it completes and deletes the revoked record", async () => {
  const world = removalWorld();
  await runtime({ bindings: world.bindings, unavailable: true }, async (c) => {
    const h = await removalHarness(c, world);
    const remote = removalRemote(world, h, async () => {
      // While the agent is being removed, a person revokes the grant in an emergency (and Cloudflare records it).
      const app = h.cfApps.find((a) => a.id === `app-${label(W1)}`)!;
      app.policies = app.policies!.filter((p) => p.id !== POLICY_ID);
      await h.state.transaction(async (tx) => tx.put(installerFile(W1), { ...(await tx.get(installerFile(W1)) as InstallerRecord), revoked: true }));
    });
    const { result } = await removalRun(c, world, h, [W1], { remote });
    expect(result.failed).toEqual([]);
    expect(h.events.filter((e) => e.startsWith("access"))).toEqual([]);
    expect(h.events.slice(-2)).toEqual([`verified ${W1}`, `commit ${installerFile(W1)} + rollout/${shop}.json`]);
    expect(await h.state.read(installerFile(W1))).toBeUndefined();
    expect((await h.open(sha2)).observed.get(W1)).toMatchObject({ cleanup: "retained" });
    expect(h.unexpected).toEqual([]);
  });
});

describe("the production applier", () => {
  /** The pilot head (traces off) with the given nodes opted out, and the run context's fakes. */
  function head(optedOut: readonly string[] = [], { own = [] as readonly string[] } = {}) {
    const infra = config(2);
    // The pilot's setting: traces off (a node with traces on is held until the receiver token exists).
    infra.monitoringProfiles["web"]!.diagnostics.traces = { enabled: false, slow_request_seconds: 5 };
    for (const { file } of infra.droplets) if (optedOut.includes(file.name)) delete file.monitoring;
    // `own`: these nodes are the root of a service of their own (a second service), not members of shop's.
    for (const { file } of infra.droplets) if (own.includes(file.name) && typeof file.monitoring === "object") delete file.monitoring.service;
    return infra;
  }
  const zones = [{ id: "a".repeat(32), name: "example.com" }];
  const env = (): Record<string, string> => ({
    ...Object.fromEntries(MONITORING_ENV.map((n) => [n, `synthetic-${n.toLowerCase().replace(/_/g, "-")}-value`])),
    INFRA_GH_TOKEN: "synthetic-infra-gh-token-value", MONITORING_CREDENTIAL_KEY: Buffer.from(credentialKey).toString("base64url"),
    MONITORING_OPERATOR_READ_TOKEN: read, MONITORING_OPERATOR_TOKEN: write, MONITORING_AGENTS_ENABLED: "true", GITHUB_SHA: source,
  });
  const empty = { v: 1 as const, services: [], tombstones: [] };

  /** Every network edge of one Worker, Monitoring state, Cloudflare Access, the SSH hosts and GitHub, in memory. */
  async function harness(c: Client, { own = [] as readonly string[], routes = new Map<string, RoutingIds>(), owners = new Map<string, readonly string[]>() } = {}) {
    let now = start, main = sha;
    const names = [shop, W1];
    /** The service each node beats for: shop's, or (own) its own. */
    const serviceOf = (node: string) => (own.includes(node) ? node : shop);
    const advance = async () => {
      ++now;
      for (const service of new Set([shop, ...own])) await c.control("advance", now, undefined, service);
    };
    const events: string[] = [], unexpected: string[] = [], github: string[] = [];
    const forbid = (what: string) => async (): Promise<never> => { unexpected.push(what); throw new Error(what); };
    /** closingOut: the Worker answers every activation 409 closing-out. clock: a wait lets its time pass. */
    /** dead: the runner was cancelled: every later Worker call, SSH call and state write of that run fails. */
    /** failRevoke: a revoke is lost on the way (the Worker never gets it). unreadable: this service's status read fails. */
    /** revokeClosingOut: this many revokes are answered 409 closing-out (a retired live writer drains its incident). */
    const control = { closingOut: false as boolean | string, clock: false, dropActivate: false, dead: false, failUpload: false, cancelInstallOf: "", failInstallOf: "", failRemoveOf: "", failDetach: false,
      onStatus: undefined as (() => void) | undefined, applyState: "idle" as "idle" | "running" | "unreadable",
      failRevoke: false as boolean | string, unreadable: "", revokeClosingOut: 0,
      // lag: after each promotion the previous version still answers this many operator requests. dieAt: the runner is
      // cancelled as it sends this command.
      lag: 0, dieAt: "",
      // This service's live writer has an open incident: its status says so and it refuses every activation.
      openIncident: "" };
    /** Operator requests the previous version still answers, and the services it knows. */
    let lagging = 0, known = new Set<string>();
    const slept: number[] = [];
    const state = new MemState();
    await state.transaction(async (tx) => {
      await tx.put(BOOTSTRAP_FILE, { v: 1, scriptName: "monitoring-worker", namespaceId: "a".repeat(32),
        operatorDigests: { read: hash(read), write: hash(write) }, versionId: "00000000-0000-4000-8000-000000000001" });
      // Task 5c attached each node's derived grant: installer access is derived.
      for (const node of names) {
        await tx.put(installerFile(node), { v: 1, node, appId: `app-${label(node)}`, policyId: POLICY_ID, principalId: tokenId, attached: true, revoked: false });
      }
    });
    state.log = (paths) => events.push(`commit ${paths.join(" + ")}`);
    const cfApps = names.map((n) => sshApp(n, head().account.cloudflare.zones));
    const cf = { listAccessApps: async () => structuredClone(cfApps), listAccessPolicies: async () => [installerPolicy()],
      updateApp: async (id: string, body: unknown) => {
        if (control.failDetach) throw new Error("simulated detach failure");
        events.push(`access detach ${id}`);
        const i = cfApps.findIndex((a) => a.id === id);
        cfApps[i] = { ...structuredClone(body as AccessApp), id };
        return structuredClone(cfApps[i]!);
      } };
    // The Worker version edge: in memory, promote rebinds the Worker (its Durable Object storage kept).
    let serving: ServingWorker = { versionId: "example-v1", source, config: empty, verifiers: [] };
    const versions = new Map<string, { worker: ServingWorker; config: string }>([["example-v1", { worker: serving, config: workerConfigJson(empty) }]]);
    /** The code of this run's build, and of the version that serves. Until a test changes it, both are the same. */
    const code = { built: "one", serving: "one", unreadable: false };
    const uploader: NonNullable<ApplierSeams["uploader"]> = {
      serving: async () => structuredClone(serving), compatible: async () => true,
      outdated: async () => { if (code.unreadable) throw new Error("unreadable"); return code.built !== code.serving; },
      upload: async (u) => {
        if (control.failUpload) throw new Error("simulated upload failure");
        const id = `example-v${versions.size + 1}`;
        versions.set(id, { worker: { versionId: id, source: u.source, config: JSON.parse(u.config), verifiers: u.verifiers }, config: u.config });
        events.push("worker upload");
        return id;
      },
      staged: async (id) => structuredClone(versions.get(id)!.worker),
      promote: async (id, expected) => {
        expect(expected).toBe(serving.versionId);
        const v = versions.get(id)!;
        lagging = control.lag;
        known = new Set([...serving.config.services, ...serving.config.tombstones].map((x) => x.service));
        await c.rebind(bindingsOf(v.config, v.worker.verifiers));
        serving = v.worker;
        code.serving = code.built;
        events.push("worker promote");
      },
    };
    // The SSH edge: an install switches the agent, which then beats with the coordinator token of its credentials.env.
    const switched = new WeakMap<RemoteStatus, { switchedAt: number }>();
    const running = new Map<string, { state: AgentState; token: string }>();
    // As infra-agent v0.1.1 does: the beat it sends as it starts names no feature; the next one names host_metrics.
    const started = new WeakSet<AgentState>();
    const beat = async (node: string) => {
      const { state: s, token } = running.get(node)!;
      const features = started.has(s) ? ["host_metrics"] : [];
      started.add(s);
      await advance();
      return c.event({ v: 1, id: `beat:${node}:${now}`, service: serviceOf(node), node, at: now, kind: "heartbeat",
        payload: { version: s.version, configHash: s.configHash, bootId: s.bootId, features, telemetryDrops: 0, recordingBytes: 0 } }, token);
    };
    let given: SshRemoteOptions | undefined;
    const remote = (options: SshRemoteOptions) => {
      given = options;
      return { transportEvidence: (reply: RemoteStatus) => switched.get(reply), async run(node: string, operation: string, payload: Record<string, unknown>) {
        // The runner is cancelled as it starts this node's install: the install never runs, nothing after it happens.
        if ((operation === "install" || operation === "upgrade") && control.cancelInstallOf === node) control.dead = true;
        if (control.dead) throw new Error("cancelled");
        events.push(`ssh ${operation} ${node}`);
        if (operation === "status") { control.onStatus?.(); return { ok: true, current: running.get(node)?.state }; }
        if (operation === "remove") {
          if (control.failRemoveOf === node) return { ok: false, code: "failed" } as const;
          running.delete(node);
          return retained;
        }
        if (operation !== "install" && operation !== "upgrade") return forbid(`unexpected ${operation}`)();
        // The node's install fails cleanly before it switches: the run compensates itself.
        if (control.failInstallOf === node) return { ok: false, code: "failed" } as const;
        const input = JSON.parse(String(payload["config"])) as { credentialGeneration: number };
        const credentials = await options.enrollment!(node, input.credentialGeneration, String(payload["configHash"]));
        expect(payload["arch"]).toBe("linux-amd64");
        expect(credentials).toMatchObject({ coordinatorOrigin: "https://monitor.example.test", otlpOrigin: "https://status.example.com" });
        await advance();
        const current = { version: String(payload["version"]), configHash: String(payload["configHash"]), bootId: `boot:${node}`, active: true };
        running.set(node, { state: current, token: credentials!.coordinatorToken });
        const reply = { ok: true, current } as const;
        switched.set(reply, { switchedAt: now });
        expect((await beat(node)).status).toBe(200);
        return reply;
      } } as unknown as SshRemote;
    };
    /** Every request that carried an operator token. */
    const operatorCalls: string[] = [];
    const fetch: RunContext["fetch"] = async (url, init) => {
      const bearer = new Headers(init?.headers).get("authorization") ?? "";
      if (bearer.includes(read) || bearer.includes(write)) operatorCalls.push(url);
      if (url.startsWith("https://api.github.com/")) {
        github.push(`${init?.method ?? "GET"} ${new URL(url).pathname}`);
        return new Response(JSON.stringify({ object: { sha: main } }), { status: 200, headers: { "content-type": "application/json" } });
      }
      if (!url.startsWith("https://monitor.example.test/")) return forbid(`unexpected fetch ${new URL(url).host}`)();
      if (control.dead) throw new Error("cancelled");
      if (control.unreadable && url.endsWith(`/v1/status?service=${encodeURIComponent(control.unreadable)}`)) return new Response(null, { status: 503 });
      const command = !!init?.method && init.method !== "GET";
      // The previous version: it knows neither the new service (404) nor any command of the new slots (409).
      if (lagging > 0 && (command || !known.has(new URL(url).searchParams.get("service")!))) {
        lagging--;
        return new Response(JSON.stringify({ ok: false }), { status: command ? 409 : 404 });
      }
      if (command) {
        const { action, service: target } = JSON.parse(String(init!.body)) as { action: string; service: string };
        if (action === control.dieAt) { control.dead = true; throw new Error("cancelled"); }
        // The Worker's live writer is closing out its incidents (the runbook's Rollback step 1): it holds the activation.
        // The runner is cancelled as it sends the activation: the request never reaches the Worker.
        if (action === "revoke" && (control.failRevoke === true || control.failRevoke === target)) {
          events.push("worker revoke (lost)");
          throw new Error("simulated cancellation in flight");
        }
        if (action === "revoke" && control.revokeClosingOut > 0) {
          control.revokeClosingOut--;
          events.push("worker revoke (closing out)");
          return new Response(JSON.stringify({ ok: false, reason: "closing-out" }), { status: 409, headers: { "content-type": "application/json" } });
        }
        if (action === "activate" && control.openIncident === target) {
          events.push("worker activate (open incident)");
          return new Response(JSON.stringify({ ok: false }), { status: 409, headers: { "content-type": "application/json" } });
        }
        if (action === "activate" && control.dropActivate) {
          events.push("worker activate (lost)");
          throw new Error("simulated cancellation in flight");
        }
        // closingOut: every activation, or (a service name) only that service's.
        if (action === "activate" && (control.closingOut === true || control.closingOut === target)) {
          events.push("worker activate (closing out)");
          return new Response(JSON.stringify({ ok: false, reason: "closing-out" }), { status: 409, headers: { "content-type": "application/json" } });
        }
        events.push(`worker ${action}`);
      }
      const reply = await c.mf.dispatchFetch(url, init);
      if (command || !control.openIncident || new URL(url).searchParams.get("service") !== control.openIncident) return reply;
      return Response.json({ ...await reply.json() as object, openIncident: true });
    };
    /** One apply run: the engine's context for the approved head and base, the deps, and applier(). */
    async function run(approvedSha: string, infra: InfraConfig, base: InfraConfig, ops?: readonly PlanOp[], runEnv = env(),
      arch: "linux-amd64" | null = "linux-amd64", seams: ApplierSeams = {}) {
      main = approvedSha;
      const account = structuredClone(infra.account);
      account.monitoring = { ...account.monitoring!, worker: { hostname: "monitor.example.test" } };
      const results = new RunResults();
      results.publishOneUptime(routes, owners);
      results.publishCloudflare(zones);
      // A wait is time passing: every agent still running beats once.
      const sleep = async (ms: number) => { for (const node of running.keys()) { const { status } = await beat(node); if (ms !== PROPAGATION_POLL_MS) expect(status).toBe(200); } };
      const ctx: RunContext = { mode: "apply", account, secrets: new Secrets({}), fetch, allowWrites: true, now: () => new Date(now), sleep,
        run: { approvedSha, head: infra, base }, results };
      const deps = createProductionMonitoringDeps(ctx, runEnv, { state: async () => state, cf, uploader, remote, transportAvailable: true, ...seams });
      expect(deps.missing).toEqual([]);
      const desired = desiredOf(infra);
      desired.baseWorkers = base.workers; // as the engine sets it
      // The same inputs, independently: the approved intent over the journal, the single credentialGenerations map
      // and a trusted allowlist built by hand (live IDs for opted-in nodes, the recorded ID for a removal).
      const session = await openRolloutJournal(approvedSha, [{ service: shop, nodes: names, storage: removalStorage(state, shop),
        instanceIds: new Map(names.map((n, i) => [n, i + 1])) }]);
      const { credentialGenerations } = rolloutInputs(desired, { inventory: session.observed });
      const targets = new Map(names.map((n, i) => [n, { instanceId: i + 1, access: access.derived,
        ...(desired.droplets.find((d) => d.name === n)?.monitoring ? { ...(arch ? { arch } : {}), credentialGeneration: credentialGenerations.get(n) } : {}) }]));
      const intent = reconstructAgentIntent({ approvedSha, base, head: { sha: approvedSha, config: infra }, desired,
        inventory: { complete: true, entries: session.observed, instanceIds: session.instanceIds }, allowlist: new Map([[shop, targets]]),
        credentialGenerations, frozen: new Set(), pendingServices: new Set((await session.journal.pending()).map((p) => p.service)) });
      if (intent.status !== "ready") throw new Error(`intent held: ${intent.reason}`);
      const built = await deps.applier!({ desired, ops: ops ?? intent.ops });
      return { built, intent, desired };
    }
    /**
     * One run through the real path, as the engine runs the monitoring module: observe, plan, then (apply only) the
     * provider's apply with the plan's own change ops. No intent is built by hand. check and drift get ctx.proposed.
     * `between` runs after the plan and before the apply (what the modules before monitoring change in the same run).
     */
    async function planApply(approvedSha: string, infra: InfraConfig, base: InfraConfig | undefined, o: {
      mode?: "apply" | "check" | "drift"; env?: Record<string, string>; seams?: ApplierSeams; between?: () => Promise<void> | void;
      /** Changes the desired state as observed (a droplet deleted or frozen in DigitalOcean). */
      desired?: (desired: ReturnType<typeof desiredOf>) => void;
    } = {}) {
      const mode = o.mode ?? "apply";
      main = approvedSha;
      const account = structuredClone(infra.account);
      account.monitoring = { ...account.monitoring!, worker: { hostname: "monitor.example.test" } };
      const results = new RunResults();
      results.publishOneUptime(routes, owners);
      results.publishCloudflare(zones);
      const sleep = async (ms: number) => {
        slept.push(ms);
        if (control.clock) now += ms;
        // An agent whose token the serving version dropped (its removal is under way) is refused; every other one is accepted.
        for (const node of running.keys()) {
          const { status } = await beat(node), served = serving.config.services.some((x) => x.nodes.some((n) => n.node === node));
          if (ms !== PROPAGATION_POLL_MS) expect([node, status]).toEqual([node, served ? 200 : 403]);
        }
      };
      const review = base ? previewMonitoring(base, infra) : undefined;
      const ctx: RunContext = { mode, account, secrets: new Secrets({}), fetch, allowWrites: mode === "apply", now: () => new Date(now), sleep,
        ...(review ? { monitoringReview: () => review } : {}),
        ...(mode === "apply" ? { run: { approvedSha, head: infra, ...(base ? { base } : { baseUnavailable: "none" as const }) }, results }
          : { proposed: { sha: approvedSha, head: infra, ...(base ? { base } : {}) } }) };
      const deps = createProductionMonitoringDeps(ctx, o.env ?? env(), { state: async () => state, cf, uploader, remote, transportAvailable: true, ...o.seams });
      const provider = createMonitoringProvider(ctx, deps);
      const desired = desiredOf(infra);
      if (base) desired.baseWorkers = base.workers;
      o.desired?.(desired);
      const observed = await provider.observe(desired);
      const plan = provider.diff(desired, observed);
      const ready = plan.ops.filter((op) => op.action !== "report");
      await o.between?.();
      const result = mode === "apply" && ready.length ? await provider.apply(ready, observed) : undefined;
      return { plan, ready, observed, result, deps, provider };
    }
    /** Time passes between runs (the later commit's apply comes hours or days later). */
    const tick = async (ms: number) => {
      now += ms;
      // Running agents keep beating meanwhile.
      for (const node of running.keys()) expect((await beat(node)).status).toBe(200);
    };
    /** A person's monitoring-clear-switch run for one node, over these same edges (the operator's own machine). */
    const clear = async (service: string, infra = head(), vars: Record<string, string> = {}) => {
      const account = structuredClone(infra.account);
      account.monitoring = { ...account.monitoring!, worker: { hostname: "monitor.example.test" } };
      // The apply workflow gate is the operator's GitHub read (clear-switch.test): here no apply is running.
      return runServiceReset({ service, account, declaredHostnames: declaredHostnames(desiredOf(infra)), state, fetch, secrets: new Secrets({ ...env(), ...vars }), remote,
        applyState: async () => control.applyState });
    };
    return { state, events, unexpected, github, operatorCalls, run, planApply, beat, given: () => given, serving: () => serving, running, cfApps, control, code, tick, clear, slept };
  }

  describe("a Worker file claims the operator API's hostname", () => {
    /** head() plus a Worker file with that hostname. */
    const claiming = (frozen = false) => {
      const infra = head();
      infra.account.cloudflare.zones = [...infra.account.cloudflare.zones, "example.test"];
      infra.workers = [{ source: "workers/site-web.yaml", file: { name: "site-web", repo: "https://github.com/example-org/app", owners: ["admins"], proxies: [], hostnames: ["monitor.example.test"],
        access: [{ pattern: "*", rules: [{ path: "/", who: ["everyone"] }] }], frozen } }];
      return infra;
    };

    it.each<[string, InfraConfig, InfraConfig]>([
      ["in the head", claiming(), head([shop, W1])],
      ["only in the base (this change removes it)", head(), { ...head([shop, W1]), workers: claiming().workers }],
      ["only in the base, frozen", head(), { ...head([shop, W1]), workers: claiming(true).workers }],
    ])("%s: the applier holds by name, and no request carries either token", async (_name, infra, base) => {
      await runtime({ bindings: bindingsOf(workerConfigJson(empty), []), unavailable: true }, async (c) => {
        const h = await harness(c);
        const { built, intent } = await h.run(sha, infra, base);
        expect(intent.ops.length).toBeGreaterThan(0);
        expect(built.held).toBe(APPLIER_HELD.origin);
        expect(h.operatorCalls).toEqual([]);
        expect(h.events).toEqual([]);
        // The plan says so too, in check and in apply, instead of promising the change.
        for (const mode of ["check", "apply"] as const) {
          const r = await h.planApply(sha, infra, base, { mode });
          expect(r.ready).toEqual([]);
          expect(r.plan.ops.length).toBeGreaterThan(0);
          for (const op of r.plan.ops) expect(op.reason.startsWith(APPLIER_HELD.origin)).toBe(true);
        }
        expect(h.operatorCalls).toEqual([]);
      });
    });

    // docs/monitoring-rollout.md, "Apply problems and their fixes": which `before` starts the held apply again.
    it("apply started again: held with no base or the old one, done with the head as its own base; an opt-out needs its opt-in in the base", async () => {
      await runtime({ bindings: bindingsOf(workerConfigJson(empty), []), unavailable: true }, async (c) => {
        const h = await harness(c);
        const claimed = { ...head([shop, W1]), workers: claiming().workers };
        for (const [base, why] of [[undefined, "base unknown: the run was given no base checkout"], [claimed, APPLIER_HELD.origin]] as const) {
          const r = await h.planApply(sha, head(), base);
          expect(r.ready).toEqual([]);
          expect(r.plan.ops.filter((op) => op.kind === "agent-installation").map((op) => op.reason)).toEqual([expect.stringContaining(why), expect.stringContaining(why)]);
        }
        expect(h.operatorCalls).toEqual([]);
        const again = await h.planApply(sha, head(), head());
        expect(again.result!.failed).toEqual([]);
        expect(again.result!.applied.map((op) => [op.key, op.action])).toEqual([[shop, "create"], [W1, "create"]]);
        const optOut = await h.planApply(sha2, head([W1]), head([W1]));
        expect(optOut.ready).toEqual([]);
        expect(optOut.plan.ops.find((op) => op.key === W1)!.reason).toContain("no reviewed removal");
      });
    });

    it("the same run without the claim reads the Worker with the token (the control)", async () => {
      await runtime({ bindings: bindingsOf(workerConfigJson(empty), []), unavailable: true }, async (c) => {
        const h = await harness(c);
        expect((await h.run(sha, head(), head([shop, W1]))).built.held).toBeUndefined();
        expect(h.operatorCalls.length).toBeGreaterThan(0);
      });
    });

    it("monitoring-clear-switch refuses by name: no request carries a token, no node is reached, nothing is written", async () => {
      await runtime({ bindings: bindingsOf(workerConfigJson(empty), []), unavailable: true }, async (c) => {
        const h = await harness(c);
        expect(await h.clear(shop, claiming())).toEqual({ outcome: "refused", reason: CLEAR_SETUP.origin, observed: "nothing read" });
        expect(h.operatorCalls).toEqual([]);
        expect(h.events).toEqual([]);
      });
    });
  });

  it("holds every install when the pinned release manifest lists two architectures: no change, no write", async () => {
    await runtime({ bindings: bindingsOf(workerConfigJson(empty), []), unavailable: true }, async (c) => {
      const h = await harness(c);
      const infra = head(), base = head([shop, W1]);
      for (const config of [infra, base]) config.agentReleases["1.2.3"]!.sha256["linux-arm64"] = "d".repeat(64);
      // The independent intent: no trusted architecture for either node.
      const { built, intent } = await h.run(sha, infra, base, [], env(), null);
      expect(intent.ops).toEqual([]);
      expect(intent.holds).toEqual(new Map([[shop, "agent release or architecture is unverified"], [W1, "agent release or architecture is unverified"]]));
      expect(built.held).toBeUndefined();
      expect(await built.deps.approvedPlan()).toEqual(intent.approvedPlan);
      expect(h.events).toEqual([]);
      expect(h.serving().config).toEqual(empty);
    });
  });

  it("installs a new cohort end to end through applier(): upload and promote, prepare, SSH install with the derived credentials, beat, activate", async () => {
    await runtime({ bindings: bindingsOf(workerConfigJson(empty), []), unavailable: true }, async (c) => {
      const h = await harness(c);
      const names = [shop, W1];
      const infra = head(), base = head(names);
      const { built, intent, desired } = await h.run(sha, infra, base);
      expect(intent.ops.map((op) => [op.key, op.action])).toEqual(names.map((n) => [n, "create"]));
      expect(built.held).toBeUndefined();
      expect(await built.deps.approvedPlan()).toEqual(intent.approvedPlan);
      expect(h.given()).toMatchObject({ user: "ubuntu", targets: new Map(names.map((n) => [n, desired.droplets.find((d) => d.name === n)!.sshHostname])) });
      // The run's own pass prepared exactly the approved cohort, after one upload and promote carrying the new verifiers.
      expect(built.deps.worker.services.get(shop)).toMatchObject({ state: "prepared", generation: 1, cohort: names });
      expect(h.serving().verifiers.map((v) => v.node)).toEqual(names);
      const result = await createAgentApplier(built.deps).applyAgents(intent.ops, built.remote);
      expect(result.failed).toEqual([]);
      expect(result.applied.map((op) => op.key)).toEqual(names);
      expect(h.unexpected).toEqual([]);
      expect(h.events).toEqual([...names.map((n) => `commit credentials/${n}.json`), "worker upload", "worker promote", "worker prepare",
        ...names.flatMap((n) => [`ssh status ${n}`, `ssh install ${n}`]), "worker activate"]);
      expect(await c.status(shop)).toMatchObject({ generation: 1, candidate: null });
      // Monitoring state: each node's credential record and the committed journal; never a secret value.
      expect([...h.state.files.keys()].sort()).toEqual([BOOTSTRAP_FILE, ...names.map((n) => `credentials/${n}.json`),
        ...names.map((n) => installerFile(n)), `rollout/${shop}.json`].sort());
      const text = [...h.state.files.values()].join("\n");
      const { MONITORING_AGENTS_ENABLED: _switch, GITHUB_SHA: _source, ...secretValues } = env();
      for (const value of Object.values(secretValues)) expect(text).not.toContain(value);
      expect(h.github.every((g) => g.startsWith("GET "))).toBe(true);
    });
  });

  describe("new Worker code with no monitoring change", () => {
    const codeRow = (r: { plan: { ops: PlanOp[] } }) => r.plan.ops.filter((op) => op.kind === "monitoring-worker-code").map((op) => [op.key, op.action, op.reason]);
    async function installed(c: Client) {
      const h = await harness(c);
      expect((await h.planApply(sha, head(), head([shop, W1]))).result!.failed).toEqual([]);
      h.events.length = 0;
      return h;
    }
    const later = { env: { ...env(), GITHUB_SHA: "e".repeat(40) } };

    it("is deployed by the next apply, and by no other: services, agents and their settings stay as they are", async () => {
      await runtime({ bindings: bindingsOf(workerConfigJson(empty), []), unavailable: true }, async (c) => {
        const h = await installed(c);
        // Another commit of this repository with the same Worker code: nothing to do.
        const same = await h.planApply(sha2, head(), head(), later);
        expect([same.ready, h.events]).toEqual([[], []]);
        h.code.built = "two";
        const before = { config: h.serving().config, status: await c.status(shop) };
        const r = await h.planApply(sha2, head(), head(), later);
        expect(r.ready.map((op) => [op.kind, op.key, op.action, op.reason])).toEqual([["monitoring-worker-code", "monitoring-worker", "update", DUE.code]]);
        expect(r.result).toMatchObject({ failed: [], skipped: [] });
        expect(r.result!.applied.map((op) => op.kind)).toEqual(["monitoring-worker-code"]);
        expect(h.events).toEqual(["worker upload", "worker promote"]);
        expect(h.serving().source).toBe("e".repeat(40));
        expect(h.serving().config).toEqual(before.config);
        expect(await c.status(shop)).toMatchObject({ generation: before.status.generation, candidate: null });
        expect((await h.planApply(sha2, head(), head(), later)).ready).toEqual([]);
      });
    });

    it("fails its row when the new code did not go live, and is planned again by the next apply", async () => {
      await runtime({ bindings: bindingsOf(workerConfigJson(empty), []), unavailable: true }, async (c) => {
        const h = await installed(c);
        h.code.built = "two";
        h.control.failUpload = true;
        const r = await h.planApply(sha2, head(), head(), later);
        expect(r.result!.applied).toEqual([]);
        expect(r.result!.failed.map((f) => f.error)).toEqual(["the new Worker code is not live (upload): the previous version still runs. Run apply again"]);
        h.control.failUpload = false;
        expect((await h.planApply(sha2, head(), head(), later)).result!.applied.map((op) => op.kind)).toEqual(["monitoring-worker-code"]);
      });
    });

    it("is not planned by a check or drift, which build no Worker, and says so when the live one can't be read", async () => {
      await runtime({ bindings: bindingsOf(workerConfigJson(empty), []), unavailable: true }, async (c) => {
        const h = await installed(c);
        h.code.built = "two";
        for (const mode of ["check", "drift"] as const) expect(codeRow(await h.planApply(sha2, head(), head(), { ...later, mode }))).toEqual([]);
        h.code.unreadable = true;
        const r = await h.planApply(sha2, head(), head(), later);
        expect(r.ready).toEqual([]);
        expect(codeRow(r)).toEqual([["monitoring-worker", "report", CODE_UNREAD]]);
        expect(h.events).toEqual([]);
      });
    });
  });

  it("holds every change on a missing Worker bundle, naming it, before any write or Worker call", async () => {
    await runtime({ bindings: bindingsOf(workerConfigJson(empty), []), unavailable: true }, async (c) => {
      const h = await harness(c);
      const dir = await mkdtemp(join(tmpdir(), "infra-bundle-"));
      try {
        const files = structuredClone([...h.state.files]);
        // The default uploader, over a bundle path with nothing built there (the bundle step did not run).
        const { built } = await h.run(sha, head(), head([shop, W1]), undefined, env(), "linux-amd64",
          { uploader: undefined, bundlePath: join(dir, "worker.js") });
        expect(built.held).toBe(notConfigured([WORKER_BUNDLE_INPUT]));
        expect(await built.deps.approvedPlan()).toBeUndefined();
        expect(h.events).toEqual([]);
        expect(h.unexpected).toEqual([]);
        expect([...h.state.files]).toEqual(files);
        expect(h.serving().config).toEqual(empty);
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    });
  });

  it("never issues a credential for a held node through applier(): its enrollment is refused and its record never written", async () => {
    await runtime({ bindings: bindingsOf(workerConfigJson(empty), []), unavailable: true }, async (c) => {
      const h = await harness(c);
      const first = await h.run(sha, head(), head([shop, W1]));
      expect((await createAgentApplier(first.built.deps).applyAgents(first.intent.ops, first.built.remote)).failed).toEqual([]);
      const installed = new Map([...h.running].map(([node, r]) => [node, r.state.configHash]));
      // W1's credential record is lost: observe holds it as malformed state.
      await h.state.transaction(async (tx) => tx.delete(`credentials/${W1}.json`));
      const gen1 = structuredClone(h.serving());
      h.events.length = 0;
      const { built } = await h.run(sha2, head(), head());
      expect(built.held).toBeUndefined();
      const plan = await built.deps.approvedPlan();
      expect(plan?.changes.size).toBe(0);
      // The transport's enrollment derives the unheld node's credentials and refuses the held one's.
      const enrollment = h.given()!.enrollment!;
      expect(await enrollment(W1, 0, installed.get(W1)!)).toBeUndefined();
      expect(await enrollment(shop, 0, installed.get(shop)!)).toMatchObject({ credentialGeneration: 0 });
      expect(h.events).toEqual([]);
      expect(await h.state.read(`credentials/${W1}.json`)).toBeUndefined();
      expect(h.serving()).toEqual(gen1);
    });
  });

  it("removes an opted-out node through applier(): the main pass carries it, then bump, cut-off, SSH remove, grant detach, record delete", async () => {
    await runtime({ bindings: bindingsOf(workerConfigJson(empty), []), unavailable: true }, async (c) => {
      const h = await harness(c);
      const names = [shop, W1];
      const first = await h.run(sha, head(), head(names));
      expect((await createAgentApplier(first.built.deps).applyAgents(first.intent.ops, first.built.remote)).failed).toEqual([]);
      const gen1 = structuredClone(h.serving());
      h.events.length = 0;

      // The head drops W1's opt-in. Its allowlist entry carries its recorded instance ID (it has no opt-in entry).
      const { built, intent } = await h.run(sha2, head([W1]), head());
      expect(intent.ops.map((op) => [op.key, op.action])).toEqual([[W1, "delete"]]);
      expect(built.held).toBeUndefined();
      expect(await built.deps.approvedPlan()).toEqual(intent.approvedPlan);
      // The run's own pass kept W1's entry (its removal has not quiesced): nothing to deploy.
      expect(built.deps.worker.services.get(shop)?.state ?? "unchanged").toBe("unchanged");
      expect(h.serving()).toEqual(gen1);
      expect(h.events).toEqual([]);
      const result = await createAgentApplier(built.deps).applyAgents(intent.ops, built.remote);
      expect(result.failed).toEqual([]);
      expect(h.unexpected).toEqual([]);
      const W1_APP = `app-${label(W1)}`;
      expect(h.events).toEqual([`commit credentials/${W1}.json`, "worker upload", "worker promote", "worker prepare", "worker activate",
        `ssh remove ${W1}`, `commit ${installerFile(W1)}`, `access detach ${W1_APP}`, `commit ${installerFile(W1)} + rollout/${shop}.json`]);
      const after = h.serving();
      const active = (await c.status(shop)).generation!;
      expect(active).toBe(2);
      // The rollback slot (generation 1) keeps W1's verifier until a later pass releases it; the active one has none.
      expect(entryOf(after, 2, W1)).toEqual({ entry: undefined, verifier: undefined });
      expect(entryOf(after, 1, W1)).toEqual(entryOf(gen1, 1, W1));
      expect(entryOf(gen1, 1, W1).verifier).toMatch(/^[0-9a-f]{64}$/);
      expect(entryOf(after, 2, shop)).toEqual(entryOf(gen1, 1, shop));
      expect(await h.state.read(installerFile(W1))).toBeUndefined();
    });
  });

  describe("through the real plan and apply: the plan's own change ops, no intent built by hand", () => {
    const changeRows = (ops: readonly PlanOp[]) => ops.filter((op) => op.action !== "report").map((op) => [op.key, op.action]);
    const installEvents = (names: readonly string[]) => [...names.map((n) => `commit credentials/${n}.json`), "worker upload", "worker promote",
      "worker prepare", ...names.flatMap((n) => [`ssh status ${n}`, `ssh install ${n}`]), "worker activate"];

    it("installs a first cohort: check plans the same change ops apply runs, and check writes nothing", async () => {
      await runtime({ bindings: bindingsOf(workerConfigJson(empty), []), unavailable: true }, async (c) => {
        const h = await harness(c);
        const names = [shop, W1];
        const infra = head(), base = head(names);
        const files = structuredClone([...h.state.files]);
        const apps = structuredClone(h.cfApps);
        // Exactly the env check.yml's plan step gives: the state token and the switch, no monitoring secret.
        const checkEnv = { INFRA_GH_TOKEN: "synthetic-infra-gh-token-value", MONITORING_AGENTS_ENABLED: "true" };
        const check = await h.planApply(sha, infra, base, { mode: "check", env: checkEnv });
        expect(check.deps.missing ?? []).toEqual([]);
        expect(check.deps.applier).toBeUndefined();
        expect(changeRows(check.plan.ops)).toEqual(names.map((n) => [n, "create"]));
        expect(check.result).toBeUndefined();
        expect([...h.state.files]).toEqual(files);
        expect(h.cfApps).toEqual(apps);
        expect(h.events).toEqual([]);
        expect(h.given()).toBeUndefined();

        const r = await h.planApply(sha, infra, base);
        expect(r.ready).toEqual(check.ready);
        // Each change op is exactly the applier's: only its keys, its before/after (no grant, access or tombstone).
        for (const op of r.ready) {
          expect(Object.keys(op).sort()).toEqual(["action", "after", "before", "droplet", "key", "kind", "module", "provider", "reason"]);
          expect(Object.keys(op.after as object).sort()).toEqual(["configHash", "service", "step", "version"]);
        }
        const worker = r.plan.ops.find((op) => op.kind === "monitoring-worker")!;
        expect(worker).toMatchObject({ action: "report", after: { nodes: names, steps: ["prepare", "activate"] } });
        expect(worker.heldAction).toBeUndefined();
        expect(r.result!.failed).toEqual([]);
        expect(r.result!.applied.map((op) => op.key)).toEqual(names);
        expect(h.events).toEqual(installEvents(names));
        expect(await c.status(shop)).toMatchObject({ generation: 1, candidate: null });
        expect(h.unexpected).toEqual([]);

        // The next run (main now has the opt-in on both sides) plans no change, so the applier is never built.
        h.events.length = 0;
        const again = await h.planApply(sha2, infra, infra);
        expect(again.ready).toEqual([]);
        expect(again.result).toBeUndefined();
        expect(h.events).toEqual([]);
      });
    });

    it("installs while the previous Worker version still answers for a while after the promotion", async () => {
      await runtime({ bindings: bindingsOf(workerConfigJson(empty), []), unavailable: true }, async (c) => {
        const h = await harness(c), names = [shop, W1];
        h.control.lag = 6;
        const r = await h.planApply(sha, head(), head(names));
        expect(r.result!.failed).toEqual([]);
        expect(r.result!.applied.map((op) => op.key)).toEqual(names);
        expect(h.events).toEqual(installEvents(names)); // One promotion, no rollback.
        expect(h.slept.filter((ms) => ms === PROPAGATION_POLL_MS).length).toBeGreaterThanOrEqual(6);
        expect(await c.status(shop)).toMatchObject({ generation: 1, candidate: null });
        // A run that promotes nothing never waits for a rollout.
        h.slept.length = 0;
        await h.planApply(sha2, head(), head());
        expect(h.slept).toEqual([]);
        expect(h.unexpected).toEqual([]);
      });
    });

    it("recovers a first deploy that stopped between its promotion and its prepare, from another source commit", async () => {
      await runtime({ bindings: bindingsOf(workerConfigJson(empty), []), unavailable: true }, async (c) => {
        const h = await harness(c), on = head([W1]), off = head([shop, W1]);
        h.control.dieAt = "prepare";
        await h.planApply(sha, on, off);
        Object.assign(h.control, { dead: false, dieAt: "" });
        // Exactly what the stopped run left: the version serves the service's first slot, the Worker prepared nothing.
        expect(h.serving().config.services.map((x) => [x.service, x.generation])).toEqual([[shop, 1]]);
        expect(await c.status(shop)).toMatchObject({ installed: true, generation: null, highWater: 0, candidate: null });
        expect(await h.state.read(`credentials/${shop}.json`)).toBeDefined();
        expect(await h.state.read(installerFile(shop))).toMatchObject({ attached: true });
        expect([...h.state.files.keys()].filter((f) => f.startsWith("rollout/"))).toEqual([]);
        expect(h.events.filter((e) => e.startsWith("ssh "))).toEqual([]);

        h.events.length = 0;
        h.control.lag = 4;
        const r = await h.planApply(sha2, on, on, { env: { ...env(), GITHUB_SHA: "9".repeat(40) } });
        expect(changeRows(r.plan.ops)).toEqual([[shop, "create"]]);
        expect(r.result!.failed).toEqual([]);
        expect(r.result!.applied.map((op) => op.key)).toEqual([shop]);
        expect(h.events).toEqual(expect.arrayContaining(["worker prepare", `ssh install ${shop}`, "worker activate"]));
        expect(await c.status(shop)).toMatchObject({ generation: 1, highWater: 1, candidate: null });
        expect((await h.planApply("a".repeat(40), on, on, { mode: "check" })).ready).toEqual([]);
        expect(h.unexpected).toEqual([]);
      });
    });

    it("rolls back within the bound when the promoted version never answers", async () => {
      await runtime({ bindings: bindingsOf(workerConfigJson(empty), []), unavailable: true }, async (c) => {
        const h = await harness(c);
        h.control.lag = Number.POSITIVE_INFINITY;
        const r = await h.planApply(sha, head(), head([shop, W1]));
        expect(r.result!.failed.length).toBeGreaterThan(0);
        expect(h.events.filter((e) => e === "worker promote")).toHaveLength(2);
        expect(h.serving().config.services).toEqual([]);
        expect(h.events.filter((e) => e.startsWith("ssh "))).toEqual([]);
        expect(h.slept.reduce((a, b) => a + b, 0)).toBeLessThanOrEqual(2 * PROPAGATION_WAIT_MS);
      });
    });

    it("upgrades the cohort to a newly reviewed release", async () => {
      await runtime({ bindings: bindingsOf(workerConfigJson(empty), []), unavailable: true }, async (c) => {
        const h = await harness(c);
        const names = [shop, W1];
        expect((await h.planApply(sha, head(), head(names))).result!.failed).toEqual([]);
        const installed = new Map([...h.running].map(([n, r]) => [n, r.state.configHash]));
        h.events.length = 0;
        const infra = head();
        infra.agentReleases["1.2.4"] = { version: "1.2.4", sha256: { "linux-amd64": "d".repeat(64) } };
        infra.account.monitoring = { ...infra.account.monitoring!, agent: { version: "1.2.4" } };
        const r = await h.planApply(sha2, infra, head());
        expect(changeRows(r.plan.ops)).toEqual(names.map((n) => [n, "update"]));
        expect(r.ready.map((op) => (op.after as { step: string }).step)).toEqual(["upgrade", "upgrade"]);
        expect(r.result!.failed).toEqual([]);
        expect(r.result!.applied.map((op) => op.key)).toEqual(names);
        for (const n of names) {
          expect(h.running.get(n)!.state.version).toBe("1.2.4");
          expect(h.running.get(n)!.state.configHash).not.toBe(installed.get(n));
        }
        expect(h.events).toContain("worker activate");
        expect(await c.status(shop)).toMatchObject({ generation: 2, candidate: null });
        expect(h.unexpected).toEqual([]);
      });
    });

    it("removes an opted-out node: the plan's delete op, then bump, cut-off, SSH remove, grant detach, record delete", async () => {
      await runtime({ bindings: bindingsOf(workerConfigJson(empty), []), unavailable: true }, async (c) => {
        const h = await harness(c);
        expect((await h.planApply(sha, head(), head([shop, W1]))).result!.failed).toEqual([]);
        h.events.length = 0;
        const r = await h.planApply(sha2, head([W1]), head());
        expect(changeRows(r.plan.ops)).toEqual([[W1, "delete"]]);
        expect(r.result!.failed).toEqual([]);
        expect(r.result!.applied.map((op) => op.key)).toEqual([W1]);
        expect(h.events).toEqual([`commit credentials/${W1}.json`, "worker upload", "worker promote", "worker prepare", "worker activate",
          `ssh remove ${W1}`, `commit ${installerFile(W1)}`, `access detach app-${label(W1)}`, `commit ${installerFile(W1)} + rollout/${shop}.json`]);
        expect(await h.state.read(installerFile(W1))).toBeUndefined();
        expect(h.unexpected).toEqual([]);
      });
    });

    it("retires the service when every node opts out: every counter bump, then the Worker's retirement, then each removal", async () => {
      await runtime({ bindings: bindingsOf(workerConfigJson(empty), []), unavailable: true }, async (c) => {
        const h = await harness(c);
        const names = [shop, W1];
        expect((await h.planApply(sha, head(), head(names))).result!.failed).toEqual([]);
        const agents = new Map([...h.running].map(([n, r]) => [n, structuredClone(r)]));
        const high = (await c.status(shop)).highWater;
        h.events.length = 0;
        const r = await h.planApply(sha2, head(names), head());
        expect(changeRows(r.plan.ops)).toEqual(names.map((n) => [n, "delete"]));
        expect(r.plan.ops.find((op) => op.kind === "monitoring-worker")).toMatchObject({ action: "report", after: { nodes: [], removed: names, steps: ["retire"] } });
        expect(r.result!.failed).toEqual([]);
        expect(r.result!.applied.map((op) => op.key)).toEqual(names);
        // The applier's build bumps every node's counter before the retiring pass revokes the service.
        const revoke = h.events.indexOf("worker revoke");
        expect(revoke).toBeGreaterThan(-1);
        for (const n of names) expect(h.events.indexOf(`commit credentials/${n}.json`)).toBeLessThan(revoke);
        for (const n of names) {
          expect(h.events.indexOf(`ssh remove ${n}`)).toBeGreaterThan(revoke);
          expect(h.events).toContain(`access detach app-${label(n)}`);
          expect(await h.state.read(installerFile(n))).toBeUndefined();
        }
        expect(await c.status(shop)).toMatchObject({ generation: null, candidate: null, highWater: high + 1 });
        // The retired service accepts no heartbeat from a removed agent's token (the same beat it accepted while installed).
        expect(h.running.size).toBe(0);
        for (const n of names) {
          h.running.set(n, agents.get(n)!);
          expect((await h.beat(n)).status).not.toBe(200);
          h.running.delete(n);
        }
        // Its removals done, the journal still holds its committed receipt: the next plan records the retirement once, from
        // the Worker's readback alone (no Worker write), so a re-add later starts fresh.
        const journal = await h.state.read(`rollout/${shop}.json`) as { agents: Record<string, ApplyEnrollment>; committed?: unknown };
        expect(Object.values(journal.agents).every((e) => e.cleanup === "retained" && e.retained)).toBe(true);
        expect(journal.committed).toBeDefined();
        h.events.length = 0;
        const recorded = await h.planApply(sha2, head(names), head(names));
        expect(recorded.ready.map((op) => [op.kind, op.key, op.reason])).toEqual([["monitoring-worker", shop, DUE.retire]]);
        expect(recorded.result!.failed).toEqual([]);
        expect(recorded.result!.applied.map((op) => op.key)).toEqual([shop]);
        expect(h.events.filter((e) => e.startsWith("worker"))).toEqual([]);
        expect((await h.state.read(`rollout/${shop}.json`) as { committed?: unknown }).committed).toBeUndefined();
        expect((await h.planApply(sha2, head(names), head(names), { mode: "check" })).ready).toEqual([]);
        expect(h.unexpected).toEqual([]);
      });
    });

    it("every node opts out while the Worker is still closing out: the root's removal waits and stops the run, so no node is removed until the retirement lands", async () => {
      await runtime({ bindings: bindingsOf(workerConfigJson(empty), []), unavailable: true }, async (c) => {
        const h = await harness(c);
        const names = [shop, W1];
        expect((await h.planApply(sha, head(), head(names))).result!.failed).toEqual([]);
        const high = (await c.status(shop)).highWater;
        h.events.length = 0;
        h.control.clock = true;
        h.control.revokeClosingOut = Number.POSITIVE_INFINITY;
        h.state.beforeCommit = (staged) => {
          const t = staged.get(`rollout/${shop}.json`);
          if (t && JSON.parse(t).retiring && !h.events.includes("journal mark")) h.events.push("journal mark");
        };
        const r = await h.planApply(sha2, head(names), head());
        delete h.state.beforeCommit;
        // Contained to the service: its slot still serves. The root's removal (first in plan order) waits on the retirement
        // and the run stops there, so no node is cut off, prepared without or uninstalled. (A node whose removal ran before
        // the root's would wait on its own guard: see removal cleanup's unit test.)
        expect(r.result!.applied).toEqual([]);
        expect(r.result!.failed.map((f) => [f.op.key, f.error])).toEqual([[shop, "cleanup pending: the service root's removal retires the service"]]);
        // Write-ahead: the journal's mark is committed before the version with the tombstone is uploaded.
        expect(h.events.indexOf("journal mark")).toBeGreaterThan(-1);
        expect(h.events.indexOf("journal mark")).toBeLessThan(h.events.indexOf("worker upload"));
        expect(await h.state.read(`rollout/${shop}.json`)).toMatchObject({ retiring: { generation: high + 1 } });
        expect(h.events.filter((e) => e === "worker prepare" || e.startsWith("ssh remove"))).toEqual([]);
        expect(await c.status(shop)).toMatchObject({ generation: 1, highWater: high });
        // Once the writer has drained, the next apply retires the service and removes both nodes.
        h.control.revokeClosingOut = 0;
        h.events.length = 0;
        const later = await h.planApply(sha2, head(names), head());
        expect(later.result!.failed).toEqual([]);
        expect(later.result!.applied.map((op) => op.key).sort()).toEqual([...names].sort());
        expect(await c.status(shop)).toMatchObject({ generation: null, candidate: null });
        expect(h.unexpected).toEqual([]);
      });
    });

    it("with the switch not \"true\": no change op, every row held behind the guard, and a forged op connects nowhere", async () => {
      await runtime({ bindings: bindingsOf(workerConfigJson(empty), []), unavailable: true }, async (c) => {
        const h = await harness(c);
        for (const value of [undefined, "false", "TRUE", "1"]) {
          const off = env();
          if (value === undefined) delete off["MONITORING_AGENTS_ENABLED"];
          else off["MONITORING_AGENTS_ENABLED"] = value;
          const files = structuredClone([...h.state.files]);
          const r = await h.planApply(sha, head(), head([shop, W1]), { env: off });
          expect(r.deps.changes).toBeUndefined();
          expect(r.ready).toEqual([]);
          for (const op of r.plan.ops) expect(op.reason.startsWith(AGENT_GUARD_REASON)).toBe(true);
          // A change op that did not come from the plan: the applier holds it before any read, write or connection.
          const forged: PlanOp = { module: "monitoring", provider: "monitoring", kind: "agent-installation", key: shop, droplet: shop, action: "create",
            before: null, after: { service: shop, version: "1.2.3", configHash: "c".repeat(64), step: "install" }, reason: "forged" };
          expect(await r.provider.apply([forged], r.observed)).toEqual({ module: "monitoring", applied: [], failed: [],
            skipped: [{ op: forged, reason: APPLIER_HELD.switchOff }] });
          expect(h.given()).toBeUndefined();
          expect(h.events).toEqual([]);
          expect([...h.state.files]).toEqual(files);
        }
      });
    });

    it("a held node gets no change op, and holds its whole service: no change op at all, nothing written", async () => {
      await runtime({ bindings: bindingsOf(workerConfigJson(empty), []), unavailable: true }, async (c) => {
        const h = await harness(c);
        // W1's grant record is lost while its link stays: an unrecorded link, held by the installer inventory.
        await h.state.transaction(async (tx) => tx.delete(installerFile(W1)));
        h.events.length = 0;
        const files = structuredClone([...h.state.files]);
        const r = await h.planApply(sha, head(), head([shop, W1]));
        expect(r.ready).toEqual([]);
        const rows = r.plan.ops.filter((op) => op.kind === "agent-installation");
        expect(rows.map((op) => [op.key, op.action, op.heldAction])).toEqual([[shop, "report", "create"], [W1, "report", undefined]]);
        // The sibling's row names the held node and its reason (Minor 6a), even though W1 has no planned op.
        expect(rows[0]!.reason).toMatch(new RegExp(`^held: its service's cohort is held by the approved agent plan: ${W1.replace(/\./g, "\\.")} is held \\(.+\\): would install`));
        expect(r.result).toBeUndefined();
        expect(h.events).toEqual([]);
        expect([...h.state.files]).toEqual(files);
      });
    });

    it("a divergence holds only its own service: the other service installs as planned", async () => {
      await runtime({ bindings: bindingsOf(workerConfigJson(empty), []), unavailable: true }, async (c) => {
        // Two services: shop's (shop) and worker-1's own (W1).
        const h = await harness(c, { own: [W1] });
        const own = { own: [W1] };
        const r = await h.planApply(sha, head([], own), head([shop, W1], own), { between: () => {
          // After the plan, W1's installer link is removed in the dashboard: W1 is no longer installable.
          const app = h.cfApps.find((a) => a.id === `app-${label(W1)}`)!;
          app.policies = app.policies!.filter((p) => p.id !== POLICY_ID);
        } });
        expect(changeRows(r.plan.ops)).toEqual([[shop, "create"], [W1, "create"]]);
        expect(r.result!.failed).toEqual([]);
        expect(r.result!.applied.map((op) => op.key)).toEqual([shop]);
        expect(r.result!.skipped).toEqual([{ op: r.ready.find((op) => op.key === W1),
          reason: `held: the planned create (install 1.2.3) of ${W1} is not in the approved agent plan at apply time: agent is outside the ready, allowed installer scope` }]);
        expect(h.events.filter((e) => e.startsWith("ssh"))).toEqual([`ssh status ${shop}`, `ssh install ${shop}`]);
        expect(await c.status(shop)).toMatchObject({ generation: 1, candidate: null });
        expect(h.unexpected).toEqual([]);
      });
    });

    it("the applier reads installer access afresh: a link removed between the plan and the apply holds that node's service", async () => {
      // With and without the plan round's shared installer read: the applier never uses the share (it reads anew).
      for (const shared of [false, true]) {
        await runtime({ bindings: bindingsOf(workerConfigJson(empty), []), unavailable: true }, async (c) => {
          const h = await harness(c);
          const files = structuredClone([...h.state.files]);
          const installerReads = new InstallerReadShare();
          if (shared) {
            // What the Cloudflare provider's observe publishes for this round: the read before the revocation.
            const { records } = await readInstallerRecords(h.state);
            installerReads.publish({ records, apps: structuredClone(h.cfApps), policies: [installerPolicy()] });
          }
          const r = await h.planApply(sha, head(), head([shop, W1]), { seams: shared ? { installerReads } : {}, between: () => {
            // An emergency revocation in the dashboard after the plan: W1's link is gone.
            const app = h.cfApps.find((a) => a.id === `app-${label(W1)}`)!;
            app.policies = app.policies!.filter((p) => p.id !== POLICY_ID);
          } });
          expect(changeRows(r.plan.ops)).toEqual([[shop, "create"], [W1, "create"]]);
          // W1 diverged; shop shares its service, and a held node holds its whole service (the carried ruling).
          const [shopOp, w1Op] = r.ready;
          expect(r.result).toEqual({ module: "monitoring", applied: [], failed: [], skipped: [
            { op: shopOp, reason: `held: its service's cohort is held at apply time: ${W1} changed between the plan and the apply` },
            { op: w1Op, reason: `held: the planned create (install 1.2.3) of ${W1} is not in the approved agent plan at apply time: agent is outside the ready, allowed installer scope` },
          ] });
          // No SSH operation, no Worker write and nothing recorded for either node.
          expect(h.events).toEqual([]);
          expect([...h.state.files]).toEqual(files);
        });
      }
    });

    /** No grant anywhere yet: no record, no link. attach() is what this run's Cloudflare stage does before monitoring. */
    async function noGrant(h: Awaited<ReturnType<typeof harness>>, names: readonly string[]) {
      const links = new Map(h.cfApps.map((a) => [a.id!, structuredClone(a.policies!)]));
      for (const app of h.cfApps) app.policies = app.policies!.filter((p) => p.id !== POLICY_ID);
      await h.state.transaction(async (tx) => { for (const n of names) await tx.delete(installerFile(n)); });
      h.events.length = 0;
      return async () => {
        for (const app of h.cfApps) app.policies = structuredClone(links.get(app.id!)!);
        await h.state.transaction(async (tx) => {
          for (const n of names) await tx.put(installerFile(n), { v: 1, node: n, appId: `app-${label(n)}`, policyId: POLICY_ID, principalId: tokenId, attached: true, revoked: false });
        });
        h.events.length = 0;
      };
    }
    /** The round's share as the Cloudflare provider leaves it: its read (no grant) and the attaches its plan makes. */
    async function cloudflareRound(h: Awaited<ReturnType<typeof harness>>, attaches: readonly string[]) {
      const installerReads = new InstallerReadShare();
      installerReads.publish({ records: (await readInstallerRecords(h.state)).records, apps: structuredClone(h.cfApps), policies: [installerPolicy()] });
      installerReads.planAttach(attaches);
      return installerReads;
    }

    it("a first install happens in the apply that attaches the grant: the plan expects the attach, and the applier finds it", async () => {
      await runtime({ bindings: bindingsOf(workerConfigJson(empty), []), unavailable: true }, async (c) => {
        const h = await harness(c);
        const names = [shop, W1];
        const attach = await noGrant(h, names);
        // check plans it the same way: the Cloudflare plan of the PR attaches both grants.
        const check = await h.planApply(sha, head(), head(names), { mode: "check", seams: { installerReads: await cloudflareRound(h, names) } });
        expect(changeRows(check.plan.ops)).toEqual(names.map((n) => [n, "create"]));
        const r = await h.planApply(sha, head(), head(names), { seams: { installerReads: await cloudflareRound(h, names) }, between: attach });
        expect(r.ready).toEqual(check.ready);
        expect(r.result!.failed).toEqual([]);
        expect(r.result!.applied.map((op) => op.key)).toEqual(names);
        expect(h.events).toEqual(installEvents(names));
      });
    });

    /** shop as an edge-only service (web checks only, no host input: no agent), and W1 opted out. */
    function edgeOnly(threshold?: number) {
      const infra = head([W1]);
      const file = infra.droplets.find((d) => d.file.name === shop)!.file;
      file.monitoring = { profile: "web", mode: "shadow", diagnostics: { host_metrics: false, local_recording: { enabled: false, max_mb: 500 } },
        checks: { agent_silent: { enabled: false }, ...(threshold ? { http_5xx: { min_errors: threshold } } : {}) } } as typeof file.monitoring;
      expect(resolveMonitoring(infra).nodes.get(shop)).toMatchObject({ needsAgent: false });
      return infra;
    }
    const triggers = (ops: readonly PlanOp[]) => ops.filter((op) => op.action !== "report").map((op) => [op.kind, op.key, op.action, op.reason]);
    const journalOf = async (h: Awaited<ReturnType<typeof harness>>, service = shop) => h.state.read(`rollout/${service}.json`) as Promise<{
      agents: Record<string, ApplyEnrollment>; pending?: unknown; committed?: { generation: number }; retiring?: { generation: number } } | undefined>;

    it("an edge-only service's Worker change deploys with no agent op: the plan's Worker trigger op runs the Worker pass", async () => {
      await runtime({ bindings: bindingsOf(workerConfigJson(empty), []), unavailable: true }, async (c) => {
        const h = await harness(c);
        const first = edgeOnly(), base = head([shop, W1]);
        const r = await h.planApply(sha, first, base);
        expect(triggers(r.plan.ops)).toEqual([["monitoring-worker", shop, "update", DUE.worker]]);
        expect(r.result!.failed).toEqual([]);
        expect(r.result!.applied.map((op) => [op.kind, op.key])).toEqual([["monitoring-worker", shop]]);
        expect(h.events.filter((e) => !e.startsWith("commit"))).toEqual(["worker upload", "worker promote", "worker prepare", "worker activate"]);
        expect(h.events.some((e) => e.startsWith("ssh"))).toBe(false);
        expect(h.serving().config.services.map((x) => [x.service, x.nodes.map((n) => n.node)])).toEqual([[shop, [shop]]]);
        // The zero-cohort activation is committed through the journal: nothing is left pending.
        expect(await journalOf(h)).toMatchObject({ committed: { generation: 1 } });
        expect((await journalOf(h))!.pending).toBeUndefined();
        // A later Worker-only change (a threshold) deploys the same way: one update op, the next generation.
        h.events.length = 0;
        const next = await h.planApply(sha2, edgeOnly(7), first);
        expect(triggers(next.plan.ops)).toEqual([["monitoring-worker", shop, "update", DUE.worker]]);
        expect(next.result!.applied.map((op) => op.key)).toEqual([shop]);
        expect(h.events.filter((e) => !e.startsWith("commit"))).toEqual(["worker upload", "worker promote", "worker prepare", "worker activate"]);
        expect(await journalOf(h)).toMatchObject({ committed: { generation: 2 } });
        // Nothing changed and nothing pending: no op, and the applier does not run.
        h.events.length = 0;
        const none = await h.planApply(sha2, edgeOnly(7), edgeOnly(7));
        expect(triggers(none.plan.ops)).toEqual([]);
        expect(none.result).toBeUndefined();
        // Drift has no base: no change op at all, whatever changed.
        expect(triggers((await h.planApply(sha2, edgeOnly(9), undefined, { mode: "drift" })).plan.ops)).toEqual([]);
        expect(h.unexpected).toEqual([]);
      });
    });

    it("an edge-only update that failed before its activation was journaled is deployed by the next commit, found read-only in check", async () => {
      await runtime({ bindings: bindingsOf(workerConfigJson(empty), []), unavailable: true }, async (c) => {
        const h = await harness(c);
        expect((await h.planApply(sha, edgeOnly(), head([shop, W1]))).result!.failed).toEqual([]);
        const firstContent = ((await journalOf(h))!.committed as { content?: string }).content;
        expect(firstContent).toMatch(/^[0-9a-f]{64}$/);
        // The threshold change fails at the upload: nothing is prepared or journaled, the old config keeps serving.
        h.control.failUpload = true;
        const failed = await h.planApply(sha2, edgeOnly(7), edgeOnly());
        expect(failed.result!.failed.map((f) => [f.op.kind, f.op.key])).toEqual([["monitoring-worker", shop]]);
        h.control.failUpload = false;
        expect(await journalOf(h)).toMatchObject({ committed: { generation: 1, content: firstContent } });
        expect((await journalOf(h))!.pending).toBeUndefined();
        // The next commit changes nothing else (base equals head): check finds the difference read-only, with only the
        // state token and the switch (no monitoring secret), no Worker call and no write.
        const files = structuredClone([...h.state.files]);
        h.events.length = 0;
        const checkEnv = { INFRA_GH_TOKEN: "synthetic-infra-gh-token-value", MONITORING_AGENTS_ENABLED: "true" };
        const check = await h.planApply(sha2, edgeOnly(7), edgeOnly(7), { mode: "check", env: checkEnv });
        expect(check.deps.missing ?? []).toEqual([]);
        expect(triggers(check.plan.ops)).toEqual([["monitoring-worker", shop, "update", DUE.differs]]);
        expect(check.result).toBeUndefined();
        expect(h.events).toEqual([]);
        expect([...h.state.files]).toEqual(files);
        // Its apply deploys the reviewed config; then nothing is due.
        const r = await h.planApply(sha2, edgeOnly(7), edgeOnly(7));
        expect(triggers(r.plan.ops)).toEqual([["monitoring-worker", shop, "update", DUE.differs]]);
        expect(r.result!.failed).toEqual([]);
        expect(r.result!.applied.map((op) => [op.kind, op.key])).toEqual([["monitoring-worker", shop]]);
        expect(h.events.filter((e) => e.startsWith("worker"))).toEqual(["worker upload", "worker promote", "worker prepare", "worker activate"]);
        const j = (await journalOf(h))!;
        expect(j).toMatchObject({ committed: { generation: 2 } });
        expect((j.committed as { content?: string }).content).not.toBe(firstContent);
        expect(triggers((await h.planApply(sha2, edgeOnly(7), edgeOnly(7), { mode: "check" })).plan.ops)).toEqual([]);
        expect(h.unexpected).toEqual([]);
      });
    });

    it("a run cancelled with its activation pending resumes on the next run: the plan names it, and the Worker pass settles it", async () => {
      await runtime({ bindings: bindingsOf(workerConfigJson(empty), []), unavailable: true }, async (c) => {
        const h = await harness(c);
        const infra = edgeOnly(), base = head([shop, W1]);
        // The runner is cancelled after the Worker activated the edge-only slot, before the journal recorded it.
        h.state.beforeCommit = (staged) => {
          const t = staged.get(`rollout/${shop}.json`);
          if (t && JSON.parse(t).committed) throw new Error("cancelled");
        };
        const cancelled = await h.planApply(sha, infra, base);
        expect(cancelled.result!.applied).toEqual([]);
        expect(cancelled.result!.failed.map((f) => [f.op.kind, f.error])).toEqual([["monitoring-worker",
          `activation pending: still unresolved after this run (the journal did not settle it (unknown)); see the runbook's "If an agent rollout stops midway"`]]);
        expect(await journalOf(h)).toMatchObject({ pending: { generation: 1 } });
        delete h.state.beforeCommit;
        // main has moved on: a later commit's apply (the only kind apply.yml runs) names the activation it resumes and
        // settles it from the Worker's own readback: no second upload or activation.
        h.events.length = 0;
        const later = await h.planApply(sha2, infra, infra);
        expect(triggers(later.plan.ops)).toEqual([["monitoring-worker", shop, "update", DUE.pending(1)]]);
        expect(later.result!.failed).toEqual([]);
        expect(later.result!.applied.map((op) => [op.kind, op.key])).toEqual([["monitoring-worker", shop]]);
        expect(h.events.filter((e) => e.startsWith("worker"))).toEqual([]);
        const j = await journalOf(h);
        expect(j).toMatchObject({ committed: { generation: 1, approvedSha: sha } });
        expect(j!.pending).toBeUndefined();
        // Settled: the next plan has nothing to do, and nothing is held.
        const after = await h.planApply(sha2, infra, infra, { mode: "check" });
        expect(triggers(after.plan.ops)).toEqual([]);
        expect(after.plan.ops.some((op) => /activation pending/.test(op.reason))).toBe(false);
        expect(h.unexpected).toEqual([]);
      });
    });

    it("a pending edge-only row whose candidate was withdrawn is reported not deployed, and the next commit's plan deploys it again", async () => {
      await runtime({ bindings: bindingsOf(workerConfigJson(empty), []), unavailable: true }, async (c) => {
        const h = await harness(c);
        const infra = edgeOnly(), base = head([shop, W1]);
        h.control.dropActivate = true;
        await h.planApply(sha, infra, base);
        expect(await journalOf(h)).toMatchObject({ pending: { generation: 1 } });
        h.control.dropActivate = false;
        // The candidate is withdrawn before anything activates it: the Worker serves nothing new.
        const restore = await c.mf.dispatchFetch("https://monitor.example.test/v1/config", { method: "PUT",
          headers: { authorization: `Bearer ${write}`, "content-type": "application/json" },
          body: JSON.stringify({ v: 1, service: shop, generation: 1, action: "restore" }) });
        expect(restore.status).toBe(200);
        expect(await c.status(shop)).toMatchObject({ candidate: null });
        h.events.length = 0;
        const later = await h.planApply(sha2, infra, infra);
        expect(later.result!.applied).toEqual([]);
        expect(later.result!.failed.map((f) => [f.op.kind, f.op.key, f.error])).toEqual([["monitoring-worker", shop, RESTORED]]);
        expect((await journalOf(h))?.pending).toBeUndefined();
        expect(h.events.filter((e) => e.startsWith("worker"))).toEqual([]);
        // The next commit's plan (read-only check) plans the service's Worker deploy again; its apply deploys it.
        const check = await h.planApply(sha2, infra, infra, { mode: "check" });
        expect(triggers(check.plan.ops)).toEqual([["monitoring-worker", shop, "update", DUE.first]]);
        const again = await h.planApply(sha2, infra, infra);
        expect(again.result!.failed).toEqual([]);
        expect(again.result!.applied.map((op) => [op.kind, op.key])).toEqual([["monitoring-worker", shop]]);
        expect(await c.status(shop)).toMatchObject({ generation: expect.any(Number), candidate: null });
        expect(h.unexpected).toEqual([]);
      });
    });

    describe("retiring an edge-only service head no longer publishes", () => {
      const gone = () => head([shop, W1]);
      const workerEvents = (h: Awaited<ReturnType<typeof harness>>) => h.events.filter((e) => e.startsWith("worker"));
      const retirement = ["worker upload", "worker promote", "worker revoke", "worker upload", "worker promote"];
      /** shop deployed as an edge-only service; returns its high-water mark. */
      const deployed = async (h: Awaited<ReturnType<typeof harness>>, c: Client) => {
        expect((await h.planApply(sha, edgeOnly(), gone())).result!.failed).toEqual([]);
        expect(await journalOf(h)).toMatchObject({ committed: { generation: 1 } });
        h.events.length = 0;
        return (await c.status(shop)).highWater;
      };
      const checkEnv = { INFRA_GH_TOKEN: "synthetic-infra-gh-token-value", MONITORING_AGENTS_ENABLED: "true" };

      it("plans one Worker row naming its cause, read-only in check; apply revokes it under a new tombstone, reads it back and records it", async () => {
        await runtime({ bindings: bindingsOf(workerConfigJson(empty), []), unavailable: true }, async (c) => {
          const h = await harness(c);
          const high = await deployed(h, c);
          // check: the same row, from the journal and the checkout only (no monitoring secret, no Worker call, no write).
          const files = structuredClone([...h.state.files]);
          const check = await h.planApply(sha2, gone(), edgeOnly(), { mode: "check", env: checkEnv });
          expect(triggers(check.plan.ops)).toEqual([["monitoring-worker", shop, "update", DUE.retire]]);
          expect(h.events).toEqual([]);
          expect([...h.state.files]).toEqual(files);
          // Drift has no reviewed base: its agent plan is held as a whole, so it has no trigger row (as for every other).
          expect(triggers((await h.planApply(sha2, gone(), undefined, { mode: "drift", env: checkEnv })).plan.ops)).toEqual([]);
          expect(h.events).toEqual([]);
          expect([...h.state.files]).toEqual(files);
          const r = await h.planApply(sha2, gone(), edgeOnly());
          expect(r.ready).toEqual(check.ready);
          expect(r.result!.failed).toEqual([]);
          expect(r.result!.applied.map((op) => [op.kind, op.key, op.reason])).toEqual([["monitoring-worker", shop, DUE.retire]]);
          // The deployer's own retirement: the tombstone published, the Worker's revoke, the slots released.
          expect(workerEvents(h)).toEqual(retirement);
          expect(h.events.some((e) => e.startsWith("ssh"))).toBe(false);
          expect(h.serving().config).toEqual({ v: 1, services: [], tombstones: [{ service: shop, generation: high + 1 }] });
          expect(await c.status(shop)).toMatchObject({ generation: null, candidate: null, highWater: high + 1 });
          const j = (await journalOf(h))!;
          expect(j.committed).toBeUndefined();
          expect(j.pending).toBeUndefined();
          // Nothing is due any more: no row, and the applier does not run.
          h.events.length = 0;
          expect(triggers((await h.planApply(sha2, gone(), gone(), { mode: "check" })).plan.ops)).toEqual([]);
          expect((await h.planApply(sha2, gone(), gone())).result).toBeUndefined();
          expect(h.events).toEqual([]);
          // Re-added later: its first generation deploys above the tombstone.
          const sha3 = "f".repeat(40);
          const again = await h.planApply(sha3, edgeOnly(), gone());
          expect(triggers(again.plan.ops)).toEqual([["monitoring-worker", shop, "update", DUE.worker]]);
          expect(again.result!.failed).toEqual([]);
          expect(await c.status(shop)).toMatchObject({ generation: high + 2, candidate: null });
          expect(await journalOf(h)).toMatchObject({ committed: { generation: high + 2 } });
          expect(h.unexpected).toEqual([]);
        });
      });

      it("waits while a Worker file of the base claims the operator API's hostname, sending no token; the next apply retires it", async () => {
        await runtime({ bindings: bindingsOf(workerConfigJson(empty), []), unavailable: true }, async (c) => {
          const h = await harness(c);
          const high = await deployed(h, c);
          h.operatorCalls.length = 0;
          const base = edgeOnly();
          base.workers = [{ source: "workers/site-web.yaml", file: { name: "site-web", repo: "https://github.com/example-org/app", owners: ["admins"], proxies: [], hostnames: ["monitor.example.test"], access: [], frozen: false } }];
          const files = structuredClone([...h.state.files]);
          expect((await h.planApply(sha2, gone(), base)).ready).toEqual([]);
          // An op planned some other way meets the applier's own check.
          const op: PlanOp = { provider: "monitoring", module: "monitoring", kind: "monitoring-worker", key: shop, action: "update", before: null, after: null, reason: DUE.retire };
          expect((await h.run(sha2, gone(), base, [op])).built.held).toBe(APPLIER_HELD.origin);
          expect(h.operatorCalls).toEqual([]);
          expect(h.events).toEqual([]);
          expect([...h.state.files]).toEqual(files);
          const next = await h.planApply(sha2, gone(), gone());
          expect(next.result!.applied.map((x) => [x.key, x.reason])).toEqual([[shop, DUE.retire]]);
          expect(h.operatorCalls.length).toBeGreaterThan(0);
          expect(await c.status(shop)).toMatchObject({ generation: null, highWater: high + 1 });
        });
      });

      it("a retirement an earlier apply already made is reported no longer due, with no Worker write", async () => {
        await runtime({ bindings: bindingsOf(workerConfigJson(empty), []), unavailable: true }, async (c) => {
          const h = await harness(c);
          await deployed(h, c);
          // Between this run's plan and its apply, another apply retires the service.
          let other: Awaited<ReturnType<typeof h.planApply>> | undefined;
          const r = await h.planApply(sha2, gone(), edgeOnly(), { between: async () => {
            other = await h.planApply(sha2, gone(), edgeOnly());
            h.events.length = 0;
          } });
          expect(other!.result!.applied.map((op) => op.key)).toEqual([shop]);
          expect(r.result!.applied).toEqual([]);
          expect(r.result!.failed).toEqual([]);
          expect(r.result!.skipped.map((x) => [x.op.kind, x.op.key, x.reason])).toEqual([["monitoring-worker", shop, NOT_DUE]]);
          expect(workerEvents(h)).toEqual([]);
          expect(h.unexpected).toEqual([]);
        });
      });

      it("cancelled after the Worker released it, before its journal record: the next apply settles it from the Worker's readback", async () => {
        await runtime({ bindings: bindingsOf(workerConfigJson(empty), []), unavailable: true }, async (c) => {
          const h = await harness(c);
          const high = await deployed(h, c);
          h.state.beforeCommit = (staged) => {
            const t = staged.get(`rollout/${shop}.json`);
            if (t && !JSON.parse(t).committed) throw new Error("cancelled");
          };
          const cancelled = await h.planApply(sha2, gone(), edgeOnly());
          expect(cancelled.result!.applied).toEqual([]);
          expect(cancelled.result!.failed.map((f) => [f.op.key, f.error])).toEqual([[shop, RETIRE_FAILED("the journal did not record it (unknown)")]]);
          expect(workerEvents(h)).toEqual(retirement);
          delete h.state.beforeCommit;
          expect(await journalOf(h)).toMatchObject({ committed: { generation: 1 } });
          // The next commit plans it again (read-only); its apply records it from the Worker's readback, with no Worker write.
          h.events.length = 0;
          const sha3 = "f".repeat(40);
          expect(triggers((await h.planApply(sha3, gone(), gone(), { mode: "check" })).plan.ops)).toEqual([["monitoring-worker", shop, "update", DUE.retire]]);
          const later = await h.planApply(sha3, gone(), gone());
          expect(later.result!.failed).toEqual([]);
          expect(later.result!.applied.map((op) => op.key)).toEqual([shop]);
          expect(workerEvents(h)).toEqual([]);
          expect((await journalOf(h))!.committed).toBeUndefined();
          expect(await c.status(shop)).toMatchObject({ generation: null, highWater: high + 1 });
          expect(triggers((await h.planApply(sha3, gone(), gone(), { mode: "check" })).plan.ops)).toEqual([]);
          expect(h.unexpected).toEqual([]);
        });
      });

      it("a live writer closing out its incident: apply resends the revoke until it lands, then retires and records it", async () => {
        await runtime({ bindings: bindingsOf(workerConfigJson(empty), []), unavailable: true }, async (c) => {
          const h = await harness(c);
          const high = await deployed(h, c);
          h.control.clock = true;
          h.control.revokeClosingOut = 2;
          const r = await h.planApply(sha2, gone(), edgeOnly());
          expect(r.result!.failed).toEqual([]);
          expect(r.result!.applied.map((op) => [op.key, op.reason])).toEqual([[shop, DUE.retire]]);
          expect(workerEvents(h)).toEqual(["worker upload", "worker promote", "worker revoke (closing out)", "worker revoke (closing out)",
            "worker revoke", "worker upload", "worker promote"]);
          expect(await c.status(shop)).toMatchObject({ generation: null, highWater: high + 1 });
          expect((await journalOf(h))!.committed).toBeUndefined();
          expect(h.unexpected).toEqual([]);
        });
      });

      it("still closing out after the bounded wait: only its row fails, it keeps serving, and the next apply retires it", async () => {
        await runtime({ bindings: bindingsOf(workerConfigJson(empty), []), unavailable: true }, async (c) => {
          const h = await harness(c);
          const high = await deployed(h, c);
          h.control.clock = true;
          h.control.revokeClosingOut = Number.POSITIVE_INFINITY;
          h.events.length = 0;
          h.state.beforeCommit = (staged) => {
            const t = staged.get(`rollout/${shop}.json`);
            if (t && JSON.parse(t).retiring && !h.events.includes("journal mark")) h.events.push("journal mark");
          };
          const r = await h.planApply(sha2, gone(), edgeOnly());
          delete h.state.beforeCommit;
          expect(r.result!.applied).toEqual([]);
          expect(r.result!.failed.map((f) => [f.op.key, f.error])).toEqual([[shop, RETIRE_FAILED(RETIRE_CLOSING_OUT)]]);
          // Write-ahead: the journal's mark is committed before the tombstone's version is uploaded.
          expect(h.events.indexOf("journal mark")).toBeGreaterThan(-1);
          expect(h.events.indexOf("journal mark")).toBeLessThan(h.events.indexOf("worker upload"));
          expect(await journalOf(h)).toMatchObject({ retiring: { generation: high + 1 } });
          // The tombstone is published; the slot and its bindings stay while the writer drains; nothing is recorded.
          expect(h.serving().config.tombstones).toEqual([{ service: shop, generation: high + 1 }]);
          expect(h.serving().config.services.map((x) => x.service)).toEqual([shop]);
          expect(await c.status(shop)).toMatchObject({ generation: 1, highWater: high });
          expect(await journalOf(h)).toMatchObject({ committed: { generation: 1 } });
          h.control.revokeClosingOut = 0;
          h.events.length = 0;
          const later = await h.planApply("f".repeat(40), gone(), gone());
          expect(later.result!.failed).toEqual([]);
          expect(later.result!.applied.map((op) => op.key)).toEqual([shop]);
          expect(await c.status(shop)).toMatchObject({ generation: null, highWater: high + 2 });
          expect((await journalOf(h))!.committed).toBeUndefined();
          expect(h.unexpected).toEqual([]);
        });
      });

      it("still closing out, then reverted: the next apply stops publishing its tombstone and the service serves on", async () => {
        await runtime({ bindings: bindingsOf(workerConfigJson(empty), []), unavailable: true }, async (c) => {
          const h = await harness(c);
          const high = await deployed(h, c);
          h.control.clock = true;
          h.control.revokeClosingOut = Number.POSITIVE_INFINITY;
          expect((await h.planApply(sha2, gone(), edgeOnly())).result!.failed.map((f) => f.op.key)).toEqual([shop]);
          expect(h.serving().config.tombstones).toEqual([{ service: shop, generation: high + 1 }]);
          h.events.length = 0;
          const sha3 = "f".repeat(40);
          const reverted = await h.planApply(sha3, edgeOnly(), gone());
          expect(reverted.result!.failed).toEqual([]);
          expect(workerEvents(h)).toEqual(["worker upload", "worker promote"]);
          expect(h.serving().config.tombstones).toEqual([]);
          expect(await c.status(shop)).toMatchObject({ generation: 1, highWater: high });
          expect(await journalOf(h)).toMatchObject({ committed: { generation: 1 } });
          // Nothing more is due for it.
          expect(triggers((await h.planApply(sha3, edgeOnly(), edgeOnly(), { mode: "check" })).plan.ops)).toEqual([]);
          expect(h.unexpected).toEqual([]);
        });
      });

      it("still closing out, reverted, its revert's apply cancelled: an unrelated commit's plan withdraws it from the journal's mark", async () => {
        await runtime({ bindings: bindingsOf(workerConfigJson(empty), []), unavailable: true }, async (c) => {
          const h = await harness(c);
          const high = await deployed(h, c);
          h.control.clock = true;
          h.control.revokeClosingOut = Number.POSITIVE_INFINITY;
          expect((await h.planApply(sha2, gone(), edgeOnly())).result!.failed.map((f) => f.op.key)).toEqual([shop]);
          expect(await journalOf(h)).toMatchObject({ retiring: { generation: high + 1 } });
          h.control.revokeClosingOut = 0;
          // The revert (commit 3) is merged, but its apply is cancelled before the monitoring step: nothing runs for it.
          // Commit 4 changes nothing in monitoring; its base is the revert, so shop looks unchanged.
          const sha4 = "4".repeat(40);
          h.events.length = 0;
          // check: the same row, from the journal and the checkout only (no monitoring secret, no Worker call, no write).
          const files = structuredClone([...h.state.files]);
          const check = await h.planApply(sha4, edgeOnly(), edgeOnly(), { mode: "check", env: checkEnv });
          expect(triggers(check.plan.ops)).toEqual([["monitoring-worker", shop, "update", DUE.withdraw]]);
          expect(h.events).toEqual([]);
          expect([...h.state.files]).toEqual(files);
          // Drift has no reviewed base: its agent plan is held as a whole, so it has no trigger row (as for every other).
          expect(triggers((await h.planApply(sha4, edgeOnly(), undefined, { mode: "drift", env: checkEnv })).plan.ops)).toEqual([]);
          expect(h.events).toEqual([]);
          expect([...h.state.files]).toEqual(files);
          const r = await h.planApply(sha4, edgeOnly(), edgeOnly());
          expect(r.ready).toEqual(check.ready);
          expect(r.result!.failed).toEqual([]);
          expect(r.result!.applied.map((op) => [op.key, op.reason])).toEqual([[shop, DUE.withdraw]]);
          // The tombstone is no longer published (the Worker withdraws its close-out on that), the slot serves on, the mark is gone.
          expect(h.serving().config.tombstones).toEqual([]);
          expect(await c.status(shop)).toMatchObject({ generation: 1, highWater: high });
          expect((await journalOf(h))!.retiring).toBeUndefined();
          expect(await journalOf(h)).toMatchObject({ committed: { generation: 1 } });
          expect(triggers((await h.planApply(sha4, edgeOnly(), edgeOnly(), { mode: "check" })).plan.ops)).toEqual([]);
          expect(h.unexpected).toEqual([]);
        });
      });

      it("a stalled retirement wanted again with a changed config: one row names both, and is applied only once both landed", async () => {
        await runtime({ bindings: bindingsOf(workerConfigJson(empty), []), unavailable: true }, async (c) => {
          const h = await harness(c);
          const high = await deployed(h, c);
          h.control.clock = true;
          h.control.revokeClosingOut = Number.POSITIVE_INFINITY;
          expect((await h.planApply(sha2, gone(), edgeOnly())).result!.failed.map((f) => f.op.key)).toEqual([shop]);
          h.control.revokeClosingOut = 0;
          const sha4 = "4".repeat(40);
          // Its activation is lost: the withdrawal is not reported done while that activation is pending.
          h.control.dropActivate = true;
          const lost = await h.planApply(sha4, edgeOnly(7), edgeOnly());
          h.control.dropActivate = false;
          expect(triggers(lost.plan.ops)).toEqual([["monitoring-worker", shop, "update", DUE.withdrawWith(DUE.worker)]]);
          expect(lost.result!.applied).toEqual([]);
          expect(lost.result!.failed.map((f) => [f.op.key, f.error])).toEqual([[shop, WITHDRAW_FAILED("activation pending: still " +
            "unresolved after this run; see the runbook's \"If an agent rollout stops midway\"")]]);
          expect(await journalOf(h)).toMatchObject({ pending: { generation: high + 2 }, retiring: { generation: high + 1 } });
          // The next apply resumes the activation, and the withdrawal with it.
          const r = await h.planApply(sha4, edgeOnly(7), edgeOnly());
          expect(r.result!.failed).toEqual([]);
          expect(r.result!.applied.map((op) => op.key)).toEqual([shop]);
          expect(await c.status(shop)).toMatchObject({ generation: high + 2, candidate: null });
          expect(h.serving().config.services.map((x) => x.generation)).toContain(high + 2);
          expect(h.serving().config.tombstones.filter((t) => t.generation > high + 2)).toEqual([]);
          const j = (await journalOf(h))!;
          expect(j.retiring).toBeUndefined();
          expect(j.pending).toBeUndefined();
          expect(j.committed).toMatchObject({ generation: high + 2 });
          expect(h.unexpected).toEqual([]);
        });
      });

      it("a stalled retirement wanted again while its root is frozen: a held row names the withdrawal and the hold", async () => {
        await runtime({ bindings: bindingsOf(workerConfigJson(empty), []), unavailable: true }, async (c) => {
          const h = await harness(c);
          const high = await deployed(h, c);
          h.control.clock = true;
          h.control.revokeClosingOut = Number.POSITIVE_INFINITY;
          expect((await h.planApply(sha2, gone(), edgeOnly())).result!.failed.map((f) => f.op.key)).toEqual([shop]);
          h.control.revokeClosingOut = 0;
          const frozenHead = edgeOnly();
          (frozenHead.droplets.find((d) => d.file.name === shop)!.file as { frozen?: boolean }).frozen = true;
          h.events.length = 0;
          const r = await h.planApply("4".repeat(40), frozenHead, edgeOnly());
          expect(triggers(r.plan.ops)).toEqual([]);
          expect(r.plan.ops.filter((op) => op.kind === "monitoring-worker").map((op) => [op.key, op.action, op.reason]))
            .toEqual([[shop, "report", DUE.withdrawHeld(`${shop} is held (monitoring cohort member is frozen or not provisioned)`)]]);
          expect(r.result).toBeUndefined();
          expect(workerEvents(h)).toEqual([]);
          expect(h.serving().config.tombstones).toEqual([{ service: shop, generation: high + 1 }]);
          expect(await journalOf(h)).toMatchObject({ retiring: { generation: high + 1 } });
          expect(h.unexpected).toEqual([]);
        });
      });

      it("retired but cancelled before its record, then wanted again: the withdrawal records the retirement and deploys it afresh", async () => {
        await runtime({ bindings: bindingsOf(workerConfigJson(empty), []), unavailable: true }, async (c) => {
          const h = await harness(c);
          const high = await deployed(h, c);
          h.state.beforeCommit = (staged) => {
            const t = staged.get(`rollout/${shop}.json`);
            if (t && !JSON.parse(t).committed) throw new Error("cancelled");
          };
          expect((await h.planApply(sha2, gone(), edgeOnly())).result!.failed.map((f) => f.op.key)).toEqual([shop]);
          delete h.state.beforeCommit;
          expect(await journalOf(h)).toMatchObject({ committed: { generation: 1 }, retiring: { generation: high + 1 } });
          expect(await c.status(shop)).toMatchObject({ generation: null, highWater: high + 1 });
          // The revert's apply never ran; an unrelated commit's plan finds the mark.
          const sha4 = "4".repeat(40);
          const r = await h.planApply(sha4, edgeOnly(), edgeOnly());
          expect(triggers(r.plan.ops)).toEqual([["monitoring-worker", shop, "update", DUE.withdraw]]);
          expect(r.result!.failed).toEqual([]);
          expect(r.result!.applied.map((op) => op.key)).toEqual([shop]);
          expect(await c.status(shop)).toMatchObject({ generation: high + 2, candidate: null });
          const j = (await journalOf(h))!;
          expect(j.retiring).toBeUndefined();
          expect(j.committed).toMatchObject({ generation: high + 2 });
          expect(triggers((await h.planApply(sha4, edgeOnly(), edgeOnly(), { mode: "check" })).plan.ops)).toEqual([]);
          expect(h.unexpected).toEqual([]);
        });
      });

      it("cancelled with its revoke lost: the row fails; the next apply resumes under a tombstone above the earlier one", async () => {
        await runtime({ bindings: bindingsOf(workerConfigJson(empty), []), unavailable: true }, async (c) => {
          const h = await harness(c);
          const high = await deployed(h, c);
          h.control.failRevoke = true;
          const cancelled = await h.planApply(sha2, gone(), edgeOnly());
          expect(cancelled.result!.failed.map((f) => [f.op.key, f.error])).toEqual([[shop, RETIRE_FAILED("the Worker pass failed (revoke-failed)")]]);
          // The tombstone is published, the slot still serves, nothing is recorded.
          expect(h.serving().config.tombstones).toEqual([{ service: shop, generation: high + 1 }]);
          expect(h.serving().config.services.map((x) => x.service)).toEqual([shop]);
          expect(await c.status(shop)).toMatchObject({ generation: 1, highWater: high });
          expect(await journalOf(h)).toMatchObject({ committed: { generation: 1 } });
          h.control.failRevoke = false;
          h.events.length = 0;
          const later = await h.planApply("f".repeat(40), gone(), gone());
          expect(later.result!.failed).toEqual([]);
          expect(later.result!.applied.map((op) => op.key)).toEqual([shop]);
          expect(workerEvents(h)).toEqual(retirement);
          expect(h.serving().config).toEqual({ v: 1, services: [], tombstones: [{ service: shop, generation: high + 2 }] });
          expect(await c.status(shop)).toMatchObject({ generation: null, candidate: null, highWater: high + 2 });
          expect((await journalOf(h))!.committed).toBeUndefined();
          expect(h.unexpected).toEqual([]);
        });
      });

      it("leaves it as it is while its Worker status cannot be read: the row fails saying so, with no Worker write", async () => {
        await runtime({ bindings: bindingsOf(workerConfigJson(empty), []), unavailable: true }, async (c) => {
          const h = await harness(c);
          await deployed(h, c);
          const before = structuredClone(h.serving());
          h.control.unreadable = shop;
          const r = await h.planApply(sha2, gone(), edgeOnly());
          expect(r.result!.applied).toEqual([]);
          expect(r.result!.failed.map((f) => [f.op.key, f.error])).toEqual([[shop, RETIRE_FAILED("the Worker status could not be read")]]);
          expect(workerEvents(h)).toEqual([]);
          expect(h.serving()).toEqual(before);
          expect(await journalOf(h)).toMatchObject({ committed: { generation: 1 } });
          expect(h.unexpected).toEqual([]);
        });
      });

      it("retires it when its root droplet is deleted; while the droplet is frozen the plan holds it, with a held row naming the hold", async () => {
        await runtime({ bindings: bindingsOf(workerConfigJson(empty), []), unavailable: true }, async (c) => {
          const h = await harness(c);
          await deployed(h, c);
          const root = (d: ReturnType<typeof desiredOf>) => d.droplets.find((x) => x.name === shop)! as { status: string; observed?: unknown };
          // Frozen in its reviewed file (monitoring removed in the same commit).
          const frozenHead = gone();
          (frozenHead.droplets.find((d) => d.file.name === shop)!.file as { frozen?: boolean }).frozen = true;
          const frozen = await h.planApply(sha2, frozenHead, edgeOnly());
          // The approved plan holds a frozen node: no change row, but a report row naming the hold; the applier does not
          // run and nothing changes.
          expect(triggers(frozen.plan.ops)).toEqual([]);
          expect(frozen.plan.ops.filter((op) => op.kind === "monitoring-worker").map((op) => [op.key, op.action, op.heldAction, op.reason]))
            .toEqual([[shop, "report", "update", DUE.retireHeld(`${shop} is held (monitoring cohort member is frozen or not provisioned)`)]]);
          expect(frozen.result).toBeUndefined();
          expect(workerEvents(h)).toEqual([]);
          expect(await journalOf(h)).toMatchObject({ committed: { generation: 1 } });
          const deleted = await h.planApply(sha2, gone(), edgeOnly(), { desired: (d) => {
            const r = root(d);
            r.status = "missing";
            delete r.observed;
          } });
          expect(deleted.result!.failed).toEqual([]);
          expect(deleted.result!.applied.map((op) => op.key)).toEqual([shop]);
          expect(workerEvents(h)).toEqual(retirement);
          expect((await journalOf(h))!.committed).toBeUndefined();
          expect(h.unexpected).toEqual([]);
        });
      });

      it("two edge-only services retiring in one run: one's failure leaves the other retired and its row applied", async () => {
        await runtime({ bindings: bindingsOf(workerConfigJson(empty), []), unavailable: true }, async (c) => {
          const h = await harness(c, { own: [W1] });
          const own = { own: [W1] };
          // shop and W1 each the root of an edge-only service of its own.
          const both = head([], own);
          for (const { file } of both.droplets) {
            file.monitoring = { profile: "web", mode: "shadow", diagnostics: { host_metrics: false, local_recording: { enabled: false, max_mb: 500 } },
              checks: { agent_silent: { enabled: false } } } as typeof file.monitoring;
          }
          for (const n of [shop, W1]) expect(resolveMonitoring(both).nodes.get(n)).toMatchObject({ service: n, needsAgent: false });
          expect((await h.planApply(sha, both, head([shop, W1], own))).result!.failed).toEqual([]);
          for (const n of [shop, W1]) expect(await c.status(n)).toMatchObject({ generation: 1, candidate: null });
          h.control.failRevoke = shop;
          const r = await h.planApply(sha2, head([shop, W1], own), both);
          expect(triggers(r.plan.ops)).toEqual([["monitoring-worker", shop, "update", DUE.retire], ["monitoring-worker", W1, "update", DUE.retire]]);
          expect(r.result!.applied.map((op) => [op.kind, op.key])).toEqual([["monitoring-worker", W1]]);
          expect(r.result!.failed.map((f) => [f.op.key, f.error])).toEqual([[shop, RETIRE_FAILED("the Worker pass failed (revoke-failed)")]]);
          expect(await c.status(W1)).toMatchObject({ generation: null, candidate: null });
          expect(await c.status(shop)).toMatchObject({ generation: 1 });
          h.control.failRevoke = false;
          const later = await h.planApply("f".repeat(40), head([shop, W1], own), head([shop, W1], own));
          expect(later.result!.failed).toEqual([]);
          expect(later.result!.applied.map((op) => op.key)).toEqual([shop]);
          expect(await c.status(shop)).toMatchObject({ generation: null, candidate: null });
          expect(h.unexpected).toEqual([]);
        });
      });

      it("a failed retirement fails only its own row: another service's agent install in the same run goes ahead", async () => {
        await runtime({ bindings: bindingsOf(workerConfigJson(empty), []), unavailable: true }, async (c) => {
          // Two services: shop (edge-only, retiring) and worker-1's own (W1, installing).
          const h = await harness(c, { own: [W1] });
          const own = { own: [W1] };
          await deployed(h, c);
          h.control.failRevoke = true;
          const r = await h.planApply(sha2, head([shop], own), edgeOnly());
          expect(triggers(r.plan.ops)).toEqual([["agent-installation", W1, "create", "approved agent change"],
            ["monitoring-worker", shop, "update", DUE.retire]]);
          expect(r.result!.applied.map((op) => [op.kind, op.key])).toEqual([["agent-installation", W1]]);
          expect(r.result!.failed.map((f) => [f.op.kind, f.op.key, f.error])).toEqual([["monitoring-worker", shop,
            RETIRE_FAILED("the Worker pass failed (revoke-failed)")]]);
          expect(await c.status(W1)).toMatchObject({ generation: 1, candidate: null });
          expect(await c.status(shop)).toMatchObject({ generation: 1 });
          // The next apply retires it; W1 is untouched.
          h.control.failRevoke = false;
          const later = await h.planApply("f".repeat(40), head([shop], own), head([shop], own));
          expect(later.result!.failed).toEqual([]);
          expect(later.result!.applied.map((op) => [op.kind, op.key])).toEqual([["monitoring-worker", shop]]);
          expect(await c.status(shop)).toMatchObject({ generation: null, candidate: null });
          expect(await c.status(W1)).toMatchObject({ generation: 1, candidate: null });
          expect(h.unexpected).toEqual([]);
        });
      });
    });

    describe("a Cloudflare Worker's service", () => {
      const mail = "mail-engine", MAIL = workerService(mail), other = "report-jobs", OTHER = workerService(other);
      const major = { enabled: true, severity: "major" } as const;
      /** `infra` with one Worker file per name, each live on the jobs profile. */
      const withWorkers = (infra: InfraConfig, workers: Record<string, Partial<InfraConfig["workers"][number]["file"]>> = { [mail]: {} }) => {
        infra.monitoringProfiles["jobs"] = { name: "jobs", checks: { scheduled_job: major, schedule_removed: major,
          worker_crash: { ...major, window_minutes: 15, min_ratio: 0.05, min_errors: 3 } }, diagnostics: {}, incident: { recovery_minutes: 30 } };
        infra.workers = Object.entries(workers).map(([name, over]) => ({ source: `workers/${name}.yaml`,
          file: { name, repo: "https://github.com/example-org/app", owners: ["admins"], proxies: [], hostnames: [], access: [], frozen: false, monitoring: "jobs", ...over } }));
        return infra;
      };
      const none = () => head([shop, W1]);
      const jobs = (workers?: Parameters<typeof withWorkers>[1]) => withWorkers(none(), workers);
      const changed = { monitoring: { profile: "jobs", checks: { scheduled_job: { failures: 3 } } } };
      const ids = (n: number) => ({ severityId: `severity-${n}`, alertSeverityId: `alert-${n}`, policyId: `policy-${n}` });
      const team = { owners: ["shop-team"] };
      const setOf = (infra: InfraConfig) => resolveMonitoring(infra).workers.get(MAIL)!.ownerSetId;
      const routes = new Map([[setOf(jobs()), { critical: ids(1), major: ids(2), minor: ids(3) }],
        [setOf(jobs({ [mail]: team })), { critical: ids(4), major: ids(5), minor: ids(6) }]]);
      /** Empty until a test fills it: a slot deployed by the code from before owners were published. */
      const owners = new Map<string, readonly string[]>();
      const accountId = jobs().account.cloudflare.account_id;
      const deployed = ["worker upload", "worker promote", "worker prepare", "worker activate"];
      const workerEvents = (h: Awaited<ReturnType<typeof harness>>) => h.events.filter((e) => e.startsWith("worker"));
      const rows = (ops: readonly PlanOp[]) => ops.filter((op) => op.kind === "monitoring-worker").map((op) => [op.key, op.action, op.reason]);
      // A live service activates only where the Worker can page, so this Worker has its (fake) provider.
      const live = (run: (h: Awaited<ReturnType<typeof harness>>, c: Client) => Promise<void>, own: readonly string[] = []) =>
        runtime({ bindings: bindingsOf(workerConfigJson(empty), []), unavailable: false }, async (c) => {
          const h = await harness(c, { own: [...own, MAIL, OTHER], routes, owners });
          await run(h, c);
          expect(h.unexpected).toEqual([]);
        });
      const add = async (h: Awaited<ReturnType<typeof harness>>, infra = jobs()) => {
        expect((await h.planApply(sha, infra, none())).result!.failed).toEqual([]);
        h.events.length = 0;
      };

      it("a Worker file with monitoring: planned, prepared, activated and journaled in one apply", () => live(async (h, c) => {
        const check = await h.planApply(sha, jobs(), none(), { mode: "check" });
        expect(triggers(check.plan.ops)).toEqual([["monitoring-worker", MAIL, "update", DUE.worker]]);
        expect(h.events).toEqual([]);
        const r = await h.planApply(sha, jobs(), none());
        expect(r.ready).toEqual(check.ready);
        expect(r.ready[0]!.worker).toBe(mail);
        expect(r.result!.failed).toEqual([]);
        expect(r.result!.applied.map((op) => op.key)).toEqual([MAIL]);
        expect(h.events.filter((e) => !e.startsWith("commit"))).toEqual(deployed);
        expect(h.serving().config).toMatchObject({ account: accountId, services: [{ service: MAIL, mode: "live", hosts: [], nodes: [{ node: MAIL }] }] });
        expect(await c.status(MAIL)).toMatchObject({ generation: 1, candidate: null, installed: true });
        const j = (await journalOf(h, MAIL))!;
        expect(j).toMatchObject({ agents: {}, committed: { generation: 1 } });
        expect(j.pending).toBeUndefined();
      }));

      it("the same checkout again: nothing due", () => live(async (h) => {
        await add(h);
        for (const mode of ["check", "apply"] as const) {
          const again = await h.planApply(sha2, jobs(), jobs(), { mode });
          expect(again.plan.ops).toEqual([]);
          expect(again.result).toBeUndefined();
        }
        expect(h.events).toEqual([]);
      }));

      it("changed settings activate a new generation", () => live(async (h, c) => {
        await add(h);
        const r = await h.planApply(sha2, jobs({ [mail]: changed }), jobs());
        expect(triggers(r.plan.ops)).toEqual([["monitoring-worker", MAIL, "update", DUE.worker]]);
        expect(r.result!.failed).toEqual([]);
        expect(workerEvents(h)).toEqual(deployed);
        expect(await c.status(MAIL)).toMatchObject({ generation: 2, candidate: null });
        expect(await journalOf(h, MAIL)).toMatchObject({ committed: { generation: 2 } });
        expect(h.serving().config.account).toBe(accountId);
      }));

      /** The Worker's live writer first answers closing-out, as it does while it closes an open incident. */
      const retires = (gone: () => InfraConfig) => live(async (h, c) => {
        await add(h);
        const { highWater } = await c.status(MAIL);
        h.control.clock = true;
        h.control.revokeClosingOut = 2;
        const r = await h.planApply(sha2, gone(), jobs());
        expect(triggers(r.plan.ops)).toEqual([["monitoring-worker", MAIL, "update", DUE.retire]]);
        expect(r.result!.failed).toEqual([]);
        expect(r.result!.applied.map((op) => op.key)).toEqual([MAIL]);
        expect(workerEvents(h)).toEqual(["worker upload", "worker promote", "worker revoke (closing out)", "worker revoke (closing out)",
          "worker revoke", "worker upload", "worker promote"]);
        // No Worker service left: the account goes with the last one.
        expect(h.serving().config).toEqual({ v: 1, services: [], tombstones: [{ service: MAIL, generation: highWater + 1 }] });
        expect(await c.status(MAIL)).toMatchObject({ generation: null, candidate: null });
        expect((await journalOf(h, MAIL))!.committed).toBeUndefined();
        expect((await h.planApply(sha2, gone(), gone())).plan.ops).toEqual([]);
      });
      it("removing the block closes the open incident, then retires the service", () => retires(() => jobs({ [mail]: { monitoring: undefined } })));
      it("removing the whole file does the same", () => retires(none));

      it("a frozen Worker's service is held and says so, while other services go ahead", () => live(async (h, c) => {
        const both = (mine: Partial<InfraConfig["workers"][number]["file"]>, theirs: typeof mine = {}) => jobs({ [mail]: mine, [other]: theirs });
        // Never deployed yet, and frozen: held as its first deployment.
        const cause = `${mail} is held (the Worker is frozen)`;
        const first = await h.planApply(sha, both({ frozen: true }), none());
        expect(rows(first.plan.ops)).toEqual([[OTHER, "update", DUE.worker], [MAIL, "report", DUE.changeHeld(cause, DUE.worker)]]);
        expect(first.result!.applied.map((op) => op.key)).toEqual([OTHER]);
        expect(h.serving().config.services.map((x) => x.service)).toEqual([OTHER]);
        // Unfrozen it deploys; frozen again, a change to it waits while the other's goes ahead.
        expect((await h.planApply(sha2, both({}), both({ frozen: true }))).result!.applied.map((op) => [op.key, op.reason])).toEqual([[MAIL, DUE.first]]);
        const sha3 = "f".repeat(40);
        const change = await h.planApply(sha3, both({ ...changed, frozen: true }, changed), both({}));
        expect(rows(change.plan.ops)).toEqual([[OTHER, "update", DUE.worker], [MAIL, "report", DUE.changeHeld(cause, DUE.worker)]]);
        expect(change.result!.failed).toEqual([]);
        expect(await c.status(OTHER)).toMatchObject({ generation: 2 });
        expect(await c.status(MAIL)).toMatchObject({ generation: 1, candidate: null });
        // So does a retirement: the block goes while the file is frozen, or the frozen file goes.
        for (const gone of [both({ monitoring: undefined, frozen: true }, changed), jobs({ [other]: changed })]) {
          const r = await h.planApply(sha3, gone, both({ frozen: true }, changed));
          expect(rows(r.plan.ops)).toEqual([[MAIL, "report", DUE.retireHeld(cause)]]);
          expect(r.result).toBeUndefined();
        }
        // The applier's own check, had such an op been planned some other way.
        h.events.length = 0;
        const op: PlanOp = { provider: "monitoring", module: "monitoring", kind: "monitoring-worker", key: MAIL, action: "update", before: null, after: null, reason: DUE.retire };
        const { built } = await h.run(sha3, jobs({ [other]: changed }), both({ frozen: true }, changed), [op]);
        expect(built.triggers!.held.get(`monitoring-worker:${MAIL}`)).toBe(`held: its service is held at apply time (${mail}: the Worker is frozen)`);
        // The pass only releases the other service's rollback slot: nothing is sent to either.
        expect(workerEvents(h)).toEqual(["worker upload", "worker promote"]);
        expect(h.serving().config.services.map((x) => [x.service, x.generation])).toEqual([[MAIL, 1], [OTHER, 2]]);
        expect(await c.status(MAIL)).toMatchObject({ generation: 1 });
        // Unfrozen by a commit that changes nothing else, the held change goes live.
        const freed = await h.planApply(sha3, both(changed, changed), both({ ...changed, frozen: true }, changed));
        expect(freed.result!.applied.map((x) => [x.key, x.reason])).toEqual([[MAIL, DUE.differs]]);
        expect(await c.status(MAIL)).toMatchObject({ generation: 2, candidate: null });
      }));

      it("a Worker service and an agent service change in one apply, and neither holds the other", () => live(async (h, c) => {
        const own = { own: [W1] };
        const r = await h.planApply(sha, withWorkers(head([shop], own)), none());
        expect(r.result!.failed).toEqual([]);
        expect(r.result!.applied.map((op) => [op.kind, op.key])).toEqual([["agent-installation", W1], ["monitoring-worker", MAIL]]);
        for (const service of [MAIL, W1]) expect(await c.status(service)).toMatchObject({ generation: 1, candidate: null });
        // The agent's change fails on its node; the Worker's lands.
        const longer = head([shop], own);
        const w1 = longer.droplets.find((d) => d.file.name === W1)!.file;
        w1.monitoring = { ...w1.monitoring as object, incident: { recovery_minutes: 45 } } as typeof w1.monitoring;
        h.control.failInstallOf = W1;
        const half = await h.planApply(sha2, withWorkers(longer, { [mail]: changed }), withWorkers(head([shop], own)));
        expect(half.result!.failed.map((f) => f.op.key)).toEqual([W1]);
        expect(half.result!.applied.map((op) => op.key)).toEqual([MAIL]);
        expect(await c.status(MAIL)).toMatchObject({ generation: 2, candidate: null });
        expect(await c.status(W1)).toMatchObject({ generation: 1 });
      }, [W1]));

      it("keeps the account while a node of another service is removed, a pass that names only that service", () => live(async (h, c) => {
        expect((await h.planApply(sha, withWorkers(head()), none())).result!.failed).toEqual([]);
        const r = await h.planApply(sha2, withWorkers(head([W1])), withWorkers(head()));
        expect(r.result!.failed).toEqual([]);
        expect(r.result!.applied.map((op) => [op.key, op.action])).toEqual([[W1, "delete"]]);
        expect(h.serving().config).toMatchObject({ account: accountId });
        expect(h.serving().config.services.filter((x) => x.service === MAIL)).toHaveLength(1);
        expect(await c.status(MAIL)).toMatchObject({ generation: 1, installed: true });
      }));

      it("retires one of two Workers and keeps the account for the other", () => live(async (h, c) => {
        await add(h, jobs({ [mail]: {}, [other]: {} }));
        const r = await h.planApply(sha2, jobs({ [other]: {} }), jobs({ [mail]: {}, [other]: {} }));
        expect(r.result!.failed).toEqual([]);
        expect(h.serving().config).toMatchObject({ account: accountId, services: [{ service: OTHER }], tombstones: [{ service: MAIL }] });
        expect(await c.status(OTHER)).toMatchObject({ generation: 1, installed: true });
      }));

      /** Who the slot the Worker serves for mail-engine pages. */
      const paged = async (h: Awaited<ReturnType<typeof harness>>, c: Client) => {
        const { generation: g } = await c.status(MAIL);
        return h.serving().config.services.find((x) => x.service === MAIL && x.generation === g)!.routing!.major.policyId;
      };

      it("owners changed while frozen: once only unfrozen, the new owners are paged", () => live(async (h, c) => {
        await add(h);
        const held = await h.planApply(sha2, jobs({ [mail]: { ...team, frozen: true } }), jobs());
        expect(held.ready).toEqual([]);
        expect(await paged(h, c)).toBe("policy-2");
        const freed = await h.planApply(sha2, jobs({ [mail]: team }), jobs({ [mail]: { ...team, frozen: true } }));
        expect(triggers(freed.plan.ops)).toEqual([["monitoring-worker", MAIL, "update", DUE.differs]]);
        expect(freed.result!.failed).toEqual([]);
        expect(await paged(h, c)).toBe("policy-5");
        expect((await h.planApply(sha2, jobs({ [mail]: team }), jobs({ [mail]: team }))).plan.ops).toEqual([]);
      }));

      it("owners changed during an open incident: refused, then the next unrelated commit pages the new owners", () => live(async (h, c) => {
        await add(h);
        h.control.openIncident = MAIL;
        const refused = await h.planApply(sha2, jobs({ [mail]: team }), jobs());
        expect(refused.result!.failed.map((f) => [f.op.key, f.error])).toEqual([[MAIL, OPEN_INCIDENT]]);
        expect(await paged(h, c)).toBe("policy-2");
        h.control.openIncident = "";
        const next = await h.planApply("f".repeat(40), jobs({ [mail]: team, [other]: {} }), jobs({ [mail]: team }));
        expect(next.result!.failed).toEqual([]);
        expect(next.result!.applied.map((op) => [op.key, op.reason])).toEqual([[MAIL, DUE.differs], [OTHER, DUE.worker]]);
        expect(await paged(h, c)).toBe("policy-5");
      }));

      it("new Worker code that publishes owners gives each live service its own; one with an open incident gets them with a later change", () => live(async (h, c) => {
        const both = jobs({ [mail]: {}, [other]: team });
        expect((await h.planApply(sha, both, none())).result!.failed).toEqual([]);
        const slots = () => h.serving().config.services.map((x) => [x.service, x.generation, x.owners]);
        expect(slots()).toEqual([[MAIL, 1, undefined], [OTHER, 1, undefined]]);
        owners.set(setOf(jobs()), ["user-1"]).set(setOf(jobs({ [mail]: team })), ["user-2", "user-3"]);
        try {
          h.code.built = "two";
          h.control.openIncident = OTHER;
          const later = { env: { ...env(), GITHUB_SHA: "e".repeat(40) } };
          const r = await h.planApply(sha2, both, both, later);
          expect(r.ready.map((op) => op.kind)).toEqual(["monitoring-worker-code"]);
          expect(r.result!.failed).toEqual([]);
          expect(slots()).toEqual([[MAIL, 1, undefined], [MAIL, 2, ["user-1"]], [OTHER, 1, undefined], [OTHER, 2, ["user-2", "user-3"]]]);
          expect(await c.status(MAIL)).toMatchObject({ generation: 2, candidate: null, installed: true });
          // Still monitored and paged as before, by the slot without owners.
          expect(await c.status(OTHER)).toMatchObject({ generation: 1, mode: "live", installed: true, candidate: { generation: 2 } });
          h.control.openIncident = "";
          expect((await h.planApply(sha2, both, both, later)).ready).toEqual([]);
          const next = await h.planApply("f".repeat(40), jobs({ [mail]: changed, [other]: team }), both, later);
          expect(next.result!.failed).toEqual([]);
          expect(await c.status(OTHER)).toMatchObject({ generation: 2, candidate: null, installed: true });
        } finally { owners.clear(); }
      }));

      it("a frozen Worker's activation an earlier run left pending is shown, not resumed", () => live(async (h) => {
        h.control.dropActivate = true;
        await h.planApply(sha, jobs(), none());
        h.control.dropActivate = false;
        expect((await journalOf(h, MAIL))!.pending).toBeDefined();
        const r = await h.planApply(sha2, jobs({ [mail]: { frozen: true } }), jobs(), { mode: "check" });
        expect(triggers(r.plan.ops)).toEqual([["monitoring-worker", MAIL, "update", DUE.pending(1)]]);
        // As the engine runs every plan through it, before anything is applied.
        expect(rows(freezeOps(r.plan, new Set(), new Set([mail])).ops)).toEqual([[MAIL, "report", `frozen Worker, would update: ${DUE.pending(1)}`]]);
      }));

      describe("a hostname that moves between services", () => {
        const brand = "brand.example.com", second = "www.example.com";
        const hosting = (infra: InfraConfig, ...hostnames: string[]) => {
          infra.droplets.find((d) => d.file.name === shop)!.file.web!.hostnames = hostnames;
          return infra;
        };
        /** Each service's hostnames in the slot the Worker serves. */
        const served = async (h: Awaited<ReturnType<typeof harness>>, c: Client) => {
          const out: Record<string, string[]> = {};
          for (const service of new Set(h.serving().config.services.map((x) => x.service))) {
            const { generation: g } = await c.status(service);
            const slot = h.serving().config.services.find((x) => x.service === service && x.generation === g);
            if (slot) out[service] = slot.hosts.map((x) => x.name);
          }
          return out;
        };
        const waits = (host: string, owner: string) => `held: ${host} is still published for ${owner}; deployed by the next apply`;
        const outcome = (r: Awaited<ReturnType<Awaited<ReturnType<typeof harness>>["planApply"]>>) => ({
          applied: r.result?.applied.map((op) => op.key) ?? [], failed: r.result?.failed.map((f) => [f.op.key, f.error]) ?? [],
          skipped: r.result?.skipped.filter((x) => x.op.action !== "report").map((x) => [x.op.key, x.reason]) ?? [] });
        const settled = async (h: Awaited<ReturnType<typeof harness>>, infra: InfraConfig) =>
          expect((await h.planApply(sha2, infra, infra)).ready).toEqual([]);

        it("from a droplet to a Worker: the Worker waits one apply, the droplet and an unrelated service don't", () => live(async (h, c) => {
          const before = withWorkers(hosting(edgeOnly(), brand), { [mail]: {}, [other]: {} });
          await add(h, before);
          const after = withWorkers(hosting(edgeOnly()), { [mail]: { hostnames: [brand] }, [other]: changed });
          expect(outcome(await h.planApply(sha2, after, before))).toEqual({ applied: [OTHER, shop], failed: [], skipped: [[MAIL, waits(brand, shop)]] });
          expect(await served(h, c)).toEqual({ [MAIL]: [], [OTHER]: [], [shop]: [shop] });
          const next = await h.planApply(sha2, after, after);
          expect(rows(next.ready)).toEqual([[MAIL, "update", DUE.differs]]);
          expect(outcome(next)).toEqual({ applied: [MAIL], failed: [], skipped: [] });
          expect(await served(h, c)).toEqual({ [MAIL]: [brand], [OTHER]: [], [shop]: [shop] });
          await settled(h, after);
        }));

        it("from a Worker to a droplet without an agent", () => live(async (h, c) => {
          const before = withWorkers(hosting(edgeOnly()), { [mail]: { hostnames: [brand] } });
          await add(h, before);
          const after = withWorkers(hosting(edgeOnly(), brand), { [mail]: {} });
          expect(outcome(await h.planApply(sha2, after, before))).toEqual({ applied: [MAIL], failed: [], skipped: [[shop, waits(brand, mail)]] });
          expect(await served(h, c)).toEqual({ [MAIL]: [], [shop]: [shop] });
          expect(outcome(await h.planApply(sha2, after, after))).toEqual({ applied: [shop], failed: [], skipped: [] });
          expect(await served(h, c)).toEqual({ [MAIL]: [], [shop]: [shop, brand] });
          await settled(h, after);
        }));

        it.each([["still monitored", { [mail]: {} }], ["gone", {}]])("from a Worker (%s) to a droplet with an agent, whose agents don't change", (_, kept) => live(async (h, c) => {
          const before = withWorkers(hosting(head()), { [mail]: { hostnames: [brand] } });
          await add(h, before);
          const after = withWorkers(hosting(head(), brand), kept);
          expect(outcome(await h.planApply(sha2, after, before))).toEqual({ applied: [MAIL], failed: [], skipped: [[shop, waits(brand, mail)]] });
          const next = await h.planApply(sha2, after, after);
          expect(rows(next.ready)).toEqual([[shop, "update", DUE.differs]]);
          expect(outcome(next)).toEqual({ applied: [shop], failed: [], skipped: [] });
          expect((await served(h, c))[shop]).toEqual([shop, brand]);
          await settled(h, after);
        }));

        it("a new agent service on a Worker's hostname: its installs wait with it", () => live(async (h, c) => {
          const before = jobs({ [mail]: { hostnames: [shop] } });
          await add(h, before);
          const after = withWorkers(head());
          const first = outcome(await h.planApply(sha2, after, before));
          expect(first).toEqual({ applied: [MAIL], failed: [], skipped: [[shop, waits(shop, mail)], [W1, waits(shop, mail)]] });
          expect(h.events.some((e) => e.startsWith("ssh"))).toBe(false);
          expect(outcome(await h.planApply(sha2, after, after))).toEqual({ applied: [shop, W1], failed: [], skipped: [] });
          expect(await served(h, c)).toEqual({ [MAIL]: [], [shop]: [shop] });
          await settled(h, after);
        }));

        it("a Worker replaces an agent service on its hostname: the service retires first", () => live(async (h, c) => {
          const before = head();
          await add(h, before);
          const after = jobs({ [mail]: { hostnames: [shop] } });
          expect(outcome(await h.planApply(sha2, after, before))).toEqual({ applied: [shop, W1], failed: [], skipped: [[MAIL, waits(shop, shop)]] });
          expect(await served(h, c)).toEqual({});
          const next = await h.planApply(sha2, after, after);
          // The agents' removal retired shop; recording that in its journal is the next apply's, as for any such service.
          expect(rows(next.ready)).toEqual([[MAIL, "update", DUE.first], [shop, "update", DUE.retire]]);
          expect(outcome(next)).toEqual({ applied: [MAIL, shop], failed: [], skipped: [] });
          expect(await served(h, c)).toEqual({ [MAIL]: [shop] });
          await settled(h, after);
        }));

        /** The journal as a run wrote it before the content was recorded. */
        const older = async (h: Awaited<ReturnType<typeof harness>>, over: object = {}) => {
          const path = `rollout/${shop}.json`, j = JSON.parse(h.state.files.get(path)!);
          expect(j.committed.content).toMatch(/^[a-f0-9]{64}$/);
          const { content, ...rest } = j.committed;
          h.state.files.set(path, JSON.stringify({ ...j, committed: { ...rest, ...over } }));
          return content as string;
        };

        it.each([["without", edgeOnly], ["with", head]] as const)("a claim over a journal that never recorded the content (a droplet %s an agent) still goes live", (_, build) => live(async (h, c) => {
          const before = withWorkers(hosting(build()), { [mail]: { hostnames: [brand] } });
          await add(h, before);
          const content = await older(h);
          const after = withWorkers(hosting(build(), brand), { [mail]: {} });
          expect(outcome(await h.planApply(sha2, after, before))).toEqual({ applied: [MAIL], failed: [], skipped: [[shop, waits(brand, mail)]] });
          expect(await journalOf(h)).toMatchObject({ committed: { generation: 1, content } });
          const next = await h.planApply(sha2, after, after);
          expect(rows(next.ready)).toEqual([[shop, "update", DUE.differs]]);
          expect(outcome(next)).toEqual({ applied: [shop], failed: [], skipped: [] });
          expect((await served(h, c))[shop]).toEqual([shop, brand]);
          await settled(h, after);
        }));

        it("records no content for a slot the journal didn't commit: the row says the service needs a change of its own", () => live(async (h) => {
          const before = withWorkers(hosting(edgeOnly()), { [mail]: { hostnames: [brand] } });
          await add(h, before);
          await older(h, { hash: "0".repeat(64) });
          const r = outcome(await h.planApply(sha2, withWorkers(hosting(edgeOnly(), brand), { [mail]: {} }), before));
          expect(r).toEqual({ applied: [MAIL], failed: [], skipped: [[shop,
            `held: ${brand} is still published for ${mail}; the journal doesn't show what ${shop} runs now, so no later apply finds this by itself: change something else in its monitoring after this apply`]] });
          expect((await journalOf(h))!.committed).not.toHaveProperty("content");
        }));

        it("touches no journal but that of a service that waited", () => live(async (h) => {
          const before = withWorkers(hosting(edgeOnly()), { [mail]: { hostnames: [brand] }, [other]: {} });
          await add(h, before);
          await older(h);
          const after = withWorkers(hosting(edgeOnly()), { [mail]: {}, [other]: { hostnames: [brand] } });
          expect(outcome(await h.planApply(sha2, after, before)).skipped).toEqual([[OTHER, waits(brand, mail)]]);
          expect((await journalOf(h))!.committed).not.toHaveProperty("content");
        }));

        it("a Worker renamed before its first deployment was activated: the row says to deploy the old name once without the hostname", () => live(async (h, c) => {
          h.control.dieAt = "prepare";
          await h.planApply(sha, jobs({ [mail]: { hostnames: [brand] } }), none());
          h.control.dieAt = "";
          h.control.dead = false;
          const after = jobs({ [other]: { hostnames: [brand] } });
          const reason = `held: ${brand} is still published for ${mail}, which was never activated, so nothing retires it: deploy ${mail} once without ${brand} first`;
          for (const base of [jobs({ [mail]: { hostnames: [brand] } }), after]) {
            expect(outcome(await h.planApply(sha2, after, base))).toEqual({ applied: [], failed: [], skipped: [[OTHER, reason]] });
          }
          // Deployed without the name, it lets go of it.
          const deploy = jobs({ [mail]: {}, [other]: { hostnames: [brand] } });
          expect(outcome(await h.planApply(sha2, deploy, after))).toEqual({ applied: [MAIL], failed: [], skipped: [[OTHER, waits(brand, mail)]] });
          expect(outcome(await h.planApply(sha2, deploy, deploy))).toEqual({ applied: [OTHER], failed: [], skipped: [] });
          expect(await served(h, c)).toEqual({ [MAIL]: [], [OTHER]: [brand] });
        }));

        it("a renamed Worker: the old name retires, then the new one deploys", () => live(async (h, c) => {
          const before = jobs({ [mail]: { hostnames: [brand] } });
          await add(h, before);
          const after = jobs({ [other]: { hostnames: [brand] } });
          expect(outcome(await h.planApply(sha2, after, before))).toEqual({ applied: [MAIL], failed: [], skipped: [[OTHER, waits(brand, mail)]] });
          expect(outcome(await h.planApply(sha2, after, after))).toEqual({ applied: [OTHER], failed: [], skipped: [] });
          expect(await served(h, c)).toEqual({ [OTHER]: [brand] });
          await settled(h, after);
        }));

        it("a swap waits, says so on both rows and holds nothing else; a commit that lets go of one name settles it", () => live(async (h, c) => {
          const both = (mine: string[], theirs: string[], infra = none()) => withWorkers(infra, { [mail]: { hostnames: mine }, [other]: { hostnames: theirs } });
          await add(h, both([brand], [second]));
          const swapped = both([second], [brand], edgeOnly());
          const stuck = (host: string, owner: string) => `held: ${host} is still published for ${owner}, which waits too; deployed by a later apply, once ${owner} has let go of it`;
          const waiting = [[MAIL, stuck(second, other)], [OTHER, stuck(brand, mail)]];
          expect(outcome(await h.planApply(sha2, swapped, both([brand], [second])))).toEqual({ applied: [shop], failed: [], skipped: waiting });
          expect(outcome(await h.planApply(sha2, swapped, swapped))).toEqual({ applied: [], failed: [], skipped: waiting });
          expect(await served(h, c)).toEqual({ [MAIL]: [brand], [OTHER]: [second], [shop]: [shop] });
          const split = both([], [brand], edgeOnly());
          expect(outcome(await h.planApply(sha2, split, swapped))).toEqual({ applied: [MAIL], failed: [], skipped: [[OTHER, waits(brand, mail)]] });
          expect(outcome(await h.planApply(sha2, split, split))).toEqual({ applied: [OTHER], failed: [], skipped: [] });
          expect(outcome(await h.planApply(sha2, swapped, split))).toEqual({ applied: [MAIL], failed: [], skipped: [] });
          expect(await served(h, c)).toEqual({ [MAIL]: [second], [OTHER]: [brand], [shop]: [shop] });
          await settled(h, swapped);
        }));
      });

      it("a file whose monitoring doesn't resolve is never a retirement", () => live(async (h) => {
        await add(h);
        const broken = () => jobs({ [mail]: { monitoring: "no-such-profile" } });
        for (const base of [jobs(), broken()]) {
          const r = await h.planApply(sha2, broken(), base);
          expect(r.ready).toEqual([]);
        }
        expect(h.events).toEqual([]);
        expect(await journalOf(h, MAIL)).toMatchObject({ committed: { generation: 1 } });
      }));
    });

    /** The cohort commit's write is dropped, as when the runner is cancelled after the Worker activated the cohort. */
    const cancelCommit = (h: Awaited<ReturnType<typeof harness>>) => {
      h.state.beforeCommit = (staged) => {
        const t = staged.get(`rollout/${shop}.json`);
        if (t && JSON.parse(t).committed) throw new Error("cancelled");
      };
    };
    const held = (ops: readonly PlanOp[]) => ops.filter((op) => op.kind === "agent-installation" && /^held: /.test(op.reason)).map((op) => op.key);
    const heldFor = (ops: readonly PlanOp[]) => ops.filter((op) => op.kind === "agent-installation").map((op) => [op.key, op.reason]);

    it("a service with agents cancelled after its activation landed: a later commit's apply settles the cohort on its agents' evidence", async () => {
      await runtime({ bindings: bindingsOf(workerConfigJson(empty), []), unavailable: true }, async (c) => {
        const h = await harness(c);
        const names = [shop, W1];
        cancelCommit(h);
        const cancelled = await h.planApply(sha, head(), head(names));
        expect(cancelled.result!.applied).toEqual([]);
        expect(await journalOf(h)).toMatchObject({ pending: { generation: 1, approvedSha: sha } });
        expect(Object.values((await journalOf(h))!.agents).every((e) => e.transition)).toBe(true);
        delete h.state.beforeCommit;
        await h.tick(24 * 60 * 60_000); // The later commit's apply comes a day later.
        // The next commit: the service's agents are held for the pending activation, and its Worker row resumes it.
        h.events.length = 0;
        const later = await h.planApply(sha2, head(), head());
        expect(triggers(later.plan.ops)).toEqual([["monitoring-worker", shop, "update", DUE.pending(1)]]);
        expect(heldFor(later.plan.ops)).toEqual(names.map((n) => [n, expect.stringContaining(`held: ${ACTIVATION_PENDING}`)]));
        expect(later.result!.failed).toEqual([]);
        expect(later.result!.applied.map((op) => [op.kind, op.key])).toEqual([["monitoring-worker", shop]]);
        // No SSH and no Worker write: the Worker's readback and each agent's fresh authenticated heartbeat settle it.
        expect(h.events.filter((e) => e.startsWith("ssh") || (e.startsWith("worker") && e !== "worker upload" && e !== "worker promote"))).toEqual([]);
        const j = (await journalOf(h))!;
        expect(j.pending).toBeUndefined();
        expect(j).toMatchObject({ committed: { generation: 1, approvedSha: sha } });
        for (const n of names) expect(j.agents[n]).toMatchObject({ deployed: { version: "1.2.3" }, ready: { active: true }, heartbeat: { authenticated: true } });
        for (const n of names) expect(j.agents[n]!.transition).toBeUndefined();
        // Green from here: nothing held, nothing to do.
        const after = await h.planApply(sha2, head(), head(), { mode: "check" });
        expect(triggers(after.plan.ops)).toEqual([]);
        expect(held(after.plan.ops)).toEqual([]);
        expect(h.unexpected).toEqual([]);
      });
    });

    it("the Rollback step 1 path: a cohort activation the Worker held while closing out is resent and settled by a later commit's apply", async () => {
      await runtime({ bindings: bindingsOf(workerConfigJson(empty), []), unavailable: true }, async (c) => {
        const h = await harness(c);
        const names = [shop, W1];
        h.control.closingOut = true;
        h.control.clock = true;
        // The cohort switched, then the Worker held its activation past the bounded wait: the proofs are journaled.
        const stopped = await h.planApply(sha, head(), head(names));
        expect(stopped.result!.failed.map((f) => [f.op.kind, f.op.key])).toEqual(names.map((n) => ["agent-installation", n]));
        expect(h.events).toContain("worker activate (closing out)");
        const row = (await journalOf(h))!;
        expect(row.pending).toMatchObject({ generation: 1, approvedSha: sha, closeOutProofs: expect.any(Object) });
        // main moves on; the live writer has closed out. The later commit's apply resends the very same activation
        // (it desires that exact slot), then settles the cohort on the Worker's readback and its agents' heartbeats.
        h.control.closingOut = false;
        await h.tick(24 * 60 * 60_000); // The later commit's apply comes a day later.
        h.events.length = 0;
        const later = await h.planApply(sha2, head(), head());
        expect(triggers(later.plan.ops)).toEqual([["monitoring-worker", shop, "update", DUE.pending(1)]]);
        expect(heldFor(later.plan.ops)).toEqual(names.map((n) => [n, expect.stringContaining(`held: ${ACTIVATION_PENDING}`)]));
        expect(later.result!.failed).toEqual([]);
        expect(later.result!.applied.map((op) => [op.kind, op.key])).toEqual([["monitoring-worker", shop]]);
        expect(h.events.filter((e) => e.startsWith("worker activate"))).toEqual(["worker activate"]);
        expect(h.events.filter((e) => e.startsWith("ssh") || e === "worker prepare" || e === "worker restore")).toEqual([]);
        const j = (await journalOf(h))!;
        expect(j.pending).toBeUndefined();
        expect(j).toMatchObject({ committed: { generation: 1, approvedSha: sha } });
        for (const n of names) expect(j.agents[n]).toMatchObject({ ready: { active: true }, heartbeat: { authenticated: true } });
        for (const n of names) expect(j.agents[n]!.transition).toBeUndefined();
        const after = await h.planApply(sha2, head(), head(), { mode: "check" });
        expect(triggers(after.plan.ops)).toEqual([]);
        expect(held(after.plan.ops)).toEqual([]);
        expect(h.unexpected).toEqual([]);
      });
    });

    it("a cohort activation cancelled before it reached the Worker: a later commit's apply activates it on its agents' evidence and settles it", async () => {
      await runtime({ bindings: bindingsOf(workerConfigJson(empty), []), unavailable: true }, async (c) => {
        const h = await harness(c);
        const names = [shop, W1];
        h.control.dropActivate = true;
        const cancelled = await h.planApply(sha, head(), head(names));
        expect(cancelled.result!.failed.map((f) => [f.op.kind, f.op.key])).toEqual(names.map((n) => ["agent-installation", n]));
        expect(h.events).toContain("worker activate (lost)");
        expect((await journalOf(h))!.pending).toMatchObject({ generation: 1, approvedSha: sha });
        expect((await journalOf(h))!.pending as Record<string, unknown>).not.toHaveProperty("closeOutProofs");
        h.control.dropActivate = false;
        await h.tick(24 * 60 * 60_000); // The later commit's apply comes a day later.
        h.events.length = 0;
        const later = await h.planApply(sha2, head(), head());
        expect(triggers(later.plan.ops)).toEqual([["monitoring-worker", shop, "update", DUE.pending(1)]]);
        expect(later.result!.failed).toEqual([]);
        expect(later.result!.applied.map((op) => [op.kind, op.key])).toEqual([["monitoring-worker", shop]]);
        expect(h.events.filter((e) => e.startsWith("worker activate"))).toEqual(["worker activate"]);
        // Read-only: each member's own status over SSH (the second source), no install.
        expect(h.events.filter((e) => e.startsWith("ssh"))).toEqual(names.map((n) => `ssh status ${n}`));
        const j = (await journalOf(h))!;
        expect(j.pending).toBeUndefined();
        expect(j).toMatchObject({ committed: { generation: 1 } });
        for (const n of names) expect(j.agents[n]!.transition).toBeUndefined();
        const after = await h.planApply(sha2, head(), head(), { mode: "check" });
        expect(triggers(after.plan.ops)).toEqual([]);
        expect(held(after.plan.ops)).toEqual([]);
        expect(h.unexpected).toEqual([]);
      });
    });

    it("a cohort switch cancelled before its activation was journaled: a later commit's apply adopts it, activates it and settles it", async () => {
      await runtime({ bindings: bindingsOf(workerConfigJson(empty), []), unavailable: true }, async (c) => {
        const h = await harness(c);
        const names = [shop, W1];
        // The runner is cancelled after the agents switched, as the activation's journal write would land: nothing of
        // that run happens after it.
        h.state.beforeCommit = (staged) => {
          const t = staged.get(`rollout/${shop}.json`);
          if (h.control.dead || (t && JSON.parse(t).pending)) {
            h.control.dead = true;
            throw new Error("cancelled");
          }
        };
        const cancelled = await h.planApply(sha, head(), head(names));
        expect(cancelled.result!.applied).toEqual([]);
        const stopped = (await journalOf(h))!;
        expect(stopped.pending).toBeUndefined();
        for (const n of names) expect(stopped.agents[n]!.transition).toMatchObject({ generation: 1 });
        delete h.state.beforeCommit;
        h.control.dead = false;
        h.events.length = 0;
        // The next commit names the unjournaled switch; its agents are held as an unresolved recovery.
        const later = await h.planApply(sha2, head(), head());
        expect(triggers(later.plan.ops)).toEqual([["monitoring-worker", shop, "update", DUE.switched(1)]]);
        expect(held(later.plan.ops)).toEqual(names);
        expect(later.result!.failed).toEqual([]);
        expect(later.result!.applied.map((op) => [op.kind, op.key])).toEqual([["monitoring-worker", shop]]);
        expect(h.events.filter((e) => e.startsWith("worker activate"))).toEqual(["worker activate"]);
        // Read-only: each member's own status over SSH (the second source), no install.
        expect(h.events.filter((e) => e.startsWith("ssh"))).toEqual(names.map((n) => `ssh status ${n}`));
        const j = (await journalOf(h))!;
        expect(j.pending).toBeUndefined();
        expect(j).toMatchObject({ committed: { generation: 1, approvedSha: sha2 } });
        for (const n of names) expect(j.agents[n]).toMatchObject({ ready: { active: true }, heartbeat: { authenticated: true } });
        for (const n of names) expect(j.agents[n]!.transition).toBeUndefined();
        const after = await h.planApply(sha2, head(), head(), { mode: "check" });
        expect(triggers(after.plan.ops)).toEqual([]);
        expect(held(after.plan.ops)).toEqual([]);
        expect(h.unexpected).toEqual([]);
      });
    });

    it("never settles a landed cohort through a member held at apply time: the row stays pending and names it, with no Worker write", async () => {
      await runtime({ bindings: bindingsOf(workerConfigJson(empty), []), unavailable: true }, async (c) => {
        const h = await harness(c);
        const names = [shop, W1];
        cancelCommit(h);
        await h.planApply(sha, head(), head(names));
        expect((await journalOf(h))!.pending).toMatchObject({ generation: 1 });
        delete h.state.beforeCommit;
        // W1's installer link is removed in the dashboard: W1 is out of the installer scope.
        const app = h.cfApps.find((a) => a.id === `app-${label(W1)}`)!;
        app.policies = app.policies!.filter((p) => p.id !== POLICY_ID);
        h.events.length = 0;
        const later = await h.planApply(sha2, head(), head());
        expect(later.result!.failed.map((f) => [f.op.kind, f.op.key, f.error])).toEqual([["monitoring-worker", shop,
          expect.stringMatching(new RegExp(`^activation pending: still unresolved after this run \\(${W1.replace(/\./g, "\\.")} is held \\(emergency revocation: `))]]);
        expect(h.events.filter((e) => e.startsWith("worker") && e !== "worker upload" && e !== "worker promote")).toEqual([]);
        expect(h.events.filter((e) => e.startsWith("ssh"))).toEqual([]);
        expect((await journalOf(h))!.pending).toMatchObject({ generation: 1, approvedSha: sha });
        expect(h.unexpected).toEqual([]);
      });
    });

    it.each([
      ["a one-node service (the pilot's shape), its only install", [shop], shop],
      ["a cohort with one member switched and the next not", [shop, W1], W1],
    ] as const)("pins what a cancel during the install leaves (%s): a red row naming the node, never a write", async (_name, names, at) => {
      await runtime({ bindings: bindingsOf(workerConfigJson(empty), []), unavailable: true }, async (c) => {
        const h = await harness(c);
        const optedOut = [shop, W1].filter((n) => !(names as readonly string[]).includes(n));
        h.control.cancelInstallOf = at;
        await h.planApply(sha, head(optedOut), head([shop, W1]));
        h.control.dead = false;
        h.control.cancelInstallOf = "";
        const stopped = (await journalOf(h))!;
        expect(stopped.pending).toBeUndefined();
        expect(stopped.agents[at]!.transition).toMatchObject({ generation: 1 });
        h.events.length = 0;
        const files = structuredClone([...h.state.files]);
        const later = await h.planApply(sha2, head(optedOut), head(optedOut));
        expect(triggers(later.plan.ops)).toEqual([["monitoring-worker", shop, "update", DUE.switched(1)]]);
        expect(later.result!.failed.map((f) => [f.op.kind, f.op.key, f.error])).toEqual([["monitoring-worker", shop,
          `switch unresolved: an earlier run's cohort switch is still unjournaled after this run (an earlier run's switch is unresolved: ${at} has no heartbeat of its candidate); see the runbook's "If an agent rollout stops midway"`]]);
        expect(h.events.filter((e) => e.startsWith("ssh") || (e.startsWith("worker") && e !== "worker upload" && e !== "worker promote"))).toEqual([]);
        expect([...h.state.files].filter(([k]) => k.startsWith("rollout/"))).toEqual(files.filter(([k]) => k.startsWith("rollout/")));
        expect(h.unexpected).toEqual([]);
      });
    });

    // A slot that never activated (a withdrawn or replaced candidate) still binds the node's verifier until the next upload
    // drops it. The deployer lets the new generation bind that same verifier, so each case below installs again.

    it("after a failed first install compensates in-run, the next apply installs the node on a new generation", async () => {
      await runtime({ bindings: bindingsOf(workerConfigJson(empty), []), unavailable: true }, async (c) => {
        const h = await harness(c);
        const infra = head([W1]);
        h.control.failInstallOf = shop;
        const first = await h.planApply(sha, infra, head([shop, W1]));
        h.control.failInstallOf = "";
        expect(first.result!.failed.map((f) => f.error)).toEqual(["agent install did not confirm readiness (failed); no agent now present"]);
        expect(await c.status(shop)).toMatchObject({ generation: null, highWater: 1, candidate: null });
        expect((await journalOf(h))!.agents[shop]!.transition).toBeUndefined();
        const again = await h.planApply(sha2, infra, infra);
        expect(again.result!.failed).toEqual([]);
        expect(again.result!.applied.map((op) => [op.kind, op.key])).toEqual([["agent-installation", shop]]);
        expect(await c.status(shop)).toMatchObject({ generation: 2, highWater: 2, candidate: null });
        expect(h.running.get(shop)!.state.version).toBe("1.2.3");
        expect(h.unexpected).toEqual([]);
      });
    });

    it("after a failed upgrade compensates in-run, the next apply upgrades the node on a new generation", async () => {
      await runtime({ bindings: bindingsOf(workerConfigJson(empty), []), unavailable: true }, async (c) => {
        const h = await harness(c);
        const base = head([W1]);
        expect((await h.planApply(sha, base, head([shop, W1]))).result!.failed).toEqual([]);
        const infra = head([W1]);
        infra.agentReleases["1.2.4"] = { version: "1.2.4", sha256: { "linux-amd64": "d".repeat(64) } };
        infra.account.monitoring = { ...infra.account.monitoring!, agent: { version: "1.2.4" } };
        h.control.failInstallOf = shop;
        const first = await h.planApply(sha2, infra, base);
        h.control.failInstallOf = "";
        expect(first.result!.failed.map((f) => f.error)).toEqual([expect.stringContaining("prior pair verified")]);
        expect(await c.status(shop)).toMatchObject({ generation: 1, highWater: 2, candidate: null });
        const again = await h.planApply("f".repeat(40), infra, infra);
        expect(again.result!.failed).toEqual([]);
        expect(h.running.get(shop)!.state.version).toBe("1.2.4");
        expect(await c.status(shop)).toMatchObject({ generation: 3, candidate: null });
        expect(h.unexpected).toEqual([]);
      });
    });

    /** Each state a person resets with monitoring-clear-switch; all of them stop every later apply of the service. */
    type Harness = Awaited<ReturnType<typeof harness>>;
    const release = (infra: InfraConfig, version: string) => {
      infra.agentReleases[version] = { version, sha256: { "linux-amd64": "d".repeat(64) } };
      infra.account.monitoring = { ...infra.account.monitoring!, agent: { version } };
      return infra;
    };
    const withdraw = async (c: Client, generation: number) => {
      const r = await c.mf.dispatchFetch("https://monitor.example.test/v1/config", { method: "PUT",
        headers: { authorization: `Bearer ${write}`, "content-type": "application/json" },
        body: JSON.stringify({ v: 1, service: shop, generation, action: "restore" }) });
      expect(r.status).toBe(200);
    };
    const cancelAt = async (h: Harness, node: string, run: () => Promise<unknown>) => {
      h.control.cancelInstallOf = node;
      await run();
      h.control.dead = false;
      h.control.cancelInstallOf = "";
    };
    const edit = (h: Harness, change: (j: { agents: Record<string, Record<string, unknown>> }) => void) => {
      const path = `rollout/${shop}.json`, j = JSON.parse(h.state.files.get(path)!);
      change(j);
      h.state.files.set(path, JSON.stringify(j));
    };
    const stuck: Record<string, { own?: string[]; names: string[]; make: (h: Harness, c: Client) => Promise<InfraConfig>; stuckWith: string | RegExp }> = {
      "a half-switched cohort (one member switched, the next cancelled during its install)": {
        names: [shop, W1],
        make: async (h) => { await cancelAt(h, W1, () => h.planApply(sha, head(), head([shop, W1]))); return head(); },
        stuckWith: `${W1} has no heartbeat of its candidate`,
      },
      "a switch that predates its candidate": {
        names: [shop],
        make: async (h) => {
          const infra = head([W1]);
          h.state.beforeCommit = (staged) => {
            const t = staged.get(`rollout/${shop}.json`);
            if (t && JSON.parse(t).pending) { h.control.dead = true; throw new Error("cancelled"); }
          };
          await h.planApply(sha, infra, head([shop, W1]));
          delete h.state.beforeCommit;
          h.control.dead = false;
          edit(h, (j) => { (j.agents[shop]!.transition as { startedAt: number }).startedAt = 0; });
          return infra;
        },
        stuckWith: "a member's switch predates its candidate",
      },
      "an entry unknown after an unverified rollback": {
        names: [shop],
        make: async (h) => {
          const infra = head([W1]);
          await cancelAt(h, shop, () => h.planApply(sha, infra, head([shop, W1])));
          edit(h, (j) => { j.agents[shop]!.unknown = true; });
          return infra;
        },
        stuckWith: /unknown after an unverified rollback/,
      },
      "a first install whose candidate the Worker no longer holds": {
        names: [shop],
        make: async (h, c) => {
          const infra = head([W1]);
          await cancelAt(h, shop, () => h.planApply(sha, infra, head([shop, W1])));
          await withdraw(c, 1);
          return infra;
        },
        stuckWith: "the Worker does not hold its candidate prepared",
      },
      "an upgrade whose withdrawn candidate the node never switched to": {
        names: [shop],
        make: async (h, c) => {
          const base = head([W1]);
          expect((await h.planApply(sha, base, head([shop, W1]))).result!.failed).toEqual([]);
          const infra = release(head([W1]), "1.2.4");
          await cancelAt(h, shop, () => h.planApply(sha2, infra, base));
          await withdraw(c, 2);
          return infra;
        },
        stuckWith: "the Worker does not hold its candidate prepared",
      },
      "an upgrade whose activation landed and was never journaled (the Worker serves it)": {
        names: [shop],
        make: async (h) => {
          const base = head([W1]);
          expect((await h.planApply(sha, base, head([shop, W1]))).result!.failed).toEqual([]);
          const infra = release(head([W1]), "1.2.4");
          h.state.beforeCommit = (staged) => {
            const t = staged.get(`rollout/${shop}.json`);
            if (t && JSON.parse(t).committed?.generation === 2) throw new Error("cancelled");
          };
          await h.planApply(sha2, infra, base);
          delete h.state.beforeCommit;
          return infra;
        },
        // Not stuck: apply would settle it on the agents' evidence. A person may still reset it.
        stuckWith: "",
      },
      "a two-service account, the other service installed (left untouched)": {
        own: [W1], names: [shop],
        make: async (h) => {
          const own = { own: [W1] };
          await cancelAt(h, shop, () => h.planApply(sha, head([], own), head([shop, W1], own)));
          return head([], own);
        },
        stuckWith: `${shop} has no heartbeat of its candidate`,
      },
    };

    it.each(Object.keys(stuck))("a person resets the whole service after %s: the next apply reinstalls every node with new credentials and activates", async (name) => {
      const { own = [], names, make, stuckWith } = stuck[name]!;
      await runtime({ bindings: bindingsOf(workerConfigJson(empty), []), unavailable: true }, async (c) => {
        const h = await harness(c, { own });
        const infra = await make(h, c);
        const sha3 = "f".repeat(40), sha4 = "e".repeat(40);
        // Stuck: every later apply of the service fails or holds, and none of them clears it.
        if (stuckWith) {
          const before = await h.planApply(sha3, infra, infra);
          const reasons = [...(before.result?.failed.map((f) => f.error) ?? []), ...before.plan.ops.map((op) => (op as { reason?: string }).reason ?? "")];
          expect(reasons.some((r) => typeof stuckWith === "string" ? r.includes(stuckWith) : stuckWith.test(r))).toBe(true);
        } else expect((await journalOf(h))!.pending).toMatchObject({ generation: 2 });
        const otherFile = own.length ? h.state.files.get(`rollout/${W1}.json`) : undefined;
        const running = new Map([...h.running].map(([n, r]) => [n, structuredClone(r.state)]));
        const commits = h.state.commits.length;
        h.events.length = 0;

        const out = await h.clear(shop, infra);
        expect(out).toMatchObject({ outcome: "cleared", nodes: names.length, ...(stuckWith ? {} : { pending: "committed" }) });
        // The nodes and the Worker were read for the report; one journal write; the Worker and other services untouched.
        expect(h.events).toEqual(names.map((n) => `ssh status ${n}`));
        expect(h.state.commits.slice(commits)).toEqual([[`rollout/${shop}.json`]]);
        if (own.length) expect(h.state.files.get(`rollout/${W1}.json`)).toBe(otherFile);
        const cleared = (await journalOf(h))! as unknown as { agents: Record<string, Record<string, unknown>>; pending?: unknown; transitionSha?: unknown };
        for (const n of names) expect(cleared.agents[n]).toEqual({ managed: true, service: shop, credentialGeneration: 1, reinstall: true });
        expect(cleared.pending).toBeUndefined();
        expect(cleared.transitionSha).toBeUndefined();

        // The next plan installs every node of the service afresh; its apply reinstalls them, with new credentials, and
        // activates a new Worker generation on their normal evidence. Nothing is held, nothing is "unchanged".
        const check = await h.planApply(sha4, infra, infra, { mode: "check" });
        expect(changeRows(check.plan.ops).filter(([k]) => names.includes(k as string))).toEqual(names.map((n) => [n, "create"]));
        expect(held(check.plan.ops)).toEqual([]);
        h.events.length = 0;
        const again = await h.planApply(sha4, infra, infra);
        expect(again.result!.failed).toEqual([]);
        expect(again.result!.applied.filter((op) => op.kind === "agent-installation").map((op) => op.key)).toEqual(names);
        expect(h.events.filter((e) => e.startsWith("ssh install"))).toEqual(names.map((n) => `ssh install ${n}`));
        expect(h.events).toContain("worker activate");
        for (const n of names) {
          expect(h.running.get(n)!.state.configHash).not.toBe(running.get(n)?.configHash);
          const { version, configHash } = h.running.get(n)!.state;
          expect((await journalOf(h))!.agents[n]).toMatchObject({ credentialGeneration: 1, deployed: { version, configHash } });
          expect((await journalOf(h))!.agents[n]).not.toHaveProperty("reinstall");
        }
        expect(await c.status(shop)).toMatchObject({ generation: expect.any(Number), candidate: null });
        const after = await h.planApply(sha4, infra, infra, { mode: "check" });
        expect(triggers(after.plan.ops)).toEqual([]);
        expect(held(after.plan.ops)).toEqual([]);
        expect(h.unexpected).toEqual([]);
      });
    });

    it("a node opted out after a reset and before its reinstall is removed by the next apply, which reinstalls the rest", async () => {
      await runtime({ bindings: bindingsOf(workerConfigJson(empty), []), unavailable: true }, async (c) => {
        const h = await harness(c);
        expect((await h.planApply(sha, head(), head([shop, W1]))).result!.failed).toEqual([]);
        expect(await h.clear(shop)).toMatchObject({ outcome: "cleared", nodes: 2 });
        h.events.length = 0;
        const r = await h.planApply(sha2, head([W1]), head());
        expect(changeRows(r.plan.ops)).toEqual([[shop, "create"], [W1, "delete"]]);
        expect(r.result!.failed).toEqual([]);
        expect(h.events).toEqual(expect.arrayContaining([`ssh install ${shop}`, `ssh remove ${W1}`]));
        expect(h.running.has(W1)).toBe(false);
        expect(h.unexpected).toEqual([]);
        const j = (await journalOf(h))!;
        expect(j.agents[W1]).not.toHaveProperty("reinstall");
        expect(j.agents[shop]).toMatchObject({ credentialGeneration: 1, deployed: expect.anything() });
        expect(j.agents[shop]).not.toHaveProperty("reinstall");
      });
    });

    it("keeps a pending activation when the Worker was not read: apply holds it until the reset is run again with the Worker read", async () => {
      await runtime({ bindings: bindingsOf(workerConfigJson(empty), []), unavailable: true }, async (c) => {
        const h = await harness(c);
        const infra = await stuck["an upgrade whose activation landed and was never journaled (the Worker serves it)"]!.make(h, c);
        const row = (await journalOf(h))!.pending;
        expect(await h.clear(shop, infra, { MONITORING_OPERATOR_READ_TOKEN: "not-the-read-token" }))
          .toMatchObject({ outcome: "cleared", nodes: 1, pending: "kept", observed: expect.stringContaining("Worker status not read") });
        expect((await journalOf(h))!.pending).toEqual(row);
        // An apply meanwhile neither installs nor writes the Worker: the service stays held on the kept row.
        h.events.length = 0;
        const held = await h.planApply("f".repeat(40), infra, infra);
        expect(held.result!.failed.map((f) => f.error)).toEqual([expect.stringContaining("activation pending")]);
        expect(h.events.filter((e) => !e.startsWith("ssh status"))).toEqual([]);
        // Run again with the Worker read: the landed row is recorded as committed, and the next apply reinstalls.
        expect(await h.clear(shop, infra)).toMatchObject({ outcome: "cleared", pending: "committed" });
        const done = await h.planApply("e".repeat(40), infra, infra);
        expect(done.result!.failed).toEqual([]);
        expect(h.events).toEqual(expect.arrayContaining([`ssh install ${shop}`, "worker activate"]));
        // Each reset bumps the credential generation: two runs, two bumps.
        expect((await journalOf(h))!.agents[shop]).toMatchObject({ credentialGeneration: 2, deployed: expect.anything() });
      });
    });

    it.each(["an install", "a Worker resume"])("holds a re-opt-in over a recorded opt-out with its own service only: another service's %s goes ahead", async (work) => {
      await runtime({ bindings: bindingsOf(workerConfigJson(empty), []), unavailable: true }, async (c) => {
        // Two services: A is shop alone, B is W1 alone.
        const own = { own: [W1] };
        const h = await harness(c, own);
        const resume = work === "a Worker resume";
        expect((await h.planApply(sha, head([W1], own), head([shop, W1], own))).result!.failed).toEqual([]);
        // A's upgrade lands, but its activation is held by the Worker closing out: A's activation is pending, so A is held.
        h.control.closingOut = shop;
        await h.planApply(sha2, release(head([W1], own), "1.2.4"), head([W1], own));
        expect((await journalOf(h))!.pending).toMatchObject({ generation: 2 });
        // A's opt-out is recorded and held with A. For the resume case, B is installed here and its activation lost too.
        if (resume) h.control.closingOut = true;
        await h.planApply("a".repeat(40), release(head(resume ? [shop] : [shop, W1], own), "1.2.4"), release(head([W1], own), "1.2.4"));
        expect((await journalOf(h))!.agents[shop]).toMatchObject({ tombstone: true });
        if (resume) expect((await journalOf(h, W1))!.pending).toBeDefined();
        h.control.closingOut = shop;
        // Head opts A's node in again while A is still held.
        h.events.length = 0;
        const files = h.state.files.get(`rollout/${shop}.json`);
        const r = await h.planApply("b".repeat(40), release(head([], own), "1.2.4"), release(head(resume ? [shop] : [shop, W1], own), "1.2.4"));
        // B goes ahead: its install, or its resumed activation, lands.
        expect(r.result!.failed.map((f) => f.op.key)).toEqual([shop]);
        expect(h.events).toEqual(expect.arrayContaining([...resume ? [] : [`ssh install ${W1}`], "worker activate"]));
        expect((await journalOf(h, W1))!).toMatchObject({ committed: expect.anything() });
        expect((await journalOf(h, W1))!.pending).toBeUndefined();
        // A's row names the hold, and A's journal keeps its tombstone and pending row.
        const reasons = r.plan.ops.filter((op) => op.key === shop).map((op) => (op as { reason?: string }).reason ?? "");
        expect(reasons.some((x) => x.includes(REOPT_HELD))).toBe(true);
        expect(h.events.filter((e) => e.endsWith(shop) && !e.startsWith("ssh status"))).toEqual([]);
        expect((await journalOf(h))!.agents[shop]).toMatchObject({ tombstone: true });
        expect(h.state.files.get(`rollout/${shop}.json`)).toBe(files);
        // Clearing the close-out does not settle A: its switched member is opted out and back in (a tombstone over a
        // transition), so no apply resends A's activation through it. The exit is the reset, which keeps the opt-out:
        // with head opting the node in, the next apply cancels it and reinstalls the node.
        h.control.closingOut = false;
        const head4 = release(head([], own), "1.2.4");
        const still = await h.planApply("c".repeat(40), head4, head4);
        expect(still.result!.failed.map((f) => f.op.key)).toEqual([shop]);
        expect((await journalOf(h))!.pending).toBeDefined();
        expect(await h.clear(shop, head4)).toMatchObject({ outcome: "cleared", pending: "cleared" });
        h.events.length = 0;
        const reset = await h.planApply("d".repeat(40), head4, head4);
        expect(reset.result!.failed).toEqual([]);
        expect(h.events).toEqual(expect.arrayContaining([`ssh install ${shop}`, "worker activate"]));
        expect((await journalOf(h))!.agents[shop]).toMatchObject({ deployed: { version: "1.2.4" } });
        expect((await journalOf(h))!.agents[shop]).not.toHaveProperty("tombstone");
      });
    });

    it.each(["running", "unreadable"] as const)("refuses, changing nothing, while the apply workflow gate reads %s", async (gate) => {
      await runtime({ bindings: bindingsOf(workerConfigJson(empty), []), unavailable: true }, async (c) => {
        const h = await harness(c);
        await cancelAt(h, shop, () => h.planApply(sha, head([W1]), head([shop, W1])));
        const files = structuredClone([...h.state.files]);
        h.control.applyState = gate;
        expect(await h.clear(shop, head([W1]))).toMatchObject({ outcome: "refused",
          reason: gate === "running" ? CLEAR_REFUSED.applyRunning : CLEAR_REFUSED.applyUnreadable });
        expect([...h.state.files]).toEqual(files);
      });
    });

    it.each([
      ["not JSON", "{not json"],
      ["an invalid journal", JSON.stringify({ v: 1, service: "x", revision: -1, agents: "none" })],
    ])("resets one service even when another service's journal is %s, leaving that file as it is", async (_name, bad) => {
      await runtime({ bindings: bindingsOf(workerConfigJson(empty), []), unavailable: true }, async (c) => {
        const own = { own: [W1] };
        const h = await harness(c, own);
        expect((await h.planApply(sha, head([], own), head([shop, W1], own))).result!.failed).toEqual([]);
        h.state.files.set(`rollout/${W1}.json`, bad);
        expect(await h.clear(shop, head([], own))).toMatchObject({ outcome: "cleared", nodes: 1 });
        expect(h.state.files.get(`rollout/${W1}.json`)).toBe(bad);
        expect((await journalOf(h))!.agents[shop]).toMatchObject({ reinstall: true, credentialGeneration: 1 });
      });
    });

    it("refuses, changing nothing, a service with no agent in Monitoring state", async () => {
      await runtime({ bindings: bindingsOf(workerConfigJson(empty), []), unavailable: true }, async (c) => {
        const h = await harness(c);
        const files = structuredClone([...h.state.files]);
        expect(await h.clear(shop)).toMatchObject({ outcome: "refused", reason: CLEAR_REFUSED.empty });
        expect([...h.state.files]).toEqual(files);
      });
    });

    /** A half-switched cohort, then a reviewed opt-out of W1 recorded over it: apply holds that removal behind the switch. */
    async function stuckWithOptOut(h: Harness, c: Client) {
      await stuck["a half-switched cohort (one member switched, the next cancelled during its install)"]!.make(h, c);
      h.control.dead = false;
      const recorded = await h.planApply("a".repeat(40), head([W1]), head());
      expect(recorded.result!.failed.map((f) => f.error)).toEqual([expect.stringContaining("switch unresolved")]);
      expect((await journalOf(h))!.agents[W1]).toMatchObject({ tombstone: true, transition: expect.anything() });
      // Held: a later apply of the same head settles nothing.
      expect((await h.planApply("b".repeat(40), head([W1]), head([W1]))).result!.failed).toHaveLength(1);
    }

    it("carries a recorded opt-out through the reset: the next apply removes that node normally and reinstalls the rest", async () => {
      await runtime({ bindings: bindingsOf(workerConfigJson(empty), []), unavailable: true }, async (c) => {
        const h = await harness(c);
        await stuckWithOptOut(h, c);
        expect(await h.clear(shop, head([W1]))).toMatchObject({ outcome: "cleared", nodes: 2 });
        expect((await journalOf(h))!.agents[W1]).toEqual({ managed: true, service: shop, credentialGeneration: 1, reinstall: true, tombstone: true });
        h.events.length = 0;
        const r = await h.planApply("c".repeat(40), head([W1]), head([W1]));
        expect(changeRows(r.plan.ops)).toEqual([[shop, "create"], [W1, "delete"]]);
        expect(r.result!.failed).toEqual([]);
        expect(h.events).toEqual(expect.arrayContaining([`ssh install ${shop}`, "worker activate", `ssh remove ${W1}`]));
        expect(h.running.has(W1)).toBe(false);
        expect(h.unexpected).toEqual([]);
        const j = (await journalOf(h))!;
        expect(j.agents[W1]).toMatchObject({ tombstone: true, cleanup: "retained" });
        expect(j.agents[W1]).not.toHaveProperty("reinstall");
        expect(j.agents[shop]).toMatchObject({ credentialGeneration: 1, deployed: expect.anything() });
        expect(j.agents[shop]).not.toHaveProperty("reinstall");
      });
    });

    it("carries a recorded opt-out through the reset: when head opts the node in again, the next apply cancels it and reinstalls every node", async () => {
      await runtime({ bindings: bindingsOf(workerConfigJson(empty), []), unavailable: true }, async (c) => {
        const h = await harness(c);
        await stuckWithOptOut(h, c);
        // Head opts W1 in again while the service is stuck: the re-opt-in waits with its service (held per service, not
        // the run), so the tombstone is neither cancelled nor run, and the service's row still names the stuck switch.
        h.events.length = 0;
        const held = await h.planApply("c".repeat(40), head(), head([W1]));
        expect(changeRows(held.plan.ops).filter(([, action]) => action !== "update")).toEqual([]);
        expect(held.result!.failed.map((f) => f.error)).toEqual([expect.stringContaining("switch unresolved")]);
        expect(h.events.filter((e) => !e.startsWith("ssh status"))).toEqual([]);
        expect((await journalOf(h))!.agents[W1]).toMatchObject({ tombstone: true });
        expect(await h.clear(shop, head())).toMatchObject({ outcome: "cleared", nodes: 2 });
        h.events.length = 0;
        const r = await h.planApply("d".repeat(40), head(), head());
        expect(r.result!.failed).toEqual([]);
        expect(h.events).toEqual(expect.arrayContaining([`ssh install ${shop}`, `ssh install ${W1}`, "worker activate"]));
        expect(h.events.filter((e) => e.startsWith("ssh remove"))).toEqual([]);
        expect(h.unexpected).toEqual([]);
        const j = (await journalOf(h))!;
        for (const node of [shop, W1]) {
          expect(j.agents[node]).toMatchObject({ credentialGeneration: 1, deployed: expect.anything() });
          expect(j.agents[node]).not.toHaveProperty("tombstone");
          expect(j.agents[node]).not.toHaveProperty("reinstall");
        }
        expect((await h.planApply("e".repeat(40), head(), head())).result?.failed ?? []).toEqual([]);
      });
    });

    it("refuses on a CAS conflict: an apply wrote the service's journal after the reset read it", async () => {
      await runtime({ bindings: bindingsOf(workerConfigJson(empty), []), unavailable: true }, async (c) => {
        const h = await harness(c);
        await cancelAt(h, shop, () => h.planApply(sha, head([W1]), head([shop, W1])));
        const path = `rollout/${shop}.json`;
        // Between the reset's read and its write (while it reads the nodes), an apply writes the journal.
        h.control.onStatus = () => {
          h.control.onStatus = undefined;
          const j = JSON.parse(h.state.files.get(path)!);
          j.revision++;
          h.state.files.set(path, JSON.stringify(j));
        };
        const commits = h.state.commits.length;
        expect(await h.clear(shop, head([W1]))).toMatchObject({ outcome: "refused", reason: CLEAR_REFUSED.changed });
        expect(h.state.commits.length).toBe(commits);
        expect((await journalOf(h))!.agents[shop]!.transition).toMatchObject({ generation: 1 });
      });
    });

    it("contains an unresendable pending activation to its own service: the other service installs, the run still fails", async () => {
      await runtime({ bindings: bindingsOf(workerConfigJson(empty), []), unavailable: true }, async (c) => {
        // Two services: shop's (shop) and worker-1's own (W1). shop's activation is lost on the way.
        const h = await harness(c, { own: [W1] });
        const own = { own: [W1] };
        h.control.dropActivate = true;
        await h.planApply(sha, head([W1], own), head([shop, W1], own));
        expect((await journalOf(h))!.pending).toMatchObject({ generation: 1, approvedSha: sha });
        h.control.dropActivate = false;
        // The later commit changes shop's settings: it no longer wants the pending slot, so the pass cannot resend it.
        const next = head([], own);
        const shopFile = next.droplets.find((d) => d.file.name === shop)!.file;
        shopFile.monitoring = { ...(shopFile.monitoring as object), checks: { http_5xx: { min_errors: 9 } } } as typeof shopFile.monitoring;
        const shopSlots = () => h.serving().config.services.filter((x) => x.service === shop);
        const shopKeys = () => h.serving().verifiers.filter((k) => k.service === shop);
        const before = { slots: structuredClone(shopSlots()), keys: structuredClone(shopKeys()) };
        h.events.length = 0;
        const later = await h.planApply(sha2, next, head([W1], own));
        expect(triggers(later.plan.ops)).toEqual([["agent-installation", W1, "create", "approved agent change"],
          ["monitoring-worker", shop, "update", DUE.pending(1)]]);
        // W1's own service installs; shop's row fails and keeps the run failing.
        expect(later.result!.applied.map((op) => [op.kind, op.key])).toEqual([["agent-installation", W1]]);
        expect(later.result!.failed.map((f) => [f.op.kind, f.op.key, f.error])).toEqual([["monitoring-worker", shop,
          `activation pending: still unresolved after this run (${NOT_WANTED}); see the runbook's "If an agent rollout stops midway"`]]);
        expect(h.events.filter((e) => e.startsWith("ssh"))).toEqual([`ssh status ${W1}`, `ssh install ${W1}`]);
        expect(h.events.filter((e) => e.startsWith("worker activate"))).toEqual(["worker activate"]);
        // shop's slots and verifiers are carried byte for byte; its row stays pending; W1 is committed.
        expect(shopSlots()).toEqual(before.slots);
        expect(shopKeys()).toEqual(before.keys);
        expect((await journalOf(h))!.pending).toMatchObject({ generation: 1, approvedSha: sha });
        expect(await c.status(W1)).toMatchObject({ generation: 1, candidate: null });
        // The runbook's procedure: revert shop's later change so main's head wants the pending slot again. Its apply
        // sends the activation on the agents' evidence and settles it; then nothing is held or due.
        await h.tick(24 * 60 * 60_000);
        h.events.length = 0;
        const sha3 = "f".repeat(40);
        const reverted = await h.planApply(sha3, head([], own), next);
        expect(reverted.result!.failed).toEqual([]);
        expect(reverted.result!.applied.map((op) => [op.kind, op.key])).toEqual([["monitoring-worker", shop]]);
        expect(h.events.filter((e) => e.startsWith("worker activate"))).toEqual(["worker activate"]);
        expect((await journalOf(h))!.pending).toBeUndefined();
        expect(await journalOf(h)).toMatchObject({ committed: { generation: 1 } });
        const after = await h.planApply(sha3, head([], own), head([], own), { mode: "check" });
        expect(triggers(after.plan.ops)).toEqual([]);
        expect(held(after.plan.ops)).toEqual([]);
        expect(h.unexpected).toEqual([]);
      });
    });

    it("contains a resend that does not land to its own service: the other service's Worker change lands, the run still fails", async () => {
      await runtime({ bindings: bindingsOf(workerConfigJson(empty), []), unavailable: true }, async (c) => {
        // Two services: shop's (shop) and worker-1's own (W1). shop's activation is held while closing out.
        const h = await harness(c, { own: [W1] });
        const own = { own: [W1] };
        h.control.closingOut = true;
        h.control.clock = true;
        await h.planApply(sha, head([W1], own), head([shop, W1], own));
        expect((await journalOf(h))!.pending).toMatchObject({ generation: 1, approvedSha: sha, closeOutProofs: expect.any(Object) });
        // A later commit, a day later: OneUptime is still unreachable, so shop's resend (which this commit may send:
        // it wants that exact slot) is held again. W1's own service installs and activates meanwhile.
        h.control.closingOut = shop;
        await h.tick(24 * 60 * 60_000);
        const shopSlots = () => h.serving().config.services.filter((x) => x.service === shop);
        const shopKeys = () => h.serving().verifiers.filter((k) => k.service === shop);
        const before = { slots: structuredClone(shopSlots()), keys: structuredClone(shopKeys()) };
        h.events.length = 0;
        const later = await h.planApply(sha2, head([], own), head([W1], own));
        expect(triggers(later.plan.ops)).toEqual([["agent-installation", W1, "create", "approved agent change"],
          ["monitoring-worker", shop, "update", DUE.pending(1)]]);
        expect(later.result!.applied.map((op) => [op.kind, op.key])).toEqual([["agent-installation", W1]]);
        expect(later.result!.failed.map((f) => [f.op.kind, f.op.key, f.error])).toEqual([["monitoring-worker", shop,
          `activation pending: still unresolved after this run (the activation has not landed: the Worker pass resends its journaled activation); see the runbook's "If an agent rollout stops midway"`]]);
        expect(h.events.filter((e) => e.startsWith("worker activate (closing out)")).length).toBeGreaterThan(0);
        expect(h.events.filter((e) => e === "worker activate")).toEqual(["worker activate"]); // W1's own.
        expect(shopSlots()).toEqual(before.slots);
        expect(shopKeys()).toEqual(before.keys);
        expect((await journalOf(h))!.pending).toMatchObject({ generation: 1, approvedSha: sha, closeOutProofs: expect.any(Object) });
        expect(await c.status(W1)).toMatchObject({ generation: 1, candidate: null });
        // OneUptime answers again: the next apply resends shop's switch and settles it.
        h.control.closingOut = false;
        await h.tick(60_000);
        h.events.length = 0;
        const settled = await h.planApply(sha2, head([], own), head([], own));
        expect(settled.result!.failed).toEqual([]);
        expect(settled.result!.applied.map((op) => [op.kind, op.key])).toEqual([["monitoring-worker", shop]]);
        expect((await journalOf(h))!.pending).toBeUndefined();
        const after = await h.planApply(sha2, head([], own), head([], own), { mode: "check" });
        expect(triggers(after.plan.ops)).toEqual([]);
        expect(held(after.plan.ops)).toEqual([]);
        expect(h.unexpected).toEqual([]);
      });
    });

    /** The Cloudflare step of a later apply: it attaches and records a new installer grant for the opted-in node. */
    const attachGrant = async (h: Awaited<ReturnType<typeof harness>>, node: string) => {
      const i = h.cfApps.findIndex((a) => a.id === `app-${label(node)}`);
      h.cfApps[i] = sshApp(node, head().account.cloudflare.zones);
      await h.state.transaction((tx) => tx.put(installerFile(node), { v: 1, node, appId: `app-${label(node)}`, policyId: POLICY_ID, principalId: tokenId, attached: true, revoked: false }));
    };

    it.each([
      ["before the SSH remove", "quiesced", (h: Awaited<ReturnType<typeof harness>>, on: boolean) => { h.control.failRemoveOf = on ? W1 : ""; }],
      ["at the cut-off", "quiescing", (h: Awaited<ReturnType<typeof harness>>, on: boolean) => { h.control.failUpload = on; }],
      ["at the grant detach", "node-revoked", (h: Awaited<ReturnType<typeof harness>>, on: boolean) => { h.control.failDetach = on; }],
    ] as const)("finishes a removal interrupted %s when its node is opted in again, then the next apply reinstalls it", async (_name, stage, fail) => {
      await runtime({ bindings: bindingsOf(workerConfigJson(empty), []), unavailable: true }, async (c) => {
        const h = await harness(c);
        expect((await h.planApply(sha, head(), head([shop, W1]))).result!.failed).toEqual([]);
        const old = h.running.get(W1)!.token;
        fail(h, true);
        expect((await h.planApply(sha2, head([W1]), head())).result!.failed.map((f) => f.op.key)).toEqual([W1]);
        fail(h, false);
        expect((await journalOf(h))!.agents[W1]).toMatchObject({ tombstone: true, cleanup: stage });

        // Opted in again: this run finishes the removal, with its grant still usable, and installs nothing on the node.
        h.events.length = 0;
        const again = "a".repeat(40), check = await h.planApply(again, head(), head([W1]), { mode: "check" });
        const r = await h.planApply(again, head(), head([W1]));
        expect(r.ready).toEqual(check.ready);
        expect(r.ready.map((op) => [op.key, op.action, op.reason])).toEqual([[W1, "delete", "finishing the removal before reinstalling"]]);
        expect(r.result!.failed).toEqual([]);
        expect(h.events.filter((e) => e.startsWith("ssh "))).toEqual(stage === "node-revoked" ? [] : [`ssh remove ${W1}`]);
        expect(h.events).toContain(`access detach app-${label(W1)}`);
        expect((await journalOf(h))!.agents[W1]).toMatchObject({ cleanup: "retained" });
        expect(await h.state.read(installerFile(W1))).toBeUndefined();

        // The next apply installs it fresh: a new grant, a new token, a new generation.
        await attachGrant(h, W1);
        h.events.length = 0;
        const next = await h.planApply("b".repeat(40), head(), head());
        expect(changeRows(next.plan.ops)).toEqual([[W1, "create"]]);
        expect(next.result!.failed).toEqual([]);
        expect(h.events).toEqual(expect.arrayContaining([`ssh install ${W1}`, "worker activate"]));
        expect(h.running.get(W1)!.token).not.toBe(old);
        expect((await journalOf(h))!.agents[W1]).toMatchObject({ deployed: expect.anything() });
        expect((await journalOf(h))!.agents[W1]).not.toHaveProperty("cleanup");
        expect((await h.planApply("c".repeat(40), head(), head(), { mode: "check" })).ready).toEqual([]);
        expect(h.unexpected).toEqual([]);
      });
    });

    it.each(["quiescing", "quiesced"] as const)("finishes the removal of a one-node service's root opted in again (%s), while another service installs in the same run", async (stage) => {
      await runtime({ bindings: bindingsOf(workerConfigJson(empty), []), unavailable: true }, async (c) => {
        const own = { own: [W1] };
        const h = await harness(c, own);
        expect((await h.planApply(sha, head([W1], own), head([shop, W1], own))).result!.failed).toEqual([]);
        // quiescing: the Worker's retirement of the service failed, so it still serves the root.
        if (stage === "quiescing") h.control.failUpload = true; else h.control.failRemoveOf = shop;
        expect((await h.planApply(sha2, head([shop, W1], own), head([W1], own))).result!.failed.map((f) => f.op.key)).toEqual([shop]);
        h.control.failUpload = false;
        h.control.failRemoveOf = "";
        expect((await journalOf(h))!.agents[shop]).toMatchObject({ tombstone: true, cleanup: stage });

        h.events.length = 0;
        const r = await h.planApply("a".repeat(40), head([], own), head([shop, W1], own));
        expect(changeRows(r.plan.ops)).toEqual([[shop, "delete"], [W1, "create"]]);
        expect(r.result!.failed).toEqual([]);
        expect(h.events).toEqual(expect.arrayContaining([`ssh install ${W1}`, "worker activate", `ssh remove ${shop}`]));
        expect(h.events).not.toContain(`ssh install ${shop}`);
        expect(await c.status(shop)).toMatchObject({ generation: null });
        expect((await journalOf(h, W1))!.committed).toBeDefined();

        await attachGrant(h, shop);
        const next = await h.planApply("b".repeat(40), head([], own), head([], own));
        expect(changeRows(next.plan.ops)).toEqual([[shop, "create"]]);
        expect(next.result!.failed).toEqual([]);
        expect(await c.status(shop)).toMatchObject({ generation: expect.any(Number), candidate: null });
        expect(h.unexpected).toEqual([]);
      });
    });

    /** Both nodes of a two-node service opted out, its retirement stalled closing out: the root's removal has begun, its sibling's has not. */
    const stalledRetirement = async (h: Awaited<ReturnType<typeof harness>>, c: Client) => {
      const off = head([shop, W1]);
      expect((await h.planApply(sha, head(), off)).result!.failed).toEqual([]);
      const high = (await c.status(shop)).highWater;
      h.control.clock = true;
      h.control.revokeClosingOut = Number.POSITIVE_INFINITY;
      expect((await h.planApply(sha2, off, head())).result!.failed.map((f) => f.op.key)).toEqual([shop]);
      h.control.revokeClosingOut = 0;
      expect(await journalOf(h)).toMatchObject({ retiring: { generation: high + 1 }, agents: { [shop]: { tombstone: true, cleanup: "quiescing" }, [W1]: { tombstone: true } } });
      expect((await journalOf(h))!.agents[W1]).not.toHaveProperty("cleanup");
      expect(h.serving().config.tombstones).toEqual([{ service: shop, generation: high + 1 }]);
      return { off, high };
    };
    /** The retirement settled and the service was installed afresh, with nothing left due. */
    const servedAfresh = async (h: Awaited<ReturnType<typeof harness>>, c: Client, high: number) => {
      const status = await c.status(shop);
      expect(status.generation).toBeGreaterThan(high + 1);
      expect(h.serving().config.tombstones.filter((t) => t.generation >= status.generation!)).toEqual([]);
      const j = (await journalOf(h))!;
      expect(j).toMatchObject({ committed: { generation: status.generation }, agents: { [shop]: { deployed: expect.anything() }, [W1]: { deployed: expect.anything() } } });
      expect(j.retiring).toBeUndefined();
      expect((await h.planApply("e".repeat(40), head(), head(), { mode: "check" })).ready).toEqual([]);
      expect(h.unexpected).toEqual([]);
    };

    it("every node opts out, the retirement stalls closing out, then they opt back in: the removals finish and retire it, the next apply reinstalls it", async () => {
      await runtime({ bindings: bindingsOf(workerConfigJson(empty), []), unavailable: true }, async (c) => {
        const h = await harness(c);
        const { off, high } = await stalledRetirement(h, c);
        // The root can only leave with the service, so its sibling's recorded opt-out is finished with it, not cancelled.
        const back = await h.planApply("a".repeat(40), head(), off);
        expect(back.ready.map((op) => [op.key, op.action, op.reason])).toEqual([[shop, "delete", "finishing the removal before reinstalling"],
          [W1, "delete", "finishing the removal before reinstalling"]]);
        expect(back.result!.failed).toEqual([]);
        expect(back.result!.applied.map((op) => op.key).sort()).toEqual([shop, W1].sort());
        expect(await c.status(shop)).toMatchObject({ generation: null, candidate: null });
        // The next apply installs both afresh: it records the landed retirement first (its receipt and mark dropped).
        await attachGrant(h, shop);
        await attachGrant(h, W1);
        const next = await h.planApply("b".repeat(40), head(), head());
        expect(changeRows(next.plan.ops)).toEqual([[shop, "create"], [W1, "create"]]);
        expect(next.result!.failed).toEqual([]);
        await servedAfresh(h, c, high);
      });
    });

    it("the root's removal finished and its sibling's did not, then both opt back in: one apply finishes the sibling and installs the root, the next installs the sibling", async () => {
      await runtime({ bindings: bindingsOf(workerConfigJson(empty), []), unavailable: true }, async (c) => {
        const h = await harness(c), off = head([shop, W1]);
        expect((await h.planApply(sha, head(), off)).result!.failed).toEqual([]);
        const high = (await c.status(shop)).highWater;
        h.control.failRemoveOf = W1;
        expect((await h.planApply(sha2, off, head())).result!.failed.map((f) => f.op.key)).toEqual([W1]);
        h.control.failRemoveOf = "";
        expect((await journalOf(h))!.agents).toMatchObject({ [shop]: { cleanup: "retained" }, [W1]: { cleanup: "quiesced" } });
        await attachGrant(h, shop);
        const back = await h.planApply("a".repeat(40), head(), off);
        expect(changeRows(back.plan.ops)).toEqual([[shop, "create"], [W1, "delete"]]);
        expect(back.result!.failed).toEqual([]);
        await attachGrant(h, W1);
        const next = await h.planApply("b".repeat(40), head(), head());
        expect(changeRows(next.plan.ops)).toEqual([[W1, "create"]]);
        expect(next.result!.failed).toEqual([]);
        await servedAfresh(h, c, high);
      });
    });

    it.each(["opted out", "opted back in"] as const)("a service reset over a stalled retirement keeps its mark, and the next apply settles it (%s)", async (now) => {
      await runtime({ bindings: bindingsOf(workerConfigJson(empty), []), unavailable: true }, async (c) => {
        const h = await harness(c);
        const { off, high } = await stalledRetirement(h, c);
        expect(await h.clear(shop)).toMatchObject({ outcome: "cleared", nodes: 2 });
        expect(await journalOf(h)).toMatchObject({ retiring: { generation: high + 1 }, committed: { generation: 1 } });
        const infra = now === "opted out" ? off : head();
        const r = await h.planApply("a".repeat(40), infra, off);
        expect(r.result!.failed).toEqual([]);
        expect(await c.status(shop)).toMatchObject({ generation: null, candidate: null });
        // Out: the follow-up row records it. Back in: the reinstall does, then serves the service again.
        if (now === "opted back in") { await attachGrant(h, shop); await attachGrant(h, W1); }
        const next = await h.planApply("b".repeat(40), infra, infra);
        expect(next.result!.failed).toEqual([]);
        if (now === "opted back in") return servedAfresh(h, c, high);
        expect(next.ready.map((op) => [op.key, op.reason])).toEqual([[shop, DUE.retire]]);
        const j = (await journalOf(h))!;
        expect(j.retiring).toBeUndefined();
        expect(j.committed).toBeUndefined();
        expect((await h.planApply("c".repeat(40), infra, infra, { mode: "check" })).ready).toEqual([]);
        expect(h.unexpected).toEqual([]);
      });
    });

    it("holds a re-opted-in node's removal under way when its installer grant was revoked by hand, and reattaches nothing", async () => {
      await runtime({ bindings: bindingsOf(workerConfigJson(empty), []), unavailable: true }, async (c) => {
        const h = await harness(c);
        expect((await h.planApply(sha, head(), head([shop, W1]))).result!.failed).toEqual([]);
        h.control.failRemoveOf = W1;
        await h.planApply(sha2, head([W1]), head());
        h.control.failRemoveOf = "";
        const app = h.cfApps.find((a) => a.id === `app-${label(W1)}`)!;
        app.policies = app.policies!.filter((p) => p.id !== POLICY_ID);
        const before = await h.state.read(installerFile(W1));
        const r = await h.planApply("a".repeat(40), head(), head([W1]));
        expect(r.ready).toEqual([]);
        expect(r.plan.ops.find((op) => op.key === W1)!.reason).toContain("emergency revocation");
        expect((await journalOf(h))!.agents[W1]).toMatchObject({ cleanup: "quiesced" });
        expect(await h.state.read(installerFile(W1))).toEqual(before);
      });
    });

    it("plans no agent change while oneuptime.mode is observe, as the applier holds every one", async () => {
      await runtime({ bindings: bindingsOf(workerConfigJson(empty), []), unavailable: true }, async (c) => {
        const h = await harness(c);
        const infra = head();
        infra.account.oneuptime = { ...infra.account.oneuptime!, mode: "observe" };
        const r = await h.planApply(sha, infra, head([shop, W1]));
        expect(r.ready).toEqual([]);
        for (const op of r.plan.ops) expect(op.reason).toContain(APPLIER_HELD.observe);
        expect((await r.deps.applier!({ desired: desiredOf(infra), ops: [] })).held).toBe(APPLIER_HELD.observe);
      });
    });

    it.each(["", ", retired before the journal had a mark", ", once the retirement can be recorded"])("installs a one-node service again after a finished opt-out retired it%s", async (how) => {
      await runtime({ bindings: bindingsOf(workerConfigJson(empty), []), unavailable: true }, async (c) => {
        const h = await harness(c);
        const on = head([W1]), off = head([shop, W1]);
        expect((await h.planApply(sha, on, off)).result!.failed).toEqual([]);
        expect((await h.planApply(sha2, off, on)).result!.failed).toEqual([]);
        expect(await c.status(shop)).toMatchObject({ generation: null });
        await attachGrant(h, shop);
        if (how.includes("had a mark")) {
          const { retiring: _mark, ...rest } = (await journalOf(h))!;
          await h.state.transaction((tx) => tx.put(`rollout/${shop}.json`, rest));
        }
        if (how.includes("can be recorded")) {
          // The record fails: the service is not deployed over its stale receipt, and the node is not touched.
          h.state.beforeCommit = (staged) => {
            const t = staged.get(`rollout/${shop}.json`);
            if (t && !JSON.parse(t).committed) throw new Error("simulated write failure");
          };
          h.events.length = 0;
          const lost = await h.planApply("9".repeat(40), on, off);
          delete h.state.beforeCommit;
          expect(lost.result!.failed).toEqual([]);
          expect(lost.result!.skipped.map((x) => [x.op.key, x.reason])).toContainEqual([shop,
            "held: its service's earlier retirement landed, but the journal did not record it (unknown); the next apply tries again"]);
          expect((await journalOf(h))!.agents[shop]).toMatchObject({ cleanup: "retained", tombstone: true });
          expect(h.events.filter((e) => e.startsWith("ssh install") || e === "worker activate")).toEqual([]);
          expect(await c.status(shop)).toMatchObject({ generation: null, candidate: null });
        }
        const r = await h.planApply("a".repeat(40), on, how.includes("can be recorded") ? on : off);
        expect(changeRows(r.plan.ops)).toEqual([[shop, "create"]]);
        expect(r.result!.failed).toEqual([]);
        expect((await c.status(shop)).generation).toBeGreaterThan(1);
        expect((await journalOf(h))!.retiring).toBeUndefined();
        expect((await h.planApply("b".repeat(40), on, on, { mode: "check" })).ready).toEqual([]);
        expect(h.unexpected).toEqual([]);
      });
    });

    it("reports a state read that fails after the pass resent an activation on that service's row, never as a held run", async () => {
      await runtime({ bindings: bindingsOf(workerConfigJson(empty), []), unavailable: true }, async (c) => {
        const h = await harness(c), on = head([W1]);
        h.control.closingOut = true;
        await h.planApply(sha, on, head([shop, W1]));
        expect((await journalOf(h))!.pending).toBeDefined();
        h.control.closingOut = false;
        await h.tick(60_000);
        h.events.length = 0;
        // The resend lands; the second journal read after it (the one that would settle the row) fails, then reads work again.
        let after = 0;
        const state = new Proxy(h.state, { get: (target, prop) => {
          const v = Reflect.get(target, prop) as unknown;
          if (prop !== "transaction") return typeof v === "function" ? v.bind(target) : v;
          return (body: Parameters<MemState["transaction"]>[0]) => h.events.includes("worker activate") && ++after === 2
            ? Promise.reject(new Error("simulated read failure")) : target.transaction(body);
        } });
        const r = await h.planApply(sha2, on, on, { seams: { state: async () => state } });
        expect(after).toBeGreaterThanOrEqual(2);
        expect(r.result!.skipped.filter((x) => x.reason.includes("could not be built"))).toEqual([]);
        expect(r.result!.failed.map((f) => [f.op.key, f.error])).toEqual([[shop, expect.stringContaining("Monitoring state could not be read")]]);
        // The next apply settles it from the journal.
        expect((await h.planApply(sha2, on, on)).result!.failed).toEqual([]);
        expect((await journalOf(h))!.pending).toBeUndefined();
      });
    });

    it("a forget-only run: the plan's record op forgets a gone node's retained-data marker, with no SSH and no activation", async () => {
      await runtime({ bindings: bindingsOf(workerConfigJson(empty), []), unavailable: true }, async (c) => {
        const h = await harness(c);
        // Installed, then W1 removed through the real path: its recordings are kept, so a retained-data marker is left.
        expect((await h.planApply(sha, head(), head([shop, W1]))).result!.failed).toEqual([]);
        expect((await h.planApply(sha2, head([W1]), head())).result!.failed).toEqual([]);
        expect((await journalOf(h))!.agents[W1]).toMatchObject({ cleanup: "retained", retained: true });
        // W1's droplet is gone since: nothing else changes.
        const infra = head([W1]);
        infra.droplets = infra.droplets.filter((d) => d.file.name !== W1);
        h.events.length = 0;
        const check = await h.planApply(sha2, infra, infra, { mode: "check" });
        expect(triggers(check.plan.ops)).toEqual([["agent-record", W1, "delete", DUE.forget]]);
        const r = await h.planApply(sha2, infra, infra);
        expect(triggers(r.plan.ops)).toEqual(triggers(check.plan.ops));
        expect(r.result!.failed).toEqual([]);
        expect(r.result!.applied.map((op) => [op.kind, op.key])).toEqual([["agent-record", W1]]);
        expect(r.result!.skipped.filter((x) => x.op.key === W1)).toEqual([]);
        expect(Object.keys((await journalOf(h))!.agents)).toEqual([shop]);
        // The Worker pass only releases the rollback slot the last commit left (its own housekeeping): no activation.
        expect(h.events.filter((e) => !e.startsWith("commit"))).toEqual(["worker upload", "worker promote"]);
        expect(triggers((await h.planApply(sha2, infra, infra, { mode: "check" })).plan.ops)).toEqual([]);
        expect(h.unexpected).toEqual([]);
      });
    });

    it("a tombstone-cancel-only run: a node opted in again with its agent unchanged keeps it, through the plan's record op", async () => {
      await runtime({ bindings: bindingsOf(workerConfigJson(empty), []), unavailable: true }, async (c) => {
        const h = await harness(c);
        const infra = head([W1]);
        const installed = await h.planApply(sha, infra, head([shop, W1]));
        expect(installed.result!.applied.map((op) => op.key)).toEqual([shop]);
        // An earlier opt-out recorded the tombstone, and its removal was held before any teardown; now re-opted in.
        const file = (await journalOf(h))!;
        await h.state.transaction(async (tx) => tx.put(`rollout/${shop}.json`, { ...file, agents: { [shop]: { ...file.agents[shop]!, tombstone: true } } }));
        h.events.length = 0;
        const r = await h.planApply(sha2, infra, infra);
        expect(triggers(r.plan.ops)).toEqual([["agent-record", shop, "update", DUE.cancel]]);
        expect(r.result!.failed).toEqual([]);
        expect(r.result!.applied.map((op) => [op.kind, op.key])).toEqual([["agent-record", shop]]);
        expect((await journalOf(h))!.agents[shop]!.tombstone).toBeUndefined();
        expect(h.events.filter((e) => e.startsWith("ssh") || e.startsWith("access"))).toEqual([]);
        expect(triggers((await h.planApply(sha2, infra, infra, { mode: "check" })).plan.ops)).toEqual([]);
        expect(h.unexpected).toEqual([]);
      });
    });

    it("a planned attach that did not happen holds only that node's service; a node the plan attaches no grant for is held, saying when it installs", async () => {
      await runtime({ bindings: bindingsOf(workerConfigJson(empty), []), unavailable: true }, async (c) => {
        const h = await harness(c);
        const names = [shop, W1];
        await noGrant(h, names);
        // The Cloudflare stage failed before attaching: the applier's fresh read finds no grant.
        const r = await h.planApply(sha, head(), head(names), { seams: { installerReads: await cloudflareRound(h, names) } });
        expect(changeRows(r.plan.ops)).toEqual(names.map((n) => [n, "create"]));
        expect(r.result!.applied).toEqual([]);
        expect(r.result!.skipped.map((x) => x.reason)).toEqual(names.map((n) =>
          `held: the planned create (install 1.2.3) of ${n} is not in the approved agent plan at apply time: agent is outside the ready, allowed installer scope`));
        expect(h.events.filter((e) => e.startsWith("ssh"))).toEqual([]);
        // A round whose Cloudflare plan attaches no grant (say it is held there): no change op, and the row says why.
        const none = await h.planApply(sha, head(), head(names), { seams: { installerReads: await cloudflareRound(h, []) } });
        expect(none.ready).toEqual([]);
        for (const op of none.plan.ops.filter((x) => x.kind === "agent-installation")) {
          expect(op.reason).toMatch(/no installer grant on the node yet: it installs in the apply whose Cloudflare plan attaches the grant: would install/);
        }
      });
    });
  });
});
