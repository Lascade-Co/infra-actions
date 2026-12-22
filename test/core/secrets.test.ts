import { describe, expect, it } from "vitest";
import { Secrets } from "../../src/core/secrets.js";

const KEY_A = "ZmljdGlvbmFsLWhvc3Qta2V5LUE=";
const KEY_B = "ZmljdGlvbmFsLWhvc3Qta2V5LUI=";
const hosts = [`alpha.example.test ssh-ed25519 ${KEY_A}`, `b.c ssh-ed25519 ${KEY_B}`, ""].join("\n");
const s = new Secrets({ MONITORING_KNOWN_HOSTS: hosts });

describe("MONITORING_KNOWN_HOSTS redaction", () => {
  it("leaves bare node names in legacy plan and notification text unchanged", () => {
    const line = "droplet alpha.example.test: create; b.c rebooted; node.b.c ok";
    expect(s.redact(line)).toBe(line);
    expect(s.redact(JSON.stringify({ name: "alpha.example.test" }))).toBe(JSON.stringify({ name: "alpha.example.test" }));
  });

  it("still masks key material, whole pin lines and the whole value", () => {
    expect(s.redact(`bad key ${KEY_A}`)).toBe("bad key ***");
    expect(s.redact(`bad key ${KEY_B}!`)).toBe("bad key ***!");
    expect(s.redact(`pin [${hosts.split("\n")[0]}]`)).toBe("pin [***]");
    expect(s.redact(`all: ${hosts}`)).toBe("all: ***");
    expect(s.redact("algorithm ssh-ed25519 failed")).toBe("algorithm ssh-ed25519 failed");
  });
});
