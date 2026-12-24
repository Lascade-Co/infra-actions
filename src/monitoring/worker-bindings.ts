// Shared by approved apply and the Worker isolate. Only these two wire fields may be chunked.
export type WorkerBindingField = "MONITORING_CONFIG" | "MONITORING_VERIFIERS";
export const MAX_WORKER_BINDINGS = 64;
/** Secrets every deployed version keeps across uploads. Values are never read back. */
export const WORKER_FIXED_SECRETS = ["OPERATOR_READ_SHA256", "OPERATOR_WRITE_SHA256", "ANALYTICS_TOKEN", "WORKER_HEARTBEAT_URL",
  "WORKER_HEARTBEAT_ORIGIN", "WORKER_HEARTBEAT_SECRET"] as const;
/** Private OneUptime inputs a version carries for live delivery. Apply sets them when the run has them. */
export const WORKER_PAGING_SECRETS = ["ONEUPTIME_ORIGIN", "ONEUPTIME_PROJECT_ID", "ONEUPTIME_VERSION", "ONEUPTIME_API_KEY",
  "ONEUPTIME_ACCESS_CLIENT_ID", "ONEUPTIME_ACCESS_CLIENT_SECRET"] as const;
/** Private inputs a version may carry or not: the token its site metrics are sent to OneUptime with. */
export const WORKER_OPTIONAL_SECRETS = ["TELEMETRY_OTLP_TOKEN"] as const;
/**
 * The one budget rule for a new version, shared by the deployer's preflight and the uploader: the Durable
 * Object namespace plus every fixed, paging and optional secret, whatever the slots' modes and whether the
 * serving version already carries paging inputs (an upload inherits whatever it carries). The bindings a
 * version really inherits are never more, so a proposal that passes preflight also fits the upload.
 */
export const WORKER_RESERVED_BINDINGS = 1 + WORKER_FIXED_SECRETS.length + WORKER_PAGING_SECRETS.length + WORKER_OPTIONAL_SECRETS.length;
const PART_BYTES = 4800;
const LIMITS = { MONITORING_CONFIG: 512 * 1024, MONITORING_VERIFIERS: 128 * 1024 } as const;
const invalid = () => new Error("Invalid Worker bindings");

export function isWorkerBindingName(field: WorkerBindingField, name: string): boolean {
  return name === field || name.startsWith(`${field}_`);
}

/** Keep small values in the original field. Never cut through a Unicode scalar. */
export function encodeWorkerBinding(field: WorkerBindingField, text: string): Record<string, string> {
  if (!Object.hasOwn(LIMITS, field) || typeof text !== "string" || text.length === 0 || text.length > LIMITS[field]) throw invalid();
  const parts: string[] = [];
  let size = 0, partSize = 0, start = 0, end = 0;
  for (const char of text) {
    const cp = char.codePointAt(0)!;
    if (cp >= 0xd800 && cp <= 0xdfff) throw invalid();
    const bytes = cp < 0x80 ? 1 : cp < 0x800 ? 2 : cp < 0x10000 ? 3 : 4;
    if (partSize + bytes > PART_BYTES) {
      parts.push(text.slice(start, end));
      if (parts.length >= MAX_WORKER_BINDINGS - 1) throw invalid();
      start = end;
      partSize = 0;
    }
    end += char.length;
    partSize += bytes;
    size += bytes;
    if (size > LIMITS[field]) throw invalid();
  }
  if (!parts.length) return { [field]: text };
  parts.push(text.slice(start));
  return {
    [`${field}_CHUNKS`]: `v1:${parts.length}:${size}`,
    ...Object.fromEntries(parts.map((part, i) => [`${field}_${String(i + 1).padStart(2, "0")}`, part])),
  };
}

/** Count the already-combined previous and candidate payloads, plus every fixed binding. */
export function encodeWorkerBindings(config: string, verifiers: string, fixedBindings: number): Record<string, string> {
  if (!Number.isInteger(fixedBindings) || fixedBindings < 0 || fixedBindings > MAX_WORKER_BINDINGS - 2) throw invalid();
  const values = { ...encodeWorkerBinding("MONITORING_CONFIG", config), ...encodeWorkerBinding("MONITORING_VERIFIERS", verifiers) };
  if (Object.keys(values).length + fixedBindings > MAX_WORKER_BINDINGS) throw invalid();
  return values;
}

/** Ignore other bindings; fail closed on any ambiguity within this exact field family. */
export function decodeWorkerBinding(env: object, field: WorkerBindingField): string {
  if (!Object.hasOwn(LIMITS, field) || !env || typeof env !== "object") throw invalid();
  const fields = new Map<string, string>();
  for (const name of Object.keys(env)) {
    if (!isWorkerBindingName(field, name)) continue;
    const value: unknown = (env as Record<string, unknown>)[name];
    if (fields.size >= MAX_WORKER_BINDINGS || typeof value !== "string" || value.length > PART_BYTES) throw invalid();
    fields.set(name, value);
  }
  let text = fields.get(field);
  if (text === undefined) {
    const manifest = /^v1:([1-9][0-9]?):([1-9][0-9]{0,5})$/.exec(fields.get(`${field}_CHUNKS`) ?? "");
    const count = Number(manifest?.[1]), size = Number(manifest?.[2]);
    if (!manifest || count < 2 || count >= MAX_WORKER_BINDINGS || fields.size !== count + 1 || size > LIMITS[field]) throw invalid();
    const parts: string[] = [];
    for (let i = 1; i <= count; i++) {
      const part = fields.get(`${field}_${String(i).padStart(2, "0")}`);
      if (!part) throw invalid();
      parts.push(part);
    }
    text = parts.join("");
  }
  // Canonical re-encoding validates each part's UTF-8 size, exact length, order and manifest,
  // including mixed formats, missing/extra parts, and a surrogate pair split across fields.
  const expected = Object.entries(encodeWorkerBinding(field, text));
  if (expected.length !== fields.size || expected.some(([name, value]) => fields.get(name) !== value)) throw invalid();
  return text;
}
