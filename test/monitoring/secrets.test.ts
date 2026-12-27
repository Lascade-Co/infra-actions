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
const env = {
  MONITORING_SSH_KEY: sshKey,
  MONITORING_ACCESS_ID: "synthetic-access-client-id",
  MONITORING_ACCESS_SECRET: "synthetic-access-client-secret",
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

  it("redacts individual key lines", () => {
    const s = new Secrets(env);
    const fragments = [
      "c3ludGhldGljLW5vdC1hLXByaXZhdGUta2V5",
      "dGVzdC1maXh0dXJlLW9ubHk=",
    ];
    for (const fragment of fragments) expect(s.redact(`failure [${fragment}]`)).toBe("failure [***]");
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
      MONITORING_ACCESS_SECRET: true,
    });
    expect({ ...s }).toEqual({});
    for (const encoded of [JSON.stringify({ s }), inspect(s, { showHidden: true })]) {
      expect(encoded).not.toMatch(/synthetic-access|c3ludGhldGlj/);
    }
  });
});
