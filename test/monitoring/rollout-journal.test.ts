import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import type { AgentApplyDeps, ApplyEnrollment } from "../../src/monitoring/apply-agents.js";
import type { ActivationJournal, PendingActivation } from "../../src/monitoring/worker-deploy.js";
import { openRolloutJournal, type RolloutStorage } from "../../src/monitoring/rollout-journal.js";

const service = "shop.example", sibling = "jobs.example", retired = "old.example";
const approvedSha = "a".repeat(40), otherSha = "b".repeat(40);
const activation: PendingActivation = { service, generation: 7, hash: "c".repeat(64), previous: null, previousHash: null, approvedSha };
const next = { ...activation, generation: 8, hash: "d".repeat(64), previous: 7, previousHash: activation.hash };
const base = { managed: true, service, credentialGeneration: 2 };
function member(node: string, digit: string, generation = 7) {
  const deployed = { version: "1.2.0", configHash: digit.repeat(64) };
  const ready = { ...deployed, bootId: `boot-${digit}`, active: true };
  return { node, expected: { generation, candidate: deployed, startedAt: 100 },
    entry: { ...base, deployed, ready, heartbeat: { ...deployed, bootId: ready.bootId, at: 120, authenticated: true } } };
}
const a = member(service, "1"), b = member(sibling, "2");
const cohort = { service, generation: 7, approvedSha, members: [a, b] };
const attempt = (m: typeof a) => ({ ...base, transition: m.expected });

