import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { configHash, type ConfigHashInput } from "../../src/monitoring/canonical.js";
import {
  coordinatorVerifier, deriveCoordinatorToken, openCredentialStore, type CoordinatorTokenInput, type CredentialStoreOptions,
} from "../../src/monitoring/credentials.js";
import { renderCredentials } from "../../src/monitoring/remote.js";
import { StateBranchError, type StateBranch, type StateTx } from "../../src/monitoring/state-branch.js";
import v1 from "../fixtures/monitoring/v1.json" with { type: "json" };

// The Worker's own bearer parsing and hashing: the verifier must be exactly what it compares against.
const auth = (await import(fileURLToPath(new URL("../../monitoring-worker/src/auth.ts", import.meta.url)))) as {
  bearer(req: Request): Promise<string | null>;
};

const TOKEN = /^[A-Za-z0-9_.~-]{32,256}$/;
const key = new Uint8Array(32).map((_, i) => (i * 37 + 11) & 0xff);
const otlpToken = `otlp-${"o".repeat(40)}`;
const coordinatorOrigin = "https://monitor.example.com";
const otlpOrigin = "https://otlp.example.net";
const service = "shop.example.com", node = "shop.example.com", other = "worker-1.example.com";
const hashA = "a".repeat(64);
const base: CoordinatorTokenInput = { service, node, credentialGeneration: 0, configHash: hashA, issue: 0 };

/** The node's exact public config with traces off (this store issues no receiver token). */
const input: ConfigHashInput = (() => {
  const i = structuredClone(v1.hashCases[0]!.input) as unknown as ConfigHashInput;
  i.settings.diagnostics.traces = { enabled: false, slow_request_seconds: 5 };
  return i;
})();
const hash = configHash(input);
/** A Worker slot generation that differs from the credential generation (0), as in production. */
const SLOT = 7;

type Fault = "lost" | "landed";
/** In-memory StateBranch: transactions apply atomically; a fault makes the next one end in unknown. */
class MemoryState implements StateBranch {
  readonly writable = true;
  files = new Map<string, string>();
  /** Every file text ever written. */
  written: string[] = [];
  commits = 0;
  faults: Fault[] = [];
  async read(path: string) {
    return this.transaction((tx) => tx.get(path));
  }
  async list(prefix: string) {
    return [...this.files.keys()].filter((p) => p.startsWith(prefix) && p.endsWith(".json")).sort();
  }
  async transaction<T>(body: (tx: StateTx) => Promise<T>): Promise<T> {
    const staged = new Map<string, string>();
    const tx: StateTx = {
      get: async (path) => {
        const text = staged.get(path) ?? this.files.get(path);
        return text === undefined ? undefined : JSON.parse(text);
      },
      put: async (path, value) => void staged.set(path, JSON.stringify(value)),
      delete: async () => { throw new Error("this fake does not delete"); },
    };
    const result = await body(tx);
    if (staged.size === 0) return result;
    const fault = this.faults.shift();
    if (fault === "lost") throw new StateBranchError("unknown", "no answer");
    for (const [path, text] of staged) {
      this.files.set(path, text);
      this.written.push(text);
    }
    this.commits++;
    if (fault === "landed") throw new StateBranchError("unknown", "no answer");
    return result;
  }
  file(n = node) {
    const text = this.files.get(`credentials/${n}.json`);
    return text === undefined ? undefined : JSON.parse(text);
  }
}

const open = (state: StateBranch, o: Partial<CredentialStoreOptions> = {}) => openCredentialStore({
  state, key, otlpToken, coordinatorOrigin, otlpOrigin, credentialGenerations: new Map([[node, 0], [other, 2]]), ...o,
});

describe("deriveCoordinatorToken", () => {
  it("derives a stable 43-char token matching TOKEN", () => {
    const token = deriveCoordinatorToken(key, base);
    expect(token).toHaveLength(43);
    expect(token).toMatch(TOKEN);
    expect(token).not.toContain("=");
    expect(deriveCoordinatorToken(Uint8Array.from(key), { ...base })).toBe(token);
  });

  it.each<[string, Partial<CoordinatorTokenInput>]>([
    ["service", { service: "blog.example.com" }],
    ["node", { node: other }],
    ["credentialGeneration", { credentialGeneration: 1 }],
    ["configHash", { configHash: "b".repeat(64) }],
    ["issue", { issue: 1 }],
  ])("changes when %s changes", (_, change) => {
    expect(deriveCoordinatorToken(key, { ...base, ...change })).not.toBe(deriveCoordinatorToken(key, base));
  });

  it("changes with the key", () => {
    const flipped = Uint8Array.from(key);
    flipped[0] = key[0]! ^ 1;
    expect(deriveCoordinatorToken(flipped, base)).not.toBe(deriveCoordinatorToken(key, base));
  });

  it("length-prefixing prevents field concatenation collisions", () => {
    expect(deriveCoordinatorToken(key, { ...base, service: "ab", node: "c" }))
      .not.toBe(deriveCoordinatorToken(key, { ...base, service: "a", node: "bc" }));
    expect(deriveCoordinatorToken(key, { ...base, credentialGeneration: 1, issue: 23 }))
      .not.toBe(deriveCoordinatorToken(key, { ...base, credentialGeneration: 12, issue: 3 }));
  });

  it("refuses a missing or short key and invalid fields", () => {
    expect(() => deriveCoordinatorToken(new Uint8Array(0), base)).toThrow(TypeError);
    expect(() => deriveCoordinatorToken(key.subarray(0, 31), base)).toThrow(TypeError);
    for (const bad of [{ issue: -1 }, { issue: 1.5 }, { credentialGeneration: -1 }, { configHash: "A".repeat(64) }, { node: "" }, { service: "a..b" }]) {
      expect(() => deriveCoordinatorToken(key, { ...base, ...bad })).toThrow(TypeError);
    }
  });
});

