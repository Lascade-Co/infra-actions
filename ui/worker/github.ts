// Opens a pull request on the infra repo with one changed file, and reads the plans the tool leaves on pull requests.
// It only ever writes to a branch it has just made: the checks, the plan and an admin's merge come after, exactly as
// for a pull request made by hand.
import type { OpenPull, PullPlan, PullRequestAsk, PullRequestMade } from "../src/live/types";
import { parse } from "yaml";
import { readPlan } from "./plan";
import { fromBase64, toBase64, toBase64Url, utf8 } from "./encoding";
import type { Env, Outside } from "./env";
import type { Site } from "./site";
import { ask, SourceError } from "./source";

const NAME = "GitHub";
const API = "https://api.github.com";
/** The files the editor edits. Nothing else in the repo can be written from here, workflows least of all. */
const EDITABLE = /^(?:account|(?:droplets|profiles|monitoring)\/[A-Za-z0-9][A-Za-z0-9._-]{0,200})\.yaml$/;
/** As the tool's loader: no file over 256 KiB. */
const MAX_BYTES = 256 * 1024;
const MAX_REASON = 2000;

/** Something the person can fix; `status` is the HTTP answer. */
export class Refused extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

export function readAsk(v: unknown): PullRequestAsk {
  const { path, original, text, reason = "" } = (v ?? {}) as Record<string, unknown>;
  const textOrNull = (x: unknown): x is string | null => x === null || typeof x === "string";
  if (typeof path !== "string" || !textOrNull(original) || !textOrNull(text) || typeof reason !== "string") throw new Refused(400, "This request can't be read.");
  if (!EDITABLE.test(path) || path.includes("..")) throw new Refused(400, "This file can't be changed from here.");
  if (original === text) throw new Refused(400, "Nothing changed.");
  if (text === null && !path.startsWith("droplets/")) throw new Refused(400, "Only a droplet's file can be removed from here.");
  if (reason.length > MAX_REASON) throw new Refused(400, `Keep the reason under ${MAX_REASON} characters.`);
  if (text !== null) {
    if (utf8(text).length > MAX_BYTES) throw new Refused(400, "The file is too large.");
    let doc: unknown;
    try {
      doc = parse(text);
    } catch {
      doc = undefined;
    }
    if (!doc || typeof doc !== "object" || Array.isArray(doc)) throw new Refused(400, "The file isn't valid YAML.");
  }
  return { path, original, text, reason: reason.trim() };
}

/** GitHub hands out PKCS#1 keys and WebCrypto reads PKCS#8: the same key inside a fixed wrapper. */
export function pkcs8(pem: string): Uint8Array<ArrayBuffer> {
  // A secret store may hold the PEM on one line, with its line breaks written as \n.
  const text = pem.replace(/\\n/g, "\n");
  const der = fromBase64(text.replace(/-----[^-]+-----/g, ""));
  if (!text.includes("BEGIN RSA PRIVATE KEY")) return der;
  const tlv = (tag: number, body: Uint8Array): Uint8Array => {
    const n = body.length;
    const length = n < 128 ? [n] : n < 256 ? [0x81, n] : [0x82, n >> 8, n & 255];
    return new Uint8Array([tag, ...length, ...body]);
  };
  const version = [0x02, 0x01, 0x00];
  const rsaEncryption = [0x30, 0x0d, 0x06, 0x09, 0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x01, 0x01, 0x05, 0x00];
  return tlv(0x30, new Uint8Array([...version, ...rsaEncryption, ...tlv(0x04, der)])) as Uint8Array<ArrayBuffer>;
}