// The only double is the transaction boundary. SQLite, not a JS map, commits or rolls back writes.
const connections = new Set<DatabaseSync>();
afterEach(() => { for (const db of connections) db.close(); connections.clear(); });
function local(path = ":memory:") {
  const db = new DatabaseSync(path);
  connections.add(db);
  db.exec("CREATE TABLE IF NOT EXISTS kv (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
  const read = db.prepare("SELECT value FROM kv WHERE key = ?");
  const write = db.prepare("INSERT OR REPLACE INTO kv VALUES (?, ?)");
  return {
    db, fail: "" as "" | "get" | "put" | "ack",
    close() { db.close(); connections.delete(db); },
    async transaction<T>(body: Parameters<RolloutStorage["transaction"]>[0]): Promise<T> {
      db.exec("BEGIN IMMEDIATE");
      let result;
      try {
        result = await body({
          get: async (key) => {
            if (this.fail === "get") throw Error("private storage details");
            const row = read.get(key);
            return row && JSON.parse(String(row.value));
          },
          put: async (key, value) => {
            write.run(key, JSON.stringify(value));
            if (this.fail === "put") throw Error("unavailable");
          },
        });
        db.exec("COMMIT");
      } catch (e) { db.exec("ROLLBACK"); throw e; }
      if (this.fail === "ack") throw Error("reply lost");
      return result as T;
    },
  };
}
const roster = (storage: RolloutStorage, instanceIds?: ReadonlyMap<string, number>) => [{ service, storage, nodes: [service, sibling], instanceIds }];
const open = (storage: RolloutStorage, sha = approvedSha, ids?: ReadonlyMap<string, number>) => openRolloutJournal(sha, roster(storage, ids));
const boundIds = new Map([[service, 101], [sibling, 102]]);
const replacementIds = new Map([[service, 103], [sibling, 102]]);
async function prepared(storage: RolloutStorage, ids?: ReadonlyMap<string, number>) {
  const session = await open(storage, approvedSha, ids);
  const inventory: AgentApplyDeps["inventory"] = session.inventory;
  const journal: ActivationJournal = session.journal;
  await inventory.save(service, attempt(a));
  await inventory.save(sibling, attempt(b));
  await journal.begin(activation);
  return session;
}
async function committed(storage: RolloutStorage, ids?: ReadonlyMap<string, number>) {
  const session = await prepared(storage, ids);
  expect(await session.inventory.commitCohort(cohort)).toBe("committed");
  return open(storage, approvedSha, ids);
}

describe("instance-bound journal", () => {
  it("writes the trusted ID with the first enrollment and returns only a detached opening snapshot", async () => {
    const storage = local(), ids = new Map(boundIds), session = await open(storage, approvedSha, ids);
    expect(session.instanceIds).toEqual(new Map());
    // Changes to the caller's map do not change this session's trusted authority.
    ids.set(service, 103);
    const forged = { ...attempt(a), instanceId: 104 };
    await expect(session.inventory.save(service, forged)).rejects.toThrow();
    storage.fail = "put";
    await expect(session.inventory.save(service, attempt(a))).rejects.toThrow();
    storage.fail = "";
    expect((await open(storage, approvedSha, boundIds)).instanceIds).toEqual(new Map());
    storage.fail = "ack";
    await expect(session.inventory.save(service, attempt(a))).rejects.toThrow();
    storage.fail = "";
    const retry = await open(storage, approvedSha, boundIds);
    expect(retry.instanceIds).toEqual(new Map([[service, 101]]));
    expect(retry.observed).toEqual(new Map([[service, attempt(a)]]));
    expect(session.instanceIds).toEqual(new Map());
  });

  it.each([0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1, NaN, Infinity, 102])("rejects invalid or duplicate roster ID %s", async id => {
    await expect(open(local(), approvedSha, new Map([[service, id], [sibling, 102]]))).rejects.toThrow();
  });

  it("rejects incomplete, extraneous and cross-service duplicate roster IDs", async () => {
    const storage = local();
    await expect(open(storage, approvedSha, new Map([[service, 101]]))).rejects.toThrow();
    await expect(open(storage, approvedSha, new Map([[service, 101], [retired, 102]]))).rejects.toThrow();
    await expect(openRolloutJournal(approvedSha, [...roster(storage, boundIds),
      { service: retired, storage: local(), nodes: [retired], instanceIds: new Map([[retired, 101]]) }])).rejects.toThrow();
  });

  it("holds an uncertain first activation against missing or replacement authority on reopen", async () => {
    const storage = local(), session = await prepared(storage, boundIds);
    storage.fail = "ack";
    expect(await session.inventory.commitCohort(cohort)).toBe("unknown");
    storage.fail = "";
    await expect(open(storage, approvedSha, replacementIds)).rejects.toThrow();
    await expect(open(storage)).rejects.toThrow();
    const retry = await open(storage, approvedSha, boundIds);
    expect(retry.instanceIds).toEqual(boundIds);
    expect(retry.observed).toEqual(new Map([[service, a.entry], [sibling, b.entry]]));
    expect(retry.committed.get(service)).toBe(activation.hash);
  });

  it("never adopts a legacy record from current authority or lets an unbound stale session read a bound activation", async () => {
    const legacy = local(), original = await committed(legacy);
    await original.inventory.save(service, { ...a.entry, tombstone: true });
    await expect(open(legacy, approvedSha, boundIds)).rejects.toThrow();
    const unchanged = await open(legacy);
    expect(unchanged.instanceIds).toEqual(new Map());
    expect(unchanged.observed.get(service)).toEqual({ ...a.entry, tombstone: true });

    const fresh = local(), stale = await open(fresh);
    await prepared(fresh, boundIds);
    await expect(stale.journal.pending()).rejects.toThrow();
  });

  it("holds a reused name through opt-out and releases only its binding on legitimate clear", async () => {
    const storage = local(), original = await committed(storage, boundIds);
    await original.inventory.save(service, { ...a.entry, tombstone: true });
    await expect(open(storage, approvedSha, replacementIds)).rejects.toThrow();
    const retry = await open(storage, approvedSha, boundIds);
    await expect(retry.inventory.clear(service)).rejects.toThrow();
    for (const cleanup of ["quiescing", "quiesced", "removed", "node-revoked"] as const) {
      await retry.inventory.save(service, { ...((cleanup === "quiescing" || cleanup === "quiesced") ? a.entry : base), tombstone: true, cleanup });
    }
    const restart = await open(storage, approvedSha, boundIds);
    expect(restart.instanceIds).toEqual(boundIds);
    await restart.inventory.clear(service);
    const replacement = await open(storage, approvedSha, replacementIds);
    expect(replacement.instanceIds).toEqual(new Map([[sibling, 102]]));
    await replacement.inventory.save(service, { ...base, transition: { ...a.expected, generation: 8 } });
    expect((await open(storage, approvedSha, replacementIds)).instanceIds).toEqual(replacementIds);
  });

  it("does not downgrade a bound service after its last enrollment is legitimately cleared", async () => {
    const storage = local(), writer = await open(storage, approvedSha, boundIds);
    await writer.inventory.save(service, attempt(a));
    await writer.inventory.save(service, base);
    await writer.inventory.save(service, { ...base, tombstone: true });
    for (const cleanup of ["quiescing", "quiesced", "removed", "node-revoked"] as const) {
      await writer.inventory.save(service, { ...base, tombstone: true, cleanup });
    }
    await writer.inventory.clear(service);
    await expect(open(storage)).rejects.toThrow();
    const edge = await openRolloutJournal(approvedSha, [{ service, storage, nodes: [], instanceIds: new Map() }]);
    expect(edge.instanceIds).toEqual(new Map());
    await edge.journal.begin(activation);
    expect(await edge.commitEdge(activation)).toBe("committed");
  });
});

describe("retained data after a proven removal", () => {
  async function removedWithRetention(storage: RolloutStorage) {
    const writer = await open(storage, approvedSha, boundIds);
    await writer.inventory.save(service, attempt(a));
    await writer.inventory.save(service, base);
    await writer.inventory.save(service, { ...base, tombstone: true });
    for (const cleanup of ["quiescing", "quiesced"] as const) await writer.inventory.save(service, { ...base, tombstone: true, cleanup });
    return writer;
  }

  it("records the marker with the proven removal, finishes as retained and is never cleared", async () => {
    const storage = local(), writer = await removedWithRetention(storage);
    await writer.inventory.save(service, { ...base, tombstone: true, cleanup: "removed", retained: true });
    await writer.inventory.save(service, { ...base, tombstone: true, cleanup: "node-revoked", retained: true });
    await writer.inventory.save(service, { ...base, tombstone: true, cleanup: "retained", retained: true });
    await expect(writer.inventory.clear(service)).rejects.toThrow();
    const reopened = await open(storage, approvedSha, boundIds);
    expect(reopened.observed.get(service)).toEqual({ ...base, tombstone: true, cleanup: "retained", retained: true });
    expect(reopened.instanceIds).toEqual(new Map([[service, 101]]));
  });

  it("keeps the marker through a re-opt-in until a reinstall commits", async () => {
    const storage = local(), writer = await removedWithRetention(storage);
    for (const cleanup of ["removed", "node-revoked", "retained"] as const) {
      await writer.inventory.save(service, { ...base, tombstone: true, cleanup, retained: true });
    }
    await expect(writer.inventory.save(service, { ...base })).rejects.toThrow(); // Never silently drop the marker.
    await writer.inventory.save(service, { ...base, retained: true });
    await writer.inventory.save(service, { ...base, retained: true, transition: { ...a.expected, generation: 8 } });
    expect((await open(storage, approvedSha, boundIds)).observed.get(service)).toMatchObject({ retained: true, transition: { generation: 8 } });
  });

  it.each([
    ["before the remote removal is proven", { ...base, tombstone: true, cleanup: "quiesced", retained: true }],
    ["at the finished stage without the marker", { ...base, tombstone: true, cleanup: "retained" }],
    ["at the finished stage from quiesced", { ...base, tombstone: true, cleanup: "retained", retained: true }],
  ] as const)("refuses a retained-data checkpoint %s", async (_, entry) => {
    const storage = local(), writer = await removedWithRetention(storage);
    await expect(writer.inventory.save(service, entry as ApplyEnrollment)).rejects.toThrow();
  });
});

describe("retained data whose instance is gone or replaced", () => {
  const finished = { ...base, tombstone: true, cleanup: "retained", retained: true } as const;
  async function retainedMarker(storage: RolloutStorage, node = service) {
    const writer = await open(storage, approvedSha, boundIds);
    await writer.inventory.save(node, attempt(node === service ? a : b));
    await writer.inventory.save(node, base);
    await writer.inventory.save(node, { ...base, tombstone: true });
    for (const cleanup of ["quiescing", "quiesced"] as const) await writer.inventory.save(node, { ...base, tombstone: true, cleanup });
    for (const cleanup of ["removed", "node-revoked", "retained"] as const) {
      await writer.inventory.save(node, { ...base, tombstone: true, cleanup, retained: true });
    }
  }

  it("forgets a linked node's marker when its replacement now serves as its own root, and installs it there", async () => {
    const storage = local(), own = local();
    await retainedMarker(storage, sibling);
    const today = [{ service, storage, nodes: [service], instanceIds: new Map([[service, 101]]) },
      { service: sibling, storage: own, nodes: [sibling], instanceIds: new Map([[sibling, 202]]) }];
    const session = await openRolloutJournal(approvedSha, today);
    expect(session.observed.get(sibling)).toEqual(finished);
    await expect(session.inventory.save(sibling, { ...base, service: sibling })).rejects.toThrow();
    await session.inventory.forget!(sibling);
    const fresh = await openRolloutJournal(approvedSha, today);
    expect(fresh.observed.has(sibling)).toBe(false);
    const install = attempt(b);
    await fresh.inventory.save(sibling, { ...install, service: sibling });
    const reopened = await openRolloutJournal(approvedSha, today);
    expect(reopened.observed.get(sibling)).toMatchObject({ service: sibling });
    expect(reopened.instanceIds).toEqual(new Map([[sibling, 202]]));
  });

  it("opens over a replaced droplet, fences the old record, forgets it and lets the replacement install and commit", async () => {
    const storage = local();
    await retainedMarker(storage);
    // Today's trusted roster binds the name to the replacement instance.
    const session = await open(storage, approvedSha, replacementIds);
    expect(session.observed.get(service)).toEqual(finished);
    expect(session.instanceIds).toEqual(new Map([[service, 101]]));
    await expect(session.inventory.save(service, attempt(a))).rejects.toThrow(); // Never adopted by the new instance.
    await expect(session.inventory.clear(service)).rejects.toThrow();
    await session.inventory.forget!(service);
    const fresh = await open(storage, approvedSha, replacementIds);
    expect(fresh.observed.has(service)).toBe(false);
    expect(fresh.instanceIds).toEqual(new Map());
    await fresh.inventory.save(service, attempt(a));
    await fresh.inventory.save(sibling, attempt(b));
    await fresh.journal.begin(activation);
    expect(await fresh.inventory.commitCohort(cohort)).toBe("committed");
    expect((await open(storage, approvedSha, replacementIds)).instanceIds).toEqual(new Map([[service, 103], [sibling, 102]]));
    await expect(open(storage, approvedSha, boundIds)).rejects.toThrow(); // The old instance's binding is gone for good.
  });

  it("lets the roster omit a finished marker, which then never counts against serving plus retiring nodes", async () => {
    const storage = local();
    await retainedMarker(storage);
    const others = Array.from({ length: 128 }, (_, i) => `node${i}.example`);
    const ids = new Map(others.map((node, i) => [node, 1000 + i]));
    const omitted = await openRolloutJournal(approvedSha, [{ service, storage, nodes: others, instanceIds: ids }]);
    expect(omitted.observed.get(service)).toEqual(finished);
    const listed = await openRolloutJournal(approvedSha, [{ service, storage, nodes: [...others, service], instanceIds: new Map([...ids, [service, 101]]) }]);
    expect(listed.observed.get(service)).toEqual(finished);
    await expect(openRolloutJournal(approvedSha, [{ service, storage, nodes: [...others, sibling], instanceIds: new Map([...ids, [sibling, 102]]) }]))
      .rejects.toThrow(); // 129 nodes that can carry work.
    await omitted.inventory.forget!(service);
    expect((await openRolloutJournal(approvedSha, [{ service, storage, nodes: others, instanceIds: ids }])).observed.size).toBe(0);
  });

  it("forgets only a finished marker, never one with revocation still to do or during a pending activation", async () => {
    const storage = local(), writer = await open(storage, approvedSha, boundIds);
    await writer.inventory.save(service, attempt(a));
    await writer.inventory.save(service, base);
    await expect(writer.inventory.forget!(service)).rejects.toThrow();
    await writer.inventory.save(service, { ...base, tombstone: true });
    for (const cleanup of ["quiescing", "quiesced"] as const) await writer.inventory.save(service, { ...base, tombstone: true, cleanup });
    for (const cleanup of ["removed", "node-revoked"] as const) {
      await writer.inventory.save(service, { ...base, tombstone: true, cleanup, retained: true });
      await expect(writer.inventory.forget!(service)).rejects.toThrow();
    }
    await writer.inventory.save(service, finished);
    await writer.journal.begin(activation);
    await expect(writer.inventory.forget!(service)).rejects.toThrow();
    await expect(writer.inventory.forget!(sibling)).rejects.toThrow();
  });

  it.each([[128, true], [129, false]])("bounds finished markers separately (%i markers open: %s)", async (count, opens) => {
    const storage = local();
    const agents: Record<string, ApplyEnrollment> = {}, instanceIds: Record<string, number> = {};
    for (let i = 0; i < count; i++) { agents[`kept${i}.example`] = { ...finished }; instanceIds[`kept${i}.example`] = 2000 + i; }
    await storage.transaction(async (tx) => tx.put("rollout-v1", { v: 1, service, revision: 1, agents, instanceIds }));
    if (opens) expect((await open(storage, approvedSha, boundIds)).observed.size).toBe(count);
    else await expect(open(storage, approvedSha, boundIds)).rejects.toThrow();
  });

  it("refuses a re-opt-in over a listed marker that would leave more nodes carrying work than the journal reopens", async () => {
    const storage = local();
    await retainedMarker(storage);
    const others = Array.from({ length: 128 }, (_, i) => `node${i}.example`);
    const today = [{ service, storage, nodes: [...others, service], instanceIds: new Map([...others.map((n, i) => [n, 1000 + i] as const), [service, 101]]) }];
    const session = await openRolloutJournal(approvedSha, today);
    await expect(session.inventory.save(service, { ...base, retained: true })).rejects.toThrow();
    expect((await openRolloutJournal(approvedSha, today)).observed.get(service)).toEqual(finished);
  });
});

describe("service rollout journal", () => {
  it("reopens the database after lost commit acknowledgement with both proofs, no pending intent and one slot receipt", async () => {
    const dir = mkdtempSync(join(tmpdir(), "rollout-journal-"));
    let storage: ReturnType<typeof local> | undefined;
    try {
      const path = join(dir, "service.sqlite");
      storage = local(path);
      storage.db.exec(`INSERT INTO kv VALUES ('snapshot-v1', '{"incident":1}')`);
      const session = await prepared(storage);
      storage.fail = "ack";
      expect(await session.inventory.commitCohort(cohort)).toBe("unknown");
      storage.close(); storage = undefined;
      storage = local(path);
      const restart = await open(storage);
      expect(restart.observed).toEqual(new Map([[service, a.entry], [sibling, b.entry]]));
      expect(restart.committed.get(service)).toBe(activation.hash);
      expect(await restart.journal.pending()).toEqual([]);
      expect(await restart.inventory.commitCohort(cohort)).toBe("unknown"); // never authorize compensation
      await expect(restart.journal.clear(activation)).rejects.toThrow();
      expect(storage.db.prepare("SELECT value FROM kv WHERE key='snapshot-v1'").get()?.value).toBe('{"incident":1}');
      expect(storage.db.prepare("SELECT COUNT(*) AS n FROM kv").get()?.n).toBe(2);
    } finally { storage?.close(); rmSync(dir, { recursive: true, force: true }); }
  });

  it("rolls back a failed write and allows restart finalization only against a separately verified exact pending slot", async () => {
    const storage = local(), session = await prepared(storage);
    storage.fail = "put";
    expect(await session.inventory.commitCohort(cohort)).toBe("unknown");
    storage.fail = "";
    const restart = await open(storage);
    expect(restart.observed).toEqual(new Map([[service, attempt(a)], [sibling, attempt(b)]]));
    expect(await restart.journal.pending()).toEqual([activation]);
    expect(restart.committed.size).toBe(0);
    expect(await restart.inventory.commitCohort(cohort)).toBe("unknown");
    for (const patch of [{ previous: 1, previousHash: next.hash }, { hash: next.hash }, { approvedSha: otherSha }]) {
      expect(await restart.resumeCohort({ ...activation, ...patch }, cohort)).toBe("unknown");
    }
    const moved = await open(storage, otherSha);
    expect(await moved.resumeCohort(activation, cohort)).toBe("unknown");
    expect(await restart.resumeCohort(activation, cohort)).toBe("committed");
    expect((await open(storage)).committed.get(service)).toBe(activation.hash);
  });

  it("settles a landed activation begun under an earlier approval, only on the Worker's own readback of that exact slot", async () => {
    const storage = local();
    await prepared(storage);
    const later = await open(storage, otherSha);
    // The original approval's own paths stay bound to it.
    expect(await later.resumeCohort(activation, cohort)).toBe("unknown");
    const worker = { generation: 7, activeHash: activation.hash, candidate: null };
    const bad = [
      { row: activation, worker: { ...worker, activeHash: activation.hash.replace(/c$/, "d") }, members: [a, b] },
      { row: activation, worker: { ...worker, candidate: { generation: 7, hash: activation.hash } }, members: [a, b] },
      { row: activation, worker: { ...worker, generation: 8 }, members: [a, b] },
      { row: { ...activation, approvedSha: otherSha }, worker, members: [a, b] },
      { row: { ...activation, hash: next.hash }, worker: { ...worker, activeHash: next.hash }, members: [a, b] },
      { row: activation, worker, members: [a] },
      { row: activation, worker, members: [] },
      { row: activation, worker, members: [a, { ...b, entry: { ...b.entry, heartbeat: { ...b.entry.heartbeat, at: 99 } } }] },
    ];
    for (const input of bad) expect(await later.settleLanded(input as Parameters<typeof later.settleLanded>[0])).not.toBe("committed");
    expect(await later.journal.pending()).toEqual([activation]);
    expect(await later.settleLanded({ row: activation, worker, members: [b, a] })).toBe("committed");
    const reopened = await open(storage, otherSha);
    expect(await reopened.journal.pending()).toEqual([]);
    expect(reopened.committed.get(service)).toBe(activation.hash);
    expect(reopened.observed).toEqual(new Map([[service, a.entry], [sibling, b.entry]]));
  });

  it.each(["unknown", "tombstone"] as const)("never adopts a switch with a member marked %s", async (mark) => {
    const storage = local();
    const first = await open(storage);
    await first.inventory.save(service, attempt(a));
    await first.inventory.save(sibling, attempt(b));
    // Marked in the stored state itself, as an unverified rollback (unknown) or an opt-out (tombstone) leaves it.
    const raw = JSON.parse(String(storage.db.prepare("SELECT value FROM kv WHERE key='rollout-v1'").get()!.value));
    raw.agents[sibling][mark] = true;
    storage.db.prepare("UPDATE kv SET value=? WHERE key='rollout-v1'").run(JSON.stringify(raw));
    const later = await open(storage, otherSha).catch(() => undefined);
    if (later) {
      expect(await later.adoptSwitched({ ...activation, approvedSha: otherSha }, [service, sibling])).not.toBe("begun");
      expect(await later.journal.pending()).toEqual([]);
    }
    expect(JSON.parse(String(storage.db.prepare("SELECT value FROM kv WHERE key='rollout-v1'").get()!.value)).pending).toBeUndefined();
  });

  it("adopts over a cleared activation only the same slot or a later generation", async () => {
    const storage = local();
    const first = await open(storage);
    await first.inventory.save(service, attempt(a));
    await first.inventory.save(sibling, attempt(b));
    await first.journal.begin(activation);
    await first.journal.clear(activation);
    const later = await open(storage, otherSha);
    const row = { ...activation, approvedSha: otherSha };
    expect(await later.adoptSwitched({ ...row, hash: "e".repeat(64) }, [service, sibling])).not.toBe("begun");
    expect(await later.journal.pending()).toEqual([]);
    expect(await later.adoptSwitched(row, [service, sibling])).toBe("begun");
    expect(await later.journal.pending()).toEqual([row]);
  });

  it("adopts a switch an earlier approval left unjournaled, as this approval's own pending activation, only for exactly its switched cohort", async () => {
    const storage = local();
    const first = await open(storage);
    await first.inventory.save(service, attempt(a));
    await first.inventory.save(sibling, attempt(b));
    // Cancelled after the switch, before the activation was journaled.
    const later = await open(storage, otherSha);
    const row = { ...activation, approvedSha: otherSha };
    // Never another approval's row, a different cohort or generation, or a predecessor the journal did not commit.
    for (const [r, nodes] of [
      [activation, [service, sibling]], [row, [service]], [row, [service, sibling, "other.example.com"]],
      [{ ...row, generation: 8 }, [service, sibling]], [{ ...row, previous: 6, previousHash: "d".repeat(64) }, [service, sibling]],
    ] as const) expect(await later.adoptSwitched(r as never, nodes)).not.toBe("begun");
    expect(await later.journal.pending()).toEqual([]);
    expect(await later.adoptSwitched(row, [sibling, service])).toBe("begun");
    expect(await later.journal.pending()).toEqual([row]);
    // A second adoption never replaces a pending row.
    expect(await later.adoptSwitched(row, [service, sibling])).not.toBe("begun");
    // Then it settles like any landed activation.
    expect(await later.settleLanded({ row, worker: { generation: 7, activeHash: row.hash, candidate: null }, members: [a, b] })).toBe("committed");
    expect((await open(storage, otherSha)).committed.get(service)).toBe(row.hash);
  });

  it("settles a landed upgrade over a committed predecessor, begun under an earlier approval (the Rollback step 1 shape)", async () => {
    const storage = local();
    const first = await prepared(storage);
    expect(await first.settleLanded({ row: activation, worker: { generation: 7, activeHash: activation.hash, candidate: null }, members: [a, b] }))
      .toBe("committed");
    // An upgrade of both members to generation 8, over the committed 7: begun, switched, landed, never committed.
    const run = await open(storage);
    const a2 = member(service, "3", 8), b2 = member(sibling, "4", 8);
    await run.inventory.save(service, { ...a.entry, transition: a2.expected });
    await run.inventory.save(sibling, { ...b.entry, transition: b2.expected });
    const upgrade = { ...activation, generation: 8, hash: "d".repeat(64), previous: 7, previousHash: activation.hash };
    await run.journal.begin(upgrade);
    const later = await open(storage, otherSha);
    const worker = { generation: 8, activeHash: upgrade.hash, candidate: null };
    // Never on the predecessor's readback, nor with the old pairs.
    expect(await later.settleLanded({ row: upgrade, worker: { ...worker, generation: 7, activeHash: activation.hash }, members: [a2, b2] })).not.toBe("committed");
    expect(await later.settleLanded({ row: upgrade, worker, members: [{ ...a, expected: a2.expected }, b2] })).not.toBe("committed");
    expect(await later.settleLanded({ row: upgrade, worker, members: [a2, b2] })).toBe("committed");
    const reopened = await open(storage, otherSha);
    expect(reopened.committed.get(service)).toBe(upgrade.hash);
    expect(reopened.observed).toEqual(new Map([[service, a2.entry], [sibling, b2.entry]]));
    expect(await reopened.journal.pending()).toEqual([]);
  });

  it("settles a landed edge activation (no switched member) begun under an earlier approval", async () => {
    const storage = local();
    await (await open(storage)).journal.begin(activation);
    const later = await open(storage, otherSha);
    expect(await later.commitEdge(activation)).toBe("unknown");
    expect(await later.settleLanded({ row: activation, worker: { generation: 7, activeHash: activation.hash, candidate: null }, members: [a] }))
      .not.toBe("committed");
    expect(await later.settleLanded({ row: activation, worker: { generation: 7, activeHash: activation.hash, candidate: null }, members: [] }))
      .toBe("committed");
    expect((await open(storage, otherSha)).committed.get(service)).toBe(activation.hash);
  });

  it("rejects subsets, duplicate members, stale journals, mismatching proofs and foreign data without publishing either member", async () => {
    const storage = local(), session = await prepared(storage);
    const bad = { ...b, expected: { ...b.expected, startedAt: 101 } };
    const variants = [[], [a], [a, a], [a, bad], [a, { ...b, node: retired }],
      [a, { ...b, expected: { ...b.expected, generation: 6 } }], [a, { ...b, expected: a.expected }],
      [a, { ...b, entry: a.entry }], [a, { ...b, entry: { ...b.entry, service: retired } }],
      [a, { ...b, entry: { ...b.entry, unknown: true } }],
      [a, { ...b, entry: { ...b.entry, heartbeat: { ...b.entry.heartbeat, authenticated: false } } }],
      [a, { ...b, entry: { ...b.entry, heartbeat: { ...b.entry.heartbeat, at: 99 } } }],
      [a, { ...b, entry: { ...b.entry, ready: { ...b.entry.ready, bootId: "other" } } }],
      [a, { ...b, entry: { ...b.entry, ready: { ...b.entry.ready, extra: "untrusted" } } }]];
    for (const members of variants) {
      expect(await session.inventory.commitCohort({ ...cohort, members })).toBe("not-committed");
    }
    for (const patch of [{ approvedSha: otherSha }, { service: retired }, { generation: 8 }]) {
      expect(await session.inventory.commitCohort({ ...cohort, ...patch })).not.toBe("committed");
    }
    expect(await session.commitEdge(activation)).not.toBe("committed");
    expect(await session.journal.pending()).toEqual([activation]);
    expect((await open(storage)).observed).toEqual(new Map([[service, attempt(a)], [sibling, attempt(b)]]));
    expect(await session.inventory.commitCohort({ ...cohort, members: [b, a] })).toBe("committed");
  });

  it("commits an explicit edge activation, preserves the exact predecessor and rejects stale generations", async () => {
    const storage = local(), session = await open(storage);
    await session.journal.begin(activation);
    await expect(session.journal.begin(activation)).rejects.toThrow();
    expect(await session.commitEdge({ ...activation, hash: next.hash })).toBe("unknown");
    expect(await session.commitEdge(activation)).toBe("committed");
    const restart = await open(storage);
    expect(restart.observed.size).toBe(0);
    expect(restart.committed.get(service)).toBe(activation.hash);
    for (const stale of [activation, { ...next, previousHash: "e".repeat(64) }, { ...next, previous: 6 },
      { ...next, previous: null, previousHash: null }]) await expect(restart.journal.begin(stale)).rejects.toThrow();
    await restart.journal.begin(next);
    await expect(restart.journal.clear(activation)).rejects.toThrow();
    expect((await open(storage)).committed.get(service)).toBe(activation.hash);
    expect(await (await open(storage)).commitEdge(next)).toBe("committed");
    expect((await open(storage)).committed.get(service)).toBe(next.hash);
  });

  it("records a retirement only on the Worker's readback of its tombstone, dropping the committed receipt so a re-add starts fresh", async () => {
    const storage = local(), session = await open(storage);
    await session.journal.begin(activation);
    expect(await session.commitEdge(activation)).toBe("committed");
    const gone = { generation: null, highWater: 9, candidate: null };
    const later = await open(storage, otherSha);
    // Not the tombstone's readback: an active slot, a candidate, another high-water mark, a tombstone not above the receipt.
    for (const worker of [{ ...gone, generation: 7 }, { ...gone, candidate: { generation: 9, hash: next.hash } }, { ...gone, highWater: 8 }]) {
      expect(await later.recordRetired({ service, tombstone: 9, worker })).toBe("unknown");
    }
    expect(await later.recordRetired({ service, tombstone: 7, worker: { ...gone, highWater: 7 } })).toBe("not-retired");
    expect(await later.recordRetired({ service: retired, tombstone: 9, worker: gone })).toBe("unknown");
    // No provable tombstone: only a readback that nothing of it is served (no active slot, no candidate).
    expect(await later.recordRetired({ service, tombstone: null, worker: { ...gone, generation: 7 } })).toBe("unknown");
    expect((await open(storage)).committed.get(service)).toBe(activation.hash);
    expect(await later.recordRetired({ service, tombstone: 9, worker: gone })).toBe("retired");
    const after = await open(storage);
    expect(after.committed.has(service)).toBe(false);
    // Once recorded, nothing is left to record, with or without a tombstone.
    expect(await after.recordRetired({ service, tombstone: null, worker: { ...gone, highWater: 0 } })).toBe("not-retired");
    expect(await after.recordRetired({ service, tombstone: 9, worker: gone })).toBe("not-retired");
    // Re-added later: its first activation has no predecessor, as for a service never deployed.
    const readd = { ...activation, generation: 10, hash: next.hash };
    await after.journal.begin(readd);
    expect(await after.commitEdge(readd)).toBe("committed");
  });

  it("marks a retirement write-ahead before its tombstone and clears the mark when recorded or withdrawn", async () => {
    const storage = local(), session = await open(storage);
    await session.journal.begin(activation);
    expect(await session.commitEdge(activation)).toBe("committed");
    const later = await open(storage, otherSha);
    expect(later.retiring.size).toBe(0);
    expect(await later.markRetiring({ service, generation: 9 })).toBe("marked");
    expect(await later.markRetiring({ service, generation: 9 })).toBe("marked");
    expect(await later.markRetiring({ service: retired, generation: 9 })).toBe("unknown");
    expect(await later.markRetiring({ service, generation: 0 })).toBe("unknown");
    expect((await open(storage)).retiring).toEqual(new Map([[service, 9]]));
    // Resumed under a higher tombstone: the mark follows it.
    expect(await later.markRetiring({ service, generation: 11 })).toBe("marked");
    expect((await open(storage)).retiring).toEqual(new Map([[service, 11]]));
    // A withdrawal clears only the mark it read.
    const reader = await open(storage);
    expect(await reader.clearRetiring({ service, generation: 9 })).toBe("not-cleared");
    expect(await reader.clearRetiring({ service, generation: 11 })).toBe("cleared");
    expect((await open(storage)).retiring.size).toBe(0);
    expect(await reader.clearRetiring({ service, generation: 11 })).toBe("cleared");
    expect((await open(storage)).committed.get(service)).toBe(activation.hash);
    // Recording the retirement clears it too.
    const again = await open(storage);
    expect(await again.markRetiring({ service, generation: 12 })).toBe("marked");
    expect(await again.recordRetired({ service, tombstone: 12, worker: { generation: null, highWater: 12, candidate: null } })).toBe("retired");
    expect((await open(storage)).retiring.size).toBe(0);
  });

  it("refuses a malformed retirement mark (older versions refuse the field outright: roll forward only)", async () => {
    for (const retiring of [{ generation: 0 }, { generation: 9, extra: 1 }, { generation: "9" }]) {
      const storage = local();
      await (await open(storage)).journal.begin(activation);
      await storage.transaction(async (tx) => {
        const raw = structuredClone(await tx.get("rollout-v1")) as Record<string, unknown>;
        await tx.put("rollout-v1", { ...raw, retiring });
      });
      await expect(open(storage)).rejects.toThrow();
    }
  });

  it("records a retirement with no provable tombstone once the Worker serves nothing of the service", async () => {
    const storage = local(), session = await open(storage);
    await session.journal.begin(activation);
    expect(await session.commitEdge(activation)).toBe("committed");
    const later = await open(storage, otherSha);
    expect(await later.recordRetired({ service, tombstone: null, worker: { generation: null, highWater: 0, candidate: null } })).toBe("retired");
    expect((await open(storage)).committed.has(service)).toBe(false);
  });

  it("never records a retirement over a pending activation or a live enrollment", async () => {
    const worker = { generation: null, highWater: 9, candidate: null };
    const pending = local(), withPending = await open(pending);
    await withPending.journal.begin(activation);
    expect(await withPending.recordRetired({ service, tombstone: 9, worker })).toBe("not-retired");
    expect(await withPending.journal.pending()).toEqual([activation]);
    const enrolled = local(), cohortSession = await prepared(enrolled);
    expect(await cohortSession.inventory.commitCohort(cohort)).toBe("committed");
    const reopened = await open(enrolled);
    expect(await reopened.recordRetired({ service, tombstone: 9, worker })).toBe("not-retired");
    expect((await open(enrolled)).committed.get(service)).toBe(activation.hash);
  });

  it("enumerates retired services under a moved head, and CAS-clears the old intent without dropping any node transition", async () => {
    const storage = local(), old = local(), session = await prepared(storage);
    const tombstone = { service: retired, storage: old, nodes: [] };
    const previous = { ...activation, service: retired };
    await (await openRolloutJournal(approvedSha, [tombstone])).journal.begin(previous);
    const restart = await openRolloutJournal(otherSha, [...roster(storage), tombstone]);
    expect(await restart.journal.pending()).toEqual(expect.arrayContaining([previous, activation]));
    for (const patch of [{ generation: 8 }, { approvedSha: otherSha }, { hash: next.hash }, { previous: 3, previousHash: next.hash }]) {
      await expect(restart.journal.clear({ ...activation, ...patch })).rejects.toThrow();
    }
    await restart.journal.clear(activation);
    expect(await restart.journal.pending()).toEqual([previous]);
    expect(await session.journal.pending()).toEqual([]); // a cached intent must not authorize a stale restore
    expect(await session.inventory.commitCohort(cohort)).toBe("unknown");
    expect((await open(storage)).observed.get(sibling)?.transition).toEqual(b.expected);
  });

  it("holds orphaned or unknown transitions against blind saves, clears and fresh activation", async () => {
    const storage = local(), writer = await open(storage);
    await writer.inventory.save(service, attempt(a));
    const orphan = await open(storage);
    await expect(orphan.inventory.save(service, base)).rejects.toThrow();
    await expect(orphan.inventory.save(service, attempt(b))).rejects.toThrow();
    await expect(orphan.inventory.clear(service)).rejects.toThrow();
    await expect(orphan.inventory.save(sibling, attempt(b))).rejects.toThrow();
    await expect((await open(storage, otherSha)).journal.begin({ ...activation, approvedSha: otherSha })).rejects.toThrow();
    await writer.inventory.save(service, { ...attempt(a), unknown: true });
    await expect(writer.inventory.save(service, base)).rejects.toThrow();
    await expect(writer.inventory.clear(service)).rejects.toThrow();
    await expect(writer.journal.begin(activation)).rejects.toThrow();
    await writer.inventory.save(service, { ...attempt(a), unknown: true, tombstone: true });
    expect((await open(storage)).observed.get(service)).toEqual({ ...attempt(a), unknown: true, tombstone: true });
  });

  it("only the original writer can compensate a known transition after the pending activation is cleared", async () => {
    const storage = local(), writer = await prepared(storage);
    await expect(writer.inventory.save(service, base)).rejects.toThrow();
    await expect(writer.inventory.clear(service)).rejects.toThrow();
    await writer.journal.clear(activation);
    await writer.inventory.save(service, { ...base, disabled: true });
    await writer.inventory.save(sibling, base);
    expect((await open(storage)).observed).toEqual(new Map<string, ApplyEnrollment>([[service, { ...base, disabled: true }], [sibling, base]]));
  });

  it("preserves cleanup tombstones across recreation, disallows skipped checkpoints and clears only after revocation", async () => {
    const storage = local(), start = await committed(storage);
    await expect(start.inventory.clear(service)).rejects.toThrow();
    const removing = { ...a.entry, tombstone: true };
    await start.inventory.save(service, removing);
    await expect(start.inventory.save(service, { ...base, tombstone: true, cleanup: "node-revoked" })).rejects.toThrow();
    for (const cleanup of ["quiescing", "quiesced", "removed", "node-revoked"] as const) {
      const restart = await open(storage);
      await expect(restart.inventory.clear(service)).rejects.toThrow();
      await restart.inventory.save(service, { ...(["quiescing", "quiesced"].includes(cleanup) ? a.entry : base), tombstone: true, cleanup });
    }
    const final = await open(storage);
    expect(final.observed.get(service)?.cleanup).toBe("node-revoked");
    await final.inventory.clear(service);
    expect((await open(storage)).observed).toEqual(new Map([[sibling, b.entry]]));
    await expect(final.inventory.clear(service)).rejects.toThrow();
  });

  it("retains the unresolved fence if Worker restoration fails, even after a later exact clear", async () => {
    const storage = local(), session = await prepared(storage);
    await session.inventory.save(service, { ...attempt(a), unknown: true });
    await session.journal.clear(activation);
    await expect(session.inventory.save(service, base)).rejects.toThrow();
    const restart = await open(storage);
    expect(restart.observed.get(service)).toEqual({ ...attempt(a), unknown: true });
    expect(restart.observed.get(sibling)).toEqual(attempt(b));
    expect(restart.committed.size).toBe(0);
  });

  it("does not drop a reviewed opt-out on a stale activation", async () => {
    const storage = local(), session = await open(storage);
    await session.inventory.save(service, attempt(a));
    await session.inventory.save(service, { ...attempt(a), tombstone: true });
    await expect(session.journal.begin(activation)).rejects.toThrow();
    expect((await open(storage)).observed.get(service)).toEqual({ ...attempt(a), tombstone: true });
  });

  it("keeps the untouched sibling and prior slot across a quiesced re-opt-in until the replacement commits", async () => {
    const storage = local(), session = await committed(storage);
    const replacing = member(service, "3", 8);
    const tombstone = { ...a.entry, tombstone: true };
    await session.inventory.save(service, tombstone);
    await session.inventory.save(service, { ...tombstone, cleanup: "quiescing" });
    await session.inventory.save(service, { ...tombstone, cleanup: "quiesced" });
    await session.inventory.save(service, { ...a.entry, cleanup: "quiesced" });
    await session.inventory.save(service, { ...a.entry, cleanup: "quiesced", transition: replacing.expected });
    await session.journal.begin(next);
    const before = await open(storage);
    expect(before.observed.get(service)?.cleanup).toBe("quiesced");
    expect(before.committed.get(service)).toBe(activation.hash);
    expect(await session.inventory.commitCohort({ ...cohort, generation: 8, members: [replacing] })).toBe("committed");
    expect((await open(storage)).observed).toEqual(new Map([[service, replacing.entry], [sibling, b.entry]]));
  });

  it("rejects stale writers even across a clear and identical begin", async () => {
    const storage = local(), left = await open(storage), right = await open(storage);
    await left.journal.begin(activation);
    await expect(right.journal.begin(activation)).rejects.toThrow();
    const recovery = await open(storage);
    await recovery.journal.clear(activation);
    const newer = await open(storage);
    await newer.journal.begin(activation);
    await expect(recovery.journal.clear(activation)).rejects.toThrow();
    await expect(left.journal.clear(activation)).rejects.toThrow();
    expect(await left.commitEdge(activation)).toBe("unknown");
    expect(await newer.journal.pending()).toEqual([activation]);
    await expect(right.inventory.save(service, attempt(a))).rejects.toThrow();
  });

  it("requires a new session before reusing a cleared activation, even when the retry is identical", async () => {
    const storage = local(), session = await open(storage);
    await session.journal.begin(activation);
    await session.journal.clear(activation);
    await expect(session.journal.begin(activation)).rejects.toThrow();
    const retry = await open(storage);
    await retry.journal.begin(activation);
    await expect(session.journal.clear(activation)).rejects.toThrow();
    expect(await retry.journal.pending()).toEqual([activation]);
  });

  it("persists a held opt-out across pending activation without granting a commit or cleanup", async () => {
    const storage = local(), writer = await prepared(storage);
    const held = { ...attempt(a), tombstone: true };
    const moved = await open(storage, otherSha);
    for (const patch of [{ disabled: true }, { transition: b.expected }, { credentialGeneration: 4 }, { cleanup: "quiescing" as const }]) {
      await expect(moved.inventory.save(service, { ...held, ...patch })).rejects.toThrow();
    }
    await moved.inventory.save(service, held);
    await expect(moved.inventory.save(service, attempt(a))).rejects.toThrow();
    await expect(moved.inventory.clear(service)).rejects.toThrow();
    expect(await writer.inventory.commitCohort(cohort)).toBe("unknown");
    const restart = await open(storage);
    expect(await restart.resumeCohort(activation, cohort)).not.toBe("committed");
    expect(await restart.journal.pending()).toEqual([activation]);
    expect((await open(storage)).observed.get(service)).toEqual(held);
  });

  it("retains a same-session opt-out even when a later compensation checkpoint omits the intent", async () => {
    const storage = local(), session = await prepared(storage);
    await session.inventory.save(service, { ...attempt(a), tombstone: true });
    expect(await session.inventory.commitCohort(cohort)).not.toBe("committed");
    await session.journal.clear(activation);
    await session.inventory.save(service, base);
    expect((await open(storage)).observed.get(service)).toEqual({ ...base, tombstone: true });
  });

  const upgrade = { ...member(service, "3", 8).expected, startedAt: 150 };
  /** The Worker read the clearance is checked against: committed generation 7 active, nothing activated since. */
  
  it("starts a retired service's first activation with no predecessor only once its retirement is recorded", async () => {
    const first = { ...activation, generation: 9, previous: null, previousHash: null, hash: "d".repeat(64) };
    const landed = { service, tombstone: 8, worker: { generation: null, highWater: 8, candidate: null } };
    const live = await committed(local());
    expect(await live.recordRetired(landed)).toBe("not-retired"); // Agents still deployed.
    await expect(live.journal.begin(first)).rejects.toThrow();
    const storage = local();
    await committed(storage);
    const s = JSON.parse(JSON.stringify(await storage.transaction(async (tx) => tx.get("rollout-v1"))));
    const finished = { ...base, cleanup: "retained", retained: true, tombstone: true };
    s.agents = { [service]: finished, [sibling]: finished };
    await storage.transaction(async (tx) => { await tx.put("rollout-v1", s); });
    // A generation gap alone never drops the receipt: only the Worker's readback, through recordRetired.
    await expect((await open(storage)).journal.begin(first)).rejects.toThrow();
    const run = await open(storage);
    expect(await run.recordRetired(landed)).toBe("retired");
    await run.journal.begin(first);
    const after = await open(storage);
    expect(await after.journal.pending()).toMatchObject([{ generation: 9, previous: null }]);
    expect(after.committed.has(service)).toBe(false);
  });

  describe("resetService: a person-run reset of a whole service for a fresh reinstall", () => {
    const fresh = { ...base, credentialGeneration: 3, reinstall: true };

    it("clears a half-switched cohort and its pending row in one write: every member a bare enrollment on a new credential generation", async () => {
      const storage = local(), writer = await committed(storage);
      await writer.inventory.save(service, { ...a.entry, transition: upgrade });
      await writer.journal.begin(next);
      const person = await open(storage, otherSha);
      const before = (await open(storage)).observed;
      expect(before.get(sibling)?.transition).toBeUndefined();
      expect(await person.resetService(service, { generation: 7, activeHash: activation.hash })).toEqual({ result: "cleared", pending: "cleared" });
      const after = await open(storage, otherSha);
      expect(after.observed.get(service)).toEqual(fresh);
      expect(after.observed.get(sibling)).toEqual(fresh);
      expect(await after.journal.pending()).toEqual([]);
      // The committed activation stays; the cleared row is fenced like any cleared activation.
      expect(after.committed.get(service)).toBe(activation.hash);
      await expect(after.journal.begin({ ...next, approvedSha: otherSha, hash: "e".repeat(64) })).rejects.toThrow();
      // Any approval may install the service again.
      await after.inventory.save(service, { ...fresh, transition: { ...upgrade, generation: 9 } });
    });

    it("keeps a retirement mark; the reset entries carry no work, so a landed retirement can still be recorded", async () => {
      const storage = local(), writer = await committed(storage);
      expect(await writer.markRetiring({ service, generation: 8 })).toBe("marked");
      expect(await (await open(storage, otherSha)).resetService(service, { generation: null, activeHash: null })).toMatchObject({ result: "cleared" });
      const after = await open(storage, otherSha);
      expect(after.retiring).toEqual(new Map([[service, 8]]));
      expect(after.observed.get(service)).toEqual(fresh);
      expect(after.committed.get(service)).toBe(activation.hash);
      expect(await after.recordRetired({ service, tombstone: 8, worker: { generation: null, highWater: 8, candidate: null } })).toBe("retired");
      expect((await open(storage)).retiring.size).toBe(0);
    });

    it("records a pending activation the Worker serves as committed, and keeps one when the Worker was not read", async () => {
      const landed = local(), writer = await committed(landed);
      await writer.inventory.save(service, { ...a.entry, transition: upgrade });
      await writer.journal.begin(next);
      expect(await (await open(landed, otherSha)).resetService(service, { generation: 8, activeHash: next.hash }))
        .toEqual({ result: "cleared", pending: "committed" });
      const after = await open(landed, otherSha);
      expect(await after.journal.pending()).toEqual([]);
      expect(after.committed.get(service)).toBe(next.hash);
      expect(after.observed.get(service)).toEqual(fresh);

      const unread = local(), w2 = await committed(unread);
      await w2.inventory.save(service, { ...a.entry, transition: upgrade });
      await w2.journal.begin(next);
      expect(await (await open(unread, otherSha)).resetService(service)).toEqual({ result: "cleared", pending: "kept" });
      const kept = await open(unread, otherSha);
      expect(await kept.journal.pending()).toEqual([next]);
      expect(kept.observed.get(service)).toEqual(fresh);
      // Run again once the Worker can be read: the row goes as the Worker says.
      expect(await kept.resetService(service, { generation: 7, activeHash: activation.hash })).toEqual({ result: "cleared", pending: "cleared" });
      expect(await (await open(unread, otherSha)).journal.pending()).toEqual([]);
    });

    it("clears an entry unknown after an unverified rollback, and its recovery fence", async () => {
      const storage = local(), first = await open(storage);
      await first.inventory.save(service, attempt(a));
      await first.inventory.save(service, { ...attempt(a), unknown: true });
      expect(await (await open(storage, otherSha)).resetService(service)).toEqual({ result: "cleared", pending: "none" });
      expect((await open(storage, otherSha)).observed.get(service)).toEqual(fresh);
    });

    it("clears an upgrade left unknown and the recovery fence that holds its old pair", async () => {
      const storage = local(), writer = await committed(storage);
      void writer;
      const raw = async () => JSON.parse(JSON.stringify(await storage.transaction(async (tx) => tx.get("rollout-v1"))));
      // As a failed recovery of an upgrade leaves it (written raw: the fence's own writer is tested above).
      const s = await raw();
      s.agents[service] = { ...base, transition: upgrade, unknown: true };
      s.transitionSha = approvedSha;
      s.prior = { [service]: a.entry.deployed };
      await storage.transaction(async (tx) => { await tx.put("rollout-v1", s); });
      expect((await open(storage, otherSha)).observed.get(service)).toMatchObject({ unknown: true });
      expect(await (await open(storage, otherSha)).resetService(service)).toEqual({ result: "cleared", pending: "none" });
      expect((await raw()).prior).toBeUndefined();
      expect((await open(storage, otherSha)).observed.get(service)).toEqual(fresh);
    });

    it("keeps a finished retained-data marker as it is", async () => {
      const storage = local(), writer = await committed(storage);
      const marker = { ...base, cleanup: "retained" as const, retained: true };
      const s = JSON.parse(JSON.stringify(await storage.transaction(async (tx) => tx.get("rollout-v1"))));
      s.agents[sibling] = marker;
      await storage.transaction(async (tx) => { await tx.put("rollout-v1", s); });
      void writer;
      expect(await (await open(storage, otherSha)).resetService(service)).toEqual({ result: "cleared", pending: "none" });
      const after = await open(storage, otherSha);
      expect(after.observed.get(service)).toEqual(fresh);
      expect(after.observed.get(sibling)).toEqual(marker);
    });

    it.each([
      [undefined, true], ["quiescing", true], ["quiesced", true], ["removed", false], ["node-revoked", false],
    ] as const)("carries a recorded removal through the reset at cleanup stage %s: the tombstone and stage stay, everything else resets", async (stage, marked) => {
      const storage = local(), writer = await committed(storage);
      await writer.inventory.save(service, { ...a.entry, transition: upgrade });
      await writer.journal.begin(next);
      await writer.inventory.save(sibling, { ...b.entry, tombstone: true });
      const s = JSON.parse(JSON.stringify(await storage.transaction(async (tx) => tx.get("rollout-v1"))));
      if (stage) s.agents[sibling].cleanup = stage;
      await storage.transaction(async (tx) => { await tx.put("rollout-v1", s); });
      expect(await (await open(storage, otherSha)).resetService(service, { generation: 7, activeHash: activation.hash }))
        .toEqual({ result: "cleared", pending: "cleared" });
      const after = await open(storage, otherSha);
      expect(after.observed.get(service)).toEqual(fresh);
      const { reinstall: _, ...unmarked } = fresh;
      expect(after.observed.get(sibling)).toEqual({ ...(marked ? fresh : unmarked), tombstone: true, ...(stage ? { cleanup: stage } : {}) });
      expect(await after.journal.pending()).toEqual([]);
    });

    it.each([
      ["a service with no agent in Monitoring state", "empty"],
      ["a service outside Monitoring state", "empty"],
    ] as const)("refuses, changing nothing, for %s", async (name, outcome) => {
      const storage = local();
      const snapshot = await storage.transaction(async (tx) => structuredClone(await tx.get("rollout-v1")));
      const person = await open(storage, otherSha);
      expect(await person.resetService(name.includes("outside") ? retired : service)).toEqual({ result: outcome });
      expect(await storage.transaction(async (tx) => tx.get("rollout-v1"))).toEqual(snapshot);
    });

    it("refuses on a CAS conflict: another run wrote the journal since this session read it", async () => {
      const storage = local(), writer = await committed(storage);
      await writer.inventory.save(service, { ...a.entry, transition: upgrade });
      const person = await open(storage, otherSha);
      await (await open(storage, otherSha)).inventory.save(service, { ...a.entry, transition: upgrade, tombstone: true });
      expect(await person.resetService(service)).toEqual({ result: "unknown" });
      expect((await open(storage)).observed.get(service)).toEqual({ ...a.entry, transition: upgrade, tombstone: true });
    });
  });

  it("fences consumed generation identities after restoration without treating a refusal as a commit", async () => {
    const storage = local(), session = await open(storage);
    await session.journal.begin(activation);
    await session.journal.clear(activation);
    const retry = await open(storage);
    expect(retry.committed.size).toBe(0);
    await expect(retry.journal.begin({ ...activation, generation: 6 })).rejects.toThrow();
    await expect(retry.journal.begin({ ...activation, hash: next.hash })).rejects.toThrow();
    await retry.journal.begin(activation); // verified refusal can leave the exact candidate prepared
    expect(await retry.journal.pending()).toEqual([activation]);
  });

  it("recovers an uncertain begin and never treats an unreadable tombstone store as an empty scan", async () => {
    const storage = local(), other = local();
    const services = [...roster(storage), { service: retired, storage: other, nodes: [] }];
    const session = await openRolloutJournal(approvedSha, services);
    storage.fail = "ack";
    await expect(session.journal.begin(activation)).rejects.toThrow();
    storage.fail = "";
    const retry = await openRolloutJournal(approvedSha, services);
    expect(await retry.journal.pending()).toEqual([activation]);
    other.fail = "get";
    await expect(retry.journal.pending()).rejects.toThrow();
    await expect(openRolloutJournal(approvedSha, services)).rejects.toThrow();
  });

  it("fails closed on incomplete, overlapping or corrupt storage, even for reads", async () => {
    const storage = local(), rows = roster(storage);
    await expect(openRolloutJournal(approvedSha, [...rows, ...rows])).rejects.toThrow();
    await expect(openRolloutJournal(approvedSha, [...rows, { service: retired, storage, nodes: [] }])).rejects.toThrow();
    await expect(openRolloutJournal(approvedSha, [...rows, { service: retired, storage: local(), nodes: [sibling] }])).rejects.toThrow();
    await expect(openRolloutJournal(approvedSha, [{ service, nodes: [], storage: undefined as never }])).rejects.toThrow();
    await expect(openRolloutJournal(approvedSha, [{ service, nodes: [], storage: { transaction: async () => undefined as never } }])).rejects.toThrow();
    const session = await prepared(storage);
    storage.fail = "get";
    await expect(session.journal.pending()).rejects.toThrow();
    expect(await session.inventory.commitCohort(cohort)).toBe("unknown");
    storage.fail = "";
    await expect(openRolloutJournal(approvedSha, [{ service, storage, nodes: [service] }])).rejects.toThrow();
    await expect(openRolloutJournal(approvedSha, [{ service: retired, storage, nodes: [service, sibling] }])).rejects.toThrow();
    storage.db.exec("UPDATE kv SET value='{}'");
    await expect(open(storage)).rejects.toThrow();
    await expect(session.journal.pending()).rejects.toThrow();
  });

  it("marks only the exact outstanding activation as a timed-out close-out, once, with checked proofs", async () => {
    const storage = local(), session = await prepared(storage);
    const proofs = [{ node: service, bootId: "boot-a", switchedAt: 150 }, { node: sibling, bootId: "boot-b", switchedAt: 151 }];
    await expect(session.journal.markClosingOut({ ...activation, hash: next.hash }, proofs)).rejects.toThrow();
    for (const bad of [[{ ...proofs[0]!, extra: 1 }], [proofs[0]!, proofs[0]!], [{ ...proofs[0]!, bootId: "" }], [{ ...proofs[0]!, switchedAt: -1 }]]) {
      await expect(session.journal.markClosingOut(activation, bad as typeof proofs)).rejects.toThrow();
    }
    await session.journal.markClosingOut(activation, proofs);
    const marked = { ...activation, closeOutProofs: proofs };
    const restart = await open(storage);
    expect(await restart.journal.pending()).toEqual([marked]);
    await expect(restart.journal.markClosingOut(marked, proofs)).rejects.toThrow(); // Once only.
    await restart.journal.clear(marked);
    expect(await (await open(storage)).journal.pending()).toEqual([]);
  });

  it("bounds storage and persists only checked fields, never arbitrary payloads", async () => {
    const storage = local(), session = await open(storage);
    await expect(openRolloutJournal(approvedSha, [{ service, storage, nodes: Array.from({ length: 129 }, (_, i) => `node${i}.example`) }])).rejects.toThrow();
    const extra = { extra: "untrusted" };
    const invalid: ApplyEnrollment[] = [Object.assign(attempt(a), extra), { ...attempt(a), managed: false },
      { ...attempt(a), service: retired }, { ...attempt(a), credentialGeneration: -1 },
      { ...base, transition: Object.assign({}, a.expected, extra) },
      { ...base, transition: { ...a.expected, candidate: Object.assign({}, a.expected.candidate, extra) } },
      { ...base, transition: { ...a.expected, candidate: { ...a.expected.candidate, version: "1".repeat(1000) + ".0.0" } } }];
    for (const entry of invalid) await expect(session.inventory.save(service, entry)).rejects.toThrow();
    await expect(session.inventory.save(retired, attempt(a))).rejects.toThrow();
    for (const row of [Object.assign({}, activation, extra), { ...activation, approvedSha: otherSha }, { ...activation, previous: 1 },
      { ...activation, generation: 0 }, { ...activation, hash: "bad" }]) await expect(session.journal.begin(row)).rejects.toThrow();
    expect(storage.db.prepare("SELECT COUNT(*) AS n FROM kv").get()?.n).toBe(0);
  });
});

it("records the content of the committed slot only where the journal has none, and only for that exact slot", async () => {
  const db = local(), session = await committed(db), content = "e".repeat(64);
  expect(session.committedContent.size).toBe(0);
  expect(await session.recordContent({ service, hash: next.hash, content })).toBe("not-recorded");
  expect(await session.recordContent({ service, hash: activation.hash, content: "not a digest" })).toBe("unknown");
  expect(await session.recordContent({ service: retired, hash: activation.hash, content })).toBe("unknown");
  expect((await open(db)).committedContent.size).toBe(0);
  expect(await session.recordContent({ service, hash: activation.hash, content })).toBe("recorded");
  // Never replaced: an activation recorded its own.
  expect(await session.recordContent({ service, hash: activation.hash, content: "f".repeat(64) })).toBe("recorded");
  const again = await open(db);
  expect([...again.committedContent]).toEqual([[service, content]]);
  expect([...again.committed]).toEqual([[service, activation.hash]]);
});
