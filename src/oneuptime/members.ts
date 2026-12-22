// F1.2b/c: the people of the OneUptime project. See "Members, invites and on-call policies" in
// README.md. Endpoints and wire shapes live in ./api-people.ts; this file decides what to do.
//
// Rules (decision 23): every owner of a monitored droplet and every `admins` member must be in
// the project. Someone in no team of the project at all is invited to the configured team
// (account.yaml oneuptime.team_id, the hand-made Viewers team), through the invite-only client.
// Add only: nobody is ever removed; people who own nothing any more are reported (info).

import type { DesiredState } from "../core/desired.js";
import type { Diagnostic } from "../core/diagnostics.js";
import type { ApiClient } from "../core/http.js";
import type { ApplyResult, ModulePlan, PlanOp, ResourceKind, RunContext } from "../core/plan.js";
import { inDomain, inviteBody, inviteOnlyClient, PEOPLE_PATHS, readOnlyPeopleClient, readTeamMember, listRows, TEAM_MEMBER_SELECT, type TeamMemberRow } from "./api-people.js";

const MODULE = "oneuptime" as const;
/** Plan op kind of an invite (key: the email). */
export const TEAM_MEMBER_KIND = "team-member" satisfies ResourceKind;
/** The account.yaml group paged at level 2 of every policy (decision 30). */
export const ADMINS_GROUP = "admins";

// ---------- observe ----------

export interface MembersObserved {
  /** Every team-member row of the project (all teams). */
  rows: TeamMemberRow[];
  /** Rows without a readable user email: inviting is then unsafe (a duplicate invite still emails). */
  unreadable: number;
}

/** Read-only: every team member of the project, with the user's email and name. */
export async function observeMembers(ctx: RunContext, client?: ApiClient): Promise<MembersObserved> {
  const cfg = ctx.account.oneuptime;
  if (!cfg) return { rows: [], unreadable: 0 };
  const c = client ?? readOnlyPeopleClient(ctx);
  return readMembers(await listRows(c, PEOPLE_PATHS.teamMemberList, TEAM_MEMBER_SELECT));
}

export function readMembers(raw: Record<string, unknown>[]): MembersObserved {
  const rows: TeamMemberRow[] = [];
  let unreadable = 0;
  for (const r of raw) {
    const m = readTeamMember(r);
    if (!m || !m.email) unreadable++;
    if (m) rows.push(m);
  }
  return { rows, unreadable };
}

// ---------- derived views ----------

/** One person of the project, across all their team rows. */
export interface ProjectPerson {
  email: string;
  userId: string;
  name?: string;
  /** Accepted the invitation (any of their rows). */
  accepted: boolean;
  teamIds: string[];
}

/** email -> person (accepted or not). People whose email can't be read are left out. */
export function projectPeople(observed: MembersObserved): Map<string, ProjectPerson> {
  const out = new Map<string, ProjectPerson>();
  for (const r of [...observed.rows].sort((a, b) => a.id.localeCompare(b.id))) {
    if (!r.email) continue;
    const p = out.get(r.email);
    if (!p) {
      out.set(r.email, { email: r.email, userId: r.userId, ...(r.name ? { name: r.name } : {}), accepted: r.accepted, teamIds: [r.teamId] });
    } else {
      p.accepted ||= r.accepted;
      if (!p.teamIds.includes(r.teamId)) p.teamIds.push(r.teamId);
    }
  }
  return out;
}

/** email -> userId, for every project member (accepted or not). */
export const userIdsByEmail = (observed: MembersObserved): Map<string, string> => new Map([...projectPeople(observed)].map(([e, p]) => [e, p.userId]));

/** Live paging is stricter than inviting: accepted in any team, and a one-to-one
 * email/user mapping across all teams. A pending row alone is not sufficient. */
