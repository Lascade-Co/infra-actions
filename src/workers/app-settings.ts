// Pure: the settings of an Access app that the tool has no opinion on. Cloudflare's update replaces the
// whole app, so what isn't sent back is lost: a login that is taken over, or changed later, keeps them.

import type { AccessApp } from "../cloudflare/types.js";

/** What each stands at when nobody set it. Only other values are sent back, so a login without any is written as before. */
const DEFAULTS: Record<string, unknown> = {
  allow_iframe: false, allowed_idps: [], assertion_alg: "", auto_redirect_to_identity: false, cors_headers: {}, custom_deny_message: "", custom_deny_url: "",
  custom_non_identity_deny_url: "", custom_pages: [], eager_redirect_cookie_setting: true, enable_binding_cookie: false, http_only_cookie_attribute: true,
  logo_url: "", mfa_config: {}, path_cookie_attribute: false, read_service_tokens_from_header: "", same_site_cookie_attribute: "", scim_config: {},
  skip_interstitial: false, tags: [], use_clientless_isolation_app_launcher_url: false,
};
/** Written by the tool itself, or Cloudflare's own. */
const KNOWN = new Set([
  "id", "uid", "aud", "created_at", "updated_at", "name", "type", "domain", "domain_type", "self_hosted_domains", "destinations", "policies", "app_launcher_visible", "session_duration",
  "allow_authenticate_via_warp", "service_auth_401_redirect", "options_preflight_bypass", "oauth_configuration",
]);

const isUnset = (k: string, v: unknown): boolean =>
  v === undefined || v === null || v === "" || (k in DEFAULTS ? JSON.stringify(v) === JSON.stringify(DEFAULTS[k]) : v === false || JSON.stringify(v) === "[]" || JSON.stringify(v) === "{}");

/** The settings someone made on the app that the tool doesn't decide. */
export const ownSettings = (a: AccessApp): Record<string, unknown> =>
  Object.fromEntries(Object.entries(a).filter(([k, v]) => k in DEFAULTS && !isUnset(k, v)));

/** Settings of the app that the tool has never heard of, so it can't promise to keep them. */
export const unknownSettings = (a: AccessApp): string[] => Object.entries(a).flatMap(([k, v]) => (k in DEFAULTS || KNOWN.has(k) || isUnset(k, v) ? [] : [k])).sort();
