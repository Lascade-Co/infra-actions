import { inspect } from "node:util";
import { describe, expect, it } from "vitest";
import { MissingSecretError, Secrets, type SecretName } from "../../src/core/secrets.js";

const sshKey = [
  "-----BEGIN OPENSSH PRIVATE KEY-----",
  "c3ludGhldGljLW5vdC1hLXByaXZhdGUta2V5",
  "dGVzdC1maXh0dXJlLW9ubHk=",
  "-----END OPENSSH PRIVATE KEY-----",
  "",
].join("\n");
const knownHosts = [
  "alpha.example.test ssh-ed25519 ZmljdGlvbmFsLWhvc3Qta2V5LTE=",
  "beta.example.test ssh-ed25519 ZmljdGlvbmFsLWhvc3Qta2V5LTI=",
  "",
].join("\r\n");
const shortPin = "a.b ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";
const env = {
  MONITORING_SSH_KEY: sshKey,
  MONITORING_ACCESS_ID: "synthetic-access-client-id",
  MONITORING_ACCESS_SECRET: "synthetic-access-client-secret",
  MONITORING_KNOWN_HOSTS: knownHosts,
} satisfies Partial<Record<SecretName, string>>;
const names = Object.keys(env) as (keyof typeof env)[];

describe("monitoring apply secrets", () => {
  it.each(names)("carries the synthetic %s only by explicit lookup, without changing multiline values", (name) => {
    const s = new Secrets(env);
    expect(s.has(name)).toBe(true);
    expect(s.require(name)).toBe(env[name]);
  });

  it.each(names)("leaves missing or blank %s inert until required", (name) => {
    for (const s of [new Secrets({}), new Secrets({ [name]: " \r\n\t" })]) {
      expect(s.has(name)).toBe(false);
      expect(s.redact("unrelated diagnostics")).toBe("unrelated diagnostics");
      expect(() => s.require(name)).toThrow(MissingSecretError);
      expect(() => s.require(name)).toThrow(`environment variable ${name} is not set`);
    }
  });

  it("redacts whole multiline values and Access credentials, including normalized or JSON-escaped text", () => {
    const s = new Secrets(env);
    for (const value of Object.values(env)) {
      expect(s.redact(`failure: ${value}; retry`)).toBe("failure: ***; retry");
      const normalized = value.replace(/\r\n/g, "\n").trim();
      expect(s.redact(`failure: ${normalized}; retry`)).toBe("failure: ***; retry");
      expect(JSON.parse(s.redact(JSON.stringify({ error: normalized })))).toEqual({ error: "***" });
    }
  });

  it("redacts individual key lines, host pin lines, hostnames and key blobs from diagnostics", () => {
    const s = new Secrets(env);
    const fragments = [
      "c3ludGhldGljLW5vdC1hLXByaXZhdGUta2V5",
      "dGVzdC1maXh0dXJlLW9ubHk=",
      "alpha.example.test ssh-ed25519 ZmljdGlvbmFsLWhvc3Qta2V5LTE=",
      "beta.example.test",
      "ZmljdGlvbmFsLWhvc3Qta2V5LTI=",
    ];
    for (const fragment of fragments) expect(s.redact(`failure [${fragment}]`)).toBe("failure [***]");
    expect(s.redact("host key algorithm ssh-ed25519 failed")).toBe("host key algorithm ssh-ed25519 failed");
  });

  it("redacts a short pinned hostname without matching inside other names", () => {
    const s = new Secrets({ MONITORING_KNOWN_HOSTS: shortPin });
    expect(s.redact("host key for a.b has changed")).toBe("host key for *** has changed");
    expect(s.redact("host key changed for a.b.")).toBe("host key changed for ***.");
    expect(s.redact("other names: data.bin, a.b.example, node.a.b and aXb")).toBe("other names: data.bin, a.b.example, node.a.b and aXb");
  });

  it.each(["\n", "\t", "\\\n"])("redacts a short pinned hostname after JSON-escaped %j", (delimiter) => {
    const s = new Secrets({ MONITORING_KNOWN_HOSTS: shortPin });
    const diagnostic = JSON.stringify({ error: `SSH failed:${delimiter}a.b has changed` });
    expect(s.redact(diagnostic)).toBe(JSON.stringify({ error: `SSH failed:${delimiter}*** has changed` }));
  });

  it("does not mistake escaped backslashes for JSON separators or match part of a longer hostname", () => {
    const s = new Secrets({ MONITORING_KNOWN_HOSTS: shortPin });
    const diagnostic = JSON.stringify({ error: "literal \\na.b; other hosts:\na.b.example\tnode.a.b" });
    expect(s.redact(diagnostic)).toBe(diagnostic);
  });

  it.each(["MONITORING_ACCESS_ID", "MONITORING_ACCESS_SECRET"])("redacts malformed %s from JSON diagnostics", (name) => {
    const value = 'synthetic"credential';
    const s = new Secrets({ [name]: value });
    const diagnostic = JSON.stringify({ error: `unexpected value ${value}` });
    expect(JSON.parse(s.redact(diagnostic))).toEqual({ error: "unexpected value ***" });
  });

  it("serializes only presence flags and does not expose fragments through spreads or inspection", () => {
    const s = new Secrets(env);
    expect(JSON.parse(JSON.stringify(s))).toMatchObject({
      MONITORING_SSH_KEY: true, MONITORING_ACCESS_ID: true,
      MONITORING_ACCESS_SECRET: true, MONITORING_KNOWN_HOSTS: true,
    });
    expect({ ...s }).toEqual({});
    for (const encoded of [JSON.stringify({ s }), inspect(s, { showHidden: true })]) {
      expect(encoded).not.toMatch(/synthetic-access|c3ludGhldGlj|alpha\.example\.test|ZmljdGlvbmFs/);
    }
  });
});
