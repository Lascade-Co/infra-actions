// Who is calling. Cloudflare Access is in front of the site and signs each request it lets through; this checks that
// signature, so nothing here answers a request that did not come through the staff login. (ctx.access would do it, but
// Cloudflare does not pass it to a Worker that has static assets.)
import { fromBase64, utf8 } from "./encoding";
import type { Outside } from "./env";

type SigningKey = JsonWebKey & { kid?: string };
const KEYS_FOR = 3_600_000;
/** An unknown key id refetches the keys (Access rotates them), but at most this often. */
const REFETCH_AFTER = 60_000;
const SKEW = 60;

let cached: { url: string; at: number; keys: SigningKey[] } | undefined;

async function keyFor(kid: string, teamDomain: string, out: Outside): Promise<SigningKey | undefined> {
  const url = `${teamDomain}/cdn-cgi/access/certs`;
  const held = cached?.url === url ? cached : undefined;
  const age = held ? out.now() - held.at : Infinity;
  const known = held?.keys.find((k) => k.kid === kid);
  if (known && age < KEYS_FOR) return known;
  if (held && age < REFETCH_AFTER) return undefined;
  const res = await out.fetch(url, { signal: AbortSignal.timeout(5_000) });
  if (!res.ok) return undefined;
  const { keys } = (await res.json()) as { keys?: SigningKey[] };
  cached = { url, at: out.now(), keys: Array.isArray(keys) ? keys : [] };
  return cached.keys.find((k) => k.kid === kid);
}

const json = (s: string): Record<string, unknown> => JSON.parse(new TextDecoder().decode(fromBase64(s))) as Record<string, unknown>;

/** The signed-in person's email, or null when the request can't be proved to come from one. Never throws. */
export async function signedInEmail(
  request: Request,
  want: { teamDomain: string; aud: string; emailDomain: string },
  out: Outside,
): Promise<string | null> {
  try {
    const parts = (request.headers.get("cf-access-jwt-assertion") ?? "").split(".");
    if (parts.length !== 3 || !want.aud || !want.emailDomain || !want.teamDomain.startsWith("https://")) return null;
    const [head, body, signature] = parts as [string, string, string];
    const { alg, kid } = json(head);
    if (alg !== "RS256" || typeof kid !== "string") return null;
    const jwk = await keyFor(kid, want.teamDomain, out);
    if (!jwk) return null;
    const algorithm = { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" };
    const key = await crypto.subtle.importKey("jwk", { kty: jwk.kty, n: jwk.n, e: jwk.e }, algorithm, false, ["verify"]);
    if (!(await crypto.subtle.verify(algorithm, key, fromBase64(signature), utf8(`${head}.${body}`)))) return null;

    const claims = json(body);
    const now = out.now() / 1000;
    const audiences = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
    if (claims.iss !== want.teamDomain || !audiences.includes(want.aud)) return null;
    if (typeof claims.exp !== "number" || claims.exp < now - SKEW) return null;
    if (typeof claims.nbf === "number" && claims.nbf > now + SKEW) return null;
    // A service token has no email: this site is for people.
    const email = typeof claims.email === "string" ? claims.email.toLowerCase() : "";
    return email.endsWith(`@${want.emailDomain}`) ? email : null;
  } catch {
    return null;
  }
}