describe("openCredentialStore", () => {
  it("verifier and enrollment agree for the same (node, generation, configHash) and match the Worker", async () => {
    const state = new MemoryState();
    const store = await open(state);
    const verifier = await store.verifier(service, node, SLOT, hash);
    const enrolled = await store.enrollment(node, input.credentialGeneration, hash, service);
    expect(enrolled).toBeDefined();
    expect(enrolled).toMatchObject({ coordinatorOrigin, otlpOrigin, otlpToken, credentialGeneration: 0 });
    expect(enrolled!.coordinatorToken).toBe(deriveCoordinatorToken(key, { ...base, configHash: hash }));
    expect(coordinatorVerifier(enrolled!.coordinatorToken)).toBe(verifier);
    // What the Worker computes from the Authorization header.
    const request = new Request("https://monitor.example.com/v1/observe", { headers: { authorization: `Bearer ${enrolled!.coordinatorToken}` } });
    expect(await auth.bearer(request)).toBe(verifier);
    // And the transport accepts it for this exact config.
    expect(renderCredentials(enrolled!, input)).toContain(`COORDINATOR_TOKEN=${enrolled!.coordinatorToken}\n`);
    // The Worker slot generation is not part of the token.
    expect(await store.verifier(service, node, SLOT + 1, hash)).toBe(verifier);
    expect(state.file()).toEqual({ v: 1, node, issue: 0, service, verifier });
  });

  it("records the verifier once and writes nothing when it is unchanged", async () => {
    const state = new MemoryState();
    const store = await open(state);
    await store.verifier(service, node, SLOT, hash);
    await store.verifier(service, node, SLOT, hash);
    expect(state.commits).toBe(1);
    await store.enrollment(node, 0, hash, service);
    expect(state.commits).toBe(1);
  });

  it("refuses a node without a credential generation, or a credential generation that disagrees", async () => {
    const store = await open(new MemoryState());
    expect(await store.verifier(service, "blog.example.com", SLOT, hash)).toBeUndefined();
    expect(await store.enrollment("blog.example.com", 0, hash, service)).toBeUndefined();
    expect(await store.enrollment(node, 1, hash, service)).toBeUndefined();
  });

  it("revokeFirst commits the bump before returning, and the next enrollment yields a different token", async () => {
    const state = new MemoryState();
    const store = await open(state);
    const verifier = await store.verifier(service, node, SLOT, hash);
    const before = (await store.enrollment(node, 0, hash, service))!.coordinatorToken;
    const order: string[] = [];
    await store.revokeFirst(node).then(() => order.push(`revokeFirst resolved with issue ${state.file().issue}`));
    order.push("worker revoke");
    expect(order).toEqual(["revokeFirst resolved with issue 1", "worker revoke"]);
    expect(state.file()).toEqual({ v: 1, node, issue: 1, service });
    const after = (await store.enrollment(node, 0, hash, service))!.coordinatorToken;
    expect(after).not.toBe(before);
    expect(after).toBe(deriveCoordinatorToken(key, { ...base, configHash: hash, issue: 1 }));
    const next = await store.verifier(service, node, SLOT, hash);
    expect(next).not.toBe(verifier);
    expect(next).toBe(coordinatorVerifier(after));
    expect(state.file()).toEqual({ v: 1, node, issue: 1, service, verifier: next });
  });

  it("revokeFirst on a node with no file still moves the counter past 0", async () => {
    const state = new MemoryState();
    const store = await open(state);
    const before = (await store.enrollment(other, 2, hash, service))!.coordinatorToken;
    await store.revokeFirst(other);
    expect(state.file(other)).toEqual({ v: 1, node: other, issue: 1 });
    expect((await store.enrollment(other, 2, hash, service))!.coordinatorToken).not.toBe(before);
  });

  it("revoked token is never re-issued after a crash between bump and Worker revoke", async () => {
    const state = new MemoryState();
    const first = await open(state);
    const revokedVerifier = await first.verifier(service, node, SLOT, hash);
    const revoked = (await first.enrollment(node, 0, hash, service))!.coordinatorToken;
    await first.revokeFirst(node);
    // The run dies here: the Worker revoke is never called. The next run opens a fresh store.
    const second = await open(state);
    const reissued = (await second.enrollment(node, 0, hash, service))!.coordinatorToken;
    expect(reissued).not.toBe(revoked);
    expect(await second.verifier(service, node, SLOT, hash)).not.toBe(revokedVerifier);
  });

  it.each<Fault>(["landed", "lost"])("revokeFirst propagates an unknown write (%s) and refuses the node for the run", async (fault) => {
    const state = new MemoryState();
    const store = await open(state);
    const before = (await store.enrollment(node, 0, hash, service))!.coordinatorToken;
    state.faults.push(fault);
    const err = await store.revokeFirst(node).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(StateBranchError);
    expect((err as StateBranchError).code).toBe("unknown");
    await expect(store.verifier(service, node, SLOT, hash)).rejects.toThrow(StateBranchError);
    expect(await store.enrollment(node, 0, hash, service)).toBeUndefined();
    // Other nodes are unaffected.
    expect(await store.enrollment(other, 2, hash, service)).toBeDefined();
    // The next run derives from whatever the state now says: a landed bump never re-issues the old token.
    const next = (await (await open(state)).enrollment(node, 0, hash, service))!.coordinatorToken;
    if (fault === "landed") expect(next).not.toBe(before);
    else expect(next).toBe(before);
    // A retry that commits clears the refusal and never goes below the earlier counter.
    await store.revokeFirst(node);
    expect(state.file().issue).toBe(fault === "landed" ? 2 : 1);
    expect(await store.enrollment(node, 0, hash, service)).toBeDefined();
  });

  it("verifier refuses when another writer moved the counter during the run", async () => {
    const state = new MemoryState();
    const store = await open(state);
    await store.enrollment(node, 0, hash, service);
    await (await open(state)).revokeFirst(node);
    await expect(store.verifier(service, node, SLOT, hash)).rejects.toMatchObject({ code: "conflict" });
  });

  it("no state file contains the token or the key", async () => {
    const state = new MemoryState();
    const store = await open(state);
    const tokens: string[] = [];
    for (const n of [node, other]) {
      await store.verifier(service, n, SLOT, hash);
      tokens.push((await store.enrollment(n, n === node ? 0 : 2, hash, service))!.coordinatorToken);
      await store.revokeFirst(n);
      await store.verifier(service, n, SLOT, hash);
      tokens.push((await store.enrollment(n, n === node ? 0 : 2, hash, service))!.coordinatorToken);
    }
    expect(state.written.length).toBeGreaterThan(0);
    const secrets = [...tokens, Buffer.from(key).toString("base64"), Buffer.from(key).toString("base64url"), Buffer.from(key).toString("hex"), otlpToken];
    for (const text of state.written) {
      for (const s of secrets) expect(text).not.toContain(s);
      // The state branch refuses keys that may name a secret.
      expect(Object.keys(JSON.parse(text)).filter((k) => /(?:Token|Secret|Key)$/.test(k))).toEqual([]);
    }
  });

  it("enrollment returns undefined when key or otlpToken is missing", async () => {
    const state = new MemoryState();
    for (const o of [{ key: new Uint8Array(0) }, { key: key.subarray(0, 16) }, { otlpToken: "" }, { otlpToken: "short" }, { coordinatorOrigin: "" }, { otlpOrigin: "" }]) {
      expect(await (await open(state, o)).enrollment(node, 0, hash, service)).toBeUndefined();
    }
    const keyless = await open(state, { key: new Uint8Array(0) });
    expect(await keyless.verifier(service, node, SLOT, hash)).toBeUndefined();
    expect(state.commits).toBe(0);
  });

  it.each<[string, unknown]>([
    ["a negative issue", { v: 1, node, issue: -1 }],
    ["a string issue", { v: 1, node, issue: "1" }],
    ["another node", { v: 1, node: other, issue: 1 }],
    ["an unknown version", { v: 2, node, issue: 1 }],
    ["an extra field", { v: 1, node, issue: 1, token: "x" }],
    ["a bad verifier", { v: 1, node, issue: 1, verifier: "x" }],
    ["an array", [1]],
  ])("a credential file with %s holds the node", async (_, file) => {
    const state = new MemoryState();
    state.files.set(`credentials/${node}.json`, JSON.stringify(file));
    const store = await open(state);
    await expect(store.verifier(service, node, SLOT, hash)).rejects.toMatchObject({ code: "malformed" });
    expect(await store.enrollment(node, 0, hash, service)).toBeUndefined();
    await expect(store.revokeFirst(node)).rejects.toMatchObject({ code: "malformed" });
    expect(state.commits).toBe(0);
  });

  it("refuses an unsafe node name", async () => {
    const store = await open(new MemoryState(), { credentialGenerations: new Map([["../x", 0]]) });
    await expect(store.verifier(service, "../x", SLOT, hash)).rejects.toMatchObject({ code: "malformed" });
    expect(await store.enrollment("../x", 0, hash, service)).toBeUndefined();
    await expect(store.revokeFirst("../x")).rejects.toMatchObject({ code: "malformed" });
  });
});
