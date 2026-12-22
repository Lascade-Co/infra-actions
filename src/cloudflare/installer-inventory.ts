// The trusted installer inventory (InstallerAuthority rows) from the installer grant records in Monitoring
// state plus a fresh, complete read of the account's Access apps and reusable policies. Pure: the reads
// happen in the Cloudflare provider's observe (and again right before a protected write), and in the
// monitoring inventory for its access map. Both use this one classification.
//
// - A record is the only evidence that apply owns an attachment. A live link without a record is never
//   adopted, whatever its name or shape: it is "unrecorded" and held until a person removes it.
// - An emergency revocation needs a matching record (below) and affirmative evidence: exactly one app with the
//   recorded id, every policy on it identified and expanded, and none of them the recorded policy. A duplicate id
//   or an unexpanded link is ambiguous: the row stays in the inventory and the plan's own verification holds it.
// - The policy a new grant attaches is the one account policy that admits exactly the installer principal and
//   nothing else (installerPolicyShape). None or more than one: no new grant.
// - A record is trusted only when it names that one policy and the node's one owned SSH app, checked before
//   revocation. Any other record is held, never attached from, adopted or marked revoked. A detaching record (attached:false, the removal's write-ahead mark) only
//   ever moves toward detach and completion: it is held too, never attached from.
import { createHash } from "node:crypto";
import { optedOut, type DesiredDroplet } from "../core/desired.js";
import { flattenName } from "../core/naming.js";
import { canonicalJson } from "../monitoring/canonical-json.js";
import type { InstallerRecord } from "../monitoring/installer-records.js";
import type { AgentAccess } from "../monitoring/plan.js";
import { INSTALLER_TOKEN } from "../monitoring/resolve.js";
import { appDestinations, appDomains, isOwnedApp, lc } from "./bodies.js";
import { installerPolicyShape, ruleToken, verifiedInstallerApp, type InstallerAuthority } from "./installer-access.js";
import type { AccessApp, AccessPolicy } from "./types.js";

export interface InstallerInputs {
  records: ReadonlyMap<string, InstallerRecord>;
  /** Every Access app of the account (a complete read). */
  apps: readonly AccessApp[];
  /** Every reusable Access policy of the account (a complete read). */
  policies: readonly AccessPolicy[];
  /** account.yaml cloudflare.service_tokens[infra-monitoring], lowercase; undefined when absent. */
  principalId: string | undefined;
  zoneNames: readonly string[];
  /** The desired droplets (the approved head). */
  droplets: readonly DesiredDroplet[];
}

export interface InstallerView {
  /** Trusted rows: every record that is not revoked, and an unattached row for each node that wants a derived grant. */
  inventory: Map<string, InstallerAuthority>;
  /** Recorded revocations and attachments affirmatively found gone. */
  revoked: Set<string>;
  /** For a revoked node whose one owned SSH app carries no link to the recorded policy: the keep row under which
   * people and group writes proceed with the link kept absent (never re-added). For a re-added node (below): the keep
   * row under which they proceed with the link left exactly as it is (never used, adopted, recorded or removed). */
  revokedKeep: Map<string, InstallerAuthority>;
  /** Revoked nodes whose installer link a person put back by hand, verifiably the installer policy alone on the node's
   * one owned SSH app: contained to the node (it stays revoked), a security finding (a deferred error). */
  readded: Set<string>;
  /** Records whose attachment was found gone this read, as read: apply marks each revoked. */
  newlyRevoked: Map<string, InstallerRecord>;
  /** Nodes whose SSH app carries an installer link with no record. The row, when the link is verifiably the
   * installer policy alone on the node's one app, lets the plan prove the remaining gate (never inventory); its
   * keep row (unrecordedKeep) lets people and group writes proceed with the link left exactly as it is. */
  unrecorded: Map<string, InstallerAuthority | undefined>;
  /** Records of a node whose name maps to no SSH hostname under the account's zones. */
  unmapped: Set<string>;
  /** Records held as they are (never a trusted row): a detaching record, or one that does not name the one account
   * policy and the node's one owned SSH app. The gate row, as for unrecorded, when the live link is verifiably the
   * installer policy alone on the node's one app. */
  heldRecords: Map<string, { why: keyof typeof RECORD_HOLDS; record: InstallerRecord; gate?: InstallerAuthority; keep?: InstallerAuthority }>;
  /** The one account policy a new derived grant attaches, when exactly one exists. */
  policyId?: string;
}

/** One installer read: the records in Monitoring state and complete reads of the account's Access apps and reusable
 * policies, or why it could not be made (names only). */
