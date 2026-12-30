// What the plan page shows (ui/src/plan) and what the plan comment carries to it. Types and small pure tables only:
// the tool writes this and the Infra UI, its backend included, reads it, so nothing here may import Node.
//
// The comment is the only place a plan is kept: PlanView travels inside it, compressed, in an HTML comment that
// GitHub doesn't show (plan-data.ts). A change here that an older page can't read needs a new PLAN_VERSION.

export const PLAN_VERSION = 1;
/** The hidden line holding the plan: `<!-- infra-actions:plan-data <base64 of gzipped JSON> -->`. */
export const PLAN_DATA = /<!-- infra-actions:plan-data ([A-Za-z0-9+/]+={0,2}) -->/;

export type NodeIcon = "person" | "server" | "globe" | "page" | "lock" | "open" | "key";
/** new: gets in. gone: is cut off. risk: gets in, and is everyone. */
export type NodeState = "new" | "gone" | "risk";
export interface PictureNode {
  name: string;
  icon: NodeIcon;
  state?: NodeState;
}
export interface PictureRow {
  name: string;
  /** Struck through, before the arrow. Absent: only `now` shows. */
  old?: string;
  now?: string;
  state?: "new" | "gone";
}
/** One drawing per change. It marks what is new and what goes; there is no separate "before" picture. */
export type Picture =
  /** Who or what is on the left, what they reach is on the right. */
  | { type: "fan"; left: PictureNode[]; right: PictureNode & { sub: string } }
  | { type: "rows"; rows: PictureRow[] };

/** One exact change in a live account. */
export interface OpView {
  action: "create" | "update" | "delete" | "report";
  provider: string;
  kind: string;
  name: string;
  reason: string;
  /** "before → after" as the tool compares them. */
  change?: string;
}

/** One outcome a reviewer decides on, with every exact change that makes it happen. */
export interface PlanCard {
  tone: "gone" | "access" | "new" | "change";
  tag: string;
  title: string;
  /** Short enough for a table cell: the comment's Before and After. */
  before: string;
  after: string;
  picture: Picture;
  say: string;
  facts?: Array<[string, string]>;
  note?: string;
  /** Warnings about the same thing (they lead the warnings). */
  warnings?: number;
  /** Settings only: this run plans no operation for it. */
  preview?: true;
  ops: OpView[];
}

/** An error, a warning or a note. */
export interface Remark {
  title?: string;
  text: string;
  /** "droplets/shop.example.com.yaml:8 web.hostnames[1]" */
  where?: string;
}

/**
 * ok: checks passed. blocked: errors, and the apply writes nothing while one stands. contained: errors held to the
 * nodes they name; the rest still applies. incomplete: too many SSH changes to list, so it must be split.
 */
export type PlanState = "ok" | "blocked" | "contained" | "incomplete";

export interface PlanView {
  v: typeof PLAN_VERSION;
  /** The infra commit it was planned at. */
  commit?: string;
  state: PlanState;
  errors: Remark[];
  cards: PlanCard[];
  /** Operations the apply performs. */
  changes: number;
  /** The first group is about what this pull request changes when `about` isn't 0. */
  warnings: Array<{ title: string; items: Remark[] }>;
  about: number;
  /** Shown, never applied. */
  held: Array<{ title: string; ops: OpView[] }>;
  notes: Remark[];
  /** Provider, create, update, delete, report only. */
  counts: Array<[string, number, number, number, number]>;
  unchanged: number;
  files: number;
  unmanaged: Array<{ id: number; name: string; region: string }>;
  /** Things to know that no card says: root login going away, OneUptime in observe mode, invites. */
  alsoKnow: string[];
  /** Monitoring as it is today couldn't be read, so "nothing" can't be promised. */
  unsure?: true;
  /** Detail left out because the comment had no room for it. */
  cut?: true;
}

const plural = (word: string): string => (/(?:s|x|ch|sh)$/.test(word) ? `${word}es` : /[^aeiou]y$/.test(word) ? `${word.slice(0, -1)}ies` : `${word}s`);
export const count = (n: number, word: string, many = plural(word)): string => `${n} ${n === 1 ? word : many}`;

/** The one line that says what merging does. The comment and the page both open with it. */
export function headline(p: Pick<PlanView, "state" | "errors" | "cards" | "unsure">): string {
  if (p.state === "incomplete") return "Don't merge: this pull request is too large to review";
  if (p.state === "blocked") return `Don't merge yet: ${count(p.errors.length, "problem")} to fix`;
  const things = p.cards.filter((c) => !c.preview).length;
  if (things) return `Merging this changes ${count(things, "thing")}`;
  if (p.unsure && !p.cards.length) return "Merging this may change monitoring";
  return p.cards.length ? "Merging this changes monitoring settings" : "Merging this changes nothing";
}
