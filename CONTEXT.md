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

### Infra UI

**Nothing reaches it**:
A droplet with no site, no swarm, no inbound `allow` rule, and no other droplet listing it as a caller, judged from the files only.
_Avoid_: unused, orphan, dead droplet

## Relationships

- A **Droplet file** holds several **Who-lists**
- A PR that introduces a **Taken hostname** fails the PR check; one already on `main` is only a warning
- **Nothing reaches it** is computed from all **Droplet files** together, never stored in one

## Example dialogue

> **Dev:** "The map says **nothing reaches** our VPN droplet. Can we delete it?"
> **Domain expert:** "No. It means no file declares traffic to it. VPN clients connect from anywhere, so add an `allow.ip` rule for them; we'll need that rule once the firewalls are enforced anyway."

## Flagged ambiguities

- "who is notified for health" means the droplet's **Owners**: there is no separate notify list.
- "unused" was used for droplets the files show no traffic to. Resolved: say **Nothing reaches it**, since live traffic is never checked.
