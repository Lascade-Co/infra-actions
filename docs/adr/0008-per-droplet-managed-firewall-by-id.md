# Firewalls: one per droplet, attached by ID, legacy cover removed by hand

The tool builds one managed firewall for every droplet with a file and attaches it by the droplet's ID, never by tag. The firewall admits only ICMP, SSH and the origin port from the region's **Connectors**, the Swarm ports from declared peers, and what the file's `allow:` lists; outbound stays open. Because the cloud provider combines firewalls as a union of allows, ports only close once the **Legacy cover** is gone, and that is removed by hand, one droplet at a time, after checking the site through Cloudflare, SSH over WARP and the public ports from outside, with the exact undo recorded.

## Considered Options

- Tag-based firewalls (the old model): rejected, because tags drift and one tag change can open or close many droplets at once.
- Removing legacy cover in the same automated apply: rejected, because a missed caller would break a production app with no human checking.

## Update, 2026-12-29: no opt-in

A droplet used to opt in with `firewall: enforce`. Once every droplet had, the key and the report-only mode for the others were dropped, so a new file can't leave a droplet open by omission. The key still loads and is ignored, because a check also loads the base checkout, which may still have it.
