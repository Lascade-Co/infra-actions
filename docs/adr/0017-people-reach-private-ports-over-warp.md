# People reach private ports over WARP; service tokens use routes

A non-web port (a database, an admin API) is opened per port with `allow.tunnel` and a who-list. People reach it over WARP straight to the droplet's private address, through a Gateway allow rule the tool owns above a default-deny; a hostname route is created only when a service token needs it. This replaces per-laptop wrapper tunnels and hand-made one-off hostnames.

## Consequences

The default-deny Gateway rules stay hand-made for now: a mistake there could lock everyone out of SSH, so the tool doesn't take them over yet.
