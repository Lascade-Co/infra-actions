import { describe, expect, it } from "vitest";
import { baseDomain, fileHosts, siblingName, stagingHost, stagingWorkerName } from "../../src/workers/names.js";
import { worker } from "./fake.js";

const ZONES = ["example.com", "example.net"];

describe("names", () => {
  it.each([
    ["www.example.com", "example.com"],
    ["example.com", "www.example.com"],
    ["app.example.com", undefined],
    ["www.app.example.com", undefined],
  ])("the other name of %s is %s", (h, want) => expect(siblingName(h, "example.com")).toBe(want));

  it("a site's staging address leaves www out", () => {
    expect(baseDomain("www.example.com")).toBe("example.com");
    expect(baseDomain("wwwx.example.com")).toBe("wwwx.example.com");
    expect(stagingHost("www.example.com")).toBe("staging.example.com");
    expect(stagingHost("example.com")).toBe("staging.example.com");
    expect(stagingHost("app.example.com")).toBe("staging.app.example.com");
    expect(stagingWorkerName("site-web")).toBe("site-web-staging");
  });
});

describe("fileHosts", () => {
  it("a hostname implies the other of www and bare; proxies imply nothing", () => {
    expect(fileHosts(worker({ hostname: "www.example.com", proxies: ["example.net", "config.example.net"] }), ZONES)).toEqual([
      { hostname: "www.example.com", role: "main", path: "hostname" },
      { hostname: "example.com", role: "sibling", path: "hostname", implied: true },
      { hostname: "example.net", role: "proxy", path: "proxies[0]" },
      { hostname: "config.example.net", role: "proxy", path: "proxies[1]" },
    ]);
    expect(fileHosts(worker({ hostname: "app.example.com" }), ZONES).map((h) => h.hostname)).toEqual(["app.example.com"]);
  });

  it("old hostnames imply nothing: only the listed names", () => {
    expect(fileHosts(worker({ hostnames: ["www.example.com"] }), ZONES)).toEqual([{ hostname: "www.example.com", role: "main", path: "hostnames[0]" }]);
    expect(fileHosts(worker({ hostnames: ["www.example.com", "qa.example.com", "example.com"] }), ZONES)).toEqual([
      { hostname: "www.example.com", role: "main", path: "hostnames[0]" },
      { hostname: "qa.example.com", role: "proxy", path: "hostnames[1]" },
      { hostname: "example.com", role: "sibling", path: "hostnames[2]" },
    ]);
    expect(fileHosts(worker(), ZONES)).toEqual([]);
  });
});
