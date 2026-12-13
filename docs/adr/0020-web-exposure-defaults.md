# Web exposure defaults: staging is staff-only, production is public with admin behind login

Staging sites sit entirely behind the staff login (`/: [staff]`), with explicit exceptions for machine callers (a service token or a fixed IP) and test devices reaching them over WARP. Production sites stay public, with the framework's admin path behind the staff login as a second factor; a public monitored health path is opened explicitly.

## Consequences

Webhooks from third parties to staging need an explicit `everyone` path for just that endpoint.
