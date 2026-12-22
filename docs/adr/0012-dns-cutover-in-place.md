# DNS cutovers swap records in place, never delete-then-recreate

Moving a hostname to the tunnel edits the existing record (same name, saved first for undo) into the tunnel CNAME, rather than deleting it and creating a new one. Some zones have DNS-only wildcard records, so a name that briefly has no record of its own silently resolves to whatever the wildcard points at, and proxied CNAMEs from other domains break when the target moves (Cloudflare routes by Host). Before a cutover, every name pointing at the site is listed and added to the site's hostnames.

## Consequences

Each cutover is a deliberate, recorded human step until the record is owned by the tool.
