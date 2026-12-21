// Coordinator tokens, derived rather than stored. Each node's token is an HMAC under the one secret
// MONITORING_CREDENTIAL_KEY over (service, node, credential generation, configHash, issue counter), so
// apply can re-create it on any run without keeping it anywhere. Monitoring state keeps only the issue
// counter and the token's verifier (its SHA-256, which is all the Worker holds), in
// credentials/<node>.json as { v: 1, node, issue, service, verifier }.
//
// Revoking bumps the counter, committed before the Worker revoke: once the bump has landed every later
// derivation for that node differs, so a revoked token is never issued again, even when the run dies
// between the bump and the revoke.

import { createHash, createHmac } from "node:crypto";
import type { AgentCredentials } from "./remote.js";
import { StateBranchError, type StateBranch } from "./state-branch.js";
import type { CredentialStore } from "./worker-deploy.js";

export const COORDINATOR_TOKEN_TAG = "lascade-monitoring/coordinator-token/v1";
/** MONITORING_CREDENTIAL_KEY is 32 random bytes; a shorter key is treated as missing. */
export const MIN_CREDENTIAL_KEY_BYTES = 32;

const NAME = /^[a-z0-9](?:[a-z0-9.-]{0,251}[a-z0-9])?$/;
const HEX64 = /^[0-9a-f]{64}$/;
/** remote.ts TOKEN: what credentials.env accepts. */
const TOKEN = /^[A-Za-z0-9_.~-]{32,256}$/;
const FILE_FIELDS = new Set(["v", "node", "issue", "service", "verifier"]);

const validName = (x: unknown): x is string => typeof x === "string" && NAME.test(x) && !x.includes("..");
const counter = (x: unknown): x is number => typeof x === "number" && Number.isSafeInteger(x) && x >= 0;

export interface CoordinatorTokenInput {
  service: string;
  node: string;
  credentialGeneration: number;
  configHash: string;
  issue: number;
}

/**
 * HMAC-SHA256 under key over the domain tag, then service, node, credentialGeneration, configHash and issue,
 * each (tag included) as a 4-byte big-endian UTF-8 byte length followed by its UTF-8 bytes; numbers as
 * decimal strings. Base64url without padding: 43 characters. Throws on a short key or an invalid field.
 */
export function deriveCoordinatorToken(key: Uint8Array, i: CoordinatorTokenInput): string {
  if (!(key instanceof Uint8Array) || key.length < MIN_CREDENTIAL_KEY_BYTES) throw new TypeError("the credential key is missing or too short");
  if (!validName(i.service) || !validName(i.node) || !counter(i.credentialGeneration) || !counter(i.issue)
    || typeof i.configHash !== "string" || !HEX64.test(i.configHash)) {
    throw new TypeError("invalid coordinator token input");
  }
  const mac = createHmac("sha256", key);
  for (const field of [COORDINATOR_TOKEN_TAG, i.service, i.node, String(i.credentialGeneration), i.configHash, String(i.issue)]) {
    const bytes = Buffer.from(field, "utf8");
    const length = Buffer.alloc(4);
    length.writeUInt32BE(bytes.length);
    mac.update(length).update(bytes);
  }
  return mac.digest("base64url");
}

/** What the Worker compares a bearer token against (monitoring-worker/src/auth.ts sha256): hex SHA-256 of its UTF-8. */
export function coordinatorVerifier(token: string): string {
  return createHash("sha256").update(token, "utf8").digest("hex");
}

interface CredentialFile {
  v: 1;
  node: string;
  issue: number;
  service?: string;
  verifier?: string;
}

const pathOf = (node: string) => `credentials/${node}.json`;

/** The node's file, or undefined when absent. Anything other than a well-formed file for this node is malformed:
 * reading it as issue 0 could re-issue a revoked token. */
function parseFile(raw: unknown, node: string): CredentialFile | undefined {
  if (raw === undefined) return undefined;
  const f = raw as Record<string, unknown>;
  const ok = !!raw && typeof raw === "object" && !Array.isArray(raw) && Object.keys(f).every((k) => FILE_FIELDS.has(k))
    && f["v"] === 1 && f["node"] === node && counter(f["issue"])
    && (f["service"] === undefined || validName(f["service"]))
    && (f["verifier"] === undefined || (typeof f["verifier"] === "string" && HEX64.test(f["verifier"])));
  if (!ok) throw new StateBranchError("malformed", "a node's credential file is not a valid v1 credential file");
  return f as unknown as CredentialFile;
}

/** The store's own check of credentials/<node>.json, for readers that hold a node on a malformed record. */
export { parseFile as parseCredentialFile };

export interface CoordinatorCredentialStore extends CredentialStore {
  /** Material for one node's credentials.env, or undefined when an input is missing or the node is refused.
   * credentialGeneration must equal the node's entry in credentialGenerations, so this is the same token
   * whose verifier verifier(service, node, slot, configHash) returned. Never throws. */
  enrollment(node: string, credentialGeneration: number, configHash: string, service: string): Promise<AgentCredentials | undefined>;
  /** Commits the node's issue counter + 1 (clearing its verifier) in its own transaction. Resolve before the
   * Worker revoke; on any rejection (StateBranchError unknown included) do not revoke, and this store refuses
   * the node for the rest of the run. */
  revokeFirst(node: string): Promise<void>;
}

