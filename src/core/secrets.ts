// Secrets come only from environment variables. Values are never logged, never written
// to the detail file, never put in error messages: only the variable names are.

export const SECRET_NAMES = [
  "CF_API_TOKEN",
  "DO_TOKEN",
  "INFRA_GH_TOKEN",
  "ONEUPTIME_API_KEY",
  "ONEUP_ACCESS_CLIENT_ID",
  "ONEUP_ACCESS_CLIENT_SECRET",
  "TELEGRAM_BOT_TOKEN",
  // Apply-only inputs. Enrollment material is node-scoped, not a shared environment secret.
  "MONITORING_SSH_KEY",
  "MONITORING_ACCESS_ID",
  "MONITORING_ACCESS_SECRET",
  "MONITORING_KNOWN_HOSTS",
  // Optional Drift-only operator reader; not wired into any workflow here.
  "MONITORING_DRIFT_ORIGIN",
  "MONITORING_DRIFT_READ_TOKEN",
] as const;

export type SecretName = (typeof SECRET_NAMES)[number];

function monitoringTextFragments(value: string, shortHosts?: Set<string>): string[] {
  const lf = value.replace(/\r\n?/g, "\n");
  const crlf = lf.replace(/\n/g, "\r\n");
  const fragments = [value, value.trim(), lf, lf.trim(), crlf, crlf.trim()];
  for (const raw of lf.split("\n")) {
    const line = raw.trim();
    if (!line) continue;
    fragments.push(line);
    if (shortHosts && !line.startsWith("#")) {
      // The pinned inventory format is `<node> <algorithm> <key>`. The node and the
      // key can also appear on their own; the common algorithm name is not private.
      const [node, , key] = line.split(/[ \t]+/);
      if (node && key) {
        fragments.push(node, key);
        // A valid hostname can be just two single-character DNS labels.
        if (/^[a-z0-9]\.[a-z]$/.test(node)) shortHosts.add(node);
      }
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
  readonly #shortHost: RegExp | undefined;

  constructor(env: Record<string, string | undefined>) {
    const redactions = new Set<string>();
    const shortHosts = new Set<string>();
    for (const name of SECRET_NAMES) {
      const raw = env[name];
      if (raw === undefined) continue;
      const trimmed = raw.trim();
      if (!trimmed) continue;
      const multiline = name === "MONITORING_SSH_KEY" || name === "MONITORING_KNOWN_HOSTS";
      this.#values[name] = multiline ? raw : trimmed;
      const fragments = multiline
        ? monitoringTextFragments(raw, name === "MONITORING_KNOWN_HOSTS" ? shortHosts : undefined)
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
    // Match only standalone short pinned names, not parts of longer names. A terminal
    // dot on its own (as in a sentence or an absolute hostname) is not another label.
    const alternatives = [...shortHosts].map((host) => host.replace(".", "\\.")).join("|");
    // In serialized diagnostics a control escape is also a boundary. The odd backslash
    // count distinguishes a real separator from literal text such as "\\na.b".
    const boundary = String.raw`(?:(?<![\w.-])|(?<=(?<!\\)(?:\\\\)*\\[bfnrt]))`;
    this.#shortHost = alternatives
      ? new RegExp(String.raw`${boundary}(?:${alternatives})(?![\w-]|\.[\w-])`, "g")
      : undefined;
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
    return this.#shortHost ? out.replace(this.#shortHost, "***") : out;
  }

  /** Never serialise values. */
  toJSON(): Record<string, boolean> {
    return Object.fromEntries(SECRET_NAMES.map((n) => [n, this.has(n)]));
  }
}
