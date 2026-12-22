# Firewalls: opt-in per droplet, attached by ID, legacy cover removed by hand

A droplet opts in with `firewall: enforce` in its file; the tool then builds one managed firewall for it and attaches it by the droplet's ID, never by tag. The firewall admits only ICMP, SSH and the origin port from the region's **Connectors**, the Swarm ports from declared peers, and what the file's `allow:` lists; outbound stays open. Because the cloud provider combines firewalls as a union of allows, ports only close once the **Legacy cover** is gone, and that is removed by hand, one droplet at a time, after checking the site through Cloudflare, SSH over WARP and the public ports from outside, with the exact undo recorded.

## Considered Options

- Tag-based firewalls (the old model): rejected, because tags drift and one tag change can open or close many droplets at once.
- Removing legacy cover in the same automated apply: rejected, because a missed caller would break a production app with no human checking.
