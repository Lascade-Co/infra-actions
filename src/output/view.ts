// The whole plan as the plan page and the plan comment show it (plan-view.ts), from a check's report. Pure.
import type { Diagnostic } from "../core/diagnostics.js";
import { countOps, isChange, type PlanOp } from "../core/plan.js";
import { installerReview, onlyDeferredErrors, reportPassed, type RunReport } from "../core/report.js";
import type { MonitoringDelta } from "../monitoring/preview.js";
import { buildCards, opView, type Built } from "./cards.js";
import { allDiagnostics, allOps, brokenStages, isFirewallReport, isFrozenReport, isInvite, isObserveHeld, isOtherReport, PROVIDER_LABEL, PROVIDER_ORDER, WARNING_GROUPS } from "./common.js";
import { and } from "./names.js";
import { count, PLAN_VERSION, type OpView, type PlanView, type Remark } from "./plan-view.js";

/** What an error's code means, where the code itself doesn't say it well. */
const ERROR_TITLE: Record<string, string> = {
  "hostname-taken": "A name is already taken",
  "removed-droplet-exists": "A removed server is still running",
  "removed-worker-exists": "A removed Worker is still deployed",
  schema: "A file has a mistake in it",
  yaml: "A file isn't valid YAML",
  "installer-review-incomplete": "Too many SSH changes for one pull request",
};
const title = (d: Diagnostic): string => {
  const words = d.code.replace(/-/g, " ");
  return ERROR_TITLE[d.code] ?? words.charAt(0).toUpperCase() + words.slice(1);
};
const where = (d: Diagnostic): string => [d.file ? `${d.file}${d.line ? `:${d.line}` : ""}` : "", d.path ?? ""].filter(Boolean).join(" ");
const remark = (d: Diagnostic, named = false): Remark => ({ ...(named ? { title: title(d) } : {}), text: d.message, ...(where(d) ? { where: where(d) } : {}) });

/** The name on its own, not as part of a longer one. */
function mentions(text: string, name: string): boolean {
  const word = (c: string | undefined) => c !== undefined && /[\w-]/.test(c);
  for (let i = text.indexOf(name); i >= 0; i = text.indexOf(name, i + 1)) {
    const after = text[i + name.length];
    if (!word(text[i - 1]) && text[i - 1] !== "." && !word(after) && !(after === "." && word(text[i + name.length + 1]))) return true;
  }
  return false;
}
/** A warning about something a card changes. Most warnings stand on every pull request; these are the ones to read. */
const isAbout = (b: Built, d: Diagnostic): boolean => {
  if (!b.about.topics.some((t) => d.code.startsWith(t))) return false;
  // A server can have many names in Cloudflare: there, the warning has to say which one it means.
  return [...b.about.names].some((n) => mentions(d.message, n) || (d.droplet === n && !d.code.startsWith("cloudflare-")));
};

/** A monitoring change this merge doesn't make, as one shown line. */
const heldMonitoring = (d: MonitoringDelta): OpView => ({
  action: "report", provider: "Monitoring", kind: "settings", name: d.label ?? d.node,
  reason: d.frozen ? "Frozen: these settings wait until the file is no longer frozen." : d.kind === "exempt" ? "Keeps the agent version its own file names." : "What it is today can't be read, so there is nothing to compare.",
  ...(Object.keys(d.settings).length ? { change: Object.entries(d.settings).map(([k, v]) => `${k}: ${v.before ?? "none"} → ${v.after ?? "none"}`).join("\n") } : {}),
});

const state = (r: RunReport): PlanView["state"] => (installerReview(r).omitted ? "incomplete" : reportPassed(r) ? "ok" : onlyDeferredErrors(r) ? "contained" : "blocked");