export type InstallerRead =
  | { records: ReadonlyMap<string, InstallerRecord>; apps: readonly AccessApp[]; policies: readonly AccessPolicy[] }
  | { unread: string };

/**
 * The installer read of one plan round, made once by the Cloudflare provider's observe and classified again, the same
 * way (installerView), by the monitoring inventory that observes after it. So monitoring and Cloudflare never disagree
 * on a node's installer access: a link removed between two reads, or one read failing while the other succeeds, can
 * no longer make one hold what the other trusts. The applier's own fresh read (apply time) does not use it.
 */
export class InstallerReadShare {
  private read: InstallerRead | undefined;
  private attaches: ReadonlySet<string> | undefined;
  /** A new plan round (the Cloudflare provider's observe starts): the last round's read and plan are never used again. */
  begin(): void {
    this.read = undefined;
    this.attaches = undefined;
  }
  /** The nodes whose installer grant this round's Cloudflare plan attaches (its installerAttach change ops). */
  planAttach(nodes: Iterable<string>): void {
    this.attaches = new Set(nodes);
  }
  /** This round's planned attaches; undefined when Cloudflare planned none this round. Only a plan's prediction: the
   * applier's fresh read at apply time decides, never this. */
  attaching(): ReadonlySet<string> | undefined {
    return this.attaches;
  }
  publish(read: InstallerRead): void {
    this.read = read;
  }
  /** This round's read; undefined when Cloudflare made none (monitoring then reads for itself). */
  current(): InstallerRead | undefined {
    return this.read;
  }
}

/** Only the fields that decide who matches: read-only metadata (app_count, timestamps) never enters a row, so
 * the proof a protected write re-checks stays the same across this run's own attachments. */
function core(p: AccessPolicy): AccessPolicy {
  const { id, name, decision, include, reusable } = p;
  return structuredClone({ id, name, decision, include, reusable, ...(p.require ? { require: p.require } : {}), ...(p.exclude ? { exclude: p.exclude } : {}) });
}
/** A policy that can never verify: its record's account policy is missing or not installer-only. */
const unverifiable = (policyId: string): AccessPolicy => ({ id: policyId, name: "", decision: "non_identity", include: [], reusable: true });

/** The node's SSH hostname under the account's zones, or undefined. */
export const sshHost = (node: string, zones: readonly string[]) => {
  const f = flattenName(lc(node), zones);
  return f.ok ? f.sshHostname : undefined;
};
/** The app names the hostname anywhere: its domains, or a destination by hostname. */
export const namesHost = (a: AccessApp, host: string) => appDomains(a).includes(host) ||
  (a.destinations ?? []).some((d) => typeof d?.hostname === "string" && lc(d.hostname) === host);
/** No app of any kind names the hostname, and none has the recorded app id, in a complete read. */
const bareHost = (apps: readonly AccessApp[], host: string, appId?: string) =>
  !apps.some((a) => namesHost(a, host) || (appId !== undefined && a.id === appId));
const hostApps = (apps: readonly AccessApp[], host: string) => apps.filter((a) => isOwnedApp(a) && appDomains(a).includes(host));
/** A reusable or unexpanded link: how an installer grant attaches. */
const isLink = (p: AccessPolicy) => !!p && typeof p === "object" && (p.reusable === true || !p.decision);
const lists = (p: AccessPolicy, principal: string) => Array.isArray(p?.include) && p.include.some((r) => lc(ruleToken(r)) === principal);

/** Affirmative evidence only: exactly one app with the recorded id, every policy identified and expanded, none the recorded one. */
export function attachmentGone(r: InstallerRecord, apps: readonly AccessApp[]): boolean {
  const matches = apps.filter((a) => a.id === r.appId);
  if (matches.length !== 1) return false;
  const ps = matches[0]!.policies;
  if (!Array.isArray(ps)) return false;
  if (ps.some((p) => !p || typeof p !== "object" || typeof p.id !== "string" || !p.id || !p.decision)) return false;
  return !ps.some((p) => p.id === r.policyId);
}

/** Human-listed access: a non-reusable, expanded policy on the node's app naming the principal (its ssh list). */
const independentOn = (apps: readonly AccessApp[], principal: string) =>
  apps.some((a) => (a.policies ?? []).some((p) => !!p && !isLink(p) && lists(p, principal)));

/** Why a record is held (names only): the Cloudflare plan's note and the monitoring hold. */
export const RECORD_HOLDS = {
  mismatch: "installer record does not match the account policy or app",
  detaching: "installer record is detaching (a removal in progress); never attached from",
} as const;