export function acceptedMembers(observed: MembersObserved): Set<string> {
  const accepted = new Set<string>();
  if (observed.unreadable) return accepted;
  const users = new Map<string, string>();
  const emails = new Map<string, string>();
  const ambiguous = new Set<string>();
  for (const row of observed.rows) {
    const { email, userId } = row;
    if (!email || !userId.trim()) return new Set();
    if (users.has(email) && users.get(email) !== userId) ambiguous.add(email);
    const other = emails.get(userId);
    if (other && other !== email) ambiguous.add(other).add(email);
    users.set(email, userId);
    emails.set(userId, email);
    if (row.accepted) accepted.add(email);
  }
  for (const email of ambiguous) accepted.delete(email);
  return accepted;
}

/** Emails of the members of one team (e.g. Viewers), sorted. */
export const teamEmails = (observed: MembersObserved, teamId: string): string[] =>
  [...new Set(observed.rows.filter((r) => r.teamId === teamId && r.email).map((r) => r.email!))].sort();

/** Emails of pending invitations (in the project, never accepted), sorted. */
export const pendingEmails = (observed: MembersObserved): string[] =>
  [...projectPeople(observed).values()].filter((p) => !p.accepted).map((p) => p.email).sort();

/** Why a person must be in the project: the droplets they own, and whether they are an admin. */
export interface NeededPerson {
  email: string;
  droplets: string[];
  admin: boolean;
}

/** A service contributes its audience once, at the resolved root. Linked nodes
 * never grant their own owners access to a service's paging policy. */
export const isMonitored = (d: DesiredState["droplets"][number]): boolean =>
  d.monitors.length > 0 || d.healthMonitor !== undefined || d.monitoring?.service === d.name;

/** The `admins` group, lowercase, deduplicated, sorted. */
export const adminEmails = (desired: DesiredState): string[] =>
  [...new Set((Object.hasOwn(desired.account.groups, ADMINS_GROUP) ? desired.account.groups[ADMINS_GROUP]! : []).map((e) => e.trim().toLowerCase()))].sort();

/** Everyone who must be in the project: owners of monitored droplets, plus admins. Sorted by email. */
export function neededPeople(desired: DesiredState): NeededPerson[] {
  const out = new Map<string, NeededPerson>();
  const get = (email: string) => {
    let p = out.get(email);
    if (!p) out.set(email, (p = { email, droplets: [], admin: false }));
    return p;
  };
  for (const d of desired.droplets) if (isMonitored(d)) for (const e of d.ownerEmails) get(e).droplets.push(d.name);
  if (desired.droplets.some(isMonitored)) for (const e of adminEmails(desired)) get(e).admin = true;
  return [...out.values()].sort((a, b) => a.email.localeCompare(b.email));
}

const whyNeeded = (p: NeededPerson): string =>
  [p.droplets.length ? `owns ${p.droplets.join(", ")}` : "", p.admin ? `is in ${ADMINS_GROUP}` : ""].filter(Boolean).join(" and ");

// ---------- plan ----------

/**
 * Pure: one `create` op (kind team-member, key the email) per needed person who is in no team of
 * the project; warnings for needed people who haven't accepted; info for members of the owners'
 * team who are needed by nothing any more. Never a delete. No invites at all (warning) when some
 * member's email can't be read, since a duplicate invite still emails.
 */
