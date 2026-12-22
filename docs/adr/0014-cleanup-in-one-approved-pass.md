# Cleanups are listed, approved, and done in one final pass

Nothing left over from the migration (droplets, snapshots, firewalls, DNS records, tunnels) is deleted when it is found: it goes on a cleanup list with why and what to do, and an admin approves each item; the approved items are executed together in one final pass after the migration. Retired droplets are destroyed after a backup or snapshot decision, not powered off, because the provider bills powered-off droplets the same.

## Consequences

Legacy firewalls emptied during enforcement stay in place (attached to nothing) until that pass, and their rules are recorded so they can be recreated.
