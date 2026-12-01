import { describe, expect, it } from "vitest";
import { utc } from "../src/names";

describe("utc", () => {
  it("shows an ISO time as YYYY-MM-DD HH:MM UTC", () => {
    expect(utc("2026-02-03T04:05:06Z")).toBe("2026-02-03 04:05 UTC");
    expect(utc("2026-02-03T04:05:06.789+02:00")).toBe("2026-02-03 02:05 UTC");
  });
  it("keeps text that isn't a date", () => {
    expect(utc("yesterday")).toBe("yesterday");
  });
});
