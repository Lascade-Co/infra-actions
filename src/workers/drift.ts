// Pure: what drift reports about the account beyond the plan. Nothing is planned from any of it.

import { appDestinations } from "../cloudflare/bodies.js";
import type { AccessApp } from "../cloudflare/types.js";
import type { DesiredState } from "../core/desired.js";
import type { Diagnostic } from "../core/diagnostics.js";
import { workersInUse, type LiveWorker, type WorkersObserved } from "./observe.js";

/** A destination without a path whose host is this name, or a wildcard ("*") that matches it. */
function coversHost(destination: string, host: string): boolean {
  const parts = destination.split("*").map((s) => s.replace(/[.+?^${}()|[\]\\]/g, "\\$&"));
  return !destination.includes("/") && new RegExp(`^${parts.join(".*")}$`).test(host);
}

/** An app asks for a login on the Worker's workers.dev name: by the name itself, or by the Worker. */
function guardsDevName(app: AccessApp, w: LiveWorker): boolean {
  if (app.type !== "self_hosted") return false;
  // Cloudflare's worker destinations carry a worker_id, which AccessApp leaves out.
  if ((app.destinations ?? []).some((d) => d.type === "worker" && (d as { worker_id?: string }).worker_id === w.id)) return true;
  return appDestinations(app).some((d) => coversHost(d, w.devHost.toLowerCase()));
}

const list = (names: string[]) => [...names].sort().join(", ");

export function workerDriftNotes(desired: DesiredState, observed: WorkersObserved): Diagnostic[] {
  if (!workersInUse(desired)) return [];
  const out: Diagnostic[] = [];
  const warn = (code: string, message: string) => out.push({ level: "warning", code, message });

  const inHead = new Set(desired.workers.map((w) => w.name));
  const noFile = observed.workers.filter((w) => !inHead.has(w.name));
  if (noFile.length) {
    warn("worker-no-file", `Workers with no file in workers/: ${list(noFile.map((w) => w.name))}; the tool decides no hostname or login of theirs`);
  }
  const open = noFile.filter((w) => w.devOn && !observed.apps.some((a) => guardsDevName(a, w)));
  if (open.length) {
    warn("worker-dev-open", `Workers whose workers.dev name is on, with no file and no login on it: ${list(open.map((w) => w.name))}; anyone can reach them there`);
  }

  const { pages } = observed;
  if (pages && "error" in pages) warn("pages-unread", `the Pages projects could not be listed: ${pages.error}`);
  else if (pages?.length) warn("pages-project", `Pages projects, which the tool doesn't manage: ${list(pages)}; move each to a Worker, or delete it`);
  return out;
}
