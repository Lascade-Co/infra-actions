# Brand-domain proxies: per-IP allow-lists now, tunnel hostnames later

Some brand domains are hosted at another DNS provider and reach the apps through third-party reverse proxies that call the origin's public port directly. For now each app's file allows exactly the proxy IPs seen calling it, on the origin port only; the end state is moving those domains into Cloudflare so each becomes a tunnel hostname of its app, after which the proxies and their allow entries go away.

## Considered Options

- Proxies forward through Cloudflare to the tunnel names: rejected, because the apps vary by requested brand host and Cloudflare only accepts names in our own zones, so every proxy would need fragile header rewriting.
- Waiting for the DNS move before enforcing: rejected, because it leaves every port open to the internet meanwhile.
