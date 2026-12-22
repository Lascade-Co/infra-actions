# The tool is public, the data is private, and logs never leak

The tool and its workflows live in a public repo; droplet files, profiles and generated SSH config live in a private repo that dispatches to it. Logs in the public repo show only counts and pass/fail; the full plan is posted as a comment on the private pull request; nothing with names is uploaded as an artifact, cached or written to a job summary; job logs are sealed (see ADR 0014 in the shared `actions` repo). Runs happen only by dispatch from the private repo (or an admin), pinned to the dispatched commit, and apply is gated in workflow code.

## Consequences

Code, tests, docs and ADRs in the public repo use placeholders only (`app.example.com`, `<region>`), never real hostnames, IPs or account IDs.
