# Architecture decision records

The general principles behind this tool and the Zero Trust migration it was built for. Host-specific decisions (which droplet, which date, which hostname) are kept in the private `infra` repo, not here.

The README and code comments cite "decision N": those numbers come from the original design log, which is private. Where a design-log decision is general, its ADR is listed here.

| ADR | Title | Design-log decision |
|---|---|---|
| [0001](0001-identity-based-access-replaces-vpn.md) | Identity-based access replaces the VPN and open ports | — |
| [0002](0002-one-tunnel-per-region-no-vpc-peering.md) | One tunnel per region, no VPC peering | — |
| [0003](0003-one-level-hostnames.md) | Generated hostnames are flattened to one level | — |
| [0004](0004-tls-ends-at-cloudflare.md) | Public TLS ends at Cloudflare; origins serve plain HTTP over the tunnel | — |
| [0005](0005-own-reconciler-no-state-file.md) | Our own reconciler, with no state file | 8 |
| [0006](0006-public-tool-private-data.md) | The tool is public, the data is private, and logs never leak | 0, 7 |
| [0007](0007-create-only-droplets.md) | Droplets are create-only; destructive changes stay manual | 1, 15 |
| [0008](0008-per-droplet-managed-firewall-by-id.md) | Firewalls: opt-in per droplet, attached by ID, legacy cover removed by hand | 20 |
| [0009](0009-ssh-only-over-warp.md) | People SSH only through Access for Infrastructure over WARP | 18 |
| [0010](0010-authoritative-managed-tunnels.md) | Managed tunnels are authoritative, with deletion guards | 37 |
| [0011](0011-swarms-advertise-private-addresses.md) | Swarm clusters advertise private addresses before enforcement | 13 |
| [0012](0012-dns-cutover-in-place.md) | DNS cutovers swap records in place, never delete-then-recreate | — |
| [0013](0013-brand-proxies-allow-list-then-remove.md) | Brand-domain proxies: per-IP allow-lists now, tunnel hostnames later | — |
| [0014](0014-cleanup-in-one-approved-pass.md) | Cleanups are listed, approved, and done in one final pass | — |
| [0015](0015-all-or-nothing-apply.md) | Applies are all-or-nothing | 16 |
| [0016](0016-secrets-never-pass-through-operators.md) | Secrets never pass through the operator or the agent | 14 |
| [0017](0017-people-reach-private-ports-over-warp.md) | People reach private ports over WARP; service tokens use routes | 38 |
| [0018](0018-preexisting-problems-out-of-scope.md) | Pre-existing problems are recorded, not fixed, by the migration | — |
| [0019](0019-monitors-need-owners-and-open-paths.md) | Every monitored droplet has owners, and monitored paths are open | 26, 29 |
| [0020](0020-web-exposure-defaults.md) | Web exposure defaults: staging is staff-only, production is public with admin behind login | 19 |
| [0021](0021-no-ssh-host-key-check.md) | The agent installer does not check SSH host keys | — |
