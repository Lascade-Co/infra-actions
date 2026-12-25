# infra-actions

The tool that keeps Lascade's droplets, their Cloudflare side, monitoring and ssh config in step with the
files in the private `infra` repo, plus the staff-only Infra UI that edits those files and maps them.

## Language

### Files

**Droplet file**:
`droplets/<name>.yaml` in `infra`: the source of truth for one droplet.
_Avoid_: droplet config, droplet yaml

**Droplet profile**:
A recipe for creating a droplet, not for changing an existing one.

**Who-list**:
A list of who may do something (`ssh`, `web.access` values, `owners`, `allow.tunnel[].who`): groups, emails, `staff`, `everyone`, `token:<name>`, `ip:<cidr>`, `ip:<name>` (an `account.yaml` `ip_groups` entry), `droplet:<name>` (`allow.tunnel` writes a token `service-token:<name>` and takes no `everyone`, `ip:` or `droplet:`).

**Droplet caller** (`droplet:<name>`):
A `web.access` entry that lets another droplet in by its addresses, as `ip:` does for a fixed range. It names a **Droplet file**, never a droplet the tool doesn't manage (use `ip:` for those). Web only.
_Avoid_: droplet IP, droplet allow
_Avoid_: ACL, allow list

**Tunnel allow** (`allow.tunnel`):
Who may reach one port of a droplet through Cloudflare, as a **Who-list**. People come in over WARP, straight to the droplet's private address (a Gateway rule the tool owns). Service tokens come in through the entry's `route:` hostname, which exists only when the list has a token (decision 38).
_Avoid_: tunnel route (that is only the token path)

**Owners**:
The people paged for a droplet's opted-in monitoring service: groups and emails from a droplet file's `owners`.
_Avoid_: notified, on-call, contacts

**Taken hostname**:
A droplet's name or site hostname that a Cloudflare Access app or DNS record the tool didn't create already holds. The exception is a DNS record pointing at that droplet's own IP. A tunnel route never takes a name: every route in a **Managed tunnel** is the tool's.
_Avoid_: conflict, clash, occupied domain

**Managed tunnel**:
A Cloudflare tunnel listed in `account.yaml` (`cloudflare.tunnels`). It is the tool's alone (decision 37): every route in it is the tool's, and one no **Droplet file** wants is deleted. Other tunnels are never read or written.
_Avoid_: owned route, foreign rule

### Monitoring rollout

**Monitoring Worker**:
The Cloudflare Worker that holds one coordinator per monitored service and decides what pages. It serves only on the Custom Domain named in `account.yaml` (`monitoring.worker.hostname`), never on `workers.dev`. A one-time bootstrap creates it, its secrets and its domain; apply only deploys new versions of it.
_Avoid_: coordinator Worker, alert Worker, the DO

**Monitoring state**:
What apply remembers between runs about agents it installed and Worker versions it trusts: the enrollment inventory, the rollout and activation journals and the Worker version journal. It lives only on the `monitoring-state` branch of `infra`, written only by apply, one compare-and-swap commit per change, and never holds a secret.
_Avoid_: journal store, apply database, cache

**Coordinator token**:
The secret one node's agent uses to report to its service's coordinator in the monitoring Worker. Apply derives it from `MONITORING_CREDENTIAL_KEY` and the node's service, node, credential generation, configuration hash and issue counter; the Worker and **Monitoring state** keep only its hash. Revoking it bumps the issue counter, so a revoked token is never issued again.
_Avoid_: node token, agent password, enrollment secret

**Agent ingestion key** (`MONITORING_OTLP_TOKEN`):
The one OneUptime telemetry ingestion key every monitoring agent uses to send diagnostics (logs, metrics, traces). It is used for nothing else. Nothing pages from telemetry, so a leaked key can only add false diagnostics; revoking it means one key change and a reload of every agent.
_Avoid_: OneUptime token, API key (the paging key is a different credential)

**Installer login**:
How apply reaches a monitored node: as `ubuntu` with `sudo -n`, using the existing Deployment key (`ci-deploy-permanent`, held as `MONITORING_SSH_KEY`), through Cloudflare Access with the `infra-monitoring` service token. The token is granted only to nodes that opt into monitoring, so the key alone never gets in. The node's host key must come from a channel already trusted, such as the DigitalOcean web console, never from the connection itself.
_Avoid_: monitoring key, root login

**Replacement node**:
A monitored droplet name that now points at a different DigitalOcean instance than the one apply recorded installing on. Apply relies on the name: the opt-in carries no instance ID. A replacement's old enrollment is retired and its **Coordinator token** revoked, and it gets a fresh install only after a person records its new host key, which is the identity check.
_Avoid_: impostor, renamed droplet, re-pin

### Monitoring

**Monitoring profile**:
A named set of defaults in the same form as a droplet's monitoring settings.
_Avoid_: profile (alone), monitoring template

**Effective monitoring settings**:
The settings for a droplet after applying its explicit overrides to the defaults in its **Monitoring profile**.

**infra-agent**:
The per-node service that collects and diagnoses failures locally, keeps a **Local recording** when enabled, and sends summaries and selected evidence to OneUptime.

**Incident coordinator**:
The per-service Durable Object that is the only writer of a service's **Grouped incident**.
_Avoid_: incident manager, alert router

**Grouped incident**:
One incident with a continuous timeline of related failures, recoveries and recurrences affecting a service.
_Avoid_: incident episode (a separate OneUptime grouping of multiple incidents)

