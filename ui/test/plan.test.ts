// The plan page: what the backend reads from the pull request, and what the page makes of it.
import { generateKeyPairSync } from "crypto";
import { gzipSync } from "zlib";
import { type ComponentChildren, type VNode } from "preact";
import { describe, expect, it } from "vitest";
import { packPlan } from "../../src/output/plan-data";
import type { PlanView } from "../../src/output/plan-view";
import { planView } from "../../src/output/view";
import { planReport } from "../../test/output/plan-fixtures";
import { fit } from "../src/plan/Drawing";
import { Plan } from "../src/plan/PlanPage";
import type { PullPlan } from "../src/live/types";
import type { Env, Outside } from "../worker/env";
import { GitHub } from "../worker/github";
import { readPlan } from "../worker/plan";
import { readSite } from "../worker/site";

const plan = planView(planReport());
const MARKER = "<!-- infra-actions:plan -->\n";
const key = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ type: "pkcs8", format: "pem" }) as string;
const site = readSite({ files: { "account.yaml": "github: { infra_repo: example-org/infra }" }, snapshot: null });
const env = { INFRA_APP_CLIENT_ID: "app", INFRA_APP_PRIVATE_KEY: key } as Env;

type Comment = { user: { login: string }; body: string; updated_at: string };
const comment = (body: string, login = "infra-bot[bot]"): Comment => ({ user: { login }, body, updated_at: "2026-12-27T11:00:00Z" });
function github(comments: Comment[], pull: object = {}) {
  const calls: Array<{ url: string; body?: any }> = [];
  const out: Outside = {
    now: () => Date.parse("2026-12-27T12:00:00Z"),
    fetch: (async (url: string, init: RequestInit = {}) => {
      calls.push({ url, ...(init.body ? { body: JSON.parse(String(init.body)) } : {}) });
      if (url.endsWith("/installation")) return Response.json({ id: 5, app_slug: "infra-bot" });
      if (url.endsWith("/access_tokens")) return Response.json({ token: "t" });
      const page = /comments\?per_page=100&page=(\d+)$/.exec(url)?.[1];
      if (page) return Response.json(comments.slice((Number(page) - 1) * 100, Number(page) * 100));
      if (url.endsWith("/pulls/404")) return new Response("{}", { status: 404 });
      return Response.json({ title: "Retire it", state: "open", merged_at: null, head: { sha: plan.commit }, ...pull });
    }) as typeof fetch,
  };
  return { gh: new GitHub(env, site, out), calls };
}

describe("reading a plan", () => {
  it("takes it from the App's own comment, with a token that can only read", async () => {
    const { gh, calls } = github([comment("hello", "someone"), comment(`${MARKER}${packPlan({ ...plan, files: 999 })}`, "someone"), comment(`${MARKER}text\n${packPlan(plan)}\n`)]);
    expect(await gh.plan(42)).toEqual({ number: 42, title: "Retire it", state: "open", url: "https://github.com/example-org/infra/pull/42", commented: true, plan, plannedAt: "2026-12-27T11:00:00Z", stale: false } satisfies PullPlan);
    expect(calls.find((c) => c.url.endsWith("/access_tokens"))!.body).toEqual({ repositories: ["infra"], permissions: { pull_requests: "read" } });
  });

  it("finds it after a hundred comments, and stops looking at the end", async () => {
    const many = Array.from({ length: 130 }, () => comment("x", "someone"));
    expect((await github([...many, comment(MARKER + packPlan(plan))]).gh.plan(1)).plan).not.toBeNull();
    const none = github(many);
    expect(await none.gh.plan(1)).toMatchObject({ commented: false, plan: null, stale: false });
    expect(none.calls.filter((c) => c.url.includes("/comments"))).toHaveLength(2);
  });

  it("says when the pull request moved on, was merged or isn't there", async () => {
    const all = [comment(MARKER + packPlan(plan))];
    expect((await github(all, { head: { sha: "f".repeat(40) } }).gh.plan(1)).stale).toBe(true);
    expect((await github(all, { state: "closed", merged_at: "2026-12-27T11:30:00Z" }).gh.plan(1)).state).toBe("merged");
    await expect(github(all).gh.plan(404)).rejects.toThrow("There is no pull request 404.");
  });

  it("draws nothing from data it can't trust to be a plan", async () => {
    const line = (v: unknown) => `<!-- infra-actions:plan-data ${gzipSync(typeof v === "string" ? v : JSON.stringify(v)).toString("base64")} -->`;
    expect(await readPlan(line(plan))).toEqual(plan);
    for (const bad of ["an old comment", "<!-- infra-actions:plan-data AAAA -->", line("not json"), line({ ...plan, v: 2 }), line({ v: 1 }), line(" ".repeat(5 * 1024 * 1024))]) expect(await readPlan(bad)).toBeNull();
  });
});

