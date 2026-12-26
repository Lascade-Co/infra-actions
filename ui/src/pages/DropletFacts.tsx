// What the files say about one droplet: who can reach which port, what it calls, its site, SSH and monitoring.
// Two columns of cards on its page.
import { Fragment } from "preact";
import { useState } from "preact/hooks";
import type { AccountConfig, DropletFile } from "../../../src/core/model.js";
import { desiredWeb } from "../../../src/core/desired.js";
import { Card } from "../live/ui";
import { MonitoringDetails } from "../Monitoring";
import type { MonitoringView } from "../model/monitoring";
import { inboundByPort, nothingReachesIt, outbound, portVerdict, webInbound, webOutbound, type Caller, type MapModel, type MapNode } from "../model/graph";
import { shortName } from "../names";
import { toHash } from "../route";

interface FactProps {
  m: MapModel;
  account: AccountConfig;
  node: MapNode;
}
const details = (name: string): string => toHash({ view: "droplet", name });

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

export function CallsOut({ m, node, account }: FactProps) {
  const outs = outbound(m, node.name);
  const sites = webOutbound(m, node.name);
  return (
    <Card title="Calls out to">
      {outs.length > 0 && (
        <div class="list">
          {outs.map((e, i) => (
            <a key={`${e.to}#${i}`} href={details(e.to)}>
              {shortName(e.to, account)}
              <span>{e.ports.join(", ")}</span>
            </a>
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
              <a key={e.to} href={details(e.to)}>
                {shortName(e.to, account)}
                <span>via Cloudflare · {e.paths.join(", ")}</span>
              </a>
            ))}
          </div>
        </>
      )}
      {!outs.length && !sites.length && <p class="desc">No other droplet lists this one as a caller.</p>}
    </Card>
  );
}

/** A site's droplet callers: they come in through Cloudflare and the tunnel, never the firewall. */
function WebCallers({ m, node, account }: FactProps) {
  const callers = webInbound(m, node.name);
  if (!callers.length) return null;
  const onMap = (n: string) => m.nodes.some((x) => x.name === n);
  return (
    <Card title="Droplet callers via Cloudflare">
      <p class="desc">
        Its <span class="mono">web.access</span> lets these droplets in by their public address. They reach the site through the tunnel, not
        through a firewall port.
      </p>
      <div class="list">
        {callers.map((e) =>
          onMap(e.from) ? (
            <a key={e.from} href={details(e.from)}>
              {shortName(e.from, account)}
              <span>
                {e.paths.join(", ")}
                {!e.known && " · no file"}
              </span>
            </a>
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
    </Card>
  );
}

export function FileFacts(p: FactProps & { file: DropletFile; monitoring?: MonitoringView }) {
  const { m, node, file, account } = p;
  const [port, onPort] = useState<string | null>(null);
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
              <a class="go" href={details(c.name)}>
                {shortName(c.name, account)}
              </a>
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
          <b>Nothing reaches it.</b> No site, not in a swarm, no inbound rule, and no other droplet or site lists it as a caller. Only SSH reaches it. From the files, not live traffic.
        </div>
      )}
      <Card title="Who can reach it">
        <p class="desc">Open ports and who the files let in. Pick a port to see its callers.</p>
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
      </Card>
      <CallsOut {...p} />
      <WebCallers {...p} />
      <Card title="Site">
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
      </Card>
      <Card title="Owners and SSH">
        {file.owners?.length ? (
          <>
            <p class="desc">Owners</p>
            <Who list={file.owners} account={account} />
          </>
        ) : null}
        <p class="desc">SSH as ubuntu</p>
        <Who list={file.ssh} account={account} />
      </Card>
      <Card title="Monitoring">
        {p.monitoring ? (
          <MonitoringDetails view={p.monitoring} />
        ) : (
          <p class="desc">
            Not monitored: no <span class="mono">monitoring:</span>.
          </p>
        )}
      </Card>
    </>
  );
}
