// The first page: how the whole fleet is doing now, and which service to look at.
import { useEffect, useMemo, useRef, useState } from "preact/hooks";
import { builtConfig, data } from "../data";
import { mainHostname } from "../../../src/workers/names.js";
import { amount, percent, when } from "../live/format";
import { serviceHealth, urgency, workerHealth, type Health } from "../live/health";
import { Card, Chart, Choice, Figure, OutLink, Pill, RangePicker, Spark, Waiting } from "../live/ui";
import type { HostNow, Incident, Overview, Range, ServiceStats, WorkerSummary } from "../live/types";
import { dataOf, panel, pick, useLive, usePanel, type Live } from "../live/use";
import { buildMap, type MapNode } from "../model/graph";
import { servicesOf } from "../model/services";
import { shortName } from "../names";
import { toHash } from "../route";
import { sizeText } from "./size";

type Tab = "services" | "workers" | "rest";

export function OverviewPage({ range, onRange }: { range: Range; onRange(r: Range): void }) {
  const config = builtConfig();
  const [tab, setTab] = useState<Tab>("services");
  const live = useLive<Overview>(`/api/overview?range=${range}`);
  const traffic = panel(pick(live, (o) => o.traffic));
  const incidents = panel(pick(live, (o) => o.incidents));
  const logs = panel(pick(live, (o) => o.logs));
  const workers = usePanel<WorkerSummary[]>("/api/workers");

  const model = useMemo(() => (config ? buildMap(config, data.snapshot) : null), [config]);
  const services = useMemo(() => (config ? servicesOf(config) : []), [config]);
  const short = (n: string) => (config ? shortName(n, config.account) : n);

  const stats = dataOf(traffic)?.services ?? [];
  const open = dataOf(incidents)?.open ?? [];
  const counts = dataOf(logs) ?? {};
  const watched = new Set(services.flatMap((s) => (s.kind === "droplet" ? [s.name, ...s.linked] : [])));
  const rest = model?.nodes.filter((n) => !watched.has(n.name)) ?? [];
  const rows = services.filter((s) => s.kind === "droplet").map((s) => {
    const own = stats.find((x) => x.name === s.name);
    return { ...s, stats: own, health: serviceHealth(own, open.filter((i) => i.service === s.name), counts[s.name]) };
  });
  rows.sort((a, b) => urgency[a.health.tone] - urgency[b.health.tone] || (b.stats?.perMinute ?? -1) - (a.stats?.perMinute ?? -1) || (a.name < b.name ? -1 : 1));

  const perMinute = stats.reduce((s, x) => s + x.perMinute, 0);
  const failed = stats.reduce((s, x) => s + x.errors15, 0);
  const logged = Object.values(counts).reduce((a, b) => a + b, 0);
  const most = (value: (s: ServiceStats) => number) => [...stats].sort((a, b) => value(b) - value(a))[0];
  const busiest = most((s) => s.perMinute), failing = most((s) => s.errors15);
  const noisiest = Object.entries(counts).sort((a, b) => b[1] - a[1])[0];
  const figure = (l: Live<unknown>, text: string) => (l.state === "ready" ? text : l.state === "loading" ? "…" : "–");

  return (
    <div class="page wide">
      <div class="page-head">
        <div>
          <h1>Overview</h1>
          <p class="quiet">Traffic is 2 to 4 minutes behind.</p>
        </div>
        <RangePicker value={range} onPick={onRange} />
      </div>
      {live.state === "off" || live.state === "failed" ? <p class="notice">{live.message}</p> : traffic.state === "off" ? <p class="notice">{traffic.message} Until then, this page shows what the files say.</p> : null}
      {open.map((i) => (
        <IncidentBar key={i.id} incident={i} />
      ))}
      <div class="figures">
        <Figure label="Requests per minute" value={figure(traffic, amount(perMinute))} note={busiest && perMinute > 0 ? `${short(busiest.name)} is ${percent(busiest.perMinute / perMinute)} of it` : ""} />
        <Figure label="Failed requests, 15 min" value={figure(traffic, amount(failed))} note={failing && failing.errors15 > 0 ? `${amount(failing.errors15)} of them from ${short(failing.name)}` : ""} />
        <Figure label="Open incidents" value={figure(incidents, String(open.length))} note={dataOf(incidents) ? `${dataOf(incidents)!.recent.length} opened in the last 7 days` : ""} bad={open.length > 0} />
        <Figure label="Logged errors, 24 h" value={figure(logs, amount(logged))} note={noisiest && noisiest[1] > 0 ? `${amount(noisiest[1])} of them from ${short(noisiest[0])}` : ""} />
      </div>
      <div class="cards two">
        <Chart title="Requests per minute" live={traffic} lines={[{ name: "Requests", series: dataOf(traffic)?.requests }]} />
        <Chart title="Failed requests (5xx) per minute" live={traffic} lines={[{ name: "5xx", series: dataOf(traffic)?.errors, color: 2 }]} />
      </div>
      <Card
        title="Services"
        side={
          <Choice
            label="Show"
            value={tab}
            onPick={(t) => setTab(t)}
            options={[
              ["services", <>Monitored <small>{rows.length}</small></>],
              ["workers", <>Workers <small>{config?.workers.length ?? 0}</small></>],
              ["rest", <>Not monitored <small>{rest.length}</small></>],
            ]}
          />
        }
      >
        {!config ? <p class="quiet">The infra files don't load, so there is no list. Open a file to see what is wrong.</p> : tab === "services" && !rows.length ? (
          <p class="quiet">No droplet has monitoring turned on yet.</p>
        ) : tab === "services" ? (
          <>
            <p class="quiet">Problems first, then the busiest.</p>
            <div class="scroll">
              <table class="table">
                <thead>
                  <tr>
                    <th scope="col">Service</th>
                    <th scope="col">Status</th>
                    <th scope="col" class="wide-only">Last {range}</th>
                    <th scope="col" class="num">Requests / min</th>
                    <th scope="col" class="num">5xx, 15 min</th>
                    <th scope="col" class="num wide-only">4xx / min</th>
                  </tr>
                </thead>
                <tbody>
                  {rows.map((r) => (
                    <tr key={r.name}>
                      <th scope="row">
                        <a href={toHash({ view: "droplet", name: r.name })}>{r.name}</a>
                        {r.linked.length ? <small>with {r.linked.map(short).join(", ")}</small> : null}
                      </th>
                      <td><Pill health={r.health} /></td>
                      <td class="wide-only">{r.stats ? <Spark values={r.stats.trend} /> : null}</td>
                      <td class="num">{r.stats ? amount(r.stats.perMinute) : "–"}</td>
                      <td class={`num${r.stats && r.stats.errors15 >= 10 ? " bad" : ""}`}>{r.stats ? amount(r.stats.errors15) : "–"}</td>
                      <td class="num wide-only">{r.stats ? amount(r.stats.rejectedPerMinute) : "–"}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </>
        ) : tab === "workers" ? (
          <>
            {workers.state === "ready" ? null : <Waiting live={workers} />}
            <div class="scroll">
              <table class="table">
                <thead>
                  <tr>
                    <th scope="col">Worker</th>
                    <th scope="col">Status</th>
                    <th scope="col" class="wide-only">Last 24h</th>
                    <th scope="col" class="num">Requests / min</th>
                    <th scope="col" class="num">Errors, 24 h</th>
                  </tr>
                </thead>
                <tbody>
                  {config?.workers.map(({ file }) => {
                    const s = dataOf(workers)?.find((w) => w.name === file.name);
                    return (
                      <tr key={file.name}>
                        <th scope="row">
                          <a href={toHash({ view: "worker", name: file.name })}>{file.name}</a>
                          {mainHostname(file) ? <small>{mainHostname(file)}</small> : null}
                        </th>
                        <td><Pill health={workerHealth(s, open.filter((i) => i.service === file.name))} /></td>
                        <td class="wide-only">{s ? <Spark values={s.trend} /> : null}</td>
                        <td class="num">{s ? amount(s.perMinute) : "–"}</td>
                        <td class="num">{s ? amount(s.errors24) : "–"}</td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </>
        ) : (
          <>
            <p class="quiet">No traffic, logs or traces are collected for these. CPU and memory are the last half hour's average.</p>
            <div class="scroll">
              <table class="table">
                <thead>
                  <tr>
                    <th scope="col">Droplet</th>
                    <th scope="col" class="wide-only">Where</th>
                    <th scope="col" class="num">CPU</th>
                    <th scope="col" class="num">Memory</th>
                    <th scope="col" class="num">File</th>
                  </tr>
                </thead>
                <tbody>{rest.map((n) => <Unwatched key={n.name} node={n} />)}</tbody>
              </table>
            </div>
          </>
        )}
      </Card>
    </div>
  );
}

export function IncidentBar({ incident }: { incident: Incident }) {
  const rest = incident.service ? incident.title.slice(incident.service.length + 2) : incident.title;
  const health: Health = { tone: "bad", text: incident.severity ? `Open, ${incident.severity.toLowerCase()}` : "Open incident" };
  return (
    <div class="incident">
      <Pill health={health} />
      <span>
        {incident.service ? <b>{incident.service}: </b> : null}
        {rest} <small>since {when(incident.openedAt)}</small>
      </span>
      <OutLink button href={incident.url}>Open incident</OutLink>
    </div>
  );
}

/** Asks for its numbers once it is scrolled into view: each droplet costs DigitalOcean three requests. */
function Unwatched({ node }: { node: MapNode }) {
  const row = useRef<HTMLTableRowElement>(null);
  const [seen, setSeen] = useState(false);
  useEffect(() => {
    const watch = new IntersectionObserver((e) => {
      if (e.some((x) => x.isIntersecting)) {
        setSeen(true);
        watch.disconnect();
      }
    });
    watch.observe(row.current!);
    return () => watch.disconnect();
  }, []);
  const now = usePanel<HostNow>(seen ? `/api/host/now?name=${encodeURIComponent(node.name)}` : null);
  const value = (v: number | null | undefined) => (now.state === "loading" ? "…" : v == null ? "–" : `${Math.round(v)}%`);
  return (
    <tr ref={row}>
      <th scope="row"><a href={toHash({ view: "droplet", name: node.name })}>{node.name}</a></th>
      <td class="wide-only">{[node.file?.env, node.region, sizeText(node.snap?.size)].filter(Boolean).join(", ")}</td>
      <td class="num">{value(dataOf(now)?.cpu)}</td>
      <td class="num">{value(dataOf(now)?.memory)}</td>
      <td class="num">{node.file ? <a href={toHash({ view: "edit", section: "droplets", name: node.name, isNew: false })}>Edit</a> : "None"}</td>
    </tr>
  );
}
