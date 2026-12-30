// The request trace of a run, for the sealed log only (cli.ts --sealed-log): one line per write, per failed request
// and per request to the monitoring Worker. Never a request body, a header or a reply's values: a successful write shows
// the reply's field names, a failure the API's own error codes and messages. The CLI redacts every line.

import type { FetchFn } from "./http.js";

export type Trace = (line: string) => void;

const MAX_REPLY = 64 * 1024;
/** Its URLs carry the bot token. */
const NEVER = new Set(["api.telegram.org"]);
/** Writes that carry or make a key (workers/key-store.ts): a failure shows its codes only, since a message may repeat the request. */
const KEYS = /\/access\/service_tokens(\/|$)|\/workers\/scripts\/[^/]+\/secrets|\/workers\/workers\/[^/]+$/;
const object = (x: unknown): x is Record<string, unknown> => !!x && typeof x === "object" && !Array.isArray(x);

async function replyJson(response: Response): Promise<unknown> {
  const reader = response.clone().body?.getReader();
  if (!reader) return undefined;
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return JSON.parse(Buffer.concat(chunks).toString("utf8"));
      bytes += value.byteLength;
      if (bytes > MAX_REPLY) return undefined;
      chunks.push(value);
    }
  } catch {
    return undefined;
  } finally {
    // Not awaited: a cancelled copy settles only when the caller is done with the original too.
    void reader.cancel().catch(() => undefined);
  }
}

function describe(ok: boolean, reply: unknown, codesOnly: boolean): string {
  if (!object(reply)) return "";
  if (ok) {
    const result = reply["result"];
    return ` reply {${Object.keys(reply).join(",")}}${object(result) ? ` result {${Object.keys(result).join(",")}}` : ""}`;
  }
  const errors = Array.isArray(reply["errors"]) ? reply["errors"].filter(object).slice(0, 5) : [];
  if (codesOnly) return errors.length ? ` codes ${errors.map((e) => Number(e["code"])).join(", ")}` : "";
  const text = errors.map((e) => `${String(e["code"] ?? "")} ${String(e["message"] ?? "")}`.trim()).join("; ") ||
    (typeof reply["message"] === "string" ? reply["message"] : typeof reply["reason"] === "string" ? reply["reason"] : "");
  return text ? ` ${text.slice(0, 500)}` : "";
}

/** `always`: an origin whose every request is traced (the monitoring Worker). Behaves exactly as `fetch` otherwise. */
export function traceFetch(fetch: FetchFn, trace: Trace, now: () => Date, always?: string): FetchFn {
  return async (input, init) => {
    const url = new URL(input);
    if (NEVER.has(url.host)) return fetch(input, init);
    const method = (init?.method ?? "GET").toUpperCase(), started = now().getTime();
    const line = (outcome: string) => trace(`${now().toISOString()} ${method} ${url.host}${url.pathname}${url.search} ${outcome} (${now().getTime() - started} ms)`);
    let response: Response;
    try {
      response = await fetch(input, init);
    } catch (e) {
      line(`no answer: ${e instanceof Error ? e.name : "error"}`);
      throw e;
    }
    const write = method !== "GET" && !url.pathname.endsWith("/get-list");
    if (write || !response.ok || url.origin === always) {
      line(`${response.status}${write || !response.ok ? describe(response.ok, await replyJson(response), write && KEYS.test(url.pathname)) : ""}`);
    }
    return response;
  };
}
