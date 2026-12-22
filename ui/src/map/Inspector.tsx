// The map's side panel: the overview when nothing is selected, else one droplet's details.
// A bottom sheet on phones (styles.css).

import { Fragment, type Ref } from "preact";
import type { AccountConfig, DropletFile } from "../../../src/core/model.js";
import { desiredWeb } from "../../../src/core/desired.js";
import type { UiData } from "../data";
import { MonitoringDetails } from "../Monitoring";
import type { MonitoringView } from "../model/monitoring";
import {
  alerts,
  inboundByPort,
  nothingReachesIt,
  outbound,
  portVerdict,
  webInbound,
  webOutbound,
  type Caller,
  type MapModel,
  type MapNode,
} from "../model/graph";
import { shortName, utc } from "../names";

export interface InspectorProps {
  m: MapModel;
  account: AccountConfig;
  monitoring?: MonitoringView;
  data: Pick<UiData, "source" | "commit" | "snapshot">;
  sel: string | null;
  port: string | null;
  /** On phones a minimised sheet shows its header only. */
  min: boolean;
  narrow: boolean;
  panelRef: Ref<HTMLElement>;
  onGo(name: string): void;
  onPort(port: string | null): void;
  onClose(): void;
  onEdit(name: string): void;
  onAdopt(name: string): void;
}

export function Inspector(p: InspectorProps) {
  const node = p.sel ? p.m.nodes.find((n) => n.name === p.sel) : undefined;
  const closeLabel = node ? "Close" : p.narrow ? (p.min ? "Expand" : "Collapse") : "Close";
  return (
    <aside class={`panel${p.min ? " min" : ""}`} ref={p.panelRef} aria-label={node ? `Droplet ${node.name}` : "Overview"}>
      <button class="close" aria-label={closeLabel} onClick={p.onClose}>
        {closeLabel === "Expand" ? "▴" : closeLabel === "Collapse" ? "▾" : "×"}
      </button>
      {node ? <Droplet {...p} node={node} /> : <Overview {...p} />}
    </aside>
  );
}


const NOTE = "From the files, not live traffic.";

function Overview({ m, account, data, onGo }: InspectorProps) {
  const short = (n: string) => shortName(n, account);
  const files = m.nodes.filter((n) => n.file);
  const nothing = files.filter((n) => nothingReachesIt(m, n.name));
  const monitored = files.filter((n) => alerts(n.file!, account).checks.length > 0);
  const noOwners = monitored.filter((n) => !n.file!.owners);
  const noEnv = files.filter((n) => !n.file!.env);
  const noFile = m.nodes.filter((n) => !n.file);
  const webCount = m.webEdges.filter((e) => e.from !== e.to).length;
  const list = (nodes: MapNode[], note: (n: MapNode) => string) => (
    <div class="list">
      {nodes.map((n) => (
        <button key={n.name} onClick={() => onGo(n.name)}>
          {short(n.name)}
          <span>{note(n)}</span>
        </button>
      ))}
    </div>
  );
  const envNote = (n: MapNode) => n.file?.env ?? "no env";
  return (
    <>
      <header>
        <h2 class="ov">Droplets</h2>
        <p class="desc">
          {data.commit ? (
            <>
              Built from the files on <span class="mono">main</span> at <span class="mono">{data.commit.sha.slice(0, 7)}</span>, <time dateTime={data.commit.date}>{utc(data.commit.date)}</time>.
            </>
          ) : (
            <>Built from the example files.</>
          )}{" "}
          Search or tap a droplet to see what reaches it.
        </p>
        <p class="desc">
          {data.snapshot ? (
            <>
              Droplet list last changed <time dateTime={data.snapshot.taken_at}>{utc(data.snapshot.taken_at)}</time>
            </>
          ) : (
            "No droplet list from DigitalOcean yet, so the map shows the files only."
          )}
        </p>
      </header>
      <div class="body">
        <div class="stats">
          <div class="stat">
            <b>{m.nodes.length}</b>
            <span>droplets</span>
          </div>
          <div class="stat">
            <b>{m.edges.length}</b>
            <span>droplet-to-droplet rules</span>
          </div>
          {webCount > 0 && (
            <div class="stat">
              <b>{webCount}</b>
              <span>droplet callers via Cloudflare</span>
            </div>
          )}
          <div class="stat w">
            <b>
              {noOwners.length}/{monitored.length}
            </b>
            <span>monitored, no one alerted</span>
          </div>
          <div class="stat w">
            <b>{noEnv.length}</b>
            <span>env not set</span>
          </div>
          {data.snapshot && (
            <div class="stat w">
              <b>{noFile.length}</b>
              <span>no file</span>
            </div>
          )}
        </div>
        <div class="sec">
          <h3>
            Nothing reaches it <em>{nothing.length}</em>
          </h3>
          <p class="desc">{NOTE}</p>
          {list(nothing, envNote)}
        </div>
        {noOwners.length > 0 && (
          <div class="sec">
            <h3>
              Monitored, no owners <em>{noOwners.length}</em>
            </h3>
            {list(noOwners, envNote)}
          </div>
        )}
        {noEnv.length > 0 && (
          <div class="sec">
            <h3>
              env not set <em>{noEnv.length}</em>
            </h3>
            {list(noEnv, () => "no env")}
          </div>
        )}
        <div class="callout info">
          Connections are only what the files declare. Firewall rules are report-only, so "Nothing reaches it" is not proof that nothing
          connects.
        </div>
      </div>
    </>
  );
}

