// Pure: what drift reports about the account beyond the plan. Nothing is planned from any of it.

import { appDestinations } from "../cloudflare/bodies.js";
import type { AccessApp } from "../cloudflare/types.js";
import type { DesiredState } from "../core/desired.js";
import type { Diagnostic } from "../core/diagnostics.js";
import { MONITORING_WORKER } from "../monitoring/resolve.js";
import { settingNames } from "./app-settings.js";
import { handMade, isOwnLogin } from "./logins.js";
import { coversHost } from "./hosts.js";
import { workersInUse, type LiveWorker, type WorkersObserved } from "./observe.js";

/**
 * How specifically the app covers the Worker's whole workers.dev name; undefined when it doesn't.
 * Access applies the most specific app: the name itself, then the longest wildcard, then a `worker`
 * destination (Cloudflare documents that public destinations take precedence over worker ones).
 */
function specificity(app: AccessApp, w: LiveWorker): number | undefined {
  if (app.type !== "self_hosted" || !w.devHost) return undefined;
  const host = w.devHost.toLowerCase();
  // A destination with a path covers only a part of the name.
  const ranks = appDestinations(app)
    .filter((d) => !d.includes("/") && coversHost(d, host))
    .map((d) => (d === host ? Infinity : d.length));
  if ((app.destinations ?? []).some((d) => d.type === "worker" && d.worker_id === w.id)) ranks.push(0);
  return ranks.length ? Math.max(...ranks) : undefined;
}

/** A bypass that includes everyone: no login is asked. An app with no policy lets nobody in. */
const letsAnyoneIn = (app: AccessApp): boolean => !!app.policies?.some((p) => p.decision === "bypass" && p.include.some((r) => "everyone" in r));

/** The most specific apps on the workers.dev name ask for a login: there is one, and none of them lets anyone in. */
function guardsDevName(apps: readonly AccessApp[], w: LiveWorker): boolean {
  const covering = apps.flatMap((app) => {
    const rank = specificity(app, w);
    return rank === undefined ? [] : [{ app, rank }];
  });
  const best = Math.max(...covering.map((c) => c.rank));
  return covering.length > 0 && !covering.some((c) => c.rank === best && letsAnyoneIn(c.app));
}

const list = (names: string[]) => [...names].sort().join(", ");

export function workerDriftNotes(desired: DesiredState, observed: WorkersObserved): Diagnostic[] {
  if (!workersInUse(desired)) return [];
  const out: Diagnostic[] = [];
  const warn = (code: string, message: string) => out.push({ level: "warning", code, message });

  const inHead = new Set(desired.workers.map((w) => w.name));
  /** The site's name by its staging Worker's. */
  const staging = new Map(desired.workers.flatMap((w) => (w.staging ? [[w.staging.worker, w.name] as const] : [])));
  const noFile = observed.workers.filter((w) => !inHead.has(w.name));
  // Monitoring manages its own Worker, which may have no file, and this module the staging Workers.
  const unexpected = noFile.filter((w) => w.name !== MONITORING_WORKER && !staging.has(w.name));
  if (unexpected.length) {
    warn("worker-no-file", `Workers with no file in workers/: ${list(unexpected.map((w) => w.name))}; the tool decides no hostname or login of theirs`);
  }
  const open = noFile.filter((w) => w.devOn && !guardsDevName(observed.apps, w));
  if (open.length) {
    warn("worker-dev-open", `Workers whose workers.dev name is on, with no file and no login on it: ${list(open.map((w) => w.name))}; anyone can reach them there`);
  }

  const live = new Set(observed.workers.map((w) => w.name));
  const sites = new Set([...staging].filter(([worker]) => live.has(worker)).map(([, site]) => site));
  const devOn = observed.workers.filter((w) => sites.has(w.name) && (w.devOn || w.previewsOn));
  if (devOn.length) {
    warn("worker-dev-on", `Workers with a staging Worker whose own workers.dev name or preview URLs are still on: ${list(devOn.map((w) => w.name))}; their project's next deploy should switch them off`);
  }

  if (observed.keys?.others?.length) {
    warn("worker-key-foreign", `service tokens whose names look like the key of a staging Worker, but which this tool didn't make: ${list(observed.keys.others)}; they are left alone. Rename them to avoid confusion`);
  }

  const edited = observed.apps.filter(isOwnLogin).filter((a) => handMade(a).length);
  if (edited.length) {
    const each = edited.map((a) => `${appDestinations(a).join(", ")} (${settingNames(handMade(a))})`);
    out.push({ level: "info", code: "worker-login-settings", message: `logins of Workers with settings that someone made by hand, which the tool keeps and doesn't check: ${list(each)}` });
  }

  const { pages } = observed;
  if (pages && "error" in pages) warn("pages-unread", `the Pages projects could not be listed: ${pages.error}`);
  else if (pages?.length) warn("pages-project", `Pages projects, which the tool doesn't manage: ${list(pages)}; move each to a Worker, or delete it`);
  return out;
}