/** The page as markup. Its components hold no state, so calling them is enough. */
function render(node: ComponentChildren): string {
  if (node === null || node === undefined || typeof node === "boolean") return "";
  if (Array.isArray(node)) return node.map(render).join("");
  if (typeof node !== "object") return String(node).replace(/&/g, "&amp;").replace(/</g, "&lt;");
  const { type, props } = node as VNode<Record<string, unknown>>;
  if (typeof type === "function") return render((type as (p: unknown) => ComponentChildren)(props));
  const { children, ...attrs } = props;
  const text = Object.entries(attrs).filter(([, v]) => v !== undefined && v !== false && typeof v !== "function").map(([k, v]) => ` ${k}="${String(v).replace(/"/g, "&quot;")}"`).join("");
  return `<${type}${text}>${render(children as ComponentChildren)}</${type}>`;
}
const page = (p: PlanView): string => render(Plan({ plan: p }));

describe("the page", () => {
  it("shows every outcome, every exact change and every warning, and marks who is cut off in words", () => {
    const html = page(plan);
    for (const c of plan.cards) expect(html).toContain(`<h2>${c.title}</h2>`);
    expect(html.match(/class="plan-act /g)).toHaveLength(plan.changes);
    for (const w of plan.warnings.flatMap((g) => g.items)) expect(html).toContain(w.text);
    expect(html).toMatch(/>cut off</);
    expect(html).toContain("1 warning about this");
    expect(html).not.toMatch(/undefined|\[object|NaN/);
  });

  it("shows text from the plan as text", () => {
    const evil = '<img src=x onerror="alert(1)">';
    const card = { ...plan.cards[0]!, title: evil, say: evil, picture: { type: "rows" as const, rows: [{ name: evil, now: evil }] } };
    expect(page({ ...plan, cards: [card], errors: [{ title: evil, text: evil }], state: "blocked" })).not.toContain("<img");
  });

  it("puts problems above the changes they block, and says what the merge would still do", () => {
    const errors = [{ title: "A name is already taken", text: "pay.example.net is in use" }];
    const html = page({ ...plan, state: "blocked", errors });
    expect(html.indexOf("A name is already taken")).toBeLessThan(html.indexOf("Once fixed, merging this changes 7 things"));
    expect(html).toContain("GitHub won't stop the merge.");
    expect(page({ ...plan, state: "contained", errors })).toContain("The rest still applies.");
  });

  it("is short when nothing changes", () => {
    const html = page({ ...plan, cards: [], changes: 0, warnings: [], about: 0, held: [], notes: [], counts: [] });
    expect(html).toContain("The live accounts already match the files.");
    expect(html).not.toMatch(/plan-(card|fold)"/);
  });

  it("shortens a long name instead of running out of its box", () => {
    expect(fit("db", 13)).toEqual({ text: "db", size: 14 });
    expect(fit("fourteen-chars", 13)).toEqual({ text: "fourteen-chars", size: 12 });
    expect(fit("a-very-long-server-name", 13).text).toBe("a-very-long-se…");
  });
});
