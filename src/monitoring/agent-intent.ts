// Offline reconstruction for the injected applier. No report, transports, credentials, or writes.
import { isDeepStrictEqual } from "node:util";
import monitoringSchema from "../../schema/monitoring.schema.json" with { type: "json" };
import { resolvePeople, type DesiredState } from "../core/desired.js";
import type { InfraConfig } from "../core/model.js";
import type { ObservedDroplet } from "../core/observed.js";
import type { PlanOp } from "../core/plan.js";
import { validate } from "../core/schema.js";
import { parseWhoList } from "../core/values.js";
import type { ApplyEnrollment, ApprovedAgentChange, ApprovedAgentPlan } from "./apply-agents.js";
import { configHash, type ConfigHashInput } from "./canonical.js";
import { FINISH_REMOVAL, removalUnderWay, retainedOnly, type AgentAccess, type AgentIdentity, type AgentStep } from "./plan.js";
import { resolveMonitoring } from "./resolve.js";
import type { AgentArch } from "./types.js";

/** Out-of-band data keyed by exact service AND node, not checkout data or TypeScript defaults.
 * Only a deployment needs a candidate architecture and credential generation. */
export interface TrustedAgentTarget {
  /** Positive provider instance ID that the node's name points at today (buildAgentAllowlist). The name is not
   * proof of identity: the trust anchor is the host key a person pinned in MONITORING_KNOWN_HOSTS, which SSH
   * checks before any remote step. The durable binding (AgentIntentInput.inventory.instanceIds) records the
   * instance apply actually installed on, and this value must match it. */
  instanceId: number;
  arch?: AgentArch;
  /** Must equal the single trusted value in AgentIntentInput.credentialGenerations; never a second source. */
  credentialGeneration?: number;
  access?: AgentAccess;
}

export interface AgentIntentInput {
  /** Trusted caller must verify provenance, immutable checkout identity and full base/head validation. */
  approvedSha: string;
  base?: InfraConfig;
  head: { sha: string; config: InfraConfig };
  /** Validated re-plan after provisioning, including non-agent members of monitored services. */
  desired: DesiredState;
  /** Trusted, fresh, complete ownership inventory, including every managed enrollment and tombstone.
   * An absent node can represent no enrollment only with this complete snapshot. */
  inventory?: {
    complete: true;
    entries: ReadonlyMap<string, ApplyEnrollment>;
    /** The instance each enrollment was actually installed on, from the durable enrollment journal, not today's
     * inventory or roster. */
    instanceIds: ReadonlyMap<string, number>;
  };
  allowlist: ReadonlyMap<string, ReadonlyMap<string, TrustedAgentTarget>>;
  /** The exact map passed to workerConfig (rolloutInputs over the same trusted inventory). The Worker
   * candidate expects hashes built from it, so it is the only credential generation hashed here. */
  credentialGenerations: ReadonlyMap<string, number>;
  /** Independent guards, also for removed nodes. Include unresolved Worker service transactions. */
  frozen: ReadonlySet<string>;
  pendingServices: ReadonlySet<string>;
}

export type AgentIntentResult =
  | { status: "held"; reason: string; ops: readonly [] }
  | {
    status: "ready";
    approvedPlan: ApprovedAgentPlan;
    ops: readonly PlanOp[];
    holds: ReadonlyMap<string, string>;
    /** Do not prepare a partial Worker cohort for these services. */
    heldServices: ReadonlySet<string>;
    /** Removed nodes whose recordings and state were kept for manual deletion. Informational only. */
    retainedData: ReadonlySet<string>;
  };

/** A member an earlier run switched without journaling the activation: the apply's Worker pass adopts it (U3). */
export const SWITCH_UNJOURNALED = "switch unresolved: an earlier run switched this node and never journaled its activation; the apply's Worker pass adopts, activates or reports it";
/** A node re-opted in over its recorded removal while its service is held: it waits with that service. */
export const REOPT_HELD = "re-opted-in agent cleanup needs independent reconciliation: its service is held, so its recorded removal is neither cancelled nor run until the service's other hold clears";
/** Every agent change of a service whose Worker activation an earlier run left pending (the journal's pending row):
 * held until the apply's Worker pass resolves it. Names the cause, never a value. */
