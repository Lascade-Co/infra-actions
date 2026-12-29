// Everything about one droplet on one page: its traffic, its app, its errors, the server under it, and what the
// files say about it.
import { useMemo, useState } from "preact/hooks";
import { builtConfig, data } from "../data";
import { amount, percent, took, when } from "../live/format";
import { NOT_MONITORED, serviceHealth } from "../live/health";
import { Card, Chart, Choice, FoldCard, OutLink, Pill, RangePicker, Waiting } from "../live/ui";
import type { AppStats, HostStats, IncidentSummary, Logs, Overview, Range, SlowTrace, Traffic } from "../live/types";
import { dataOf, panel, pick, useLive, usePanel, type Live } from "../live/use";
import { buildMap } from "../model/graph";
import { monitoringViews } from "../model/monitoring";
import { serviceOf, servicesOf } from "../model/services";
import { toHash } from "../route";
import { CallsOut, FileFacts } from "./DropletFacts";
import { IncidentBar } from "./OverviewPage";
import { sizeText } from "./size";

const dashboard = (): string | undefined => {
  const o = builtConfig()?.account.oneuptime;
  return o && `${o.url.replace(/\/+$/, "")}/dashboard/${o.project_id}`;
};
/** OneUptime's logs or traces of one service, the way its own incident links point at them. */
const oneuptime = (page: "logs" | "traces", service: string): string | undefined => {
  const base = dashboard();
  const query: Record<string, string> = page === "logs" ? { filters: JSON.stringify([["attributes.resource.service.name", [service]]]) } : { search: `@resource.service.name:${service}` };
  return base && `${base}/${page}?${new URLSearchParams(query)}`;
};

export function DropletPage({ name, range, onRange, onAdopt }: { name: string; range: Range; onRange(r: Range): void; onAdopt(name: string): void }) {
  const config = builtConfig();
  const model = useMemo(() => (config ? buildMap(config, data.snapshot) : null), [config]);
  const services = useMemo(() => (config ? servicesOf(config) : []), [config]);
  const view = useMemo(() => (config ? monitoringViews(config).find((v) => v.node === name) : undefined), [config, name]);
  const node = model?.nodes.find((n) => n.name === name);
  const service = serviceOf(services, name);
  const isRoot = service?.name === name;

  const q = `name=${encodeURIComponent(name)}&range=${range}`;
  const overview = useLive<Overview>(service ? "/api/overview?range=1h" : null);
  const host = usePanel<HostStats>(node?.snap ? `/api/host?${q}` : null);
  if (!config || !model) return <p class="map-error">The infra files don't load, so there is nothing to show.</p>;
  if (!node) return <div class="page"><p class="callout">There is no droplet named {name}. <a href="#overview">Overview</a></p></div>;

  const o = dataOf(overview);
  const incidents = panel(pick(overview, (x) => x.incidents));
  const ofService = service?.name;
  const open = dataOf(incidents)?.open.filter((i) => i.service === ofService) ?? [];
  const health = !service ? NOT_MONITORED
    : !isRoot ? { tone: "off" as const, text: `Monitored with ${service.name}` }
    : serviceHealth(o?.traffic.ok ? o.traffic.data.services.find((s) => s.name === name) : undefined, open, o?.logs.ok ? o.logs.data[name] : 0);
  const file = node.file;
  const facts = [file ? (file.env ?? "env not set") : "no file", node.region, sizeText(node.snap?.size), file?.swarm && `swarm ${file.swarm.cluster}, ${file.swarm.role}`, file?.frozen && "frozen"].filter(Boolean).join(", ");
  const edit = toHash({ view: "edit", section: "droplets", name, isNew: false });
  const h = dataOf(host);

  return (
    <div class="page wide">
      <div class="page-head">
        <div>
          <p class="crumbs"><a href="#overview">Overview</a> / Droplet</p>
          <h1>{name} <Pill health={health} /></h1>
          <p class="quiet">{facts}.{file?.description ? ` ${file.description}` : ""}</p>
        </div>
        <div class="page-tools">
          {file ? <a class="btn" href={edit}>Edit file</a> : <button type="button" class="btn" onClick={() => onAdopt(name)}>Create its file</button>}
          <a class="btn" href={toHash({ view: "map", focus: name })}>Show on map</a>
          {file ? <OutLink button href={file.repo}>Code on GitHub</OutLink> : null}
          {service && dashboard() ? <OutLink button href={oneuptime("logs", service.name)!}>OneUptime</OutLink> : null}
          {node.snap ? <OutLink button href={`https://cloud.digitalocean.com/droplets/${node.snap.id}/graphs`}>DigitalOcean</OutLink> : null}
        </div>
      </div>
      {open.map((i) => <IncidentBar key={i.id} incident={i} />)}
      {!service ? (
        <div class="notice act">
          <span>
            {file
              ? "No requests, logs or traces are collected for this droplet yet. Monitoring adds them."
              : "No infra file manages this droplet, so nothing says who may reach it and it can't be monitored."}
          </span>
          {file ? <a class="btn primary" href={edit}>Turn on monitoring</a> : <button type="button" class="btn primary" onClick={() => onAdopt(name)}>Create its file</button>}
        </div>
      ) : null}

      {service ? <AppSections name={name} service={service.name} isRoot={isRoot} range={range} onRange={onRange} /> : null}

      <div class="section-head">
        <h2>Server</h2>
        {service ? null : <RangePicker value={range} onPick={onRange} />}
      </div>
      {node.snap ? (
        <div class="cards four">
          <Chart title="CPU" live={host} unit="%" max={100} lines={[{ name: "CPU", series: h?.cpu }]} />
          <Chart title="Memory" live={host} unit="%" max={100} lines={[{ name: "Memory", series: h?.memory }]} />
          <Chart title="Disk used" live={host} unit="%" max={100} lines={[{ name: "Disk", series: h?.disk }]} />
          <Chart title="Public network" live={host} unit="Mbps" lines={[{ name: "In", series: h?.netIn, color: 1 }, { name: "Out", series: h?.netOut, color: 2 }]} />
        </div>
      ) : (
        <p class="quiet">This droplet is not in the last droplet list from DigitalOcean, so there are no server graphs.</p>
      )}

      {service ? <PastIncidents service={service.name} live={incidents} /> : null}

      <div class="section-head">
        <h2>From the infra files</h2>
      </div>
      <div class="cards facts">
        {file ? <FileFacts m={model} account={config.account} node={node} file={file} monitoring={view} /> : <CallsOut m={model} account={config.account} node={node} />}
        {node.snap ? (
          <Card title="DigitalOcean">
            <dl class="kv">
              <dt>public</dt><dd class="mono">{node.snap.public_ipv4 ?? "none"}</dd>
              <dt>private</dt><dd class="mono">{node.snap.private_ipv4 ?? "none"}</dd>
              {node.snap.size ? <><dt>size</dt><dd class="mono">{node.snap.size}</dd></> : null}
              {node.snap.tags.length ? <><dt>tags</dt><dd class="mono">{node.snap.tags.join(", ")}</dd></> : null}
            </dl>
          </Card>
        ) : null}
      </div>
    </div>
  );
}