const KIND: Record<Caller["kind"], string> = { droplet: "DO", ip: "IP", tunnel: "TN", site: "WEB", ssh: "SSH", swarm: "SW", health: "MON" };

function Who({ list, account }: { list: string[]; account: AccountConfig }) {
  return (
    <div class="who">
      {list.map((w) => (
        <span key={w} class={w === "everyone" ? "ev" : w.startsWith("token:") || w.startsWith("service-token:") ? "tk" : ""}>
          {w}
          {account.groups[w] && <small> {account.groups[w]!.length}</small>}
        </span>
      ))}
    </div>
  );
}

function Droplet(p: InspectorProps & { node: MapNode }) {
  const { node } = p;
  const file = node.file;
  const region = node.region?.toUpperCase();
  const tags: Array<[string, string]> = [];
  if (!file) tags.push(["w", "no file"]);
  else if (file.env) tags.push(["a", `${file.env}${region ? ` · ${region}` : ""}`]);
  else tags.push(["w", `env not set${region ? (node.snap ? ` · in ${region}` : ` · shown in ${region} via swarm`) : ""}`]);
  if (!file && region) tags.push(["", region]);
  if (file?.swarm) tags.push(["sw", `swarm ${file.swarm.cluster} · ${file.swarm.role}`]);
  if (file) tags.push(["", file.web ? (desiredWeb(file)!.rootOpen ? "public site" : "staff site") : "no site"]);
  if (file?.profile) tags.push(["", `profile ${file.profile}`]);
  if (file?.frozen) tags.push(["w", "frozen"]);

  return (
    <>
      <header>
        <h2>{node.name}</h2>
        <div class="tags">
          {tags.map(([cls, text]) => (
            <span key={text} class={`tag ${cls}`}>
              {text}
            </span>
          ))}
        </div>
        {file?.description && <p class="desc">{file.description}</p>}
      </header>
      <div class="body">
        {file ? <FileDetails {...p} file={file} /> : <NoFile {...p} />}
        {node.snap && (
          <div class="sec">
            <h3>DigitalOcean</h3>
            <dl class="kv">
              <dt>region</dt>
              <dd class="mono">{node.snap.region}</dd>
              <dt>public</dt>
              <dd class="mono">{node.snap.public_ipv4 ?? "none"}</dd>
              <dt>private</dt>
              <dd class="mono">{node.snap.private_ipv4 ?? "none"}</dd>
              {node.snap.size && (
                <>
                  <dt>size</dt>
                  <dd class="mono">{node.snap.size}</dd>
                </>
              )}
              {node.snap.tags.length > 0 && (
                <>
                  <dt>tags</dt>
                  <dd class="mono">{node.snap.tags.join(", ")}</dd>
                </>
              )}
            </dl>
          </div>
        )}
        {file ? (
          <button class="edit" onClick={() => p.onEdit(node.name)}>
            Edit in form
          </button>
        ) : (
          <button class="edit" onClick={() => p.onAdopt(node.name)}>
            Adopt
          </button>
        )}
      </div>
    </>
  );
}

