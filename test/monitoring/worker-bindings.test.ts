import { describe, expect, it } from "vitest";
import { decodeWorkerBinding, encodeWorkerBinding, encodeWorkerBindings } from "../../src/monitoring/worker-bindings.js";

const config = "MONITORING_CONFIG", verifier = "MONITORING_VERIFIERS";
const bytes = (s: string) => new TextEncoder().encode(s).length;

describe("Worker binding wire format", () => {
  it("keeps a 4800-byte value in its original single field", () => {
    const text = "é".repeat(2400);
    expect(encodeWorkerBinding(config, text)).toEqual({ [config]: text });
    expect(decodeWorkerBinding({ [config]: text, [verifier]: "[]" }, config)).toBe(text);
  });

  it("splits deterministically at UTF-8 scalar boundaries with disjoint names", () => {
    const text = "x".repeat(4799) + "🌍" + "é".repeat(2400);
    const env = encodeWorkerBindings(text, text, 5);
    expect(env.MONITORING_CONFIG_CHUNKS).toBe("v1:3:9603");
    expect(env.MONITORING_CONFIG_01).toBe("x".repeat(4799));
    expect(env.MONITORING_CONFIG_02?.startsWith("🌍")).toBe(true);
    expect(Object.values(env).every((v) => bytes(v) <= 4800)).toBe(true);
    expect(decodeWorkerBinding(env, config)).toBe(text);
    expect(decodeWorkerBinding(env, verifier)).toBe(text);
    expect(encodeWorkerBindings(text, text, 5)).toEqual(env);
  });

  it.each([
    { MONITORING_CONFIG_CHUNKS: "v1:2:4801", MONITORING_CONFIG_01: "x".repeat(4800) },
    { MONITORING_CONFIG_CHUNKS: "v1:02:4801", MONITORING_CONFIG_01: "x".repeat(4800), MONITORING_CONFIG_02: "x" },
    { MONITORING_CONFIG_CHUNKS: "v1:2:4802", MONITORING_CONFIG_01: "x".repeat(4800), MONITORING_CONFIG_02: "x" },
    { MONITORING_CONFIG_CHUNKS: "v1:2:4801", MONITORING_CONFIG_01: "x".repeat(4799), MONITORING_CONFIG_02: "xx" },
    { MONITORING_CONFIG: "{}", MONITORING_CONFIG_01: "unexpected" },
    { MONITORING_CONFIG: "{}", MONITORING_CONFIG_CHUNKS: "v1:2:4801" },
    { MONITORING_CONFIG: "x".repeat(4801) },
    { MONITORING_CONFIG: "\ud800" },
    { MONITORING_CONFIG: 12 },
    Object.create({ MONITORING_CONFIG: "{}" }) as Record<string, unknown>,
  ])("rejects malformed, ambiguous or incomplete values without disclosing contents", (env) => {
    expect(() => decodeWorkerBinding(env, config)).toThrow(/^Invalid Worker bindings$/);
  });

  it("counts both payloads and fixed bindings against the free budget", () => {
    for (const [fixed, count] of [[5, 57], [11, 51]] as const) {
      const text = "x".repeat(4800 * count);
      expect(Object.keys(encodeWorkerBindings(text, "[]", fixed)).length + fixed).toBe(64);
      expect(() => encodeWorkerBindings(text + "x", "[]", fixed)).toThrow(/^Invalid Worker bindings$/);
    }
    expect(() => encodeWorkerBinding(verifier, "x".repeat(128 * 1024 + 1))).toThrow(/^Invalid Worker bindings$/);
  });
});
