# infra-actions

The tool that keeps Lascade's droplets, their Cloudflare side, monitors and ssh config in step with the
files in the private `infra` repo, plus the staff-only Infra UI that edits those files and maps them.

## Language

### Files

**Droplet file**:
`droplets/<name>.yaml` in `infra`: the source of truth for one droplet.
_Avoid_: droplet config, droplet yaml

**Who-list**:
A list of who may do something (`ssh`, `web.access` values, `owners`, `allow.tunnel[].who`): groups, emails, `staff`, `everyone`, `token:<name>`, `ip:<cidr>`, `droplet:<name>` (`allow.tunnel` writes a token `service-token:<name>` and takes no `everyone`, `ip:` or `droplet:`).

**Droplet caller** (`droplet:<name>`):
A `web.access` entry that lets another droplet in by its addresses, as `ip:` does for a fixed range. It names a **Droplet file**, never a droplet the tool doesn't manage (use `ip:` for those). Web only.
_Avoid_: droplet IP, droplet allow
_Avoid_: ACL, allow list

**Tunnel allow** (`allow.tunnel`):
Who may reach one port of a droplet through Cloudflare, as a **Who-list**. People come in over WARP, straight to the droplet's private address (a Gateway rule the tool owns). Service tokens come in through the entry's `route:` hostname, which exists only when the list has a token (decision 38).
_Avoid_: tunnel route (that is only the token path)

**Owners**:
The people alerted when a droplet's monitors fail: groups and emails from a droplet file's `owners`.
_Avoid_: notified, on-call, contacts

**Taken hostname**:
A droplet's name or site hostname that a Cloudflare Access app or DNS record the tool didn't create already holds. The exception is a DNS record pointing at that droplet's own IP. A tunnel route never takes a name: every route in a **Managed tunnel** is the tool's.
_Avoid_: conflict, clash, occupied domain

**Managed tunnel**:
A Cloudflare tunnel listed in `account.yaml` (`cloudflare.tunnels`). It is the tool's alone (decision 37): every route in it is the tool's, and one no **Droplet file** wants is deleted. Other tunnels are never read or written.
_Avoid_: owned route, foreign rule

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
- "unused" was used for droplets the files show no traffic to. Resolved: say **Nothing reaches it**, since live traffic is never checked.