export function installerView(i: InstallerInputs): InstallerView {
  const view: InstallerView = { inventory: new Map(), revoked: new Set(), newlyRevoked: new Map(), unrecorded: new Map(), unmapped: new Set(), heldRecords: new Map(), revokedKeep: new Map(), readded: new Set() };
  const principal = i.principalId ? lc(i.principalId) : undefined;
  const byName = new Map(i.droplets.map((d) => [d.name, d]));
  const candidates = principal ? i.policies.filter((p) => installerPolicyShape(p, principal)) : [];
  if (candidates.length === 1) view.policyId = candidates[0]!.id!;
  const accountPolicy = (id: string, principalId: string) => {
    const found = i.policies.filter((p) => p?.id === id);
    return found.length === 1 && installerPolicyShape(found[0]!, principalId) ? core(found[0]!) : unverifiable(id);
  };

  /** The keep row that pins the recorded link absent on the node's one owned app, when no link to it is there. */
  const absentKeep = (node: string, r: InstallerRecord) => {
    const host = sshHost(node, i.zoneNames);
    const apps = host ? hostApps(i.apps, host) : [];
    if (!host || !principal || apps.length !== 1 || (apps[0]!.policies ?? []).some((p) => p?.id === r.policyId)) return;
    view.revokedKeep.set(node, { node, host, appId: apps[0]!.id, policyId: r.policyId, principalId: principal, attached: false,
      approved: true, revoked: false, frozen: !!byName.get(node)?.frozen, policy: accountPolicy(r.policyId, principal), held: true });
  };
  /** A revoked record whose link is back on the node's one owned app, exactly the installer policy alone (re-added by hand):
   * the keep row that leaves the link as it is. It never authorizes an attach, a detach, an adoption or any use. */
  const readdedKeep = (node: string, r: InstallerRecord) => {
    const host = sshHost(node, i.zoneNames);
    const apps = host ? hostApps(i.apps, host) : [];
    if (!host || !principal || apps.length !== 1) return;
    const link = (apps[0]!.policies ?? []).filter((p) => p?.id === r.policyId);
    if (link.length !== 1 || !installerPolicyShape(link[0]!, principal)) return;
    view.readded.add(node);
    view.revokedKeep.set(node, { node, host, appId: apps[0]!.id, policyId: r.policyId, principalId: principal, attached: true,
      approved: true, revoked: false, frozen: !!byName.get(node)?.frozen, policy: core(link[0]!), held: true });
  };
  for (const [node, r] of i.records) {
    if (r.revoked) {
      view.revoked.add(node);
      absentKeep(node, r);
      if (!view.revokedKeep.has(node)) readdedKeep(node, r);
      continue;
    }
    const host = sshHost(node, i.zoneNames);
    if (!host) {
      view.unmapped.add(node);
      continue;
    }
    const apps = hostApps(i.apps, host);
    const frozen = !!byName.get(node)?.frozen;
    const d = byName.get(node);
    // The removal's own detach on an opted-out node whose app is gone altogether: no attachment can remain and
    // nothing gates or quarantines the hostname, so the record is not held (its completion deletes it). A re-opt-in
    // still holds it until then.
    if (!r.attached && optedOut(d) && bareHost(i.apps, host, r.appId)) continue;
    const why = !r.attached ? "detaching" as const
      : r.policyId !== view.policyId || apps.length !== 1 || apps[0]!.id !== r.appId ? "mismatch" as const : undefined;
    // Checked before revocation: a record that does not match is held as it is, never marked revoked.
    if (why) {
      // The remaining gate is still provable when the node's one app carries the record's policy, exactly the
      // installer policy alone. The row only proves that gate: it never authorizes a write.
      const link = apps.length === 1 && principal ? (apps[0]!.policies ?? []).filter((p) => p?.id === r.policyId) : [];
      const gate = link.length === 1 && installerPolicyShape(link[0]!, principal!) ? {
        node, host, appId: apps[0]!.id, policyId: r.policyId, principalId: principal!, attached: true,
        approved: true, revoked: false, frozen, policy: core(link[0]!),
      } : undefined;
      // The keep row: people writes on the node's one app keep the link exactly as observed. The gate when the link is
      // there; otherwise its verified absence (the plan checks the app's shape). Never an attach, detach or adoption.
      const keep: InstallerAuthority | undefined = gate ? { ...gate, held: true }
        : apps.length === 1 && principal && !link.length ? {
          node, host, appId: apps[0]!.id, policyId: r.policyId, principalId: principal, attached: false,
          approved: true, revoked: false, frozen, policy: accountPolicy(r.policyId, principal), held: true,
        } : undefined;
      view.heldRecords.set(node, { why, record: r, ...(gate ? { gate } : {}), ...(keep ? { keep } : {}) });
      continue;
    }
    // Only an attachment that matches, as apply recorded it, can be revoked; a detaching record's gap is apply's own work.
    if (attachmentGone(r, i.apps)) {
      view.revoked.add(node);
      view.newlyRevoked.set(node, r);
      absentKeep(node, r);
      continue;
    }
    view.inventory.set(node, {
      node, host, appId: r.appId, policyId: r.policyId, principalId: r.principalId, attached: true,
      approved: true, revoked: false, frozen, policy: accountPolicy(r.policyId, r.principalId),
    });
  }

  if (!principal) return view;
  for (const d of i.droplets) {
    if (i.records.has(d.name) || !(d.monitoring || d.derivedInstaller)) continue;
    const host = sshHost(d.name, i.zoneNames);
    if (!host) continue;
    const apps = hostApps(i.apps, host);
    const links = apps.flatMap((a) => (a.policies ?? []).filter((p) => isLink(p) && (p.id === view.policyId || lists(p, principal))).map((p) => ({ a, p })));
    if (links.length) {
      // Never adopted: held until a person removes it. When it is verifiably the installer policy alone on the
      // node's one app, the rest of that app is still a provable gate.
      const only = apps.length === 1 && links.length === 1 && view.policyId && links[0]!.p.id === view.policyId &&
        installerPolicyShape(links[0]!.p, principal) ? links[0]! : undefined;
      view.unrecorded.set(d.name, only && {
        node: d.name, host, appId: only.a.id, policyId: view.policyId!, principalId: principal, attached: true,
        approved: true, revoked: false, frozen: d.frozen, policy: core(only.p),
      });
      continue;
    }
    if (!d.derivedInstaller || !view.policyId || apps.length !== 1) continue;
    view.inventory.set(d.name, {
      node: d.name, host, appId: apps[0]!.id, policyId: view.policyId, principalId: principal, attached: false,
      approved: true, revoked: false, frozen: d.frozen, policy: accountPolicy(view.policyId, principal),
    });
  }
  return view;
}

