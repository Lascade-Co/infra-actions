// Pure: what makes the login of a Worker an OAuth sign-in for Claude too (claude_connector in its file).
// Cloudflare then answers the OAuth requests on the address itself; the Worker sees only who signed in.

import type { AccessApp } from "../cloudflare/types.js";

export interface OauthConfiguration {
  enabled?: boolean;
  grant?: { session_duration?: string; access_token_lifetime?: string };
  dynamic_client_registration?: { enabled?: boolean; allowed_uris?: string[]; allow_any_on_localhost?: boolean; allow_any_on_loopback?: boolean };
  device_authorization?: { enabled?: boolean };
}

/** Every fixed value of such a login, in one place. */
export const CLAUDE_CONNECTOR = {
  /** 30 days: a connector that signs people out every day would have to be connected again every day. */
  session_duration: "720h",
  oauth_configuration: {
    enabled: true,
    grant: {
      /** How long the connection lasts before the person signs in again: as long as the login itself. */
      session_duration: "720h",
      /** A token is good for 15 minutes, then Cloudflare asks the policies again: that is how soon a person who left is out. */
      access_token_lifetime: "15m",
    },
    dynamic_client_registration: {
      /** Claude registers itself as a client; nobody has to make one by hand. */
      enabled: true,
      /** Where Claude's web and desktop apps take the answer back, on both of its domains. Nobody else's address. */
      allowed_uris: ["https://claude.ai/api/mcp/auth_callback", "https://claude.com/api/mcp/auth_callback"],
      /** Command line clients such as Claude Code listen on a port of the person's own machine, by either name. */
      allow_any_on_localhost: true,
      allow_any_on_loopback: true,
    },
  },
  /** Straight to the one sign-in page: the OAuth window should not ask which provider. Needs exactly one in allowed_idps. */
  auto_redirect_to_identity: true,
} as const;

/** The type of identity provider that people of the company sign in with. */
const GOOGLE_WORKSPACE = "google-apps";

export interface IdentityProvider {
  id: string;
  type: string;
  name?: string;
}

/** The one provider to sign in with, or why there is none to take. */
export function connectorProvider(all: readonly IdentityProvider[]): { id: string } | { problem: string } {
  const found = all.filter((p) => p.type === GOOGLE_WORKSPACE);
  if (found.length === 1) return { id: found[0]!.id };
  if (!found.length) return { problem: "the account has no identity provider of type Google Workspace" };
  return { problem: `the account has ${found.length} identity providers of type Google Workspace (${found.map((p) => `"${p.name ?? p.id}"`).join(", ")}), and account.yaml has no setting yet that names the one to use` };
}

export const isConnector = (a: AccessApp | undefined): boolean => !!a?.oauth_configuration && a.oauth_configuration.enabled !== false;

const normal = (c: OauthConfiguration) => {
  const r = c.dynamic_client_registration ?? {};
  return JSON.stringify([
    c.enabled !== false, c.grant?.session_duration, c.grant?.access_token_lifetime,
    !!r.enabled, [...(r.allowed_uris ?? [])].sort(), !!r.allow_any_on_localhost, !!r.allow_any_on_loopback, !!c.device_authorization?.enabled,
  ]);
};

/** The app's sign-in is as asked: for Claude with this provider, or none (`provider` undefined). */
export function sameConnector(a: AccessApp, provider: string | undefined): boolean {
  if (provider === undefined) return !isConnector(a);
  return isConnector(a) && normal(a.oauth_configuration!) === normal(CLAUDE_CONNECTOR.oauth_configuration as unknown as OauthConfiguration) &&
    a.auto_redirect_to_identity === true && a.allowed_idps?.length === 1 && a.allowed_idps[0] === provider;
}
