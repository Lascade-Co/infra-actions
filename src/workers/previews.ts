// Pure: whether the staff login on all previews decides who reaches the previews of one hostname.
//
// That login is an account-wide app, the last one Cloudflare looks at: an app on a hostname (or a
// wildcard over it) goes first, then one for the Worker. So any such app that can match a preview's
// name counts, whoever it lets in.
// https://developers.cloudflare.com/workers/configuration/cloudflare-access/#understand-access-hierarchy

import { appDestinations } from "../cloudflare/bodies.js";
import type { AccessApp } from "../cloudflare/types.js";
import { ALL_PREVIEWS } from "./bodies.js";
import { hostPart } from "./hosts.js";
import { isPreviewsApp } from "./logins.js";
import type { WorkersObserved } from "./observe.js";

/** The Access destination can match a name under `host`. For a wildcard, only what follows its last * matters. */
function reachesUnder(destination: string, host: string): boolean {
  const pattern = hostPart(destination);
  const under = `.${host}`;
  const tail = pattern.slice(pattern.lastIndexOf("*") + 1);
  return tail.endsWith(under) || (tail !== pattern && under.endsWith(tail));
}

/** The apps that can decide instead of the previews login. One for the whole Worker is left out: planLogins refuses it. */
export function appsOverPreviews(observed: WorkersObserved, worker: string, host: string): AccessApp[] {
  const id = observed.workers.find((w) => w.name === worker)?.id;
  return observed.apps.filter(
    (a) =>
      !isPreviewsApp(a) &&
      (appDestinations(a).some((d) => reachesUnder(d, host)) ||
        (a.destinations ?? []).some((d) => d.type === ALL_PREVIEWS || d.type === "all_workers" || (d.type === "preview_worker" && d.worker_id === id))),
  );
}
