# Managed tunnels are authoritative, with deletion guards

Tunnel ingress rules can't carry an ownership marker, so every rule in a tunnel listed in `account.yaml` belongs to the tool, and a rule no droplet file wants is deleted. To stop a bad change from emptying a tunnel, a run that would delete more than a set number of routes from one tunnel, or all of them, fails the check and the apply until that limit is raised in its own pull request.

## Considered Options

- Leave unknown rules alone: rejected, because stale routes then live forever and keep old origins reachable.
