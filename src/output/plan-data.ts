// The plan inside its own comment: what the plan page draws from. Node only; the page's backend has its own reader.
import { gunzipSync, gzipSync } from "node:zlib";
import { PLAN_DATA, type PlanView } from "./plan-view.js";

/** The most of the comment the plan may take, so that the text people read always comes first. */
export const PLAN_DATA_MAX = 24_000;

/** Standard base64: its alphabet has no dash, so the text can't end the HTML comment it sits in. */
export const packPlan = (p: PlanView): string => `<!-- infra-actions:plan-data ${gzipSync(JSON.stringify(p), { level: 9 }).toString("base64")} -->`;

export function unpackPlan(comment: string): PlanView | undefined {
  const m = PLAN_DATA.exec(comment);
  return m ? (JSON.parse(gunzipSync(Buffer.from(m[1]!, "base64")).toString("utf8")) as PlanView) : undefined;
}

/** The plan's hidden line in at most `room` characters: whole, then without the raw values, then not at all. */
export function fitPlan(p: PlanView, room: number): string | undefined {
  const max = Math.min(room, PLAN_DATA_MAX);
  const lean = (keep: number): PlanView => {
    const ops = (xs: PlanView["cards"][number]["ops"]) => xs.slice(0, keep).map(({ change: _, ...x }) => x);
    return { ...p, cut: true, cards: p.cards.map((c) => ({ ...c, ops: ops(c.ops) })), held: p.held.map((g) => ({ ...g, ops: ops(g.ops) })) };
  };
  for (const make of [() => p, () => lean(Infinity), () => lean(10)]) {
    const line = packPlan(make());
    if (line.length <= max) return line;
  }
  return undefined;
}
