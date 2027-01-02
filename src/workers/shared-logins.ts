// Pure: paths of one address with the same who-list share one Access app, so a service behind them has
// one audience id to check. This file says which app is whose, and in what order they are written.
//
// A path can't jump from one app to another: it is added to the one before it leaves the other. Every
// order of writes is tried out here first. In each state on the way, every path must let in just who it
// lets in now or who it will in the end, whichever of the apps on it Cloudflare asks.
//
// When no such order exists, the logins there stay as they are, and a person has to make the change in
// two steps. They are never replaced by new ones: a new app has another audience id, and a service that
// checks the old one would refuse everyone. Only paths that are open and shouldn't be get a login then.

import { pathUnder, type DesiredAccess } from "../core/desired.js";
import { formatWhoEntry } from "../core/values.js";

/** Cloudflare's limit of addresses per app (its account limits page, "Domains per application"). */
export const MAX_PATHS = 50;

const listOf = (a: DesiredAccess): string => JSON.stringify([...new Set(a.who.map(formatWhoEntry))].sort());

/** The rules by the app they make: paths with one list together, in the order of their first path. "/" and open paths stand alone. */
export function loginGroups(rules: readonly DesiredAccess[]): DesiredAccess[][] {
  const groups = new Map<string, DesiredAccess[]>();
  for (const r of [...rules].sort((a, b) => (a.norm < b.norm ? -1 : 1))) {
    const key = r.norm === "" || r.everyone ? `alone ${r.norm}` : listOf(r);
    groups.set(key, [...(groups.get(key) ?? []), r]);
  }
  return [...groups.values()];
}

/** Who a login lets in, as one comparable text. OPEN: everyone, be it by a rule or because no login is there. */
export const OPEN = "open";

/** An app that is there, or one the files ask for. Paths are normalised; "" is the whole address. */
export interface Login {
  paths: readonly string[];
  who: string;
  /** The app's name, or the one it will get: how an app is known that someone took all its paths off. */
  name?: string;
  /** Made only to shut open paths while the other logins were stuck. It never takes the place of one of those. */
  forNow?: true;
}

/** For each wanted login, the index of the app that becomes it: the one with the most of its paths, so audience ids stay with the paths. */
export function matchLogins(now: readonly Login[], wanted: readonly Login[]): Array<number | undefined> {
  const pairs = wanted.flatMap((w, i) => now.flatMap((a, j) => {
    const shared = w.paths.filter((p) => a.paths.includes(p)).length;
    return shared ? [{ i, j, shared, same: w.who === a.who, open: w.who === OPEN, forNow: !!a.forNow }] : [];
  }));
  // One that will be open comes last: nobody checks its id.
  pairs.sort((x, y) => Number(x.open) - Number(y.open) || Number(x.forNow) - Number(y.forNow) || y.shared - x.shared || Number(y.same) - Number(x.same) || x.i - y.i || x.j - y.j);
  const out: Array<number | undefined> = wanted.map(() => undefined), used = new Set<number>();
  for (const { i, j } of pairs) {
    if (out[i] !== undefined || used.has(j)) continue;
    out[i] = j;
    used.add(j);
  }
  for (const [i, w] of wanted.entries()) {
    const j = out[i] === undefined && w.name !== undefined ? now.findIndex((a, k) => !used.has(k) && a.name === w.name) : -1;
    if (j < 0) continue;
    out[i] = j;
    used.add(j);
  }
  return out;
}

/** One write. `app`: index in `now`; `wanted`: index there. `to` is absent for a delete; `last`: the app is then as wanted. */
export interface Step {
  app?: number;
  wanted?: number;
  to?: Login;
  last: boolean;
  /** Only once the address is on the Worker it moves to: it opens something, or follows one that does. */
  afterMove?: true;
}

/** Tries that are given up after: a real file needs a handful. */
const MAX_TRIES = 3_000;

const depth = (p: string): number => p.split("/").length;

export interface Order {
  steps: Step[];
  /** For each wanted login, the index of the app that becomes it. */
  match: Array<number | undefined>;
  /** No order is safe: nothing there changes. The steps only shut what is open, and this is what each wanted login then gets. */
  stuck?: Login[];
}

