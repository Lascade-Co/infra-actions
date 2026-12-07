# DigitalOcean firewalls

Without an opt-in, the tool only reports what `allow:` and `swarm:` imply. The legacy comparison shows what would be allowed, narrowed or removed; it does not include tunnel traffic, ICMP or egress, and never changes a firewall.

## Opt in by droplet name

```yaml
name: app.example.com
ssh: [admins]
firewall: enforce
```

The tool looks up the exact droplet name. If none exists, a `profile` and `env` let the same PR provision it, untagged. The first plan shows a pending firewall; apply creates the droplet and re-plans with its assigned ID. If more than one droplet has the name, apply stops. The tool always attaches by the ID resolved during the apply, never by tag. A reserved `infra-<droplet name>` firewall attached to another ID or to multiple targets blocks the apply; the tool does not adopt or repoint it.

In the same private checkout, declare the region's actual tunnel connectors, each in its own droplet file:

```yaml
name: connector.example.com
ssh: [admins]
tunnel: nyc1
```

The connector marker is separate from `allow.tunnel`, which declares routes on a target. Each configured connector must exist, be active, have a private IPv4 address and be in the target region. Its DigitalOcean status does not prove `cloudflared` is healthy; verify that separately before moving traffic.

## Rules and legacy handoff

- Inbound: the region's connector droplet IDs can reach SSH on 22/tcp, the HTTP(S) origin port, and explicit `allow.tunnel` ports. Callers in `allow.droplet` and `swarm` use private IPs in-region and public IPv4 across regions (warned). `allow.ip` admits the listed networks. ICMP is allowed.
- Outbound: TCP, UDP and ICMP to all IPv4 and IPv6 addresses.
- A legacy firewall attached by ID or tag is a **warning**, not a blocker. The apply adds the managed firewall without editing or detaching the legacy one. DigitalOcean combines allow rules, so a broader legacy rule continues to grant access until its attachment is removed. Verify the managed firewall and required paths first, then remove the legacy attachment separately. A second reserved `infra-` firewall attached to the same droplet is a conflict, not a legacy handoff.
- The pilot rejects enforcement on connector droplets, encrypted Swarm overlays, private `health:` probes, and web origins that are not local HTTP(S) URLs. It refuses missing callers and policies beyond the provider's documented limits instead of silently dropping rules.

## Apply and migration

`check` and `drift` only observe and plan firewall changes. `apply` rechecks the live target and its firewall attachments before writing, waits for DigitalOcean to confirm the applied policy, then proceeds to the Cloudflare routes. If the requested firewall is still pending after provisioning or verification fails, the apply stops before Cloudflare. The workflow's `DO_TOKEN` needs `firewall:read`, `firewall:create`, `firewall:update`, `droplet:read` and `tag:read` in addition to any scopes used by other modules. Local CLI credentials are separate.

When moving an existing droplet, rename the old host first. The PR must show a droplet **create**, not adoption of a still-canonical old host. Keep workload services from listening publicly during first boot, before the new firewall is attached. Verify tunnel and direct dependencies in the plan before moving traffic. If a partially created firewall needs repair, inspect the named firewall in DigitalOcean before retrying. No automatic delete or detach is performed, and removing the opt-in leaves the last managed policy in place.