export const ACTIVATION_PENDING = "activation pending: an earlier run's Worker activation of this service is unresolved; the apply's Worker pass resumes, settles or reports it";

const sha = /^[a-f0-9]{40}$/;
const digest = /^[a-f0-9]{64}$/;
const version = /^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$/;
const domain = new RegExp(monitoringSchema.definitions.domain.pattern);
const generation = (n: unknown): n is number => typeof n === "number" && Number.isSafeInteger(n) && n >= 0;
const validInstanceId = (n: unknown): n is number => generation(n) && n > 0;
const identity = ({ version, configHash }: AgentIdentity) => ({ version, configHash });
const validIdentity = (p: AgentIdentity) => !!p && typeof p.version === "string" && p.version.length <= 32 && version.test(p.version) &&
  typeof p.configHash === "string" && digest.test(p.configHash);
const cleanupComplete = (e: ApplyEnrollment) => e.cleanup === "removed" || e.cleanup === "node-revoked" || e.cleanup === "retained";
const optionalBool = (x: unknown) => x === undefined || typeof x === "boolean";
const held = (reason: string): AgentIntentResult => ({ status: "held", reason, ops: [] });
const opFor = (node: string, action: "create" | "update" | "delete", before: PlanOp["before"], after: PlanOp["after"]): PlanOp => ({
  module: "monitoring", provider: "monitoring", kind: "agent-installation", key: node, droplet: node, action, before, after,
  reason: "approved agent change",
});

/** The instance scope for every monitored droplet whose name exactly one live droplet holds: keyed by service,
 * then node, with instanceId set to that droplet's live ID. The opt-in carries no instance ID, so the name is the
 * only link; the host key in MONITORING_KNOWN_HOSTS is the identity check. A duplicate name (status "conflict"),
 * a droplet not in `observed`, or a live ID that disagrees with the desired state's gets no entry and is held.
 * It supplies only instanceId: the caller merges in arch, credentialGeneration and access from their own trusted
 * sources. An opted-out node (no monitoring in the desired state) gets no entry, so its cleanup scope must come
 * from elsewhere. */
export function buildAgentAllowlist(
  desired: DesiredState,
  observed: ReadonlyMap<string, { id: number; status: string }>,
): ReadonlyMap<string, ReadonlyMap<string, TrustedAgentTarget>> {
  const allowlist = new Map<string, Map<string, TrustedAgentTarget>>();
  for (const d of desired.droplets) {
    const service = d.monitoring?.service, live = observed.get(d.name);
    if (!service || d.status !== "exists" || !live || !validInstanceId(live.id) || d.observed?.id !== live.id) continue;
    const scope = allowlist.get(service) ?? allowlist.set(service, new Map()).get(service)!;
    scope.set(d.name, { instanceId: live.id });
  }
  return allowlist;
}

/** `revokedOk`: an emergency revocation does not block this step (a removal's cut-off, a gone instance, or the steps
 * after the SSH remove); only known access is required. `needsRoute`: the step runs over SSH. */
function isBlocked(access: AgentAccess | undefined, needsRoute: boolean, revokedOk = false): boolean {
  return !access || (access.block !== undefined && !(revokedOk && access.block === "revoked")) ||
    typeof access.derived !== "boolean" || typeof access.independent !== "boolean" ||
    (needsRoute && !access.derived && !access.independent);
}
/** Not yet cut off at the Worker: the removal's next step is the counter bump and the generation without the node. */
export const beforeCutOff = (e: Pick<ApplyEnrollment, "cleanup">) => e.cleanup === undefined || e.cleanup === "quiescing";

/** Pure by construction. Only independent input can reconstruct a candidate for apply. The
 * caller still needs approval/rollout rechecks, scoped grants, exact Worker cohort preparation,
 * proven transport and durable inventory; this function does not admit or run the applier. */
