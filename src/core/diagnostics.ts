// Diagnostics: errors and warnings from loading, checks and planning.
//
// They carry real names and are only ever written to the detail file (--out), never to
// stdout/stderr: the logs of this public repo show counts only.

export type Level = "error" | "warning" | "info";

export interface Diagnostic {
  level: Level;
  /** Stable machine code, e.g. "schema", "file-name", "unknown-profile", "udp-with-service-token". */
  code: string;
  message: string;
  /** File relative to the infra checkout, e.g. droplets/app.example.com.yaml. */
  file?: string;
  /** Dotted path inside the file, e.g. web.exceptions[0].path. */
  path?: string;
  /** 1-based line in the file, when known. */
  line?: number;
  /** Droplet name this is about, when there is one. */
  droplet?: string;
  /**
   * A deferred error (level "error" only): it fails the run like any error (the CLI exits 1, the PR check is red,
   * the Telegram summary shows it) but blocks no write. Only a failure contained to one node may be deferred: an
   * emergency revocation that could not be recorded, and a revoked installer grant re-added by hand. Every other
   * error keeps the all-or-nothing rule (decision 16). Only DEFERRABLE_CODES may be deferred: the flag on any other
   * code is ignored, so that error blocks like any other.
   */
  deferred?: true;
}

/** The only codes a deferred error may carry (each a failure contained to one node). Any other deferred error blocks. */
export const DEFERRABLE_CODES = {
  /** An emergency revocation of installer access that could not be recorded in Monitoring state. */
  revocationUnrecorded: "cloudflare-revocation-unrecorded",
  /** A revoked installer grant re-added by hand in Cloudflare Access (a security finding). */
  installerReadded: "cloudflare-installer-readded",
} as const;
const deferrable = new Set<string>(Object.values(DEFERRABLE_CODES));
/** A deferred error that may stay deferred: level error, the flag set, and one of DEFERRABLE_CODES. */
export const isDeferred = (d: Diagnostic): boolean => d.level === "error" && d.deferred === true && deferrable.has(d.code);

export const errorsIn = (ds: readonly Diagnostic[]): Diagnostic[] => ds.filter((d) => d.level === "error");
export const hasErrors = (ds: readonly Diagnostic[]): boolean => ds.some((d) => d.level === "error");
/** Errors that block writes: every error except a deferred one with an allowed code (isDeferred). */
export const hasBlockingErrors = (ds: readonly Diagnostic[]): boolean => ds.some((d) => d.level === "error" && !isDeferred(d));

/** "droplets/x.yaml:12 web.origin: message" */
export function formatDiagnostic(d: Diagnostic): string {
  const where = [d.file ? `${d.file}${d.line ? `:${d.line}` : ""}` : "", d.path ?? ""].filter(Boolean).join(" ");
  return `${d.level}${where ? ` ${where}` : ""}: ${d.message}`;
}

/** Thrown by a module function that a later build phase still has to write. */
export class NotImplementedError extends Error {
  constructor(readonly what: string) {
    super(`${what} is not implemented yet`);
    this.name = "NotImplementedError";
  }
}

export const notImplemented = (what: string): never => {
  throw new NotImplementedError(what);
};
