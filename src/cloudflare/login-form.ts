// Pure: how a login behaves on a zone, from account.yaml. Shared by the droplets' sites (plan.ts) and
// the Workers' names (workers/logins.ts), so that both answer the same way.
//
//   cloudflare.warp_zones   people reach the logins of these zones over WARP: the address goes on the WARP
//                           include list (login-warp.ts), and a browser's CORS preflight gets past the login
//
// Without the key nothing changes: no address is added and no setting of an app is compared.

import type { DesiredAccess } from "../core/desired.js";
import type { AccountConfig } from "../core/model.js";

/** What webAccessAppBody needs to know beyond the who-list. */
export interface LoginForm {
  /** options_preflight_bypass. Undefined: not the tool's to say, so an app keeps what it has. */
  preflight?: boolean;
}

/** account.yaml says how logins behave per zone. Emptying a list takes its settings back; removing the key only stops looking. */
export const hasLoginZones = (account: AccountConfig): boolean => account.cloudflare.warp_zones !== undefined;

const overWarp = (account: AccountConfig, zone: string): boolean => !!account.cloudflare.warp_zones?.includes(zone);

/** People reach this address over WARP: its zone says so, and a login is on the whole of it. */
export function warpAddress(account: AccountConfig, zone: string, access: readonly DesiredAccess[]): boolean {
  return overWarp(account, zone) && access.some((a) => a.norm === "" && !a.everyone);
}

/** The form of one rule's app on an address with these rules. */
export function loginForm(account: AccountConfig, zone: string, access: readonly DesiredAccess[], rule: DesiredAccess): LoginForm {
  if (!hasLoginZones(account)) return {};
  return { preflight: rule.needsLogin && warpAddress(account, zone, access) };
}
