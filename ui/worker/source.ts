// One request to a data source, with its failures as plain sentences. No message ever carries a response body, a header
// or an address: the page shows them.
import type { Part } from "../src/live/types";
import type { Outside } from "./env";

export class SourceError extends Error {
  constructor(message: string, readonly status = 0) {
    super(message);
  }
}

export async function ask(source: string, out: Outside, url: string, init: RequestInit = {}, ms = 12_000): Promise<unknown> {
  let res: Response;
  try {
    res = await out.fetch(url, { ...init, redirect: "manual", signal: AbortSignal.timeout(ms) });
  } catch {
    throw new SourceError(`${source} did not answer in time.`);
  }
  if (!res.ok) {
    await res.body?.cancel();
    const why =
      res.status >= 300 && res.status < 400 ? "asked this site to sign in: check its Access service token"
      : res.status === 401 || res.status === 403 ? "refused this site's credential"
      : res.status === 429 ? "is limiting how often this site may ask"
      : `answered with an error (HTTP ${res.status})`;
    throw new SourceError(`${source} ${why}.`, res.status);
  }
  try {
    return await res.json();
  } catch {
    throw new SourceError(`${source} sent an answer this site can't read.`);
  }
}

/** Runs one panel's load. "off" when its credential isn't set; a failure becomes the panel's message, never the page's. */
export async function part<T>(source: string, on: boolean, load: () => Promise<T>): Promise<Part<T>> {
  if (!on) return { ok: false, why: "off", message: `${source} is not connected yet.` };
  try {
    return { ok: true, data: await load() };
  } catch (e) {
    return { ok: false, why: "failed", message: e instanceof SourceError ? e.message : `${source} data could not be read.` };
  }
}