export function reconstructAgentIntent(input: AgentIntentInput): AgentIntentResult {
  const { approvedSha, base, head: { sha: headSha, config: head }, desired, pendingServices } = input;
  if (typeof approvedSha !== "string" || !sha.test(approvedSha) || /^0+$/.test(approvedSha) || approvedSha !== headSha) {
    return held("approved head is unavailable or mismatched");
  }
  if (!base) return held("reviewed base is unavailable");
  if (head.account.oneuptime?.mode !== "apply" || desired.account.oneuptime?.mode !== "apply") {
    return held("OneUptime write mode is not approved");
  }
  if (input.inventory?.complete !== true || !input.inventory.instanceIds) return held("complete trusted agent inventory is unavailable");
  if (!input.frozen || !input.allowlist || !pendingServices) return held("independent agent guards are unavailable");
  if (typeof input.credentialGenerations?.get !== "function") return held("trusted credential generations are unavailable");
  const { instanceIds } = input.inventory;

  const before = resolveMonitoring(base), after = resolveMonitoring(head);
  if ([...before.diagnostics, ...after.diagnostics].some((d) => d.level === "error")) {
    return held("monitoring intent did not resolve cleanly on both checkouts");
  }
  const oldFiles = new Map(base.droplets.map(({ file }) => [file.name, file]));
  const files = new Map(head.droplets.map(({ file }) => [file.name, file]));
  const post = new Map(desired.droplets.map((d) => [d.name, d]));
  if (oldFiles.size !== base.droplets.length || files.size !== head.droplets.length ||
      post.size !== desired.droplets.length || post.size !== files.size ||
      !isDeepStrictEqual(head.account, desired.account)) return held("post-provision desired state does not match approved intent");
  for (const [node, file] of files) {
    const d = post.get(node), effective = after.nodes.get(node);
    if (!d || !isDeepStrictEqual(d.spec, file) || !isDeepStrictEqual(d.monitoring, effective) ||
        d.derivedInstaller !== effective?.needsAgent || d.frozen !== file.frozen || d.env !== file.env) {
      return held("post-provision desired state does not match approved intent");
    }
  }
  if (desired.diagnostics.some((d) => d.level === "error")) return held("post-provision desired state has errors");

  // Reviewed manifests are append-only, including ones not used by the current rollout.
  const releases = head.agentReleases;
  for (const [tag, pin] of Object.entries(releases)) {
    if (tag !== pin.version || validate("agent-release", pin).length) return held("agent release manifest is invalid");
  }
  for (const [tag, pin] of Object.entries(base.agentReleases)) {
    if (!Object.hasOwn(releases, tag) || !isDeepStrictEqual(releases[tag], pin)) return held("reviewed release manifest changed or disappeared");
  }

  const inventory = new Map<string, ApplyEnrollment>();
  for (const [node, e] of input.inventory.entries) {
    if (!e || typeof node !== "string" || !domain.test(node) || typeof e.service !== "string" || !domain.test(e.service) ||
        typeof e.managed !== "boolean" || !generation(e.credentialGeneration) ||
        !optionalBool(e.tombstone) || !optionalBool(e.unknown) || !optionalBool(e.disabled) || !optionalBool(e.retained) ||
        (e.deployed !== undefined && (!validIdentity(e.deployed) || cleanupComplete(e) || e.disabled)) ||
        (!e.deployed && (e.ready || e.heartbeat)) || (e.cleanup !== undefined && (!e.tombstone ||
        !["quiescing", "quiesced", "removed", "node-revoked", "retained"].includes(e.cleanup))) ||
        (e.cleanup === "retained" && !e.retained) ||
        (e.retained && (e.deployed !== undefined || e.cleanup === "quiescing" || e.cleanup === "quiesced"))) {
      return held("trusted agent inventory contains an unresolved record");
    }
    inventory.set(node, structuredClone(e));
  }

  const wanted = new Set<string>();
  const changes = new Map<string, ApprovedAgentChange>();
  const ops: PlanOp[] = [];
  const holds = new Map<string, string>();
  const heldServices = new Set(pendingServices);
  const retainedData = new Set<string>();
  const forget = new Set<string>();
  // The pending-activation and unjournaled-switch reasons never replace another one: a node held only for one of them is
  // one the apply's Worker pass may resend, adopt and settle (production's deployer hold-out leaves exactly those out),
  // so they must never hide a freeze or any other cause.
  const hold = (node: string, reason: string, ...services: (string | undefined)[]) => {
    if ((reason !== ACTIVATION_PENDING && reason !== SWITCH_UNJOURNALED) || !holds.has(node)) holds.set(node, reason);
    for (const s of services) if (s) heldServices.add(s);
  };
  const frozen = (node: string) => input.frozen.has(node) || (files.get(node)?.frozen ?? oldFiles.get(node)?.frozen) === true;
  const unmanaged = new Map<string, ObservedDroplet[]>();
  for (const d of desired.unmanaged) {
    const sameName = unmanaged.get(d.name) ?? [];
    sameName.push(d);
    unmanaged.set(d.name, sameName);
  }
  const names = [...new Set([...before.nodes.keys(), ...after.nodes.keys(), ...inventory.keys()])].sort();
  // Every instance ID the inventory shows. Duplicates of a managed name hide theirs, so then nothing is proven gone.
  const visible = new Set([...desired.droplets.flatMap((d) => d.observed ? [d.observed.id] : []), ...desired.unmanaged.map((d) => d.id)]);
  const hidden = desired.droplets.some((d) => d.status === "conflict");

  for (const node of names) {
    const previous = before.nodes.get(node), next = after.nodes.get(node);
    let enrolled = inventory.get(node);
    const service = next?.service ?? previous?.service ?? enrolled?.service;
    if (!service) continue;
    // Opted in again with its removal already under way: this run finishes the removal, in the removal path below. The
    // node is not wanted here (nothing cancels the removal); the next apply finds it wanted with no agent and installs it.
    const wants = next?.needsAgent === true, finishing = wants && removalUnderWay(enrolled, enrolled && inventory.get(enrolled.service));
    if (wants && !finishing) wanted.add(node);
    const oldFile = oldFiles.get(node), file = files.get(node);
    const identityChanged = (previous && next && (previous.service !== next.service || previous.ownerSetId !== next.ownerSetId)) ||
      ((previous || enrolled) && oldFile && file && (oldFile.env !== file.env || (!next && !isDeepStrictEqual(
        resolvePeople(base.account, parseWhoList(oldFile.owners ?? [])), resolvePeople(head.account, parseWhoList(file.owners ?? [])),
      ))));
    if (identityChanged) {
      hold(node, "monitoring service, audience or environment change needs separate reconciliation", previous?.service, next?.service, enrolled?.service);
      continue;
    }

    const managed = post.get(node), outside = unmanaged.get(node) ?? [];
    const observed = managed ? (managed.status === "exists" && !outside.length ? managed.observed : undefined)
      : outside.length === 1 ? outside[0] : undefined;
    const absent = !outside.length && (!managed || (!managed.observed && (managed.status === "create" || managed.status === "missing")));
    const observedId = observed?.name === node && validInstanceId(observed.id) ? observed.id : undefined;
    const active = observedId !== undefined && observed?.status === "active";
    const allowed = input.allowlist.get(service)?.get(node);
    // An updated roster can authorize a replacement, but cannot transfer the former instance's
    // deployment, cleanup checkpoint, or tombstone to it. Bind before any unchanged or write path.
    const originalId = instanceIds.get(node);
    // A finished retained-data marker whose recorded instance the inventory no longer shows anywhere, while the
    // name is absent or names another instance, is cleared: the instance is gone (a snapshot may still hold recordings). No SSH, no access.
    // An ambiguous observation, a hidden ID, an unbound record or a pending, frozen service keeps the marker.
    if (retainedOnly(enrolled) && validInstanceId(originalId) && !hidden && !visible.has(originalId) && (absent || observedId !== undefined) &&
        !frozen(node) && !pendingServices.has(enrolled!.service)) {
      forget.add(node);
      if (!next?.needsAgent) continue;
      enrolled = undefined; // The replacement installs fresh, bound to its own instance.
    }
    // A finished retained-data removal needs no installer scope; only a re-opt-in rebinds the instance.
    const finished = retainedOnly(enrolled) && !next?.needsAgent;
    if (!finished && (enrolled ? (!validInstanceId(originalId) || originalId !== allowed?.instanceId) : instanceIds.has(node) && !forget.has(node))) {
      // A valid recorded instance and a different, valid live one is a replacement node. The applier cannot yet
      // retire one enrollment and install another under the same name, so it is held with its own reason.
      // A finished retained-data marker is not one: its re-opt-in installs fresh through forget above once the
      // freeze, pending service or ambiguous observation that kept the marker clears.
      const retained = retainedOnly(enrolled);
      const replaced = enrolled && !retained && validInstanceId(originalId) && validInstanceId(allowed?.instanceId);
      hold(node, replaced ? `replacement detected: recorded instance ${originalId}, live instance ${allowed!.instanceId}; ` +
        `held until replacement support lands (see docs/monitoring-rollout.md "Replacement nodes")`
        : retained ? "retained marker cannot be cleared yet: frozen, pending, unbound or ambiguous observation"
        : "durable agent enrollment does not match the trusted instance scope", previous?.service, next?.service, enrolled?.service);
      continue;
    }
    const instanceMatches = validInstanceId(allowed?.instanceId) && allowed.instanceId === observedId;
    // Worker membership, including edge-only/opted-out members, must not be narrowed to just the
    // eligible agent ops. An opt-out does not discard the prior service's freeze fence.
    if (((previous || next) && frozen(node)) || (next && !active)) {
      hold(node, "monitoring cohort member is frozen or not provisioned", previous?.service, next?.service, enrolled?.service);
    }
    if (wants && !finishing) {
      // ACTIVATION_PENDING is a node's only hold exactly when its service's activation is pending and nothing else holds
      // it: the full installer scope (not frozen, provisioned, its trusted instance, an allowed, unblocked grant).
      // Production's Worker pass may resend and settle that activation through such a node, and through no other.
      const outOfScope = frozen(node) || !active || !instanceMatches || !allowed || isBlocked(allowed.access, true);
      const SCOPE = "agent is outside the ready, allowed installer scope";
      // A finished retained-data removal is the only cleanup state a first install may go over.
      if (enrolled && (!enrolled.managed || enrolled.service !== service || enrolled.unknown || enrolled.transition ||
          (enrolled.cleanup && !retainedOnly(enrolled)))) {
        // A member its service's pending activation switched: that activation is the cause, settled by the Worker pass.
        const switched = enrolled.managed && enrolled.service === service && !enrolled.unknown && !enrolled.cleanup && !enrolled.tombstone &&
          enrolled.transition;
        hold(node, !switched ? "agent ownership, service or recovery is unresolved" : outOfScope ? SCOPE
          : pendingServices.has(service) ? ACTIVATION_PENDING : SWITCH_UNJOURNALED, service, enrolled.service);
        continue;
      }
      if (pendingServices.has(service)) {
        hold(node, outOfScope ? SCOPE : ACTIVATION_PENDING, service);
        continue;
      }
      if (outOfScope) {
        hold(node, SCOPE, service);
        continue;
      }
      const { arch } = allowed;
      const version = next.version;
      const pin = version && Object.hasOwn(releases, version) ? releases[version] : undefined;
      if (!pin || (arch !== "linux-amd64" && arch !== "linux-arm64") || !Object.hasOwn(pin.sha256, arch)) {
        hold(node, "agent release or architecture is unverified", service);
        continue;
      }
      // One source: the value that also builds the Worker candidate's hash. The allowlist may only
      // confirm it, and a first install uses it unchanged.
      const credentialGeneration = input.credentialGenerations.get(node);
      if (!generation(credentialGeneration) || allowed.credentialGeneration !== credentialGeneration) {
        hold(node, "trusted credential generation differs from the Worker configuration", service);
        continue;
      }
      // Credentials are per (service, node, credential generation). Until a rotation flow exists, a
      // raised (or lowered) generation for an enrolled agent is held, never applied.
      if (enrolled && credentialGeneration !== enrolled.credentialGeneration) {
        hold(node, "credential rotation is held until a rotation flow exists", service);
        continue;
      }
      const config: ConfigHashInput = { v: 1, version: pin.version, mode: next.mode, service, node, credentialGeneration,
        workloads: next.workloads, settings: next.settings };
      const hash = configHash(config), old = enrolled?.deployed;
      if (old?.version === pin.version && old.configHash === hash) continue;
      const step: AgentStep = !old ? "install" : old.version === pin.version ? "config" : "upgrade";
      changes.set(node, { kind: "deploy", config, pin: structuredClone(pin), arch });
      ops.push(opFor(node, old ? "update" : "create", old ? identity(old) : null, { service, version: pin.version, configHash: hash, step }));
      continue;
    }
    if (!enrolled) continue;
    if (finished) {
      retainedData.add(node); // Never another SSH, revoke or grant write for it.
      continue;
    }
    if (!previous?.needsAgent && !enrolled.tombstone) {
      if (enrolled.managed) hold(node, "managed agent has no reviewed opt-out or cleanup tombstone", service, enrolled.service);
      continue;
    }
    if (!enrolled.managed || enrolled.service !== service || !allowed || !validInstanceId(allowed.instanceId)) {
      hold(node, "cleanup ownership, service or scope is unverified", service, enrolled.service);
      continue;
    }
    // The recorded instance is affirmatively gone: absent by name in a complete read, and its ID shown nowhere (no
    // duplicate hides one). Its agent went with the droplet: the cut-off and the proof still run, the SSH remove is
    // skipped. A same-name replacement or an ambiguous observation is not proof of absence and still holds.
    const gone = absent && !hidden && validInstanceId(originalId) && !visible.has(originalId);
    const needsRoute = !cleanupComplete(enrolled) && !gone;
    const verified = needsRoute ? active && instanceMatches : absent || instanceMatches;
    // An emergency revocation needs a person only for the by-hand uninstall (a present instance, stage "quiesced").
    const revokedOk = beforeCutOff(enrolled) || gone || cleanupComplete(enrolled);
    const blocked = pendingServices.has(service) || frozen(node) || !verified ||
      enrolled.unknown || enrolled.transition || isBlocked(allowed.access, needsRoute && !beforeCutOff(enrolled), revokedOk);
    const onlyPending = pendingServices.has(service) && !frozen(node) && verified && !enrolled.unknown && !enrolled.transition &&
      !isBlocked(allowed.access, needsRoute && !beforeCutOff(enrolled), revokedOk);
    if (blocked) hold(node, onlyPending ? ACTIVATION_PENDING : "reviewed cleanup awaits independent reconciliation or access", service);
    changes.set(node, blocked ? { kind: "remove", held: true } : { kind: "remove", ...(gone ? { gone: true } : {}) });
    if (!blocked) {
      const op = opFor(node, "delete", { service, ...(enrolled.deployed ? identity(enrolled.deployed) : {}) }, null);
      ops.push(finishing ? { ...op, reason: FINISH_REMOVAL } : op);
    }
  }

  // Block the entire affected cohort rather than preparing only its admitted agents. Supplying
  // wanted to the applier also permits tombstone cancellation even without PlanOps. A re-opt-in over a recorded
  // removal in a held service waits with its service: out of wanted, so the applier can neither cancel the tombstone
  // nor run the removal (it has no remove change), and its service held. Other services go ahead.
  const waiting = new Set<string>();
  for (const node of wanted) {
    const e = inventory.get(node);
    const service = after.nodes.get(node)!.service;
    if (e?.tombstone && !forget.has(node) && heldServices.has(service)) {
      wanted.delete(node);
      // Its re-opt-in simply waits: leave the finished marker untouched.
      if (retainedOnly(e)) {
        retainedData.add(node);
        continue;
      }
      // A cause already named for this node (a freeze, its access) leads its reason: that is what a person clears.
      const cause = holds.get(node);
      hold(node, cause && cause !== ACTIVATION_PENDING && cause !== SWITCH_UNJOURNALED ? `${cause}; ${REOPT_HELD}` : REOPT_HELD, service, e.service);
      waiting.add(node);
    }
  }
  const explicit = ops.filter((op) => {
    const change = changes.get(op.key)!;
    const service = change.kind === "deploy" ? change.config.service : inventory.get(op.key)!.service;
    if (!heldServices.has(service)) return true;
    if (change.kind === "remove") changes.set(op.key, { kind: "remove", held: true });
    else changes.delete(op.key);
    return false;
  });
  for (const node of waiting) changes.delete(node);
  return { status: "ready", approvedPlan: { sha: approvedSha, oneUptimeObserve: false, inventory, wanted, changes, forget }, ops: explicit, holds,
    heldServices, retainedData };
}