/** Hold reasons the monitoring module shows for a node (names only, never ids or values). */
export const INSTALLER_HOLDS = {
  revoked: "emergency revocation: installer access is not recreated; a person must uninstall the agent by hand, then remove the node's opt-in and delete the droplet or restore its access",
  unrecorded: "held: an installer grant is present without its record in Monitoring state (a record write failed, or it was attached by hand); remove it in Cloudflare Access so apply can attach and record it",
  overlap: "held: an independent grant overlaps the installer attachment; pending manual cleanup",
  unverified: "held: the recorded installer grant could not be verified against Cloudflare Access",
  unmapped: "held: an installer grant record names a node with no SSH hostname under the account's zones",
  unreadable: "held: installer access could not be read",
  noPrincipal: "held: installer access unknown: infra-monitoring is not in account.yaml cloudflare.service_tokens",
  noApp: "held: installer access unknown: the node does not have exactly one SSH Access app",
  mismatch: `held: ${RECORD_HOLDS.mismatch}`,
  detaching: `held: ${RECORD_HOLDS.detaching}`,
} as const;

/**
 * The monitoring module's view of one node's installer access, from the same classification: the access entry
 * (undefined: unknown) and a hold. A held node keeps its existing Worker entry as is (planAgents).
 *
 * `droplets` (the approved head) tells which nodes still want an agent (not optedOut, the definition monitoring uses
 * too: an edge-only node no longer wants one). Without it every node counts as wanted.
 * A node that no longer wants it is being removed, and its removal must be able to finish:
 * - a detaching record (the removal's own write-ahead mark): the link still there, exactly the installer policy alone on
 *   the record's app, is derived access, so the removal detaches it again; the link affirmatively gone is no derived
 *   access, so the removal completes and deletes the record; anything else stays held.
 * - a record whose app is affirmatively gone (no app covers the node's SSH hostname and none has the recorded id, in a
 *   complete read): attached is derived access, so the removal marks it and completes with nothing to detach;
 *   detaching is none.
 * - no record and no app at all on the node's SSH hostname: known, no access (an orphan tombstone can complete).
 * A node that wants monitoring keeps the holds as they were: unknown access is never guessed for it.
 */
