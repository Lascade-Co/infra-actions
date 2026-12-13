# Swarm clusters advertise private addresses before enforcement

A Docker Swarm's members are declared as one group in their files (`swarm: cluster`, one `role: manager`), and the tool generates the Swarm ports between them only, which requires every member to be in one region and to advertise its private address. A Swarm still advertising public IPs is moved first: workers leave and rejoin with private advertise and data-path addresses, and the manager's address is changed by a hand-over (promote a worker, demote and rejoin the old manager on its private address, then demote the worker), because neither `--force-new-cluster` nor a daemon restart changes the raft address.

## Consequences

Each move costs a short outage of the manager's services. Shared-folder mounts (sshfs/NFS) between members must use private addresses too, or enforcement cuts them.
