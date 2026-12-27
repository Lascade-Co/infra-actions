# The agent installer does not check SSH host keys

Apply used to install the monitoring agent only on nodes whose SSH host key a person had read from the provider's console and stored in the `MONITORING_KNOWN_HOSTS` secret. We dropped that check (2026-12-28). Every connection already goes through Cloudflare Access with a service token and logs in with the Deployment key, which SSH never sends to the server, so the check added little, while every new node needed a hand-copied key and one missing or stale line stopped the rollout. This replaces the host key part of [ADR 0001 on node identity](0001-monitoring-node-identity.md).

## Consequences

- A monitored node is its droplet name and the instance ID apply recorded. A replacement is still detected by its instance ID and held, as before.
- Apply trusts the regional tunnel to reach the right droplet. Whoever controls that path could answer in a node's place and receive that node's agent credentials, which only send heartbeats and telemetry. They would not get the Deployment key or a login.
- `MONITORING_KNOWN_HOSTS` is no longer read. The secret can be deleted once this is on `main`.

## Considered Options

- Trust a key on first use and pin it from then on: rejected, because apply keeps no private state between runs, and a rebuilt droplet would again need a person.