function NoFile(p: InspectorProps & { node: MapNode }) {
  return (
    <>
      <div class="callout info">
        <b>No droplet file.</b> This droplet is in DigitalOcean, but no file in <span class="mono">droplets/</span> manages it. Adopt starts a new
        file for it, without a profile.
      </div>
      <CallsOut {...p} />
    </>
  );
}

function CallsOut({ m, node, account, onGo }: InspectorProps & { node: MapNode }) {
  const outs = outbound(m, node.name);
  const sites = webOutbound(m, node.name);
  return (
    <div class="sec">
      <h3>Calls out to</h3>
      {outs.length > 0 && (
        <div class="list">
          {outs.map((e, i) => (
            <button key={`${e.to}#${i}`} onClick={() => onGo(e.to)}>
              {shortName(e.to, account)}
              <span>{e.ports.join(", ")}</span>
            </button>
          ))}
        </div>
      )}
      {sites.length > 0 && (
        <>
          <p class="desc">
            Sites that list it as a droplet caller (<span class="mono">droplet:</span> in their <span class="mono">web.access</span>). It calls
            them via Cloudflare, by its public address.
          </p>
          <div class="list">
            {sites.map((e) => (
              <button key={e.to} onClick={() => onGo(e.to)}>
                {shortName(e.to, account)}
                <span>via Cloudflare · {e.paths.join(", ")}</span>
              </button>
            ))}
          </div>
        </>
      )}
      {!outs.length && !sites.length && <p class="desc">No other droplet lists this one as a caller.</p>}
    </div>
  );
}

/** A site's droplet callers: they come in through Cloudflare and the tunnel, never the firewall. */
function WebCallers({ m, node, account, onGo }: InspectorProps & { node: MapNode }) {
  const callers = webInbound(m, node.name);
  if (!callers.length) return null;
  const onMap = (n: string) => m.nodes.some((x) => x.name === n);
  return (
    <div class="sec">
      <h3>Droplet callers via Cloudflare</h3>
      <p class="desc">
        Its <span class="mono">web.access</span> lets these droplets in by their public address. They reach the site through the tunnel, not
        through a firewall port.
      </p>
      <div class="list">
        {callers.map((e) =>
          onMap(e.from) ? (
            <button key={e.from} onClick={() => onGo(e.from)}>
              {shortName(e.from, account)}
              <span>
                {e.paths.join(", ")}
                {!e.known && " · no file"}
              </span>
            </button>
          ) : (
            <div key={e.from} class="row">
              <span class="mono">{e.from}</span>
              <span>
                {e.paths.join(", ")}
                {!e.known && " · no file"}
              </span>
            </div>
          ),
        )}
      </div>
    </div>
  );
}

