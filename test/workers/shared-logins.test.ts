// Which app serves which paths, and in what order they change: no path is ever without its login.

import { describe, expect, it } from "vitest";
import { desiredAccess } from "../../src/core/values.js";
import { loginGroups, matchLogins, OPEN, orderLogins, safeSteps, type Login } from "../../src/workers/shared-logins.js";

const login = (who: string, ...paths: string[]): Login => ({ who, paths });
/** The writes, as "0: /a /b [L1]" for an app there, "new: ..." and "0: gone". */
const order = (now: Login[], wanted: Login[], fixed: Login[] = []) =>
  safeSteps(now, wanted, matchLogins(now, wanted), fixed)?.map((s) => `${s.app ?? "new"}: ${s.to ? `${[...s.to.paths].sort().join(" ")} [${s.to.who}]` : "gone"}`);

const under = (path: string, p: string) => p === "" || path === p || path.startsWith(`${p}/`);
const answers = (state: Login[], path: string): string[] => {
  const over = state.flatMap((l) => l.paths.filter((p) => under(path, p)).map((p) => [p.length, l.who] as const));
  const deepest = Math.max(-1, ...over.map(([n]) => n));
  return deepest < 0 ? [OPEN] : over.filter(([n]) => n === deepest).map(([, w]) => w);
};
/** Plays the writes and looks at every path after each. */
function play(now: Login[], wanted: Login[], replace = false): boolean {
  const steps = orderLogins(now, wanted, { replace })?.steps;
  if (!steps) return false;
  const points = [...new Set(["", ...[...now, ...wanted].flatMap((l) => l.paths)])], state = new Map(now.map((l, i) => [`${i}`, l]));
  for (const [n, s] of steps.entries()) {
    const key = s.app === undefined ? `new ${s.wanted}` : `${s.app}`;
    if (s.to) state.set(key, s.to);
    else state.delete(key);
    for (const p of points) for (const who of answers([...state.values()], p)) expect([...answers(now, p), ...answers(wanted, p)], `${p} after write ${n + 1}`).toContain(who);
  }
  const sorted = (xs: Login[]) => xs.map((l) => JSON.stringify([l.who, [...l.paths].sort()])).sort();
  expect(sorted([...state.values()])).toEqual(sorted(wanted));
  return true;
}

describe("which paths share a login", () => {
  it("those with one list, whatever its order; never / and never an open path", () => {
    const rules = desiredAccess(Object.entries({ "/": ["staff"], "/b": ["staff", "token:etl"], "/a": ["token:etl", "staff"], "/c": ["staff"], "/d": ["everyone"], "/e": ["everyone"] }).map(([path, who]) => ({ path, who })));
    expect(loginGroups(rules).map((g) => g.map((r) => r.path))).toEqual([["/"], ["/a", "/b"], ["/c"], ["/d"], ["/e"]]);
  });
});

describe("which app becomes which login", () => {
  it.each<[string, Login[], Login[], Array<number | undefined>]>([
    ["the one with most of its paths, even under another list", [login("A", "/a", "/b", "/c")], [login("A", "/c"), login("B", "/a", "/b")], [undefined, 0]],
    ["of equals, the one that keeps its list", [login("A", "/a", "/b")], [login("B", "/a"), login("A", "/b")], [undefined, 0]],
    ["never one that opens, while another wants it", [login("A", "/a", "/b", "/c")], [login(OPEN, "/a"), login("B", "/b")], [undefined, 0]],
    ["none that shares no path", [login("A", "/a")], [login("A", "/b")], [undefined]],
  ])("%s", (_, now, wanted, match) => expect(matchLogins(now, wanted)).toEqual(match));
});