/** The writes for an address. Logins that are new or were lost always find an order: the deepest paths come first. */
export function orderLogins(now: readonly Login[], wanted: readonly Login[], opts: { fixed?: readonly Login[]; moving?: boolean } = {}): Order {
  const fixed = opts.fixed ?? [], match = matchLogins(now, wanted);
  const solve = (from: readonly Login[], to: ReadonlyArray<number | undefined>) => safeSteps(from, wanted, to, fixed, opts.moving);
  // What was made for now is no way out by itself: a change that is stuck stays so in every run, until a person acts.
  const real = now.filter((a) => !a.forNow), isStuck = real.length < now.length && !solve(real, matchLogins(real, wanted));
  const steps = isStuck ? undefined : solve(now, match);
  if (steps) return { steps, match };
  // The old Worker's site goes on as it is while the address can't move.
  if (opts.moving) return { steps: [], match, stuck: [] };
  // Each wanted login for its paths that anyone can open now. An app that was edited to let everyone in may take its list again.
  const isOpen = (p: string) => [...answersAt([...now, ...fixed], p)].every((who) => who === OPEN);
  const shut = wanted.map((w) => ({ ...w, paths: w.paths.filter(isOpen) }));
  const mayChange = (a: Login) => a.who === OPEN && shut.some((w) => w.who !== OPEN && w.paths.some((p) => a.paths.includes(p)));
  const open = now.filter(mayChange), ask = shut.filter((w) => w.paths.length), own = matchLogins(open, ask);
  const some = ask.some((w) => w.who !== OPEN) ? (safeSteps(open, ask, own, [...fixed, ...now.filter((a) => !mayChange(a))]) ?? []) : [];
  const back = some.map((x): Step => ({ ...x, ...(x.app === undefined ? {} : { app: now.indexOf(open[x.app]!) }), ...(x.wanted === undefined ? {} : { wanted: shut.indexOf(ask[x.wanted]!) }) }));
  return { steps: back, match: shut.map((w) => { const j = own[ask.indexOf(w)]; return j === undefined ? undefined : now.indexOf(open[j]!); }), stuck: shut };
}

/** What may answer at a path: the most specific apps, all of them when several are. */
function answersAt(state: readonly Login[], path: string): Set<string> {
  const over = state.flatMap((l) => l.paths.filter((p) => pathUnder(path, p)).map((p) => ({ size: p.length, who: l.who })));
  const deepest = Math.max(-1, ...over.map((o) => o.size));
  return new Set(deepest < 0 ? [OPEN] : over.filter((o) => o.size === deepest).map((o) => o.who));
}

/**
 * The writes that lead from `now` to `wanted`, in a safe order; undefined when there is none. `fixed`: apps on the address that
 * stay as they are. `moving`: the address goes to another Worker in the same plan. Every login that keeps someone out is in
 * place before that, and nothing opens until after it.
 */
