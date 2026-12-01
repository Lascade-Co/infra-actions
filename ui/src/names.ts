import type { AccountConfig } from "../../src/core/model.js";

/** Strips "." + account.email_domain when it ends the name. */
export function shortName(name: string, account: AccountConfig): string {
  const suffix = `.${account.email_domain}`;
  return name.endsWith(suffix) ? name.slice(0, -suffix.length) : name;
}