**Failure episode**:
One continuous stretch of active failure within a **Grouped incident**; paging and escalation follow it.
_Avoid_: incident episode, outage (alone)

**Flapping**:
Several **Failure episodes** within a short window on one **Grouped incident**, treated as Critical even when each recovers quickly.

**Local recording**:
A rolling history of request statistics and spans kept on the host for on-demand inspection, including requests not sent to OneUptime.
_Avoid_: flight recorder, trace buffer

### Access and firewalls

**Connector**:
A small droplet in a region that runs the `cloudflared` connector of that region's **Managed tunnel**; every origin, SSH and WARP flow into the region arrives from it.
_Avoid_: tunnel server, gateway droplet

**Enforced droplet**:
A droplet whose **Droplet file** has `firewall: enforce`, so the tool keeps one **Managed firewall** attached to it by ID.
_Avoid_: firewalled droplet, locked-down droplet

**Managed firewall**:
The one firewall the tool builds for an **Enforced droplet** (`infra-<name>`), admitting only the region's **Connectors**, declared Swarm peers and `allow:` entries.
_Avoid_: infra firewall, new firewall

**Legacy cover**:
Any hand-made firewall still reaching a droplet, through a tag or attached by ID; while it exists, the **Managed firewall** is not the droplet's only policy.
_Avoid_: old firewall, tag firewall

**Brand proxy**:
A third-party reverse proxy that serves a brand domain hosted outside our DNS and calls an app's origin port directly, bypassing Cloudflare.
_Avoid_: series proxy, upstream proxy

**Cutover**:
The one-time, in-place swap of a hand-made DNS record into the tunnel record the tool owns.
_Avoid_: DNS migration, switch, repoint

**Break-glass**:
Reaching a droplet as root through the cloud provider's web console when every Cloudflare path fails.
_Avoid_: emergency SSH, backdoor

### Migration

**Cleanup list**:
Leftovers found during the migration (droplets, snapshots, firewalls, records, tunnels), each with a reason, an action and an approval; nothing on it is deleted ad hoc.
_Avoid_: delete list, decommission list

**Cleanup pass**:
The single, final run through the approved **Cleanup list** after everything else is migrated.
_Avoid_: purge, teardown

### Infra UI

**Nothing reaches it**:
A droplet with no site, no swarm, no inbound `allow` rule, and no other droplet listing it as a caller, judged from the files only.
_Avoid_: unused, orphan, dead droplet

## Relationships

- A **Droplet file** holds several **Who-lists**
- A **Droplet file** can select a **Monitoring profile** independently of its **Droplet profile**.
- A **Monitoring profile** and its droplet overrides can enable and tune built-in capabilities only. Neither can supply scripts, new kinds of checks or raw collector or OneUptime configuration.
- A droplet overrides only the settings it specifies. Turning off host metrics does not turn off other diagnostics from the **Monitoring profile**.
- An **infra-agent** belongs to a node, not to the Swarm or an application stack. The node need not have joined a Swarm.
- When the **Effective monitoring settings** require **infra-agent**, the PR shows the installer's derived SSH access without requiring a token entry in the droplet's SSH **Who-list**.
- An **infra-agent** runs the version pinned in `infra`. Publishing a release makes a version available; only a merged change to the pin deploys it.
- Failures of several brands during a common service outage belong on the same **Grouped incident**.
- The Django **Monitoring profile** includes a **Local recording** alongside selective export to OneUptime. A failure does not upload the whole recording.
- A PR that introduces a **Taken hostname** fails the PR check; one already on `main` is only a warning
- **Nothing reaches it** is computed from all **Droplet files** together, never stored in one
- An **Enforced droplet** has exactly one **Managed firewall**, and zero or more pieces of **Legacy cover** until they are removed by hand
- A region's **Managed tunnel** is served by one or more **Connectors**; a **Managed firewall** admits origin and SSH traffic only from its region's **Connectors**
- A **Brand proxy** is allowed on an app's origin port only until its domain has had a **Cutover** to a tunnel hostname
- Emptied **Legacy cover** goes on the **Cleanup list** and is removed in the **Cleanup pass**

## Example dialogue

> **Dev:** "The map says **nothing reaches** our VPN droplet. Can we delete it?"
> **Domain expert:** "No. It means no file declares traffic to it. VPN clients connect from anywhere, so add an `allow.ip` rule for them; we'll need that rule once the firewalls are enforced anyway."

> **Dev:** "The PR enforced the droplet and the plan is green. Is port 80 closed now?"
> **Domain expert:** "Not yet. It's an **Enforced droplet**, but its **Legacy cover** still allows 80 from anywhere. Check the site through Cloudflare, then remove the legacy tag by hand; the emptied firewall goes on the **Cleanup list**."

## Flagged ambiguities

- "the firewall" was used for both the **Managed firewall** and **Legacy cover**. Resolved: name which one; a droplet's ports are the union of both until the legacy cover is gone.

- "who is notified for health" means the droplet's **Owners**: there is no separate notify list.
- "Profile" can mean a **Droplet profile** or a **Monitoring profile**. Resolved: use the full name when both are in scope.
- "On demand" means inspecting the **Local recording** when needed. Resolved: recording is continuous and bounded, not started after a failure.
- "unused" was used for droplets the files show no traffic to. Resolved: say **Nothing reaches it**, since live traffic is never checked.
