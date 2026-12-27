import { describe, expect, it } from "vitest";
import { fileRoute, parseRoute, toHash, type Route } from "../src/route";
import { fileOf } from "../src/editor/fields";
import { sectionNames } from "../src/editor/FileList";

// Every hash route in the plan's Global Constraints, with the route it stands for.
const ROUTES: Array<[string, Route]> = [
  ["#overview", { view: "overview" }],
  ["#droplet/shop.example.com", { view: "droplet", name: "shop.example.com" }],
  ["#worker/site", { view: "worker", name: "site" }],
  ["#map", { view: "map" }],
  ["#map/shop.example.com", { view: "map", focus: "shop.example.com" }],
  ["#plans", { view: "plans" }],
  ["#plan/42", { view: "plan", number: 42 }],
  ["#droplets", { view: "list", section: "droplets" }],
  ["#droplets/shop.example.com", { view: "edit", section: "droplets", name: "shop.example.com", isNew: false }],
  ["#droplets/new", { view: "edit", section: "droplets", isNew: true }],
  ["#profiles", { view: "list", section: "profiles" }],
  ["#profiles/ubuntu-4", { view: "edit", section: "profiles", name: "ubuntu-4", isNew: false }],
  ["#profiles/new", { view: "edit", section: "profiles", isNew: true }],
  ["#monitoring", { view: "list", section: "monitoring" }],
  ["#monitoring/django", { view: "edit", section: "monitoring", name: "django", isNew: false }],
  ["#monitoring/new", { view: "edit", section: "monitoring", isNew: true }],
  ["#account", { view: "edit", section: "account", isNew: false }],
];

describe("hash routes", () => {
  it.each(ROUTES)("%s parses and prints back", (hash, route) => {
    expect(parseRoute(hash)).toEqual(route);
    expect(toHash(route)).toBe(hash);
  });

  it("Adopt has no hash of its own: it is #droplets/new plus in-memory state", () => {
    expect(toHash({ view: "edit", section: "droplets", isNew: true, adopt: "old.example.com" })).toBe("#droplets/new");
    expect(parseRoute("#droplets/new")).not.toHaveProperty("adopt");
  });

  it.each(["", "#", "#nowhere", "#account/x", "#droplets/a/b", "#map/a/b", "#droplets/%E0%A4%A", "#droplets/new?adopt=a.example.com", "#settings", "#droplet", "#worker/a/b", "#plan", "#plan/0", "#plan/x", "#plan/1e3", "#plan/4/2", "#plans/4"])(
    "unknown or malformed %j goes to the overview",
    (hash) => {
      expect(parseRoute(hash)).toEqual({ view: "overview" });
    },
  );

  it("takes the hash with or without #, and a trailing slash", () => {
    expect(parseRoute("droplets")).toEqual({ view: "list", section: "droplets" });
    expect(parseRoute("#droplets/")).toEqual({ view: "list", section: "droplets" });
    expect(parseRoute("#map/")).toEqual({ view: "map" });
  });

  it("escapes and unescapes names", () => {
    const r: Route = { view: "map", focus: "a b#c" };
    expect(toHash(r)).toBe("#map/a%20b%23c");
    expect(parseRoute(toHash(r))).toEqual(r);
  });
});

describe("fileRoute", () => {
  it("opens a file's editor", () => {
    expect(fileRoute("droplets/db.example.com.yaml")).toEqual({ view: "edit", section: "droplets", name: "db.example.com", isNew: false });
    expect(fileRoute("profiles/ubuntu-6.yaml")).toEqual({ view: "edit", section: "profiles", name: "ubuntu-6", isNew: false });
    expect(fileRoute("account.yaml")).toEqual({ view: "edit", section: "account", isNew: false });
  });

  it("keeps monitoring names and files separate from creation profiles", () => {
    expect(fileOf("monitoring", "django")).toBe("monitoring/django.yaml");
    expect(fileOf("profile", "django")).toBe("profiles/django.yaml");
    expect(fileRoute("monitoring/django.yaml")).toEqual({ view: "edit", section: "monitoring", name: "django", isNew: false });
    const files = { "profiles/base.yaml": "", "monitoring/django.yaml": "", "agent-releases/1.0.0.yaml": "", "monitoring/extra/bad.yaml": "" };
    expect(sectionNames(files, "monitoring")).toEqual(["django"]);
    expect(sectionNames(files, "profiles")).toEqual(["base"]);
  });

  it("can open an existing profile named new without starting a new file", () => {
    const route = fileRoute("monitoring/new.yaml")!;
    expect(parseRoute(toHash(route))).toEqual({ view: "edit", section: "monitoring", name: "new", isNew: false });
  });

  it("never opens a release manifest or nested file for editing", () => {
    expect(fileRoute("agent-releases/1.0.0.yaml")).toBeUndefined();
    expect(parseRoute("#agent-releases/1.0.0")).toEqual({ view: "overview" });
    expect(parseRoute("#monitoring/extra%2Fbad")).toEqual({ view: "overview" });
  });

  it("has no editor for other files", () => {
    expect(fileRoute("profiles/user-data/ubuntu.cloud-init")).toBeUndefined();
    expect(fileRoute("README.md")).toBeUndefined();
  });
});
