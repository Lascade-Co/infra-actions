# Public TLS ends at Cloudflare; origins serve plain HTTP over the tunnel

Public hostnames are proxied, so certificates live at Cloudflare's edge and renew themselves; the tunnel encrypts Cloudflare to the origin, and origins serve plain HTTP on their origin port. Origin certificate tooling (certbot) is phased out. An origin that only redirects HTTP to HTTPS keeps an HTTPS origin with no certificate check rather than looping.

## Consequences

Once a droplet's public ports close, its own HTTP-01 certificate renewals fail; that is harmless behind the tunnel. Apps behind the tunnel see the connector as the client and must trust the region's private range as a proxy to get real client IPs.