function FileDetails(p: InspectorProps & { node: MapNode; file: DropletFile }) {
  const { m, node, file, account, port, onGo, onPort } = p;
  const onMap = (n: string) => m.nodes.some((x) => x.name === n);
  const inbound = inboundByPort(m, node.name);
  const callers = port ? inbound.find(([q]) => q === port)?.[1] : undefined;
  const web = desiredWeb(file);
  const health = alerts(file, account);

  const callerRow = (c: Caller, i: number) => (
    <li key={i}>
      <span class="k">{KIND[c.kind]}</span>
      <span class="n">
        {c.kind === "droplet" ? (
          <>
            {onMap(c.name) ? (
              <button class="go" onClick={() => onGo(c.name)}>
                {shortName(c.name, account)}
              </button>
            ) : (
              <span class="mono">{c.name}</span>
            )}
            {!c.known && <span class="tag w"> no file</span>}
          </>
        ) : c.kind === "ip" ? (
          <span class="mono">{c.name}</span>
        ) : (
          c.name
        )}
        {c.kind === "swarm" ? <small>{(c.peers ?? []).map((n) => shortName(n, account)).join(", ")}</small> : c.note && <small>{c.note}</small>}
      </span>
    </li>
  );
  const summary = (items: Caller[]): string => {
    const drops = items.filter((c) => c.kind === "droplet").length;
    const ips = items.filter((c) => c.kind === "ip").length;
    const parts: string[] = [];
    if (drops) parts.push(`${drops} droplet${drops > 1 ? "s" : ""}`);
    if (ips) parts.push(`${ips} outside IP${ips > 1 ? "s" : ""}`);
    for (const c of items) if (c.kind !== "droplet" && c.kind !== "ip") parts.push(c.name);
    return parts.join(" · ");
  };

  return (
    <>
      {nothingReachesIt(m, node.name) && (
        <div class="callout">
          <b>Nothing reaches it.</b> No site, no health probe, not in a swarm, no inbound rule, and no other droplet or site lists it as a caller. Only SSH reaches it. {NOTE}
        </div>
      )}
      <div class="sec">
        <h3>
          Inbound by port <em>tap a port to see callers</em>
        </h3>
        <div class="ports">
          {inbound.map(([q, items]) => (
            <div key={q} class={`port${port === q ? " on" : ""}`}>
              <button aria-pressed={port === q} onClick={() => onPort(port === q ? null : q)}>
                <span class="pn">{q}</span>
                <span class="pc">{summary(items)}</span>
                <span class="pv">{items.length}</span>
              </button>
              {port === q && <ul>{items.map(callerRow)}</ul>}
            </div>
          ))}
        </div>
        {port && callers && (
          <div class="callout info">
            <b>{port}:</b> {portVerdict(callers).text}
          </div>
        )}
      </div>
      <CallsOut {...p} />
      <WebCallers {...p} />
      <div class="sec">
        <h3>Site</h3>
        {web ? (
          <dl class="kv">
            <dt>hosts</dt>
            <dd>
              {web.hostnames.map((h) => (
                <div key={h}>
                  <a class="go" href={`https://${h}`} target="_blank" rel="noopener">
                    {h}
                  </a>
                </div>
              ))}
            </dd>
            <dt>origin</dt>
            <dd class="mono">{file.web!.origin ?? `${web.origin} (default)`}</dd>
            {[...file.web!.access]
              .sort((a, b) => a.path.length - b.path.length)
              .map((r) => (
                <Fragment key={r.path}>
                  <dt>{r.path}</dt>
                  <dd>
                    <Who list={r.who} account={account} />
                  </dd>
                </Fragment>
              ))}
          </dl>
        ) : (
          <p class="desc">
            No <span class="mono">web:</span>. Not reachable through the tunnel.
          </p>
        )}
      </div>
      <div class="sec">
        <h3>SSH as ubuntu</h3>
        <Who list={file.ssh} account={account} />
      </div>
      <div class="sec">
        <h3>Health &amp; alerts</h3>
        {p.monitoring && <MonitoringDetails view={p.monitoring} />}
        {health.checks.length ? (
          <>
            <dl class="kv">
              <dt>{p.monitoring ? "legacy checks" : "checks"}</dt>
              <dd>
                {health.checks.map((c) => (
                  <div key={c} class="mono">
                    {c}
                  </div>
                ))}
              </dd>
              <dt>{p.monitoring ? "legacy alerts" : "alerts"}</dt>
              <dd>{health.owners ? <Who list={health.owners} account={account} /> : <span style="color:var(--warn)">nobody: owners not set</span>}</dd>
            </dl>
            {!health.owners && (
              <div class="callout">
                <b>Owners missing.</b> This droplet has a monitor, so it needs <span class="mono">owners</span> for someone to be alerted. Add a
                group or email.
              </div>
            )}
          </>
        ) : p.monitoring ? (
          <p class="desc">No legacy monitor.</p>
        ) : (
          <p class="desc">
            {file.web ? (
              <>
                Monitors turned off (<span class="mono">monitors: []</span>).
              </>
            ) : (
              <>
                No site and no <span class="mono">health:</span>, so no monitor.
              </>
            )}
          </p>
        )}
      </div>
    </>
  );
}
