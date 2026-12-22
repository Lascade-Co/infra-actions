import type { AgentObservationV1 } from "../../src/monitoring/types.js";
import { requestedFeatures, type Deployment } from "../../src/monitoring/worker-contract.js";
export { heartbeatTarget, isCommand, observation, trust } from "../../src/monitoring/worker-contract.js";

const encoder = new TextEncoder();
export async function sha256(text: string): Promise<string> {
  const hash = await crypto.subtle.digest("SHA-256", encoder.encode(text));
  return Array.from(new Uint8Array(hash), (n) => n.toString(16).padStart(2, "0")).join("");
}
export async function bearer(req: Request): Promise<string | null> {
  const token = /^Bearer ([a-zA-Z0-9._~+\/-]{32,256}={0,2})$/i.exec(req.headers.get("authorization") ?? "")?.[1];
  return token ? sha256(token) : null;
}
export function matches(actual: string | null, expected?: string): boolean {
  return actual !== null && expected !== undefined && actual.length === 64 && expected.length === 64 &&
    crypto.subtle.timingSafeEqual(encoder.encode(actual), encoder.encode(expected));
}
export function permits(d: Deployment, input: AgentObservationV1, proof: string): boolean {
  if (d.service !== input.service || !matches(proof, d.verifiers[input.node])) return false;
  const node = d.nodes.find((n) => n.node === input.node);
  if (!node?.version) return false;
  if (input.kind === "heartbeat") return requestedFeatures(node.settings.diagnostics, input.payload.features);
  const p = input.payload;
  return p.workload === "host" ? p.signal === "memory_high" && node.settings.diagnostics.host_metrics === true : node.workloads.includes(p.workload);
}

export async function readBody(req: Request): Promise<{ error: number } | { value: unknown }> {
  const limit = 64 * 1024;
  if (Number(req.headers.get("content-length")) > limit) return { error: 413 };
  if (!/^application\/json(?:\s*;\s*charset=utf-8)?$/i.test(req.headers.get("content-type") ?? "") || req.headers.has("content-encoding")) return { error: 415 };
  if (!req.body) return { error: 400 };
  const reader = req.body.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  let bytes = 0, json = "";
  try {
    for (;;) {
      const next = await reader.read();
      if (next.done) return { value: JSON.parse(json + decoder.decode()) };
      bytes += next.value.byteLength;
      if (bytes > limit) { await reader.cancel(); return { error: 413 }; }
      json += decoder.decode(next.value, { stream: true });
    }
  } catch { return { error: 400 }; }
  finally { reader.releaseLock(); }
}
