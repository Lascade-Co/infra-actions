import { expect, it } from "vitest";
import { canonicalJson, configHash, type ConfigHashInput } from "../../src/monitoring/canonical.js";
import v1 from "../fixtures/monitoring/v1.json" with { type: "json" };

it("matches both shared agent goldens, including generation zero, and hashes only public config fields", () => {
  for (const { input, configHash: digest } of v1.hashCases) {
    const config = input as ConfigHashInput;
    expect(configHash(config)).toBe(digest);
    const extended = { ...config, configHash: "old", nodeToken: "synthetic", ownerSetId: "ignored" };
    expect(configHash(extended)).toBe(digest);
    expect(configHash({ ...config, workloads: [...config.workloads].reverse() })).not.toBe(digest);
  }
});

it("sorts keys recursively, preserves lists and uses ECMAScript numbers and escaping", () => {
  expect(canonicalJson({ z: false, a: [{ b: 1e-7, a: 1e-6 }, 0, "a\nb"] })).toBe('{"a":[{"a":0.000001,"b":1e-7},0,"a\\nb"],"z":false}');
  expect(canonicalJson({ 2: null, 10: 3 })).toBe('{"10":3,"2":null}');
});

it("rejects values JSON would silently alter, invalid credential generations and non-contract settings", () => {
  for (const bad of [NaN, Infinity, -Infinity, undefined, new Map(), BigInt(0), new Array(1)]) {
    expect(() => canonicalJson({ nested: [bad] })).toThrow();
  }
  const config = v1.hashCases[0]!.input as ConfigHashInput;
  for (const credentialGeneration of [-1, 0.5, Number.MAX_SAFE_INTEGER + 1]) {
    expect(() => configHash({ ...config, credentialGeneration })).toThrow();
  }
  const settings = { ...config.settings, token: "synthetic" };
  expect(() => configHash({ ...config, settings })).toThrow();
});
