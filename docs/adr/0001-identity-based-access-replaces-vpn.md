# Identity-based access replaces the VPN and open ports

We retired the site-to-site/IPsec VPN and stopped exposing SSH, database and Swarm ports to the internet. Every way into a droplet now follows one of five paths: the public through Cloudflare's edge and a regional tunnel; staff through Cloudflare Access (SSO) and the tunnel; named people through the Cloudflare One client and Access for Infrastructure (short-lived SSH certificates); CI runners through `cloudflared` with a service token; and break-glass through the cloud provider's web console. Identity (the company's Google Workspace) replaces network location, so suspending an account cuts access at once.

## Considered Options

- Keep the VPN and narrow its firewall rules: rejected, because access stays tied to a shared network, not to a person.
- Self-hosted CI runners inside the VPC: rejected, because some jobs need GitHub-hosted runners' varied outbound IPs.
