# checks (B2): rules beyond the schema

These checks are pure functions that return `Diagnostic[]`. They never throw for a broken rule, never do I/O and never call apply code. Each diagnostic gets a stable `code`, the `file` (`droplets/<name>.yaml` or `workers/<name>.yaml`), the dotted `path` and, for a droplet file, the `droplet`, so the PR comment can point at the exact line. Errors make `check` fail and stop `apply`. Warnings and info are shown in the plan.

## What the loader already does (don't repeat it)

`src/core/loader.ts` handles everything inside a single file:

- the layout: `workers/` is optional and, when present, a folder that holds only `<worker name>.yaml` files (lowercase, `.yaml`, no subdirectories); a file named `workers` is an error too, or every Worker file would seem to be gone (`layout`). A `README.md` or `.gitkeep` under `droplets/`, `profiles/` or `workers/` is ignored;
- YAML (one document per file, no duplicate keys);
- the JSON Schema;
- name = file name;
- ports, CIDRs, `who` syntax (allow.tunnel: `everyone`, `ip:` and `token:` refused with what to write instead) and who-list entries (`ssh`, `web.access`, `owners`);
- `allow.tunnel[].route` only with a service token in `who` (`route-unused`; decision 38: people use WARP); the schema requires it with one;
- `web.access` paths: `"/"` is required (`web-access-root`); no two spellings of one path once lowercased and stripped of a trailing slash, as Access compares them (`web-access-duplicate`); no `*`, `%` or `//` (`web-access-path`: a wildcard changes what an Access path covers, and Access doesn't decode `%`);
- reserved `ssh-`/`vpc-` prefixes;
- a profile's `user_data` file, and account-internal references (a tunnel for every env region);
- through the schema: a missing or empty `ssh` list or who-list, an entry that is none of the who-list forms, and an empty or badly named group in `groups` (`staff` and `everyone` are not group names).

## What B2 must do

**`checkConfig(config)`** works offline and runs on every PR:

- **Naming.** Every droplet name is in an account zone (`flattenName` in `src/core/naming.ts`). No two names flatten to the same `ssh-` name.
- **Site hostnames and `allow.tunnel[].route`.**
  - Each must be a One-level name in an account zone (`isOneLevel`).
  - No hostname or route may be claimed by two files, or equal another droplet's name.
- **References.**
  - `profile` exists in `profiles/`.
  - `allow.droplet[].from` names a droplet file. Code `unknown-droplet`: this also covers removing a droplet that others still list.
  - A `droplet:<name>` caller in `web.access` (decision 39) names a droplet file, also `unknown-droplet`. A droplet without a file is listed with `ip:` instead. A droplet may name itself.
  - Every `service-token:<name>` (allow.tunnel) and `token:<name>` (who-lists) is a key of `account.cloudflare.service_tokens`.
- **Tunnel UDP.** `allow.tunnel` with `/udp` is only valid without a service token (`udp-with-service-token`). The message gives the reason: service tokens are TCP only (through the route); people reach a UDP port over WARP.
- **Tunnel people** (decision 38). Groups and emails in `allow.tunnel[].who` are checked like the other who-lists (unknown group, email outside `email_domain`, empty list). An `external_people` address is an error (`tunnel-external-person`): people come in over WARP, which only `email_domain` accounts can enroll.
- **Swarm.** At least one `role: manager` per cluster. All members agree on `encrypted_overlay`.
- **Who-lists** (`ssh`, decision 18, and `web.access`, decision 19). Each group must be a key of `account.yaml` `groups`, and each `ip:<name>` a key of `ip_groups`. Each email, in a list or in a group, must be in `account.yaml` `email_domain`: the part after `@` must equal it exactly (case-insensitive), so a subdomain or a look-alike suffix fails. **Exception, `web.access` only:** an outside address listed in `account.yaml` `external_people` (each added on purpose, so an outside person is a reviewed change to `account.yaml`); never in `ssh:` or `owners:`, and `external_people` may not hold an `email_domain` address (`external-in-domain`). Outside people sign in to Access with the emailed one-time PIN. Group emails are reported at their place in `account.yaml` (`groups.<name>[i]`). `everyone` stands alone in a list. `everyone`, `ip:` and `droplet:` are web only: an error in `ssh`. No group is named `staff` or `everyone`. An empty list or group is rejected again here, for configs built in code.
- **Owners** (decision 26). `owners:` is checked like the other who-lists (unknown group, email outside `email_domain`), and takes groups and emails only: `staff`, `everyone`, `token:`, `ip:` and `droplet:` are errors (`owners-not-person`). These are errors whether or not `account.yaml` has a `oneuptime` section.
- **Monitoring.** The rules for `monitoring:` live in `src/monitoring/resolve.ts`, and `checkConfig` reports what it finds. A service's root with no `owners:`, or with owners that don't resolve, is the error `monitoring-owners`. A droplet that doesn't opt in needs no owners. A Worker file's `monitoring:` is resolved the same way, as a service of its own, with these differences:
  - A check only the other kind of service can run, tuned in the file itself, is `monitoring-worker-check` (a droplet's agent checks on a Worker; `scheduled_job`, `worker_crash` and `schedule_removed` on a droplet). On a droplet, one that only the profile brings is dropped silently; on either kind, so is one the file switches off.
  - A Worker whose profile turns on an agent check or diagnostics is `monitoring-worker-profile`.
  - Traffic checks cover the file's `hostnames`; without any, tuning one is `monitoring-edge`.
  - The schema refuses `workloads`, `service`, `agent` and `diagnostics`.
- **CI and `/healthcheck/`.** A droplet with `web:` whose `ssh` has a `token:ci-*` entry and whose `web.access` has no `/healthcheck/` gets a warning: CI's post-deploy check would get the login.
- **404 on extra hostnames.** On a site whose `"/"` is `[everyone]` and that has extra hostnames, a path open without a login under a path that needs one gets a warning: the tunnel's 404 rule covers it too there.

**Worker files** (`workers/<name>.yaml`; `checkConfig`, offline):

- **The monitoring Worker** has no Worker file: monitoring manages it (`worker-reserved`).
- **Hostnames** (`hostname` and `proxies`, or the old `hostnames`). Each is in an account zone (`not-in-zone`); the bare zone name and names at any depth are allowed. None starts with `ssh-` or `vpc-` (`reserved-name`). None is claimed twice: by a droplet's name, site hostname or tunnel route, or by another Worker file, where the later file by name is reported (`hostname-claimed`). No Worker file, and no droplet name, site hostname or tunnel route, claims the monitoring Worker's hostname (`monitoring.worker.hostname` in `account.yaml`; `hostname-claimed`).
- **Access patterns** (`workers.ts`). Every hostname has a matching pattern (`worker-hostname-no-access`), and every pattern is the most specific match of at least one hostname (`worker-pattern-unused`).
- **The other of www and bare**, which `hostname` implies, is no claim: when another file lists it, it is that file's, without an error. It has the main address's rules, or those of a pattern that is exactly that name.
- **Proxies.** Every rule on one is `[everyone]` (`worker-proxy-login`). It may be on another site's domain, which is what proxies are for, but not a name another file has as its hostname, the other of www and bare or a proxy (`hostname-claimed`), nor `staging.<domain>` of any file or a name under it (`worker-proxy-staging`), old files included.
- **Staging.** For a file with `hostname`, no file may claim `staging.<domain>` or a name under it, nor share its domain (`worker-staging-claimed`); `<name>-staging` has no file (`worker-staging-reserved`) and is a valid Worker name (`worker-staging-name`); `staging.tokens` are keys of `cloudflare.service_tokens` (`unknown-service-token`). A file with the old `hostnames` reserves nothing.
- **The old `hostnames`** never stands beside `hostname` (`worker-hostname-both`, from the loader).
- **Previews.** `previews` needs `cloudflare.protect_worker_previews` (`worker-previews-no-login`), names only the file's own hostnames (`worker-previews-unlisted`), and no file claims a name one label under one of them (`worker-previews-clash`).
- **Who-lists.** `owners:` and every path of `access` are checked like a droplet's `owners:` and `web.access`, with the same codes (`external_people` and `droplet:` callers included). The loader checks `access` paths as it does `web.access` paths.

Problems that need the live account (a hostname attached elsewhere, a route, a taken name) are the `workers` module's: see [`src/workers/README.md`](../workers/README.md).

**`checkDesired(desired)`** runs after the droplets are observed:

- **Swarm members share one region.** A public advertise address can't be seen from the API; say so in the docs, don't guess.
- **`allow.droplet` across regions** gets a warning saying the caller's PUBLIC IP will be allowed (there is no VPC peering), and which IP that is.
- **A file with a `profile` for a droplet that already exists** gets an info diagnostic: the profile is ignored, because droplets are create-only.
- **A droplet in a region with no tunnel** gets a warning: it has no Cloudflare side.

**`checkChange(base, head, desired?)`** runs only with `check --base <dir>`, the PR's base checkout. The engine calls it after the droplets are observed and passes the head's desired state (its `unmanaged` list holds every droplet that has no file in the head):

- **A removed droplet file whose droplet still exists in DigitalOcean is an error** (`removed-droplet-exists`, decision 15). Retiring a droplet means deleting it by hand first (the tool is create-only), then merging the PR that removes its file. A renamed file counts as a removal, so the droplet must be renamed in DigitalOcean first.
- **If the droplets couldn't be read, a removed file is an error** (`removed-droplet-unverified`): the check fails safe.
- **A removed droplet file that other files still list in `allow.droplet`, or as a `droplet:` caller in `web.access` (decision 39), is an error** (`removed-droplet-referenced`). It is one diagnostic on the removed file, naming each referrer and its field. `checkConfig` also reports `unknown-droplet` on each referrer.
- **A removed file whose droplet is gone gets a warning** (`droplet-file-removed`). Its Cloudflare side is deleted on merge (SSH route, private name, site, tunnel routes, Access apps), along with its ssh config entry. The tool touches no OneUptime monitor.
- **A changed `profile` on an existing droplet gets an info diagnostic** (`profile-changed`): nothing happens.

**`checkMonitoringChange(base, head)`** (`src/monitoring/checks.ts`) also compares with the base. A changed owner set or service is the warning `monitoring-audience`, for droplets and Workers. Once a Worker is monitored, in the base or the head, a hostname that goes from one monitored service to another is the warning `hostname-moves`: the new owner's monitoring takes it over with the apply after this one at the earliest. Services that take hostnames from each other in a circle, such as a swap, are the error `hostname-swap`: split the change.

**`checkWorkerChange(base, head)`** (`workers.ts`, part of `checkChange`): a Worker file that is new or changed and still lists, under the old `hostnames`, a name that is neither its first one nor the www or bare form of it is the error `worker-hostnames-many`. An untouched file is left alone.

Swarm peers need no reference check. Membership is by cluster name, so every peer is a droplet file by construction. Removing one is covered by the rules above and by the manager rule in `checkConfig`.

## Diagnostic codes

| Code | Level | Where |
|---|---|---|
| `naming`, `name-collision` | error | `name` |
| `not-in-zone`, `not-one-level` | error | `name` (with `web`), `web.hostnames[i]`, `allow.tunnel[i].route` |
| `hostname-claimed` | error | each claimer except a droplet's own name; a Worker file's `hostname`, `proxies[i]` or `hostnames[i]`; each of these, a droplet's own `name` too, that is `monitoring.worker.hostname` |
| `worker-reserved` | error | `name` (a Worker file named like the monitoring Worker) |
| `not-in-zone`, `reserved-name`, `worker-hostname-no-access` (Worker files) | error | `hostname`, `proxies[i]`, `hostnames[i]` |
| `worker-hostname-both`, `worker-hostnames-many` | error | `hostnames` |
| `worker-proxy-login`, `worker-proxy-staging` | error | `proxies[i]` |
| `worker-staging-claimed` | error | `hostname` |
| `worker-staging-reserved`, `worker-staging-name` | error | `name` |
| `worker-previews-no-login` | error | `previews` |
| `worker-previews-unlisted`, `worker-previews-clash` | error | `previews[i]` |
| `worker-pattern-unused` | error | `access["<pattern>"]` |
| `unknown-profile` | error | `profile` |
| `unknown-droplet` | error | `allow.droplet[i].from`, `web.access["<path>"][i]` (`droplet:`), a Worker file's `access["<pattern>"]["<path>"][i]` |
| `unknown-ip-group` | error | `web.access["<path>"][i]`, a Worker file's `access["<pattern>"]["<path>"][i]` |
| `unknown-service-token` | error | `allow.tunnel[i].who[j]`, `ssh[i]`, `web.access["<path>"][i]`, a Worker file's `access["<pattern>"]["<path>"][i]` and `staging.tokens[i]` |
| `udp-with-service-token` | error | `allow.tunnel[i].port` |
| `route-unused`, `route-missing` (loader) | error | `allow.tunnel[i].route`, `allow.tunnel[i]` |
| `tunnel-external-person` | error | `allow.tunnel[i].who[j]` |
| `unknown-group` | error | `ssh[i]`, `web.access["<path>"][i]`, a Worker file's `access["<pattern>"]["<path>"][i]`, `owners[i]`, `allow.tunnel[i].who[j]` |
| `email-domain` | error | `ssh[i]`, `web.access["<path>"][i]`, a Worker file's `access["<pattern>"]["<path>"][i]`, `owners[i]`, `allow.tunnel[i].who[j]`, or `groups.<name>[i]` in `account.yaml` |
| `owners-not-person` | error | `owners[i]` (`staff`, `everyone`, `token:`, `ip:`, `droplet:`) |
| `monitoring-owners` (`src/monitoring/resolve.ts`) | error | `owners` |
| `monitoring-worker-check` | error | `monitoring.checks.<name>`, in a droplet or Worker file |
| `monitoring-worker-profile` | error | `monitoring.profile` (a Worker file) |
| `monitoring-edge` | error | `monitoring.checks.<name>` |
| `monitoring-domain` | error | `name`, `web.hostnames[i]`, a Worker file's `hostname`, `proxies[i]` or `hostnames[i]`; also a droplet name ending in `.worker.internal` |
| `monitoring-host-limit` | error | `web.hostnames`, a Worker file's `proxies` or `hostnames` |
| `ssh-missing` | error | `ssh` (empty list; the schema catches it first in a file) |
| `who-list-empty` | error | `web.access["<path>"]`, `allow.tunnel[i].who` (the schema catches it first in a file) |
| `everyone-mixed` | error | the list |
| `ssh-web-only` | error | `ssh[i]` (`everyone`, `ip:`, `droplet:`, `worker:`) |
| `worker-caller` | error | `web.access["<path>"][i]`, a Worker file's `access` (`worker:` that is not a site's staging Worker) |
| `group-empty`, `group-reserved-name` | error | `groups.<name>` in `account.yaml` (the schema catches both first in a file) |
| `ci-token-no-healthcheck` | warning | `web.access` |
| `login-zone-unknown` | error | `cloudflare.warp_zones[i]`, `cloudflare.login_zones[i]` in `account.yaml` |
| `worker-login-paths` | error | `access` in a Worker file (more paths with one list than an Access app takes) |
| `claude-connector` | error | `claude_connector`, `access` in a Worker file |
| `login-zones-gone` | warning | `cloudflare` in `account.yaml` (against the base) |
| `web-login-names-company` | warning | `web.access["<path>"]`, a Worker file's `access` |
| `web-access-under-404` | warning | `web.access["<path>"]` |
| `swarm-no-manager` | error | `swarm.role` of every member |
| `swarm-overlay-mismatch` | error | `swarm.encrypted_overlay` of the minority |
| `swarm-region` | error | `swarm.cluster` of members outside the main region |
| `cross-region-caller` | warning | `allow.droplet[i].from` |
| `profile-ignored` | info | `profile` |
| `region-without-tunnel` | warning | the file |
| `removed-droplet-exists`, `removed-droplet-unverified`, `removed-droplet-referenced` | error | the removed file |
| `droplet-file-removed` | warning | the removed file |
| `profile-changed` | info | `profile` |
| `monitoring-audience` | warning | `owners`, or `monitoring.service` of a linked droplet |
| `hostname-moves` | warning | the file of the new owner |
| `hostname-swap` | error | the file of each service that takes a hostname |

The codes that need the live Workers (`worker-not-found`, `worker-change-held`, `worker-no-dev-name` and the rest) come from the workers module: [`src/workers/README.md`](../workers/README.md#diagnostic-codes).

The loader keeps no YAML positions in `InfraConfig`, so these diagnostics have `file` and `path` but no `line`.

**Not checked:** a swarm member's advertise address. The API doesn't show it, so the tool can't tell whether a member advertises a public address. Check it by hand (`docker node inspect`).

## Inputs and outputs

- **Inputs:**
  - `InfraConfig` (`src/core/model.ts`);
  - `DesiredState` (`src/core/desired.ts`).
- **Output:** `Diagnostic[]` (`src/core/diagnostics.ts`).

Tests go in `test/checks/` and use fake data only.

## Port from

The infra-sync Worker has no such checks. It does have related rules:

- `src/config.ts` `parseWebConfig`: hostname claimed twice;
- `src/plan.ts`: duplicate and flattening collisions, one-level names.