export function safeSteps(now: readonly Login[], wanted: readonly Login[], match: ReadonlyArray<number | undefined>, fixed: readonly Login[] = [], moving = false): Step[] | undefined {
  const points = [...new Set(["", ...[...now, ...wanted, ...fixed].flatMap((l) => l.paths)])];
  const answers = (state: readonly Login[], path: string) => answersAt([...state, ...fixed], path);
  const allowed = new Map(points.map((p) => [p, new Set([...answers(now, p), ...answers(wanted, p)])]));
  const first = new Map(points.map((p) => [p, answers(now, p)]));
  const isSafe = (state: readonly Login[], mayOpen: boolean): boolean =>
    points.every((p) => [...answers(state, p)].every((who) => allowed.get(p)!.has(who) && (mayOpen || who !== OPEN || first.get(p)!.has(OPEN))));

  interface Slot { app?: number; wanted?: number; from?: Login; final?: Login }
  const slots: Slot[] = [
    ...wanted.map((final, i): Slot => ({ wanted: i, final, ...(match[i] === undefined ? {} : { app: match[i]!, from: now[match[i]!]! }) })),
    ...now.flatMap((from, j): Slot[] => (match.includes(j) ? [] : [{ app: j, from }])),
  ];
  const same = (a: Login | undefined, b: Login | undefined) => a === b || (!!a && !!b && a.who === b.who && a.paths.length === b.paths.length && a.paths.every((p) => b.paths.includes(p)));
  /** Where an app may stop on its way: all its old and new paths, with the old list or the new one; or only those that stay. */
  const between = (s: Slot): Login[] => {
    if (!s.from || !s.final) return [];
    const all = [...new Set([...s.from.paths, ...s.final.paths])], stay = s.from.paths.filter((p) => s.final!.paths.includes(p));
    return [{ paths: all, who: s.from.who }, { paths: all, who: s.final.who }, { paths: stay, who: s.from.who }, { paths: stay, who: s.final.who }]
      .filter((x) => !same(x, s.from) && !same(x, s.final));
  };

  const stepOf = (s: Slot, to: Login | undefined): Step => ({ ...(s.app === undefined ? {} : { app: s.app }), ...(s.wanted === undefined ? {} : { wanted: s.wanted }), ...(to ? { to } : {}), last: same(to, s.final) });
  const present = (at: ReadonlyArray<Login | undefined>) => at.flatMap((x) => (x ? [x] : []));
  /**
   * Goes on while something may: an app straight to its end, a delete only when nothing else may; else the deepest paths an
   * app still lacks, then the shallowest it has too many.
   */
  const onward = (at: Array<Login | undefined>, steps: Step[], mayOpen: boolean): void => {
    const go = (k: number, to: Login | undefined): boolean => {
      if (same(at[k], to) || !isSafe(present(at.with(k, to)), mayOpen)) return false;
      at[k] = to;
      steps.push(stepOf(slots[k]!, to));
      return true;
    };
    const open = () => slots.flatMap((s, k) => (same(at[k], s.final) ? [] : [{ s, k }]));
    const more = () => open().flatMap(({ s, k }) => {
      const has = at[k]?.paths ?? [], lacks = s.final && (!at[k] || at[k].who === s.final.who) ? s.final.paths.filter((p) => !has.includes(p)) : [];
      const layer = Math.max(0, ...lacks.map(depth)), next = lacks.filter((p) => depth(p) === layer);
      // All of them at once, or else one by one.
      return [next, ...lacks.map((p) => [p])].filter((xs) => xs.length).map((xs) => ({ k, layer: depth(xs[0]!), one: xs.length < next.length || next.length === 1, to: { paths: [...has, ...xs], who: s.final!.who } }));
    }).sort((x, y) => Number(x.one) - Number(y.one) || y.layer - x.layer);
    const less = () => open().flatMap(({ s, k }) => {
      const has = at[k]?.paths ?? [], extra = has.filter((p) => !s.final?.paths.includes(p)), layer = Math.min(...extra.map(depth));
      return [extra.filter((p) => depth(p) === layer), ...extra.map((p) => [p])].map((xs) => has.filter((p) => !xs.includes(p))).filter((left) => extra.length && left.length).map((left) => ({ k, layer, to: { paths: left, who: at[k]!.who } }));
    }).sort((x, y) => x.layer - y.layer);
    while (open().some(({ s, k }) => s.final && go(k, s.final)) || more().some((x) => go(x.k, x.to)) || open().some(({ s, k }) => !s.final && go(k, undefined)) || less().some((x) => go(x.k, x.to)));
  };

  const search = (start: Array<Login | undefined>, isDone: (at: ReadonlyArray<Login | undefined>) => boolean, mayOpen: boolean): { at: Array<Login | undefined>; steps: Step[] } | undefined => {
    const queue = [{ at: start, steps: [] as Step[] }], seen = new Set<string>();
    for (let tries = 0; queue.length && tries < MAX_TRIES; tries++) {
      const { at, steps } = queue.shift()!;
      onward(at, steps, mayOpen);
      if (isDone(at)) return { at, steps };
      const key = JSON.stringify(at);
      if (seen.has(key)) continue;
      seen.add(key);
      for (const [k, s] of slots.entries()) {
        if (same(at[k], s.final)) continue;
        for (const to of between(s)) {
          if (same(at[k], to)) continue;
          const next = at.with(k, to);
          if (isSafe(present(next), mayOpen)) queue.push({ at: next, steps: [...steps, stepOf(s, to)] });
        }
      }
    }
    return undefined;
  };

  let at = slots.map((s) => s.from), before: Step[] = [];
  if (moving) {
    /** Every login that keeps someone out is there, perhaps with a path more that opens later. */
    const isGuarded = (x: ReadonlyArray<Login | undefined>) =>
      slots.every((s, k) => !s.final || s.final.who === OPEN || (x[k]?.who === s.final.who && s.final.paths.every((p) => x[k]!.paths.includes(p))));
    const guarded = search(at, isGuarded, false);
    if (!guarded) return undefined;
    ({ at, steps: before } = guarded);
  }
  const rest = search(at, (x) => slots.every((s, k) => same(x[k], s.final)), true);
  return rest && [...before, ...rest.steps.map((s) => (moving ? { ...s, afterMove: true as const } : s))];
}
