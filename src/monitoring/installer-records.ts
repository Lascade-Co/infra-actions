// The installer grant records: installer/<node>.json in Monitoring state, one per node whose derived
// installer grant (the infra-monitoring service token's reusable Access policy, linked to the node's SSH
// app) apply attached. Trusted ownership comes from these records only, never from an Access policy's
// name, token or shape.
//
//   { v: 1, node, appId, policyId, principalId, attached, revoked }
//
// - attached: true, revoked: false: apply attached the grant (written in the same run, right after the
//   Cloudflare PUT that attached it was confirmed).
// - attached: true, revoked: true: an emergency revocation. A complete read of the recorded app showed the
//   recorded attachment gone (removed in the dashboard). The grant is never recreated; the record is
//   cleared only by a completed removal (below), so the node must be opted out, removed and opted in again.
// - attached: false, revoked: false: apply's own removal is detaching the grant (write-ahead). A missing
//   attachment then is apply's own work, never an emergency revocation. The removal deletes the record in
//   the same transaction that records its completion (removeInstallerRecord), so a later opt-in starts fresh.
//
// Nothing here is a secret: ids only.
import { StateBranchError, type StateBranch, type StateTx } from "./state-branch.js";

export const INSTALLER_PREFIX = "installer/";

export interface InstallerRecord {
  v: 1;
  node: string;
  appId: string;
  policyId: string;
  principalId: string;
  attached: boolean;
  revoked: boolean;
}

const FIELDS = ["v", "node", "appId", "policyId", "principalId", "attached", "revoked"] as const;
/** A droplet name: a lowercase domain. */
const NODE_RE = /^[a-z0-9](?:[a-z0-9.-]{0,251}[a-z0-9])?$/;
/** Cloudflare ids (UUIDs or hex): a short, safe token. */
const ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;

const plain = (x: unknown): x is Record<string, unknown> => !!x && typeof x === "object" && !Array.isArray(x);

/** installer/<node>.json. Throws malformed for a name no droplet can have. */
export function installerFile(node: string): string {
  if (typeof node !== "string" || !NODE_RE.test(node) || node.includes("..")) throw new StateBranchError("malformed", "unsafe installer record name");
  return `${INSTALLER_PREFIX}${node}.json`;
}

/** The node's record, or undefined when absent. Anything but exactly a valid record for this node is malformed. */
export function parseInstallerRecord(raw: unknown, node: string): InstallerRecord | undefined {
  if (raw === undefined) return undefined;
  const r = raw as Record<string, unknown>;
  const ok = plain(raw) && Object.keys(r).length === FIELDS.length && FIELDS.every((k) => Object.hasOwn(r, k)) &&
    r["v"] === 1 && r["node"] === node &&
    [r["appId"], r["policyId"], r["principalId"]].every((id) => typeof id === "string" && ID_RE.test(id)) &&
    r["policyId"] !== r["principalId"] &&
    typeof r["attached"] === "boolean" && typeof r["revoked"] === "boolean" &&
    // A revocation is only ever recorded against an attachment.
    !(r["revoked"] === true && r["attached"] === false);
  if (!ok) throw new StateBranchError("malformed", "an installer grant record is not valid");
  return { v: 1, node, appId: r["appId"] as string, policyId: r["policyId"] as string, principalId: r["principalId"] as string,
    attached: r["attached"] as boolean, revoked: r["revoked"] as boolean };
}

export interface InstallerRecords {
  /** Every record, by node. */
  records: ReadonlyMap<string, InstallerRecord>;
  /** Nodes whose record holds an emergency revocation. */
  revoked: ReadonlySet<string>;
}

/**
 * Every installer/<node>.json in Monitoring state, from one listing. Any other .json state file under
 * installer/ (a nested path, a name no droplet can have) and any invalid record is malformed state: the
 * caller holds, never skips it, because a skipped revocation could be recreated.
 */
export async function readInstallerRecords(state: Pick<StateBranch, "list" | "read">): Promise<InstallerRecords> {
  const records = new Map<string, InstallerRecord>();
  const revoked = new Set<string>();
  for (const path of await state.list(INSTALLER_PREFIX)) {
    const node = path.slice(INSTALLER_PREFIX.length, -".json".length);
    let file: string | undefined;
    try { file = installerFile(node); } catch { /* malformed below */ }
    if (file !== path) throw new StateBranchError("malformed", "an installer grant record has an unsafe file name");
    const record = parseInstallerRecord(await state.read(path), node);
    if (!record) throw new StateBranchError("malformed", "an installer grant record vanished while it was read");
    records.set(node, record);
    if (record.revoked) revoked.add(node);
  }
  return { records, revoked };
}

const same = (a: InstallerRecord, b: InstallerRecord) => FIELDS.every((k) => a[k] === b[k]);

/**
 * Inside a transaction: record the grant apply just attached. Never overwrites an emergency revocation or
 * another attachment of the node (conflict). A detaching record of the same link is replaced: a re-opt-in
 * cancelled its removal. Idempotent for the same attachment.
 */
export async function putAttachedRecord(tx: StateTx, link: Pick<InstallerRecord, "node" | "appId" | "policyId" | "principalId">): Promise<void> {
  const path = installerFile(link.node);
  const next: InstallerRecord = { v: 1, node: link.node, appId: link.appId, policyId: link.policyId, principalId: link.principalId, attached: true, revoked: false };
  parseInstallerRecord(next, link.node);
  const old = parseInstallerRecord(await tx.get(path), link.node);
  if (old && same(old, next)) return;
  if (old && (old.revoked || old.attached)) throw new StateBranchError("conflict", "the node already has an installer grant record");
  await tx.put(path, next);
}

/**
 * Inside a transaction: mark the emergency revocation of exactly this record. False (nothing written) when
 * the record changed since it was read; the caller re-plans.
 */
export async function putRevokedRecord(tx: StateTx, seen: InstallerRecord): Promise<boolean> {
  const path = installerFile(seen.node);
  const now = parseInstallerRecord(await tx.get(path), seen.node);
  if (!now || !same(now, seen) || !now.attached || now.revoked) return false;
  await tx.put(path, { ...now, revoked: true });
  return true;
}

/**
 * Inside a transaction, for apply's own removal (before it detaches the grant): the write-ahead mark that
 * makes the coming absence of the attachment apply's own work. Refuses a revoked or already detaching record.
 */
export async function putDetachingRecord(tx: StateTx, node: string): Promise<void> {
  const path = installerFile(node);
  const now = parseInstallerRecord(await tx.get(path), node);
  if (!now || !now.attached || now.revoked) throw new StateBranchError("conflict", "no attached installer grant record to detach");
  await tx.put(path, { ...now, attached: false });
}

/**
 * Inside a transaction, for apply's own removal: delete the node's record, in the same transaction that records
 * the removal's completion. This is the only way a revocation is cleared: the next opt-in starts fresh.
 */
export async function deleteInstallerRecord(tx: StateTx, node: string): Promise<void> {
  await tx.delete(installerFile(node));
}
