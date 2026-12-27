// The app shell: the top bar (sections, search, data source and commit) and the view for the current hash route.
import { useEffect, useRef, useState } from "preact/hooks";
import { builtConfig, data } from "./data";
import { EditorPage } from "./editor/EditorPage";
import { FileList } from "./editor/FileList";
import { Find } from "./Find";
import { MapPage } from "./map/MapPage";
import type { Range } from "./live/types";
import { utc } from "./names";
import { DropletPage } from "./pages/DropletPage";
import { OverviewPage } from "./pages/OverviewPage";
import { WorkerPage } from "./pages/WorkerPage";
import { PlanPage, PlansPage } from "./plan/PlanPage";
import { parseRoute, toHash, type Route } from "./route";

const isFile = (r: Route): r is Extract<Route, { section: unknown }> => r.view === "list" || r.view === "edit";
const NAV: Array<{ label: string; route: Route; active(r: Route): boolean }> = [
  { label: "Overview", route: { view: "overview" }, active: (r) => r.view === "overview" || r.view === "droplet" || r.view === "worker" },
  { label: "Map", route: { view: "map" }, active: (r) => r.view === "map" },
  { label: "Plans", route: { view: "plans" }, active: (r) => r.view === "plans" || r.view === "plan" },
  { label: "Files", route: { view: "list", section: "droplets" }, active: isFile },
];
const FILES: Array<{ label: string; route: Extract<Route, { section: unknown }> }> = [
  { label: "Droplets", route: { view: "list", section: "droplets" } },
  { label: "Profiles", route: { view: "list", section: "profiles" } },
  { label: "Monitoring", route: { view: "list", section: "monitoring" } },
  { label: "Account", route: { view: "edit", section: "account", isNew: false } },
];

/** Which page a route shows: a new map selection is the same page, any other change is not. */
const pageOf = (r: Route): string => (r.view === "map" ? "map" : `${toHash(r)}\u0000${r.view === "edit" ? (r.adopt ?? "") : ""}`);

export function App() {
  const [route, setRoute] = useState<Route>(() => parseRoute(location.hash));
  // One time range for every page, so moving from the overview to a droplet compares like with like.
  const [range, setRange] = useState<Range>("24h");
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
        <Find />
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
      <main class="main" ref={mainRef}>
        {isFile(route) ? (
          <nav class="sub-nav" aria-label="Files">
            {FILES.map((f) => (
              <a key={f.label} href={toHash(f.route)} aria-current={f.route.section === route.section ? "page" : undefined}>
                {f.label}
              </a>
            ))}
          </nav>
        ) : null}
        {route.view === "overview" ? (
          <OverviewPage range={range} onRange={setRange} />
        ) : route.view === "droplet" ? (
          <DropletPage key={page} name={route.name} range={range} onRange={setRange} onAdopt={(name) => navigate({ view: "edit", section: "droplets", isNew: true, adopt: name })} />
        ) : route.view === "worker" ? (
          <WorkerPage key={page} name={route.name} range={range} onRange={setRange} />
        ) : route.view === "map" ? (
          <MapPage focus={route.focus} range={range} onRange={setRange} onSelect={(id) => navigate(id ? { view: "map", focus: id } : { view: "map" }, true)} />
        ) : route.view === "plans" ? (
          <PlansPage />
        ) : route.view === "plan" ? (
          <PlanPage key={page} number={route.number} />
        ) : route.view === "list" ? (
          <FileList key={route.section} section={route.section} files={data.files} releases={route.section === "monitoring" ? builtConfig()?.agentReleases : undefined} />
        ) : (
          <EditorPage key={page} section={route.section} name={route.name} isNew={route.isNew} adopt={route.adopt} />
        )}
      </main>
    </div>
  );
}
