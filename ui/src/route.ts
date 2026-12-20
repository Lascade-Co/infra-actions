// Hash routes, so views can be linked: #map, #map/{droplet}, #droplets, #droplets/{name},
// #droplets/new, #profiles, #monitoring (same list/edit/new forms), #account. Anything else is the map.
// No query strings: Adopt is #droplets/new plus in-memory state (`adopt`), never in the hash.

export type Section = "droplets" | "profiles" | "monitoring";

export type Route =
  | { view: "map"; focus?: string }
  | { view: "list"; section: Section }
  | { view: "edit"; section: Section | "account"; name?: string; isNew: boolean; adopt?: string };

const MAP: Route = { view: "map" };

const decode = (s: string): string | undefined => {
  try {
    return decodeURIComponent(s);
  } catch {
    return undefined;
  }
};

/** Never throws: an unknown or malformed hash is the map. */
export function parseRoute(hash: string): Route {
  const raw = hash.replace(/^#/, "").replace(/\/$/, "");
  if (raw.includes("?")) return MAP;
  const [head, ...rest] = raw.split("/");
  if (rest.length > 1) return MAP;
  const arg = rest.length === 1 ? decode(rest[0]!) : undefined;
  if (rest.length === 1 && !arg) return MAP;

  if (head === "map") return arg ? { view: "map", focus: arg } : MAP;
  if (head === "account") return arg ? MAP : { view: "edit", section: "account", isNew: false };
  if (head === "droplets" || head === "profiles" || head === "monitoring") {
    if (!arg) return { view: "list", section: head };
    if (/[/\\]/.test(arg)) return MAP;
    return rest[0] === "new" ? { view: "edit", section: head, isNew: true } : { view: "edit", section: head, name: arg, isNew: false };
  }
  return MAP;
}

export function toHash(r: Route): string {
  switch (r.view) {
    case "map":
      return r.focus ? `#map/${encodeURIComponent(r.focus)}` : "#map";
    case "list":
      return `#${r.section}`;
    case "edit":
      if (r.section === "account") return "#account";
      if (r.isNew) return `#${r.section}/new`;
      // The literal /new starts a file; an encoded name can still open an existing new.yaml.
      return `#${r.section}/${r.name === "new" ? "%6Eew" : encodeURIComponent(r.name ?? "")}`;
  }
}

/** The editor route for an infra file path; undefined for files the form doesn't edit. */
export function fileRoute(path: string): Route | undefined {
  if (path === "account.yaml") return { view: "edit", section: "account", isNew: false };
  const m = /^(droplets|profiles|monitoring)\/([^/\\]+)\.yaml$/.exec(path);
  return m ? { view: "edit", section: m[1] as Section, name: m[2]!, isNew: false } : undefined;
}
