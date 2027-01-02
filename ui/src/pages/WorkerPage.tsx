import { useMemo } from "preact/hooks";
import { mainHostname, stagingHost } from "../../../src/workers/names.js";
import { builtConfig } from "../data";
import { amount } from "../live/format";
import { workerHealth } from "../live/health";
import { Card, Chart, OutLink, Pill, RangePicker, Waiting } from "../live/ui";
import type { Overview, Range, WorkerStats, WorkerSummary } from "../live/types";
import { dataOf, panel, pick, useLive, usePanel } from "../live/use";
import { servicesOf } from "../model/services";
import { toHash } from "../route";
import { PastIncidents } from "./DropletPage";
import { IncidentBar } from "./OverviewPage";

/** Cloudflare's names for how a run ended. */
const OUTCOME: Record<string, string> = {
  success: "Success",
  clientDisconnected: "Visitor left early",
  responseStreamDisconnected: "Visitor left early",
  scriptThrewException: "Script error",
  exceededResources: "Over a CPU or memory limit",
  exceededCpu: "Over the CPU limit",
  exceededMemory: "Over the memory limit",
  internalError: "Cloudflare error",
};

const Site = ({ host }: { host: string }) => <a href={`https://${host}`} target="_blank" rel="noopener noreferrer">{host}</a>;

export function WorkerPage({ name, range, onRange }: { name: string; range: Range; onRange(r: Range): void }) {
  const config = builtConfig();
  const file = config?.workers.find((w) => w.file.name === name)?.file;
  const monitored = useMemo(() => !!config && servicesOf(config).some((s) => s.kind === "worker" && s.name === name), [config, name]);
  const live = usePanel<WorkerStats>(file ? `/api/worker?name=${encodeURIComponent(name)}&range=${range}` : null);
  const all = usePanel<WorkerSummary[]>(file ? "/api/workers" : null);
  const incidents = panel(pick(useLive<Overview>(monitored ? "/api/overview?range=1h" : null), (o) => o.incidents));
  if (!config || !file) return <div class="page"><p class="callout">There is no Worker file named {name}. <a href="#overview">Overview</a></p></div>;
  const main = mainHostname(file);
  const w = dataOf(live);
  const open = dataOf(incidents)?.open.filter((i) => i.service === name) ?? [];
  const cloudflare = `https://dash.cloudflare.com/${config.account.cloudflare.account_id}/workers/services/view/${encodeURIComponent(name)}/production`;
  return (
    <div class="page wide">
      <div class="page-head">
        <div>
          <p class="crumbs"><a href="#overview">Overview</a> / Worker</p>
          <h1>{name} <Pill health={workerHealth(dataOf(all)?.find((x) => x.name === name), open)} /></h1>
          <p class="quiet">Cloudflare Worker{main ? ` at ${main}` : ""}.{file.description ? ` ${file.description}` : ""}</p>
        </div>
        <div class="page-tools">
          <OutLink button href={`https://github.com/${config.account.github.infra_repo}/blob/main/workers/${name}.yaml`}>File on GitHub</OutLink>
          <OutLink button href={file.repo}>Code on GitHub</OutLink>
          <a class="btn" href={toHash({ view: "map", focus: name })}>Show on map</a>
          <OutLink button href={`${cloudflare}/logs/live`}>Live logs in Cloudflare</OutLink>
        </div>
      </div>
      {open.map((i) => <IncidentBar key={i.id} incident={i} />)}
      <div class="section-head">
        <h2>Traffic</h2>
        <RangePicker value={range} onPick={onRange} />
      </div>
      <div class="cards two">
        <Chart title="Requests per minute" live={live} lines={[{ name: "Requests", series: w?.requests }]} />
        <Chart title={w?.runs ? "Crashes per minute" : "Failed requests (5xx) per minute"} live={live} lines={[{ name: "Errors", series: w?.errors, color: 2 }]} />
        {w?.runs ? (
          <>
            <Chart title="CPU time per request" live={live} unit="ms" lines={[{ name: "Typical", series: w.runs.cpuTypical, color: 1 }, { name: "Slowest 1%", series: w.runs.cpuSlow, color: 2 }]} />
            <Chart title="Calls to other services per minute" live={live} lines={[{ name: "Calls", series: w.runs.subrequests }]} />
          </>
        ) : null}
      </div>
      <div class="cards two">
        {w?.runs ? <Card title={`How runs ended, last ${range}`}>
          {w.runs.outcomes.length ? (
            <table class="table">
              <thead><tr><th scope="col">Outcome</th><th scope="col" class="num">Runs</th></tr></thead>
              <tbody>{w.runs.outcomes.map((x) => <tr key={x.status}><th scope="row">{OUTCOME[x.status] ?? x.status}</th><td class="num">{amount(x.requests)}</td></tr>)}</tbody>
            </table>
          ) : <Waiting live={live} empty="It did not run in this time." />}
        </Card> : null}
        <Card title="Access and owners">
          <dl class="kv">
            <dt>owners</dt><dd>{file.owners.join(", ")}</dd>
            {file.hostname !== undefined ? (
              <>
                <dt>hostname</dt><dd><Site host={file.hostname} /></dd>
                {file.proxies.length ? <><dt>proxies</dt><dd>{file.proxies.map((h) => <div key={h}><Site host={h} /></div>)}</dd></> : null}
                <dt>staging</dt><dd><Site host={stagingHost(file.hostname)} /></dd>
              </>
            ) : file.hostnames.length ? <><dt>hosts</dt><dd>{file.hostnames.map((h) => <div key={h}><Site host={h} /></div>)}</dd></> : null}
            {file.claude_connector ? <><dt>Claude</dt><dd>its login is also the sign-in for a connector</dd></> : null}
            {file.access.flatMap((b) => b.rules.map((r) => <><dt key={`${b.pattern}${r.path}`}>{b.pattern === "*" ? "" : b.pattern}{r.path}</dt><dd>{r.who.join(", ")}</dd></>))}
          </dl>
        </Card>
      </div>
      {monitored ? <PastIncidents service={name} live={incidents} /> : null}
    </div>
  );
}