export function planView(r: RunReport): PlanView {
  const ops = allOps(r), diagnostics = allDiagnostics(r);
  // Invites are the check's own business, never the apply's.
  const changes = ops.filter((op) => isChange(op) && !isInvite(op));
  const built = buildCards(changes, r.monitoring ?? [], r.names);

  const warnings = diagnostics.filter((d) => d.level === "warning");
  for (const b of built) {
    const n = warnings.filter((d) => isAbout(b, d)).length;
    if (n) b.card.warnings = n;
  }
  const mine = warnings.filter((d) => built.some((b) => isAbout(b, d))), rest = warnings.filter((d) => !mine.includes(d));
  const known = new Set(WARNING_GROUPS.flatMap((g) => g.codes));
  const groups = [
    { title: "About what this pull request changes", items: mine },
    ...WARNING_GROUPS.map((g) => ({ title: g.title, items: rest.filter((d) => g.codes.includes(d.code)) })),
    { title: "Everything else", items: rest.filter((d) => !known.has(d.code)) },
  ];

  const shown = (t: string, xs: PlanOp[]) => ({ title: t, ops: xs.map(opView) });
  const held = [
    shown("Frozen servers and Workers", ops.filter(isFrozenReport)),
    { title: "Monitoring settings that stay as they are", ops: (r.monitoring ?? []).filter((d) => d.frozen || d.kind === "exempt" || d.kind === "unknown").map(heldMonitoring) },
    shown("OneUptime, in observe mode", ops.filter((op) => isObserveHeld(op) && !isInvite(op))),
    shown("Other items", ops.filter((op) => isOtherReport(op) && !isObserveHeld(op) && !isInvite(op))),
    shown("Old firewall rules", ops.filter(isFirewallReport)),
  ].filter((g) => g.ops.length);

  const invites = r.oneuptime?.invites, sent = invites?.applied.length ?? 0, waiting = ops.filter(isInvite).length - sent;
  const pending = (r.monitoring ?? []).filter((d) => d.pending && d.kind !== "exempt").length;
  const unknown = (r.monitoring ?? []).filter((d) => d.kind === "unknown").length;
  return {
    v: PLAN_VERSION,
    ...(r.infraCommit ? { commit: r.infraCommit } : {}),
    state: state(r),
    errors: [
      ...diagnostics.filter((d) => d.level === "error").map((d) => remark(d, true)),
      ...brokenStages(r).map((s) => ({ title: `A step didn't run: ${s.stage}`, text: s.error ?? s.status })),
    ],
    cards: built.map((b) => b.card),
    changes: changes.length,
    warnings: groups.filter((g) => g.items.length).map((g) => ({ title: g.title, items: g.items.map((d) => remark(d)) })),
    about: mine.length,
    held,
    notes: diagnostics.filter((d) => d.level === "info").map((d) => remark(d)),
    counts: PROVIDER_ORDER.flatMap((p): PlanView["counts"] => {
      const c = countOps(ops.filter((op) => op.provider === p && !isInvite(op)));
      return c.create + c.update + c.delete + c.report ? [[PROVIDER_LABEL[p], c.create, c.update, c.delete, c.report]] : [];
    }),
    unchanged: r.plans.reduce((n, p) => n + p.unchanged, 0),
    files: r.dropletFiles,
    unmanaged: r.unmanaged.map(({ id, name, region }) => ({ id, name, region })),
    ...(unknown ? { unsure: true as const } : {}),
    alsoKnow: [
      ...diagnostics.filter((d) => d.code === "worker-login-second-later").map((d) => d.message),
      ...(unknown ? [`Monitoring today can't be read for ${count(unknown, "service")}, so what changes there isn't known.`] : []),
      ...(r.oneuptime?.mode === "observe" ? ["OneUptime is in observe mode: nothing is written there and nobody is invited."] : []),
      ...(sent ? [`This check invited ${and(invites!.applied.map((op) => op.key))} to OneUptime. They are paged once they accept.`] : []),
      ...(waiting > 0 && r.oneuptime?.mode !== "observe" ? [`${count(waiting, "person", "people")} still ${waiting === 1 ? "has" : "have"} to be invited to OneUptime.`] : []),
      ...(pending ? [`App tracing for ${count(pending, "service")} also needs a deployment by the app's owner.`] : []),
    ],
  };
}
