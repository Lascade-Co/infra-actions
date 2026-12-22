// The app shell: the top bar (sections, data source and commit)
// and the view for the current hash route.
import { useEffect, useRef, useState } from "preact/hooks";
import { builtConfig, data } from "./data";
import { EditorPage } from "./editor/EditorPage";
import { FileList } from "./editor/FileList";
import { MapView } from "./map/MapView";
import { utc } from "./names";
import { parseRoute, toHash, type Route } from "./route";

const NAV: Array<{ label: string; route: Route; active(r: Route): boolean }> = [
  { label: "Map", route: { view: "map" }, active: (r) => r.view === "map" },
  { label: "Droplets", route: { view: "list", section: "droplets" }, active: (r) => r.view !== "map" && r.section === "droplets" },
  { label: "Profiles", route: { view: "list", section: "profiles" }, active: (r) => r.view !== "map" && r.section === "profiles" },
  { label: "Monitoring", route: { view: "list", section: "monitoring" }, active: (r) => r.view !== "map" && r.section === "monitoring" },
  { label: "Account", route: { view: "edit", section: "account", isNew: false }, active: (r) => r.view === "edit" && r.section === "account" },
];

/** Which page a route shows: a new map selection is the same page, any other change is not. */
const pageOf = (r: Route): string => (r.view === "map" ? "map" : `${toHash(r)}\u0000${r.view === "edit" ? (r.adopt ?? "") : ""}`);

export function App() {
  const [route, setRoute] = useState<Route>(() => parseRoute(location.hash));
  // The route as last set, so a hashchange this page caused itself is not parsed again (that would
  // drop the in-memory Adopt name, which the hash doesn't carry).
  const current = useRef(route);
  const mainRef = useRef<HTMLElement>(null);

  useEffect(() => {
    const onHash = () => {
      if (location.hash === toHash(current.current)) return;
      current.current = parseRoute(location.hash);
      setRoute(current.current);
    };
    window.addEventListener("hashchange", onHash);
    return () => window.removeEventListener("hashchange", onHash);
  }, []);

  /** replace: change the address without a history entry (map selection). */
  const navigate = (r: Route, replace = false) => {
    current.current = r;
    setRoute(r);
    const hash = toHash(r);
    if (location.hash === hash) return;
    if (replace) {
      try {
        history.replaceState(history.state, "", hash);
      } catch {
        // the address just doesn't follow the selection
      }
    } else location.hash = hash;
  };

  const page = pageOf(route);
  useEffect(() => {
    mainRef.current?.scrollTo(0, 0);
  }, [page]);

  return (
    <div class="app">
      <header class="top">
        <nav class="top-nav" aria-label="Sections">
          {NAV.map((n) => (
            <a key={n.label} href={toHash(n.route)} aria-current={n.active(route) ? "page" : undefined}>
              {n.label}
            </a>
          ))}
        </nav>
        <div class="top-meta">
          {data.source === "examples" ? (
            <span class="badge" title="Built from examples/infra, not the infra repo">
              examples
            </span>
          ) : null}
          {data.commit ? (
            <span class="top-commit" title={`The infra files on main at ${data.commit.sha}`}>
              main <span class="mono">{data.commit.sha.slice(0, 7)}</span>, <time dateTime={data.commit.date}>{utc(data.commit.date)}</time>
            </span>
          ) : null}
        </div>
      </header>
      <main class={route.view === "map" ? "main map-main" : "main"} ref={mainRef}>
        {route.view === "map" ? (
          <MapView
            focus={route.focus}
            onSelect={(name) => navigate(name ? { view: "map", focus: name } : { view: "map" }, true)}
            onEdit={(name) => navigate({ view: "edit", section: "droplets", name, isNew: false })}
            onAdopt={(name) => navigate({ view: "edit", section: "droplets", isNew: true, adopt: name })}
          />
        ) : route.view === "list" ? (
          <FileList key={route.section} section={route.section} files={data.files} releases={route.section === "monitoring" ? builtConfig()?.agentReleases : undefined} />
        ) : (
          <EditorPage key={page} section={route.section} name={route.name} isNew={route.isNew} adopt={route.adopt} />
        )}
      </main>
    </div>
  );
}
