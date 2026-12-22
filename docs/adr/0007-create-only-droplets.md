# Droplets are create-only; destructive changes stay manual

The tool creates droplets from fixed profiles but never resizes, rebuilds or deletes one, and never writes a tag on an existing droplet. Retiring a droplet means deleting it by hand, then merging the removal of its file (whose apply cleans up the Cloudflare side, monitors and SSH config); removing a file while its droplet still exists fails the check.

## Considered Options

- Full lifecycle management by the tool: rejected, because a mistaken file change could destroy a server with data.
