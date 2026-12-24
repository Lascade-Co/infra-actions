// Secrets come only from environment variables. Values are never logged, never written
// to the detail file, never put in error messages: only the variable names are.

export const SECRET_NAMES = [
  "CF_API_TOKEN",
  "CF_WORKERS_TOKEN",
  "DO_TOKEN",
  "INFRA_GH_TOKEN",
  "ONEUPTIME_API_KEY",
  "ONEUP_ACCESS_CLIENT_ID",
  "ONEUP_ACCESS_CLIENT_SECRET",
  "TELEGRAM_BOT_TOKEN",
  // Apply-only monitoring inputs (src/monitoring/production.ts MONITORING_ENV): every one is listed
  // here so its value is masked in all output. Coordinator tokens are derived per node, never stored.
  "MONITORING_CREDENTIAL_KEY",
  "MONITORING_OTLP_TOKEN",
  "MONITORING_SSH_KEY",
  "MONITORING_KNOWN_HOSTS",
  "MONITORING_ACCESS_ID",
  "MONITORING_ACCESS_SECRET",
  "MONITORING_WORKER_TOKEN",
  "MONITORING_OPERATOR_TOKEN",
  "MONITORING_OPERATOR_READ_TOKEN",
  // Optional: the monitoring Worker's own OneUptime login (src/monitoring/production.ts PAGING_ENV).
  "MONITORING_PAGING_ORIGIN",
  "MONITORING_PAGING_PROJECT_ID",
  "MONITORING_PAGING_VERSION",
  "MONITORING_PAGING_API_KEY",
  "MONITORING_PAGING_ACCESS_ID",
  "MONITORING_PAGING_ACCESS_SECRET",
  // The job's own GitHub token, only to read the public agent release (src/monitoring/download.ts).
  "AGENT_DOWNLOAD_TOKEN",
  // Optional Drift-only operator reader; not wired into any workflow here.
  "MONITORING_DRIFT_ORIGIN",
  "MONITORING_DRIFT_READ_TOKEN",
] as const;

export type SecretName = (typeof SECRET_NAMES)[number];

function monitoringTextFragments(value: string, knownHosts: boolean): string[] {
  const lf = value.replace(/\r\n?/g, "\n");
  const crlf = lf.replace(/\n/g, "\r\n");
  const fragments = [value, value.trim(), lf, lf.trim(), crlf, crlf.trim()];
  for (const raw of lf.split("\n")) {
    const line = raw.trim();
    if (!line) continue;
    fragments.push(line);
    if (knownHosts && !line.startsWith("#")) {
      // The pinned inventory format is `<node> <algorithm> <key>`. Only the key material is
      // secret here. Node names also appear in ordinary plan and notification text.
      const key = line.split(/[ \t]+/)[2];
      if (key) fragments.push(key);
    }
  }
  return fragments;
}

export class MissingSecretError extends Error {
  constructor(readonly secret: SecretName) {
    super(`environment variable ${secret} is not set`);
    this.name = "MissingSecretError";
  }
}

export class Secrets {
  readonly #values: Partial<Record<SecretName, string>> = {};
  readonly #redactions: readonly string[];

  constructor(env: Record<string, string | undefined>) {
    const redactions = new Set<string>();
    for (const name of SECRET_NAMES) {
      const raw = env[name];
      if (raw === undefined) continue;
      const trimmed = raw.trim();
      if (!trimmed) continue;
      const multiline = name === "MONITORING_SSH_KEY" || name === "MONITORING_KNOWN_HOSTS";
      this.#values[name] = multiline ? raw : trimmed;
      const fragments = multiline
        ? monitoringTextFragments(raw, name === "MONITORING_KNOWN_HOSTS")
        : [trimmed];
      for (const fragment of fragments) {
        // Ignore tiny literals: they can match unrelated text.
        if (fragment.length < 4) continue;
        redactions.add(fragment);
        redactions.add(JSON.stringify(fragment).slice(1, -1));
      }
    }
    // Remove complete values/lines before their components, including in serialized reports.
    this.#redactions = [...redactions].sort((a, b) => b.length - a.length);
  }

  has(name: SecretName): boolean {
    return this.#values[name] !== undefined;
  }

  /** The value, or MissingSecretError (which names the variable, never a value). */
  require(name: SecretName): string {
    const v = this.#values[name];
    if (v === undefined) throw new MissingSecretError(name);
    return v;
  }

  /** Replaces secret values and known sensitive fragments with "***". Last line of defence. */
  redact(text: string): string {
    let out = text;
    for (const fragment of this.#redactions) out = out.split(fragment).join("***");
    return out;
  }

  /** Never serialise values. */
  toJSON(): Record<string, boolean> {
    return Object.fromEntries(SECRET_NAMES.map((n) => [n, this.has(n)]));
  }
}