function AppSections({ name, service, isRoot, range, onRange }: { name: string; service: string; isRoot: boolean; range: Range; onRange(r: Range): void }) {
  const q = `name=${encodeURIComponent(name)}&range=${range}`;
  const [view, setView] = useState<"groups" | "latest">("groups");
  const traffic = usePanel<Traffic>(isRoot ? `/api/traffic?${q}` : null);
  const app = usePanel<AppStats | null>(`/api/app?${q}`);
  const traces = usePanel<SlowTrace[]>(`/api/traces?${q}`);
  const logs = usePanel<Logs>(`/api/logs?name=${encodeURIComponent(name)}`);
  const t = dataOf(traffic), a = dataOf(app), slow = dataOf(traces), l = dataOf(logs);
  const [allTraces, allLogs] = [oneuptime("traces", service), oneuptime("logs", service)];
  return (
    <>
      <div class="section-head">
        <h2>{isRoot ? "Traffic" : "App"}</h2>
        <RangePicker value={range} onPick={onRange} />
      </div>
      <div class="cards three">
        {isRoot ? (
          <>
            <Chart title="Requests per minute" live={traffic} lines={[{ name: "Requests", series: t?.requests }]} />
            <Chart title="Rejected and failed per minute" live={traffic} lines={[{ name: "4xx", series: t?.rejected, color: 1 }, { name: "5xx", series: t?.errors, color: 2 }]} />
          </>
        ) : null}
        <Chart title="Average response time" live={app} unit="ms" lines={[{ name: "Average", series: a?.duration, color: 3 }]} />
      </div>
      {t && t.hosts.length > 1 ? (
        <Card title="By hostname">
          <ul class="hosts">
            {t.hosts.map((h) => <li key={h.host}><a href={`https://${h.host}`} target="_blank" rel="noopener noreferrer">{h.host}</a><span>{amount(h.perMinute)}/min</span></li>)}
          </ul>
        </Card>
      ) : null}
      <div class="cards two">
        <Card title="Where server time goes">
          {a?.routes.length ? (
            <div class="scroll">
              <table class="table">
                <thead>
                  <tr>
                    <th scope="col">Route</th>
                    <th scope="col" class="num">Requests</th>
                    <th scope="col" class="num">Average</th>
                    <th scope="col">Share of time</th>
                  </tr>
                </thead>
                <tbody>
                  {a.routes.map((r) => (
                    <tr key={r.route}>
                      <th scope="row" class="mono">{r.route}</th>
                      <td class="num">{amount(r.requests)}{r.errors ? <small class="bad">{amount(r.errors)} failed</small> : null}</td>
                      <td class="num">{took(r.avgMs)}</td>
                      <td><div class="share"><i style={{ width: `${r.share * 100}%` }} /><span>{percent(r.share)}</span></div></td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : <Waiting live={app} empty="This app doesn't report its routes. App tracing has to be on in the app itself." />}
        </Card>
        <Card title="Slowest traces" side={allTraces ? <OutLink href={allTraces}>All traces</OutLink> : null}>
          {slow?.length ? (
            <div class="scroll">
              <table class="table">
                <thead>
                  <tr>
                    <th scope="col">Request</th>
                    <th scope="col" class="num">Took</th>
                    <th scope="col" class="num">When</th>
                    <th scope="col"><span class="sr">Link</span></th>
                  </tr>
                </thead>
                <tbody>
                  {slow.map((s) => (
                    <tr key={s.id}>
                      <th scope="row" class="mono">{s.name}{s.status && s.status >= "400" ? <small class="bad">{s.status}</small> : null}</th>
                      <td class="num">{took(s.ms)}</td>
                      <td class="num">{when(s.at)}</td>
                      <td class="num"><OutLink href={s.url}>Trace</OutLink></td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : <Waiting live={traces} empty="No traces in this time." />}
        </Card>
      </div>
      <FoldCard
        title="Errors in logs"
        count={l ? `${amount(l.read)}${l.more ? "+" : ""}` : undefined}
        side={
          <div class="page-tools">
            <Choice label="Log view" value={view} onPick={(v) => setView(v)} options={[["groups", "Grouped"], ["latest", "Latest"]]} />
            {allLogs ? <OutLink href={allLogs}>All logs</OutLink> : null}
          </div>
        }
      >
        <p class="quiet">
          {l?.read ? `${l.more ? `The newest ${amount(l.read)}` : amount(l.read)} from the last 24 hours. ` : ""}Only errors are collected, with personal data masked.
        </p>
        {l?.read ? (
          <div class="scroll">
            <table class="table logs">
              <thead>
                <tr>
                  {view === "latest" ? <th scope="col">Time</th> : null}
                  <th scope="col">Message</th>
                  {view === "groups" ? <><th scope="col" class="num">Count</th><th scope="col" class="num">Last seen</th></> : null}
                </tr>
              </thead>
              <tbody>
                {view === "groups"
                  ? l.groups.map((g) => (
                      <tr key={g.last + g.text}>
                        <td class="mono"><Message text={g.text} />{g.workload ? <small>{g.workload}</small> : null}</td>
                        <td class="num">{amount(g.count)}</td>
                        <td class="num">{when(g.last)}</td>
                      </tr>
                    ))
                  : l.latest.map((x, i) => (
                      <tr key={i}>
                        <td class="nowrap">{when(x.at)}</td>
                        <td class="mono"><Message text={x.text} />{x.workload ? <small>{x.workload}</small> : null}</td>
                      </tr>
                    ))}
              </tbody>
            </table>
          </div>
        ) : <Waiting live={logs} empty="No errors in the last 24 hours." />}
      </FoldCard>
    </>
  );
}

/** A long message or a stack trace shows its first line until it is opened. */
function Message({ text }: { text: string }) {
  const first = text.split("\n", 1)[0]!.slice(0, 220);
  return first.length === text.length ? <>{text}</> : <details><summary>{first}…</summary><pre>{text}</pre></details>;
}

export function PastIncidents({ service, live }: { service: string; live: Live<IncidentSummary> }) {
  const past = dataOf(live)?.recent.filter((i) => i.service === service && !i.open) ?? [];
  return (
    <Card title="Incidents, last 7 days">
      {past.length ? (
        <ul class="incidents">
          {past.slice(0, 10).map((i) => (
            <li key={i.id}>
              <span class="nowrap">{when(i.openedAt)}</span>
              <OutLink href={i.url}>{i.title.replace(`${service}: `, "")}</OutLink>
            </li>
          ))}
        </ul>
      ) : <Waiting live={live} empty="No resolved incidents in the last 7 days." />}
      {past.length > 10 ? <p class="quiet">And {past.length - 10} more.</p> : null}
    </Card>
  );
}
