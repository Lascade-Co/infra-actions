# 1. Monitoring node identity: droplet name, checked by host key

Date: 2026-12-21. Status: accepted, except the host key check, which
[ADR 0021](0021-no-ssh-host-key-check.md) removed on 2026-12-28.

## Context

The monitoring agent installs over SSH on droplets that opt in through their droplet file. The infra
data repo is private and on GitHub's free plan, so it has no required reviews or branch protection to
lean on. DigitalOcean lets a name be reused: a droplet can be destroyed and rebuilt, or another one
created, under the same name, and it gets a new instance ID.

The earlier design wanted a reviewed instance ID in the opt-in, so apply would never act on an instance
just because it has the right name. In a repo without enforced review, a "reviewed" ID is no stronger
than any other edit, and every rebuild would need a hand-made change to the droplet file.

## Decision

- A monitored node is its droplet name. The opt-in carries no instance ID.
- The identity check is the SSH host key that a person reads from the DigitalOcean console and pins in
  the `MONITORING_KNOWN_HOSTS` secret. SSH never skips host-key checking, so no remote step reaches an
  instance whose key is not pinned.
- Apply records the instance ID it actually installed on (the `instanceIds` binding in the enrollment
  journal). That ID is recorded, not reviewed. The allowlist (`buildAgentAllowlist`) binds a name only
  when exactly one live droplet holds it.
- When the name later points at a different instance (a replacement node), the intended behaviour is to
  retire the old enrollment, revoke its coordinator credential, and install fresh, bound to the new
  instance, once the new host key is pinned. This version holds a replacement instead (see
  Consequences). Duplicate names, hidden IDs, frozen nodes, pending services and inactive droplets stay
  held, each with its own reason.

## Consequences

- The human identity check is now an edit of the `MONITORING_KNOWN_HOSTS` secret. A secret edit has no
  pull request and no review: whoever can edit the production environment's secrets decides which host
  is trusted.
- Once replacement support lands, a replacement whose host key has not been pinned yet will still fail
  SSH with a host-key error and stay held; apply never reuses the old enrollment on it.
- The durable binding remains the record of where an agent was installed, so cleanup and credential
  revocation still target the old enrollment, not whatever the name points at today.
- A replacement is held in this version, with the reason "replacement detected: recorded instance
  <old>, live instance <new>; held until replacement support lands". The applier and enrollment journal
  keep one enrollment per name, so they cannot yet retire one and install another under that name.
  Automatic retire-and-reinstall is planned as a follow-up. Until then, see "Replacement nodes" in
  docs/monitoring-rollout.md.