export async function appJwt(clientId: string, pem: string, now: number): Promise<string> {
  const algorithm = { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" };
  let key: CryptoKey;
  try {
    key = await crypto.subtle.importKey("pkcs8", pkcs8(pem), algorithm, false, ["sign"]);
  } catch {
    throw new SourceError("The GitHub App's private key can't be read.");
  }
  const seconds = Math.floor(now / 1000);
  const piece = (v: unknown) => toBase64Url(utf8(JSON.stringify(v)));
  const body = `${piece({ alg: "RS256", typ: "JWT" })}.${piece({ iat: seconds - 60, exp: seconds + 540, iss: clientId })}`;
  return `${body}.${toBase64Url(new Uint8Array(await crypto.subtle.sign(algorithm, key, utf8(body))))}`;
}

/** First line of the tool's plan comment (../../src/output/markdown.ts PR_COMMENT_MARKER). */
const PLAN_MARKER = "<!-- infra-actions:plan -->";
/** The plan comment is posted within minutes of the pull request, so it is among the first ones. */
const COMMENT_PAGES = 5;

/** What a person typed, as a quote that can't ping anyone or close an issue. */
const quoted = (s: string): string => s.replace(/@/g, "@\u200b").replace(/#(?=\d)/g, "#\u200b").split(/\r?\n/).map((l) => `> ${l}`).join("\n");

export class GitHub {
  constructor(
    private readonly env: Env,
    private readonly site: Site,
    private readonly out: Outside,
  ) {}
  get on(): boolean {
    return !!(this.env.INFRA_APP_CLIENT_ID && this.env.INFRA_APP_PRIVATE_KEY && this.site.infraRepo);
  }

  private call(token: string, method: string, path: string, body?: unknown): Promise<unknown> {
    return ask(NAME, this.out, `${API}${path}`, {
      method,
      headers: { authorization: `Bearer ${token}`, accept: "application/vnd.github+json", "x-github-api-version": "2022-11-28", "user-agent": "infra-ui", "content-type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  }

  /** A token for this repo and these things only, whatever else the App may do; and the name the App writes comments under. */
  private async enter(permissions: Record<string, "read" | "write">): Promise<{ token: string; bot: string }> {
    const jwt = await appJwt(this.env.INFRA_APP_CLIENT_ID!, this.env.INFRA_APP_PRIVATE_KEY!, this.out.now());
    const { id, app_slug } = (await this.call(jwt, "GET", `/repos/${this.site.infraRepo}/installation`)) as { id: number; app_slug: string };
    const { token } = (await this.call(jwt, "POST", `/app/installations/${id}/access_tokens`, { repositories: [this.site.infraRepo.split("/")[1]], permissions })) as { token: string };
    return { token, bot: `${app_slug}[bot]` };
  }

  /** The open pull requests, newest change first. */
  async pulls(): Promise<OpenPull[]> {
    const { token } = await this.enter({ pull_requests: "read" });
    const list = (await this.call(token, "GET", `/repos/${this.site.infraRepo}/pulls?state=open&sort=updated&direction=desc&per_page=50`)) as Array<{ number: number; title: string; updated_at: string; draft?: boolean; user: { login: string } | null }>;
    return list.map((p) => ({ number: p.number, title: p.title, author: p.user?.login ?? "", updatedAt: p.updated_at, draft: !!p.draft }));
  }

  /** The plan on one pull request: only from the comment the App itself wrote, never from one that looks like it. */
  async plan(number: number): Promise<PullPlan> {
    const { token, bot } = await this.enter({ pull_requests: "read" });
    const repo = `/repos/${this.site.infraRepo}`;
    const pull = (await this.call(token, "GET", `${repo}/pulls/${number}`).catch((e: unknown) => {
      throw e instanceof SourceError && e.status === 404 ? new SourceError(`There is no pull request ${number}.`, 404) : e;
    })) as { title: string; state: string; merged_at: string | null; head: { sha: string } };
    let found: { body: string; updated_at: string } | undefined;
    for (let page = 1; !found && page <= COMMENT_PAGES; page++) {
      const comments = (await this.call(token, "GET", `${repo}/issues/${number}/comments?per_page=100&page=${page}`)) as Array<{ body?: string; updated_at: string; user: { login: string } | null }>;
      const own = comments.find((c) => c.user?.login === bot && c.body?.startsWith(PLAN_MARKER));
      if (own) found = { body: own.body!, updated_at: own.updated_at };
      if (comments.length < 100) break;
    }
    const plan = found ? await readPlan(found.body) : null;
    return {
      number, title: pull.title, state: pull.merged_at ? "merged" : pull.state === "open" ? "open" : "closed",
      // Built here, so that no address on the page comes from an answer.
      url: `https://github.com/${this.site.infraRepo}/pull/${number}`,
      commented: !!found, plan, plannedAt: found?.updated_at ?? null, stale: !!plan?.commit && plan.commit !== pull.head.sha,
    };
  }

  async open(change: PullRequestAsk, email: string): Promise<PullRequestMade> {
    if (!this.on) throw new Refused(503, "Creating pull requests is not connected yet. Use Open on GitHub instead.");
    const { path, original, text, reason } = change;
    const repo = `/repos/${this.site.infraRepo}`;
    const { token } = await this.enter({ contents: "write", pull_requests: "write" });
    const api = (method: string, p: string, body?: unknown) => this.call(token, method, repo + p, body);

    const head = ((await api("GET", "/git/ref/heads/main")) as { object: { sha: string } }).object.sha;
    const file = `/contents/${path.split("/").map(encodeURIComponent).join("/")}`;
    const current = (await api("GET", `${file}?ref=${head}`).catch((e: unknown) => {
      if (e instanceof SourceError && e.status === 404) return null;
      throw e;
    })) as { sha: string; content: string } | null;
    const now = current && new TextDecoder("utf-8", { ignoreBOM: true }).decode(fromBase64(current.content));
    if (now !== original) {
      throw new Refused(409, original === null ? `${path} already exists on main. Reload this page to edit it.` : `${path} changed on main since this page was built. Reload the page in a few minutes, then make the change again.`);
    }

    const verb = text === null ? "Remove" : original === null ? "Add" : "Update";
    const title = `${verb} ${path}`;
    const slug = path.replace(/\.yaml$/, "").replace(/[^A-Za-z0-9]+/g, "-").toLowerCase().slice(0, 60);
    const unique = [...crypto.getRandomValues(new Uint8Array(4))].map((b) => b.toString(16).padStart(2, "0")).join("");
    const branch = `ui/${slug}-${unique}`;
    await api("POST", "/git/refs", { ref: `refs/heads/${branch}`, sha: head });
    try {
      const commit = { message: `${title}\n\nRequested by ${email} from the infra site.`, branch, ...(current ? { sha: current.sha } : {}) };
      if (text === null) await api("DELETE", file, commit);
      else await api("PUT", file, { ...commit, content: toBase64(utf8(text)) });
      const body = `Requested by \`${email}\` from the infra site.${reason ? `\n\n${quoted(reason)}` : ""}\n\nThe plan comments here with the live changes. Nothing changes until an admin merges this.`;
      const pull = (await api("POST", "/pulls", { title, head: branch, base: "main", body })) as { html_url: string; number: number };
      return { url: pull.html_url, number: pull.number };
    } catch (e) {
      // No half-made pull request is left behind. If this fails too, a stray branch is harmless.
      await api("DELETE", `/git/refs/heads/${branch}`).catch(() => undefined);
      throw e;
    }
  }
}
