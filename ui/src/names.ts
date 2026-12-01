import type { AccountConfig } from "../../src/core/model.js";

/** Strips "." + account.email_domain when it ends the name. */
export function shortName(name: string, account: AccountConfig): string {
  const suffix = `.${account.email_domain}`;
  return name.endsWith(suffix) ? name.slice(0, -suffix.length) : name;
}

/** "2026-11-30T08:05:00Z" -> "2026-11-30 08:05 UTC"; the raw text if it isn't a date. Shown inside <time dateTime={iso}>. */
export function utc(iso: string): string {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? iso : `${d.toISOString().slice(0, 16).replace("T", " ")} UTC`;
}