export function installerAccess(view: InstallerView, i: Pick<InstallerInputs, "apps" | "principalId" | "zoneNames"> & { droplets?: readonly DesiredDroplet[] },
  node: string): { access?: AgentAccess; hold?: string } {
  const principal = i.principalId ? lc(i.principalId) : undefined;
  const host = sshHost(node, i.zoneNames);
  const apps = host ? hostApps(i.apps, host) : [];
  const independent = !!principal && independentOn(apps, principal);
  const d = i.droplets?.find((x) => x.name === node);
  // The shared opt-out definition (an edge-only node no longer wants an agent): its removal must be able to finish.
  const wanted = !i.droplets || !optedOut(d);
  // The checkout lists the installer token in the node's ssh list: an independent grant the Cloudflare plan counts as
  // overlapping the attachment (installerDecision), even before it is live.
  const listed = !!d?.sshTokens?.includes(INSTALLER_TOKEN);
  // No app of any kind on the hostname, in a complete read: nothing can grant access there.
  const bare = !!host && bareHost(i.apps, host);
  if (view.revoked.has(node)) return { access: { derived: false, independent, block: "revoked" }, hold: INSTALLER_HOLDS.revoked };
  if (view.unmapped.has(node)) return { hold: INSTALLER_HOLDS.unmapped };
  if (view.unrecorded.has(node)) return { hold: INSTALLER_HOLDS.unrecorded };
  const rh = view.heldRecords.get(node);
  if (rh) {
    const r = rh.record;
    if (!wanted && bare && !i.apps.some((a) => a.id === r.appId)) return { access: { derived: r.attached, independent: false } };
    if (!wanted && rh.why === "detaching" && apps.length === 1 && apps[0]!.id === r.appId) {
      if (rh.gate?.appId === r.appId) return independent ? { hold: INSTALLER_HOLDS.overlap } : { access: { derived: true, independent } };
      if (attachmentGone(r, i.apps)) return { access: { derived: false, independent } };
    }
    return { hold: INSTALLER_HOLDS[rh.why] };
  }
  if (!wanted && bare && !view.inventory.has(node)) return { access: { derived: false, independent: false } };
  // Unknown access is a hold, so the node's Worker entry is kept as is in every service (never retired around it).
  if (!principal) return { hold: INSTALLER_HOLDS.noPrincipal };
  const row = view.inventory.get(node);
  if (row) {
    const app = i.apps.filter((a) => a.id === row.appId);
    const ps = app.length === 1 && Array.isArray(app[0]!.policies) ? app[0]!.policies : undefined;
    const link = ps?.filter((p) => p?.id === row.policyId) ?? [];
    const derived = link.length === 1 && installerPolicyShape(link[0]!, principal) && installerPolicyShape(row.policy, principal);
    // A rotated principal, an unreadable app, a link that is not exactly the installer policy, or a recorded
    // attachment that is neither present nor affirmatively gone: unknown, held.
    if (row.principalId !== principal || !ps || (link.length && !derived) || (row.attached && !derived)) return { hold: INSTALLER_HOLDS.unverified };
    if (derived && (independent || listed)) return { hold: INSTALLER_HOLDS.overlap };
    // The node's one owned SSH app must be in the shape the plan verifies before it may write it: an app the Cloudflare
    // plan quarantines (edited by hand, say) is unverified here too.
    if (!host || apps.length !== 1 || apps[0]!.id !== row.appId || !verifiedInstallerApp(row, node, host, apps[0]!)) return { hold: INSTALLER_HOLDS.unverified };
    return { access: { derived, independent } };
  }
  // No record: no derived grant. Known only for a node with exactly one SSH app.
  return apps.length === 1 ? { access: { derived: false, independent } } : { hold: INSTALLER_HOLDS.noApp };
}

/**
 * The revision of one node's installer access snapshot: its record and every app on its SSH hostname or with the
 * recorded app id, reduced to what decides who gets in (read-only metadata left out). The applier's fresh access
 * read carries it; the removal's grant write compares it with its own re-read and refuses any change in between.
 */
export function installerRevision(node: string, record: InstallerRecord | undefined, apps: readonly AccessApp[], zoneNames: readonly string[]): string {
  const host = sshHost(node, zoneNames);
  const relevant = apps.filter((a) => (!!host && appDomains(a).includes(host)) || (!!record && a.id === record.appId));
  const norm = relevant.map((a) => JSON.parse(JSON.stringify({
    id: a.id ?? null, name: a.name ?? null, type: a.type ?? null, destinations: appDestinations(a).sort(),
    policies: Array.isArray(a.policies) ? a.policies.map((p) => (p && typeof p === "object" ? { ...core(p), precedence: p.precedence ?? null } : null)) : null,
  }))).sort((x, y) => canonicalJson(x) < canonicalJson(y) ? -1 : 1);
  return createHash("sha256").update(canonicalJson({ v: 1, node, record: record ?? null, apps: norm })).digest("hex");
}
