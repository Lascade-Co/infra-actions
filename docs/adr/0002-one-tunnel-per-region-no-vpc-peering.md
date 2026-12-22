# One tunnel per region, no VPC peering

Each cloud region gets one Cloudflare tunnel, served by small dedicated **Connector** droplets in that region's default VPC, and the region decides the environment (one production region, one for staging and internal tools). We don't peer VPCs between regions: a cross-region call goes through Cloudflare by its public name, or, for a few named callers, through an explicit firewall rule on the callee's public port with TLS (the check warns about these).

## Considered Options

- VPC peering between regions: rejected, because only firewalls would then separate staging from production.
- Rebuilding droplets into new purpose-built VPCs: rejected as not worth the rebuild of every droplet.

## Consequences

A Swarm or any other peer group must live in one region. Connectors are vertically scaled; extra connectors add failover, not throughput.