describe("the order of the writes", () => {
  it.each<[string, Login[], Login[], string[]]>([
    ["new", [], [login("A", "/a", "/b")], ["new: /a /b [A]"]],
    ["a path comes", [login("A", "/a")], [login("A", "/a", "/b")], ["0: /a /b [A]"]],
    ["a path goes", [login("A", "/a", "/b")], [login("A", "/b")], ["0: /b [A]"]],
    ["its list changes", [login("A", "/a", "/b")], [login("B", "/a", "/b")], ["0: /a /b [B]"]],
    ["the last path goes", [login("A", "/a", "/b")], [], ["0: gone"]],
    ["a path gets a list of its own: it is in the new login before it leaves the old one", [login("A", "/a", "/b", "/c")], [login("A", "/a", "/b"), login("B", "/c")], ["new: /c [B]", "0: /a /b [A]"]],
    ["a path moves to a login there is", [login("A", "/a", "/b"), login("B", "/c")], [login("A", "/a"), login("B", "/b", "/c")], ["1: /b /c [B]", "0: /a [A]"]],
    ["logins per path become one: the others go last", [login("A", "/a"), login("A", "/b"), login("A", "/c")], [login("A", "/a", "/b", "/c")], ["0: /a /b /c [A]", "1: gone", "2: gone"]],
    ["two lists trade all their paths: only the lists are written, and the ids stay with the paths", [login("A", "/a", "/b"), login("B", "/c", "/d")], [login("A", "/c", "/d"), login("B", "/a", "/b")], ["1: /c /d [A]", "0: /a /b [B]"]],
    ["two lists trade one path each: one login takes both for a moment", [login("A", "/a", "/b"), login("B", "/c", "/d")], [login("A", "/a", "/c"), login("B", "/b", "/d")], ["0: /a /b /c [A]", "1: /b /d [B]", "0: /a /c [A]"]],
  ])("%s", (_, now, wanted, steps) => expect(order(now, wanted)).toEqual(steps));

  it("an open path under a login, and a login under an open path, as they come and go", () => {
    expect(order([login("A", "/a", "/b")], [login("A", "/a", "/b"), login(OPEN, "/a/x")])).toEqual(["new: /a/x [open]"]);
    expect(order([login(OPEN, "/a")], [login(OPEN, "/a"), login("A", "/a/x", "/b")])).toEqual(["new: /a/x /b [A]"]);
    expect(play([login("R", ""), login(OPEN, "/a"), login("A", "/a/x", "/b")], [login("R", ""), login("A", "/a", "/b"), login(OPEN, "/a/x")])).toBe(true);
  });

  it("refuses what no order can do: two lists trade a path and both change", () => {
    expect(order([login("A", "/a", "/b"), login("B", "/c", "/d")], [login("C", "/a", "/c"), login("D", "/b", "/d")])).toBeUndefined();
  });

  it("when the address moves too, what keeps people out comes first, and nothing opens before the move", () => {
    const now = [login("A", "/a", "/b"), login("B", "/c")], wanted = [login("A", "/b", "/d"), login(OPEN, "/a"), login(OPEN, "/c")];
    const steps = safeSteps(now, wanted, matchLogins(now, wanted), [], true)!;
    expect(steps.map((s) => `${s.app ?? "new"}: ${s.to ? [...s.to.paths].sort().join(" ") : "gone"}${s.afterMove ? " after" : ""}`)).toEqual(["0: /a /b /d", "0: /b /d after", "new: /a after", "1: /c after"]);
  });

  const NESTED = [login("O", "/a", "/a/x/y"), login("S", "/a/x", "/d")];
  it("lists that take turns down a path: the deepest comes first, and a login gets its other paths later", () => {
    expect(order([], NESTED)).toEqual(["new: /a/x/y [O]", "new: /a/x /d [S]", "new: /a /a/x/y [O]"]);
    expect(order([login("R", "")], [login("R", ""), ...NESTED])).toHaveLength(3);
    expect(order(NESTED, [])).toEqual(["0: /a/x/y [O]", "1: gone", "0: gone"]);
  });

  it("a delete comes last wherever it may", () => {
    expect(order([login("A", "/a"), login("B", "/old"), login("A", "/b")], [login("A", "/a", "/b"), login("C", "/c")])!.slice(0, 2)).toEqual(["0: /a /b [A]", "new: /c [C]"]);
  });

  it("whatever is missing or damaged is made good, in any nesting, with new logins if there is no other way", () => {
    let seed = 11, replaced = 0;
    const random = (n: number) => (seed = (seed * 48271) % 2147483647) % n;
    const all = ["", "/a", "/a/x", "/a/x/y", "/a/x/y/z", "/a/w", "/b", "/b/x", "/b/x/y", "/c"], lists = [OPEN, "A", "B", "C"];
    for (let i = 0; i < 2500; i++) {
      const groups = new Map<string, string[]>();
      for (const p of all.filter((x) => x === "" || random(4))) {
        const who = lists[random(4)]!;
        if (p === "" && who === OPEN) continue;
        const k = p === "" || who === OPEN ? `alone ${p}` : who;
        groups.set(k, [...(groups.get(k) ?? []), p]);
        groups.set(`who ${k}`, [who]);
      }
      const wanted = [...groups].flatMap(([k, paths]) => (k.startsWith("who ") ? [] : [login(groups.get(`who ${k}`)![0]!, ...paths)]));
      // New, all gone, some gone, some with a path less, a list somebody edited; as shared logins or as one per path.
      const split = random(2) ? wanted : wanted.flatMap((l) => l.paths.map((p) => login(l.who, p)));
      const now = [() => [], () => split.filter(() => random(2)), () => split.map((l) => (random(2) && l.paths.length > 1 ? login(l.who, ...l.paths.slice(1)) : l)), () => split.filter(() => random(3)).map((l) => (random(3) ? l : login("edited", ...l.paths)))][i % 4]!();
      if (!play(now, wanted)) {
        replaced++;
        // Only an edit can need it: what is merely gone comes back to the logins there are.
        expect(i % 4).toBe(3);
        expect(play(now, wanted, true), JSON.stringify([now, wanted])).toBe(true);
      }
    }
    expect(replaced).toBeLessThan(60);
  }, 30_000);

  it("any change is safe after every write, or is refused; a change of one thing never is", () => {
    let seed = 7;
    const random = (n: number) => (seed = (seed * 48271) % 2147483647) % n;
    const all = ["", "/a", "/a/x", "/a/x/y", "/b", "/b/x", "/c"], lists = [OPEN, "A", "B", "C"];
    const files = (): Record<string, string> => Object.fromEntries(all.filter((p) => p === "" || random(3)).map((p) => [p, lists[random(4)]!]));
    const logins = (f: Record<string, string>): Login[] => {
      const groups = new Map<string, string[]>();
      for (const [p, who] of Object.entries(f)) if (p !== "" || who !== OPEN) { const k = p === "" || who === OPEN ? `alone ${p}` : who; groups.set(k, [...(groups.get(k) ?? []), p]); }
      return [...groups.values()].map((paths) => login(f[paths[0]!]!, ...paths));
    };
    let refused = 0;
    for (let i = 0; i < 1500; i++) {
      const from = files(), to = files();
      if (!play(logins(from), logins(to))) refused++;
      const one = { ...from }, p = all[1 + random(all.length - 1)]!;
      if (random(3)) one[p] = lists[random(4)]!;
      else delete one[p];
      expect(play(logins(from), logins(one)), `${JSON.stringify(from)} -> ${JSON.stringify(one)}`).toBe(true);
    }
    expect(refused).toBeLessThan(300);
  }, 30_000);
});
