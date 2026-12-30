// Pure: the Access apps of Workers. A hostname's apps are the droplet sites' (cloudflare/bodies.ts)
// under this module's own name prefix, by which it tells its apps from everyone else's.

import { type PolicyLink, webAccessAppBody, type ResolvedWho, type WebAppBody, type WebAppKind } from "../cloudflare/bodies.js";
import type { LoginForm } from "../cloudflare/login-form.js";
import { WORKER_APP_PREFIX } from "../core/constants.js";

/** The app of one access rule on one hostname; the path is used as written. */
export function workerAppBody(kind: WebAppKind, host: string, path: string, who: ResolvedWho, staffPolicyId: string, form?: LoginForm): WebAppBody {
  return { ...webAccessAppBody(kind, host, path, who, staffPolicyId, form), name: `${WORKER_APP_PREFIX}${host}${kind === "site" ? "" : path}` };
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
