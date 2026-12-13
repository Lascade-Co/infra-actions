# Secrets never pass through the operator or the agent

Tool credentials (one token per provider, monitoring and chat keys) are stored in the secrets manager and synced to the workflow's secrets by a person; the tool reads them only inside the workflow and never prints them. Agents and admins working on the migration don't read, print or paste secret values: configs are inspected by key name only, and a person copies values when needed.

## Consequences

Sealed logs and filtered output are the norm; an accidental exposure is treated as a rotation item.
