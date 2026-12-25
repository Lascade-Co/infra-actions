// The map's side panel: the overview when nothing is selected, else one droplet's details.
// A bottom sheet on phones (styles.css).

import { Fragment, type Ref } from "preact";
import type { AccountConfig, DropletFile } from "../../../src/core/model.js";
import { desiredWeb } from "../../../src/core/desired.js";
import type { UiData } from "../data";
import { MonitoringDetails } from "../Monitoring";
import type { MonitoringView } from "../model/monitoring";
import {
  connectorsFor,
  inboundByPort,
  nothingReachesIt,
  outbound,
  portVerdict,
  servedBy,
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
  const monitored = files.filter((n) => n.file!.monitoring !== undefined);
  const tunnels = files.filter((n) => n.file!.tunnel);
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
  const envNote = (n: MapNode) => n.file!.env;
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
          <div class="stat">
            <b>
              {monitored.length}/{files.length}
            </b>
            <span>opted in to monitoring</span>
          </div>
          {tunnels.length > 0 && (
            <div class="stat">
              <b>{tunnels.length}</b>
              <span>tunnel connector{tunnels.length === 1 ? "" : "s"}</span>
            </div>
          )}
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
        {tunnels.length > 0 && (
          <div class="sec">
            <h3>
              Tunnel connectors <em>{tunnels.length}</em>
            </h3>
            {list(tunnels, (n) => n.file!.tunnel!.toUpperCase())}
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

const KIND: Record<Caller["kind"], string> = { droplet: "DO", ip: "IP", tunnel: "TN", site: "WEB", ssh: "SSH", swarm: "SW" };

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
  const region = node.region.toUpperCase();
  const tags: Array<[string, string]> = [];
  if (!file) tags.push(["w", "no file"]);
  else tags.push(["a", `${file.env} · ${region}`]);
  if (!file) tags.push(["", region]);
  if (file?.tunnel) tags.push(["tn", `tunnel connector · ${file.tunnel.toUpperCase()}`]);
  if (file?.swarm) tags.push(["sw", `swarm ${file.swarm.cluster} · ${file.swarm.role}`]);
  if (file && (file.web || !file.tunnel)) tags.push(["", file.web ? (desiredWeb(file)!.rootOpen ? "public site" : "staff site") : "no site"]);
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

/** What a droplet with `tunnel: <region>` does: the way in from Cloudflare for every droplet of that region. */
function Connector({ m, node, account, region, onGo }: InspectorProps & { node: MapNode; region: string }) {
  const served = servedBy(m, node.name);
  const sites = served.filter((n) => n.file!.web).length;
  const others = connectorsFor(m, region).filter((n) => n !== node.name);
  return (
    <div class="sec">
      <h3>Tunnel connector</h3>
      <p class="desc">
        Runs the Cloudflare tunnel for {region.toUpperCase()}. Sites, SSH and tunnel routes of the {served.length} other droplet
        {served.length === 1 ? "" : "s"} there ({sites} with a site) come in through it.{" "}
        {others.length ? "These connectors share the work:" : "It is the only connector for this region."}
      </p>
      {others.length > 0 && (
        <div class="list">
          {others.map((n) => (
            <button key={n} onClick={() => onGo(n)}>
              {shortName(n, account)}
              <span>{region.toUpperCase()}</span>
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

function FileDetails(p: InspectorProps & { node: MapNode; file: DropletFile }) {
  const { m, node, file, account, port, onGo, onPort } = p;
  const onMap = (n: string) => m.nodes.some((x) => x.name === n);
  const inbound = inboundByPort(m, node.name);
  const callers = port ? inbound.find(([q]) => q === port)?.[1] : undefined;
  const web = desiredWeb(file);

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
        {c.via && (
          <small>
            via{" "}
            {c.via.map((n, j) => (
              <Fragment key={n}>
                {j > 0 && ", "}
                {n === node.name ? (
                  "this connector"
                ) : (
                  <button class="go" onClick={() => onGo(n)}>
                    {shortName(n, account)}
                  </button>
                )}
              </Fragment>
            ))}
          </small>
        )}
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
          <b>Nothing reaches it.</b> No site, not in a swarm, no inbound rule, and no other droplet or site lists it as a caller. Only SSH reaches it. {NOTE}
        </div>
      )}
      {file.tunnel && <Connector {...p} region={file.tunnel} />}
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
            No <span class="mono">web:</span>.{" "}
            {file.tunnel ? "A connector carries traffic to other droplets' sites; it has none of its own." : "Not reachable through the tunnel."}
          </p>
        )}
      </div>
      <div class="sec">
        <h3>SSH as ubuntu</h3>
        <Who list={file.ssh} account={account} />
      </div>
      <div class="sec">
        <h3>Monitoring</h3>
        {p.monitoring ? (
          <MonitoringDetails view={p.monitoring} />
        ) : (
          <p class="desc">
            Not monitored: no <span class="mono">monitoring:</span>.
          </p>
        )}
      </div>
    </>
  );
}