export interface CredentialStoreOptions {
  state: StateBranch;
  /** MONITORING_CREDENTIAL_KEY. Shorter than 32 bytes (or empty) = missing. Copied at open. */
  key: Uint8Array;
  /** MONITORING_OTLP_TOKEN. */
  otlpToken: string;
  coordinatorOrigin: string;
  otlpOrigin: string;
  /**
   * The credential generation installed with each agent node's config: the same map (rolloutInputs) that
   * built the Worker config's configHash values. verifier() is given only the Worker slot generation, so the
   * token's credential generation comes from here; a node without an entry gets no verifier.
   */
  credentialGenerations: ReadonlyMap<string, number>;
}

/**
 * Each node's issue counter is read from Monitoring state on first use and cached for the run (the state
 * branch cannot list files, so there is no read of every node at open), so verifier() and enrollment()
 * always derive from the same counter. Only revokeFirst() changes it.
 */
export async function openCredentialStore(o: CredentialStoreOptions): Promise<CoordinatorCredentialStore> {
  const { state, credentialGenerations } = o;
  const key = o.key instanceof Uint8Array && o.key.length >= MIN_CREDENTIAL_KEY_BYTES ? Buffer.from(o.key) : undefined;
  const otlpToken = typeof o.otlpToken === "string" && TOKEN.test(o.otlpToken) ? o.otlpToken : undefined;
  const coordinatorOrigin = typeof o.coordinatorOrigin === "string" && o.coordinatorOrigin ? o.coordinatorOrigin : undefined;
  const otlpOrigin = typeof o.otlpOrigin === "string" && o.otlpOrigin ? o.otlpOrigin : undefined;

  const issues = new Map<string, Promise<number>>();
  /** Nodes whose revokeFirst failed this run: the counter may or may not have moved. */
  const refused = new Set<string>();

  function checkNode(node: string) {
    if (!validName(node)) throw new StateBranchError("malformed", "unsafe node name");
    if (refused.has(node)) throw new StateBranchError("unknown", "this node's credential counter may or may not have moved this run");
  }

  function issueOf(node: string): Promise<number> {
    let p = issues.get(node);
    if (!p) {
      p = state.read(pathOf(node)).then((raw) => parseFile(raw, node)?.issue ?? 0);
      p.catch(() => issues.delete(node));
      issues.set(node, p);
    }
    return p;
  }

  function tokenFor(service: string, node: string, configHash: string, issue: number): string | undefined {
    const credentialGeneration = credentialGenerations.get(node);
    if (!key || credentialGeneration === undefined) return undefined;
    return deriveCoordinatorToken(key, { service, node, credentialGeneration, configHash, issue });
  }

  return {
    async verifier(service, node, _slotGeneration, configHash) {
      checkNode(node);
      if (!key || !credentialGenerations.has(node)) return undefined;
      const issue = await issueOf(node);
      const verifier = coordinatorVerifier(tokenFor(service, node, configHash, issue)!);
      await state.transaction(async (tx) => {
        const file = parseFile(await tx.get(pathOf(node)), node);
        if ((file?.issue ?? 0) !== issue) throw new StateBranchError("conflict", "this node's credential counter changed during this run");
        if (file?.service === service && file.verifier === verifier) return;
        await tx.put(pathOf(node), { v: 1, node, issue, service, verifier });
      });
      return verifier;
    },

    async enrollment(node, credentialGeneration, configHash, service) {
      try {
        checkNode(node);
        if (!key || !otlpToken || !coordinatorOrigin || !otlpOrigin) return undefined;
        if (credentialGenerations.get(node) !== credentialGeneration) return undefined;
        const coordinatorToken = tokenFor(service, node, configHash, await issueOf(node));
        if (coordinatorToken === undefined) return undefined;
        return { coordinatorOrigin, otlpOrigin, coordinatorToken, otlpToken, credentialGeneration };
      } catch {
        return undefined;
      }
    },

    async revokeFirst(node) {
      if (!validName(node)) throw new StateBranchError("malformed", "unsafe node name");
      // Never below a counter this run already derived from.
      const cached = await issues.get(node)?.catch(() => undefined);
      issues.delete(node);
      try {
        const next = await state.transaction(async (tx) => {
          const file = parseFile(await tx.get(pathOf(node)), node);
          const issue = Math.max(file?.issue ?? 0, cached ?? 0) + 1;
          await tx.put(pathOf(node), { v: 1, node, issue, ...(file?.service !== undefined ? { service: file.service } : {}) });
          return issue;
        });
        issues.set(node, Promise.resolve(next));
        refused.delete(node);
      } catch (e) {
        refused.add(node);
        throw e;
      }
    },
  };
}
