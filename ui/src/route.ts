// Hash routes, so views can be linked: #overview, #map, #map/{droplet or Worker}, #droplet/{name}, #worker/{name},
// #plans, #plan/{pull request number}, and the files: #droplets, #droplets/{name}, #droplets/new, #profiles, #monitoring
// (same list/edit/new forms), #account.
// Anything else is the overview.
// No query strings: Adopt is #droplets/new plus in-memory state (`adopt`), never in the hash.

export type Section = "droplets" | "profiles" | "monitoring";

export type Route =
  | { view: "overview" }
  | { view: "map"; focus?: string }
  /** Live details; the droplet's file is `edit`. */
  | { view: "droplet"; name: string }
  | { view: "worker"; name: string }
  | { view: "plans" }
  /** What one pull request on the infra repo would do. The tool's plan comment links here. */
  | { view: "plan"; number: number }
  | { view: "list"; section: Section }
  | { view: "edit"; section: Section | "account"; name?: string; isNew: boolean; adopt?: string };

const HOME: Route = { view: "overview" };

const decode = (s: string): string | undefined => {
  try {
    return decodeURIComponent(s);
  } catch {
    return undefined;
  }
};

/** Never throws: an unknown or malformed hash is the overview. */
export function parseRoute(hash: string): Route {
  const raw = hash.replace(/^#/, "").replace(/\/$/, "");
  if (raw.includes("?")) return HOME;
  const [head, ...rest] = raw.split("/");
  if (rest.length > 1) return HOME;
  const arg = rest.length === 1 ? decode(rest[0]!) : undefined;
  if (rest.length === 1 && !arg) return HOME;

  if (head === "map") return arg ? { view: "map", focus: arg } : { view: "map" };
  if (head === "droplet" || head === "worker") return arg && !/[/\\]/.test(arg) ? { view: head, name: arg } : HOME;
  if (head === "plans") return arg ? HOME : { view: "plans" };
  if (head === "plan") return arg && /^[1-9][0-9]{0,8}$/.test(arg) ? { view: "plan", number: Number(arg) } : HOME;
  if (head === "account") return arg ? HOME : { view: "edit", section: "account", isNew: false };
  if (head === "droplets" || head === "profiles" || head === "monitoring") {
    if (!arg) return { view: "list", section: head };
    if (/[/\\]/.test(arg)) return HOME;
    return rest[0] === "new" ? { view: "edit", section: head, isNew: true } : { view: "edit", section: head, name: arg, isNew: false };
  }
  return HOME;
}

export function toHash(r: Route): string {
  switch (r.view) {
    case "overview":
      return "#overview";
    case "droplet":
    case "worker":
      return `#${r.view}/${encodeURIComponent(r.name)}`;
    case "plans":
      return "#plans";
    case "plan":
      return `#plan/${r.number}`;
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