export function planMembers(desired: DesiredState, observed: MembersObserved): ModulePlan {
  const cfg = desired.account.oneuptime;
  const diagnostics: Diagnostic[] = [];
  if (!cfg) return { module: MODULE, ops: [], unchanged: 0, diagnostics };
  const people = projectPeople(observed);
  const needed = neededPeople(desired);
  const domain = desired.account.email_domain;
  const ops: PlanOp[] = [];
  let unchanged = 0;

  if (observed.unreadable > 0) {
    // A warning, not an error (F1.3): it must not block the rest of the apply. Nobody is invited
    // this run, and the policies and monitors hold their changes (see planOneUptime).
    diagnostics.push({
      level: "warning",
      code: "oneuptime-members-unreadable",
      message: `${observed.unreadable} OneUptime team member row(s) have no readable email: nobody is invited until every member can be read (a repeated invite still sends an email)`,
    });
  }

  for (const p of needed) {
    const member = people.get(p.email);
    if (member) {
      unchanged++;
      if (!member.accepted) {
        diagnostics.push({
          level: "warning",
          code: "oneuptime-invite-pending",
          message: `${p.email} (${whyNeeded(p)}) has not accepted the invitation to the OneUptime project: their monitors run, but they are not paged until they accept`,
        });
      }
      continue;
    }
    if (!inDomain(p.email, domain)) {
      diagnostics.push({
        level: "error",
        code: "oneuptime-invite-domain",
        message: `${p.email} (${whyNeeded(p)}) is not in the OneUptime project and is outside ${domain}: not invited`,
      });
      continue;
    }
    if (observed.unreadable > 0) continue; // warning above: nobody is invited this run
    ops.push({
      provider: MODULE,
      module: MODULE,
      kind: TEAM_MEMBER_KIND,
      key: p.email,
      action: "create",
      before: null,
      after: { email: p.email, team: cfg.team_id },
      reason: `${p.email} ${whyNeeded(p)} and is not in the OneUptime project: invited (not paged until they accept)`,
      ids: { teamId: cfg.team_id },
    });
  }

  const neededSet = new Set(needed.map((p) => p.email));
  for (const email of teamEmails(observed, cfg.team_id)) {
    if (neededSet.has(email)) continue;
    diagnostics.push({
      level: "info",
      code: "oneuptime-member-unneeded",
      message: `${email} is in the OneUptime owners' team but owns no monitored droplet and is not in ${ADMINS_GROUP}; remove them by hand if they should go (the tool never removes anyone)`,
    });
  }

  return { module: MODULE, ops, unchanged, diagnostics };
}

// ---------- invite ----------

const errText = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/**
 * Sends the plan's invites through the invite-only client. Only the engine's check step calls it
 * (decision 23; the apply never invites). Nothing is sent in `mode: observe`, in drift, or when
 * the members can't all be read. Lists the members again first and skips anyone already in any team. Each invite is sent
 * once: a failure is recorded, never retried, and the others still go out.
 */
export async function sendInvites(ctx: RunContext, ops: PlanOp[], client?: ApiClient): Promise<ApplyResult> {
  const result: ApplyResult = { module: MODULE, applied: [], failed: [], skipped: [] };
  const mine = ops.filter((op) => op.module === MODULE && op.kind === TEAM_MEMBER_KIND);
  if (!mine.length) return result;
  const cfg = ctx.account.oneuptime;
  const skipAll = (reason: string) => {
    for (const op of mine) result.skipped.push({ op, reason });
    return result;
  };
  if (!cfg) return skipAll("account.yaml has no oneuptime section");
  if (cfg.mode !== "apply") return skipAll("oneuptime mode is observe: nobody is invited");
  if (ctx.mode === "drift") return skipAll("drift never invites");

  const c = client ?? inviteOnlyClient(ctx);
  let fresh: MembersObserved;
  try {
    fresh = await observeMembers(ctx, c);
  } catch (e) {
    return skipAll(`members could not be listed first: ${ctx.secrets.redact(errText(e))}`);
  }
  if (fresh.unreadable > 0) return skipAll("some members have no readable email: nobody is invited");
  const people = projectPeople(fresh);

  for (const op of mine) {
    const email = op.key;
    if (op.action !== "create") {
      result.skipped.push({ op, reason: "the tool only invites; it never changes or removes members" });
      continue;
    }
    if (people.has(email)) {
      result.skipped.push({ op, reason: "already in the project" });
      continue;
    }
    if (!inDomain(email, ctx.account.email_domain)) {
      result.skipped.push({ op, reason: "outside email_domain" });
      continue;
    }
    try {
      await c.request("POST", PEOPLE_PATHS.teamMemberCreate, { body: inviteBody(cfg.team_id, email) });
      result.applied.push(op);
    } catch (e) {
      result.failed.push({ op, error: ctx.secrets.redact(errText(e)) });
    }
  }
  return result;
}
