# Generated hostnames are flattened to one level

Every hostname the tool generates has exactly one label below the zone: `ssh-<label>.<zone>` for SSH routes, `vpc-<label>.<zone>` (DNS-only, to the private IP) for same-region calls, and staging sites are renamed from `staging.<app>.<zone>` to `staging-<app>.<zone>`. Cloudflare's free edge certificate covers one level only, and Total TLS doesn't cover tunnel hostnames, so this avoids paying for advanced certificates on every zone.

## Considered Options

- Advanced Certificate Manager for two-level names: rejected on cost.
- Split-horizon DNS so the same name resolves privately: needs an Enterprise plan; a Gateway DNS override would break browser access.

## Consequences

Renaming a staging site is mostly one host setting per app. `vpc-` records leak private IPs into public DNS, which we accept.
