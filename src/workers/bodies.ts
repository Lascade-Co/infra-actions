// Pure: the Access apps of Workers. A hostname's apps are the droplet sites' (cloudflare/bodies.ts)
// under this module's own name prefix, by which it tells its apps from everyone else's.

import { lc, type PolicyLink, webAccessAppBody, type ResolvedWho, type WebAppBody, type WebAppKind } from "../cloudflare/bodies.js";
import type { LoginForm } from "../cloudflare/login-form.js";
import { WORKER_APP_PREFIX } from "../core/constants.js";

/** The app of one access rule on one hostname; the path is used as written. */
export function workerAppBody(kind: WebAppKind, host: string, path: string, who: ResolvedWho, staffPolicyId: string, form?: LoginForm): WebAppBody {
  return { ...webAccessAppBody(kind, host, path, who, staffPolicyId, form), name: `${WORKER_APP_PREFIX}${host}${kind === "site" ? "" : path}` };
}

/** The name of a login that several paths share, with its first path: two lists of one address have a login each. */
export const sharedName = (host: string, paths: readonly string[]): string => `${sharedPrefix(host)}${[...paths].sort()[0]}`;
/** Ends the name of a login that only shuts open paths until someone sorts out the others (shared-logins.ts). */
export const FOR_NOW = " (for now)";
export const sharedPrefix = (host: string): string => `${WORKER_APP_PREFIX}${host} paths `;

/** One app for several paths of one address. `body`: that of any of its rules, which have one list. */
export function sharedAppBody(body: WebAppBody, host: string, paths: readonly string[]): WebAppBody {
  const all = [...paths].sort();
  return { ...body, name: sharedName(host, all.map(lc)), domain: `${host}${all[0]}`, destinations: all.map((p) => ({ type: "public", uri: `${host}${p}` })) };
}

export const PREVIEWS_APP_NAME = `${WORKER_APP_PREFIX}previews`;
/** The destination of the one app in front of every Worker preview; Cloudflare allows one per account. */
export const ALL_PREVIEWS = "all_preview_workers";

export interface PreviewsAppBody {
  name: string;
  type: "self_hosted";
  destinations: Array<{ type: string }>;
  app_launcher_visible: boolean;
  session_duration: string;
  policies: PolicyLink[];
}

export function previewsAppBody(staffPolicyId: string): PreviewsAppBody {
  return {
    name: PREVIEWS_APP_NAME,
    type: "self_hosted",
    destinations: [{ type: ALL_PREVIEWS }],
    app_launcher_visible: false,
    session_duration: "24h",
    policies: [{ id: staffPolicyId, precedence: 1 }],
  };
}
