# People SSH only through Access for Infrastructure over WARP

People reach a droplet's SSH through the Cloudflare One client and Access for Infrastructure, which signs a short-lived certificate per session; droplets trust Cloudflare's SSH CA. Every droplet file has a required `ssh:` who-list, people log in only as `ubuntu`, and root is reached only through the cloud provider's web console. SSH from office IP addresses is not allowed: offices use WARP like everyone else.

## Considered Options

- Personal SSH keys in `authorized_keys`: rejected (no expiry, no per-person audit, keys outlive employment).
- Allowing the office IPs as a fallback: rejected once WARP was in place, because it keeps a network-location path open.

## Consequences

Each droplet needs the SSH CA installed before enforcement; one missing it is reachable only through the console. CI keeps a deployment key through `ssh-` routes with a service token.
