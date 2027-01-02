> [!NOTE]
> This repository's CI output is sealed: job logs and artifacts are encrypted with the repo key ([ADR 0014](https://github.com/Lascade-Co/actions/blob/main/docs/adr/0014-keep-the-runner-public-and-seal-private-output.md)).
> Open runs at https://ci.lascade.com/?repo=infra-actions.
> Rules: [docs/sealed-output.md](https://github.com/Lascade-Co/actions/blob/main/docs/sealed-output.md).

# infra-actions

`infra-actions` holds the code and workflows that keep our infrastructure in step with a private data repo. It replaces the infra-sync Cloudflare Worker: droplet files become the input in place of DigitalOcean tags and `web-config.json`.

The principles behind it are recorded as [architecture decision records](docs/adr/README.md), and its terms in [CONTEXT.md](CONTEXT.md).

**Status:** phase B done and the workflows are in place (B8). Apply is live for the existing providers. The monitoring hookup (agent installs and Worker deploys, behind the `MONITORING_AGENTS_ENABLED` switch, see [Monitoring](#monitoring)) is built and tested against fakes of the APIs, and has not yet run against the real accounts. The switch takes effect: while it is exactly `true`, apply attaches installer grants and installs, upgrades and removes agents on opted-in nodes; leave it unset until the pilot is ready.

## Two repos

| Repo | Visibility | Holds |
|---|---|---|
| `Lascade-Co/infra` | private | **Data only.** `account.yaml`, `droplets/*.yaml`, `workers/*.yaml`, `profiles/*.yaml` with `profiles/user-data/*`, `monitoring/*.yaml`, `agent-releases/*.yaml`, and the `ssh-config` branch. Staff propose changes by pull request from a fork. Nothing in it is ever executed. |
| `Lascade-Co/infra-actions` (this repo) | public | **All code and workflows.** `infra` dispatches its pull requests (check) and its pushes to `main` (apply) here; each run is pinned to the dispatched `infra` commit. |

Because this repo is public:

- It contains no real hostnames, IPs, account ids or droplet names.
- Examples and test fixtures use `example.com`/`example.net`, RFC 5737 addresses (`192.0.2.x`, `198.51.100.x`, `203.0.113.x`), `10.0.0.x` and placeholder UUIDs.
- The CLI prints one line of counts and PASS/FAIL. Everything with names goes to a file, and only to a path given on the command line (`--out`, `--json`). The workflow posts the `--out` file as a comment on the private `infra` pull request. These files are never uploaded as artifacts, cached or written to the job summary (decision 7).
- `apply.yml` also passes `--sealed-log`: errors, failed and held rows with their reasons, and each write or failed API request (method, path, status and the API's own error; never a body or a credential). It is printed only into that step's sealed log, which staff read at `https://ci.lascade.com/?repo=infra-actions`. Never use the option in a step whose shell isn't `seal-bash` or `seal-bash-e`.
- Secrets come only from environment variables (below), and are never printed or written to files.

## How it works

There's no state file. The tool reads the live accounts, compares them with the files and plans the difference. It recognises its own objects by the `managed-by:infra-sync` marker, the same one the Worker uses, so it adopts what the Worker created. Tunnel routes can't carry a marker: the tunnels listed in `account.yaml` are the tool's alone, so every route in them is its own, and one no droplet file wants is deleted (decision 37).

```
infra checkout ──load+validate──▶ InfraConfig ──checks──▶ diagnostics
                                       │
DigitalOcean droplets ──observe──▶ desired state (files ⨝ droplets, defaults applied)
                                       │
         each module: observe ─▶ diff ─▶ plan ops ─▶ (apply only) apply
```

## Commands

| Command | Reads | Writes | Output |
|---|---|---|---|
| `validate <dir>` | the checkout only | nothing | the log line; with `--out`, the detail |
| `check <dir> [--base <dir>]` | the checkout and every API | nothing | the PR comment (`--out`) |
| `apply <dir> [--base <dir>]` | the checkout and every API | the live accounts, and `snapshot.json` on the snapshot branch (after a run with no blocking error) | the apply summary (`--out`) and Telegram |
| `drift <dir>` | the checkout and every API | `snapshot.json` on the snapshot branch | the drift report (`--out`) and Telegram |
| `export <out-dir> ...` | the Worker's settings, DigitalOcean (and Cloudflare zones) | `account.yaml` and `droplets/` in `<out-dir>` | the notes (`--out`) |

- **`validate`:** load and schema only. Makes no API calls and needs no secrets. With `--notify apply` or `--notify drift` (the workflows' secret-free first pass), a checkout that doesn't load also gets the load-failure alert on Telegram, as that run would send it; that needs `TELEGRAM_BOT_TOKEN` only.
- **`check`:** read-only, with one exception: in `oneuptime.mode: apply`, a passing check invites the owners the plan says are missing to the OneUptime project (decision 23), through a client that can send nothing else. Runs the checks, observes every API and plans. Its `--out` file is the PR comment: a headline that says what merging does, errors, and one table row per outcome, with the warnings, the exact changes and the report-only items folded under them ([`src/output/`](src/output/README.md)). With `--pr <number>`, and a Worker file for the Infra UI in the base, it links to a page there that draws each change. `--base` is a checkout of the PR's base: with it, the check also compares the two (a removed droplet file whose droplet still exists is an error, decision 15).
- **`apply`:** all-or-nothing (decision 16).
  1. Runs everything `check` runs. If any check, read or plan has an error, it writes nothing (a deferred error is the one exception: see the guard rails below).
  2. Creates droplets from their profiles, untagged (create-only: it never resizes, rebuilds or deletes one, and never writes a tag; decision 20).
  3. Waits for the new droplets' IPs, then plans again. The new plan must be as clean as the first, or nothing else is applied.
  4. Applies firewalls first, then Cloudflare, OneUptime (on-call policies; never invites) and the ssh config. Then comes monitoring: its agent changes are held unless the `MONITORING_AGENTS_ENABLED` switch is `true`, and then apply makes exactly the agent changes the plan shows (it works them out again from fresh reads first; a node whose change differs holds its own service, and every other service goes ahead). Workers (logins and hostnames) are last, so a failed Worker change stops nothing else. The first module that fails stops the run; the ones after it are skipped and the summary lists them as not applied. One exception: Workers are still applied when OneUptime, the ssh config or monitoring failed, because they need nothing from them, and so are the logins that wait for a key made there; the run still fails. With `oneuptime.mode: observe` the OneUptime step writes nothing. A deferred error (see the guard rails below) holds only its node and fails the run without stopping it.
  5. Sends the Telegram summary, also when apply was blocked or stopped.

  `--base` is the commit `main` was at before the push, so the decision-15 check also stops the apply. It catches a removed file only on the merge that removes it.
- **`drift`:** read-only, daily, apart from the droplet snapshot. Reports droplets with no file, hand-made changes (the plan's ops) and the GitHub token's expiry, sends the summary to Telegram, and writes the droplet snapshot (see "Safety rules").
- **`export`** (phase D, read-only): writes the infra-sync Worker's live state as `account.yaml` plus one droplet file per droplet the Worker manages (its own rule: a lowercase name under an account zone, in a region with a tunnel). Droplets with no tags at all are left out unless `--include-untagged`. See [`src/export/run.ts`](src/export/run.ts) for the inputs:

  ```sh
  node dist/cli.js export <infra-checkout> --worker <wrangler.toml> --web-config <web-config.json> \
    [--droplets <doctl compute droplet list -o json>] [--account-base <account.yaml>] \
    [--drafts <allow/swarm drafts.yaml>] [--frozen <name,...>] [--include-untagged] --out <notes.md>
  ```

  The Worker doesn't know what a droplet runs, so `repo` is the infra repo in every file: set the real one by hand. Each file gets `env` from the `env-*` tag (without exactly one such tag, add `env` by hand: the file doesn't load without it) and `ssh: [admins]` (the group holding `SSH_ADMIN_EMAILS`), and [`src/export/convert.ts`](src/export/convert.ts) writes the rest so that the plan shows no web change:

  | The Worker's | becomes |
  |---|---|
  | `web-staff` | `web.access`: `"/": [staff]` |
  | `web-public` | `"/": [everyone]`, plus each protected path (default `/admin`) as `[staff]` |
  | exception `allow: everyone` | `"<path>": [everyone]` |
  | exception `allow: {ips, service_tokens}` | `"<path>": [ip:<cidr>, ..., token:<name>, ...]` |
  | `ci-deploy` (env `E`) | `token:<E's CI token>` in `ssh:`, and `"/healthcheck/": [everyone]` when the droplet has a site |
  | `SSH_ADMIN_EMAILS` | `account.yaml` `groups.admins` |

  Paths keep `web-config.json`'s spelling (the existing Access apps' names embed them). A `ci-deploy` droplet without a site keeps the healthcheck bypass it has (the planner holds it; it does nothing without an Access app on its host). A `web-config.json` entry on a droplet with no web tag, or both web tags, is left out and listed in the notes, and so is any draft `allow:`/`swarm:` entry the schema or the checks reject. All inputs and outputs hold real data: keep them out of this repo.
- **Load failures:** when `apply` or `drift` can't load the infra data (bad YAML, a file failing the schema, `account.yaml` missing), the run fails before any API call and posts one short Telegram message: the run, the short commit and the number of errors per code (`schema 2, layout 1`), never file or droplet names. The chat id is read leniently from `account.yaml` (any file that parses and has `telegram.chat_id`), else from `TELEGRAM_CHAT_ID` in the environment; with neither, the message is skipped.

Options for every command: `--out <file>` (the detail report, markdown), `--json <file>` (the whole report as JSON, including provider ids and the rendered ssh config) and `--commit <sha>` (the `infra` commit the run is pinned to). Nothing is written unless a path is given. `--notify <apply|drift>` is for `validate` only (above).

The exit code is 0 for pass, 1 for fail (errors, failed stages, failed apply ops) and 2 for a usage error.

## Environment variables

| Variable | Used by | For |
|---|---|---|
| `CF_API_TOKEN` | cloudflare, workers | DNS, tunnels, Access apps, SSH targets, WAF custom rules, Gateway rules, the WARP include list; reading Workers, their custom domains and routes, device posture checks, and Pages projects (permissions below) |
| `CF_WORKERS_TOKEN` | workers (apply only) | attaching, moving and detaching Worker hostnames, making staging Workers, and writing their [keys](#staging) (permission "Workers Scripts Write"). Only a run with such a change needs it; `apply.yml` gives it to the Apply step only |
| `DO_TOKEN` | droplets, firewall | droplets (create, read), tags (read), firewalls (read, `firewall:create` and `firewall:update`) |
| `INFRA_GH_TOKEN` | sshconfig, snapshot, drift | the ssh-config and snapshot branches of the `infra` repo, and it reads and writes the `monitoring-state` branch. Not a stored secret: each workflow mints a short-lived token of the infra GitHub App (secrets `INFRA_APP_CLIENT_ID` and `INFRA_APP_PRIVATE_KEY`), limited to the `infra` repo. The App needs Contents, Pull requests and Commit statuses, read and write |
| `ONEUPTIME_API_KEY` | oneuptime | members, invites and on-call policies (when `account.yaml` has a `oneuptime` section); a Project Admin key, since the check adds team members |
| `ONEUP_ACCESS_CLIENT_ID`, `ONEUP_ACCESS_CLIENT_SECRET` | oneuptime | the Cloudflare Access service token in front of OneUptime |
| `MONITORING_CREDENTIAL_KEY`, `MONITORING_OTLP_TOKEN`, `MONITORING_OPERATOR_TOKEN`, `MONITORING_OPERATOR_READ_TOKEN` | apply (monitoring) | created by the one-time bootstrap: the key that derives node tokens, the telemetry key (the agents' and, for its site metrics, the monitoring Worker's), and write and read access to the Worker's operator API |
| `MONITORING_WORKER_TOKEN` | apply (monitoring) | a Cloudflare token (Workers Scripts edit only) that a person creates in the dashboard; deploys Worker versions |
| `MONITORING_SSH_KEY` | apply (monitoring) | the existing `ci-deploy-permanent` Deployment key (its private half is in the Infra Infisical project, synced to this repo's secrets) |
| `MONITORING_ACCESS_ID`, `MONITORING_ACCESS_SECRET` | apply (monitoring) | the `infra-monitoring` Cloudflare service token that lets the installer through Access |
| `MONITORING_AGENTS_ENABLED` | apply (monitoring); check and drift (plan only, so a pull request's plan shows what apply will do; drift has no base, so it shows every agent change held) | a repository **variable**, not a secret. Anything other than `true` holds every agent change and every new installer grant. Read once per run |
| `TELEGRAM_BOT_TOKEN` | apply, drift, `validate --notify` | the summary to `account.yaml` `telegram.chat_id`; skipped when either is missing |
| `TELEGRAM_CHAT_ID` | load-failure alert | optional fallback chat id when `account.yaml` is missing or unreadable; the workflows pass the repository **secret** `TELEGRAM_CHAT_ID` (a secret because GitHub prints each step's env in the public log and masks only secrets) |

The eight `MONITORING_*` secrets live in the `production` environment, with Infisical `/monitoring` as the source of record. Check and drift run without them. If one is missing, apply holds every agent change and names the missing input. Each secret's source and the bootstrap steps are in the [rollout runbook](docs/monitoring-rollout.md).

`validate` needs none. `check`, `apply` and `drift` need all but `TELEGRAM_BOT_TOKEN`, `CF_WORKERS_TOKEN` (above) and the `MONITORING_*` secrets; a missing one fails that module's read, and the run fails.

**Cloudflare token permissions.** `CF_API_TOKEN` (decision 14; `check` and `drift` only read with it) is used for everything but the writes of Worker hostnames and staging Workers, which have their own token, `CF_WORKERS_TOKEN`: its permissions are exactly "Workers Scripts Write". Tried with real tokens on 2026-12-24: that one permission attaches and detaches a hostname, and needs no zone permission; the two read permissions below list what they should. API names; the dashboard shows "Write" as "Edit". The rows above Zone WAF are carried over from the infra-sync Worker's setup, which noted that the OpenAPI schema names no group for infrastructure targets (Zero Trust Write comes from a changelog):

| Scope | Permission | For |
|---|---|---|
| Account | Access: Apps and Policies Write | Access apps (sites, `ssh-`, tunnel routes, SSH access sets), inline policies |
| Account | Zero Trust Write | infrastructure targets; Gateway rules (decision 38): listing every rule (Zero Trust Read or Write) and creating, replacing and deleting the tool's `infra-sync: warp …` rules (Zero Trust Write) ([Gateway rules API](https://developers.cloudflare.com/api/resources/zero_trust/subresources/gateway/subresources/rules/)). Without it the Gateway read fails: an error in the check, and nothing is applied. |
| Account | Zero Trust Write (the same) | the WARP include list of the default device profile, for [staging addresses](#staging): read and replaced as one list (`GET` and `PUT /devices/policy/include`). Cloudflare's API schema names this permission for the write; it names none for the read. Read in every run with Worker files or [`warp_zones`](#web-access-rules), written only for staging and those zones |
| Account | **Access: Device Posture Read** | finding the posture check that says a device is on our WARP (`GET /devices/posture`). Cloudflare's docs name the permission but not which one this request takes, so try the read with the real token first: Zero Trust Write may do. Used under the same condition, and once `cloudflare.login_zones` leaves a zone out; without it only staging and those logins are held (`staging-unread`, `web-login-held`) |
| Account | Cloudflare Tunnel Write | tunnel configurations (read and written as one document) |
| Zone, all zones | DNS Write | `ssh-`, `vpc-` and site records; the placeholder record of a Worker's second name; reading every record |
| Zone, all zones | Zone Read | listing the zones (and their plan, for the WAF rule limit) |
| Zone, all zones | **Zone WAF Write** ("Zone WAF: Edit" in the dashboard) | the WAF custom rule that blocks encoded slashes (decision 21): reading each zone's `http_request_firewall_custom` entry point ruleset, adding, changing and deleting the tool's one rule. Cloudflare's docs list Zone WAF Read or Write for the read and Zone WAF Write for the writes ([custom rulesets](https://developers.cloudflare.com/waf/custom-rules/custom-rulesets/), [permission names](https://developers.cloudflare.com/fundamentals/api/reference/permissions/)). Without it every zone's WAF read fails: an error in the check, and nothing is applied. |
| Account | Access: Organizations, Identity Providers, and Groups Read | finding the Google Workspace provider of a [sign-in for Claude](#a-sign-in-for-claude) (`GET /access/identity_providers`), read only when a file has `claude_connector`. Cloudflare's API schema also accepts Zero Trust Write, which this token has; not tried with the real token yet |
| Account | Workers Scripts Read | listing Workers, their custom domains and their routes ([Worker files](#the-worker-file)); used only once the repo has a Worker file or `protect_worker_previews` |
| Account | **Access: Service Tokens Write** | the [keys of staging Workers](#staging) (`worker:<name>` in a who-list): listing, making, renaming, renewing and deleting the service tokens `infra-sync: worker <name>-staging (…)`. Cloudflare's API schema names it, or Zero Trust Write, for the writes, and also the Read forms for the list; not tried with the real token yet. The list is read in every run with Worker files, the rest used only for such keys. Without it those keys and the logins that name them stay as they are (`worker-key-unread`), and nothing else is held |
| Account | Workers Scripts Read (the same) | the names of a staging Worker's secrets and Preview settings; Cloudflare gives no values back |
| Account | Pages Read | the drift report's list of Pages projects; used only under the same condition |

## Modules

| Module | What it manages | Notes |
|---|---|---|
| `checks` (B2) | rules beyond the schema: names in an account zone, references between files, who-lists (groups, service tokens, email domain, web-only entries, `allow.tunnel` people), owners, monitoring settings, UDP with service tokens, swarm rules, removed files | pure; errors block check and apply |
| `droplets` (B4) | creates droplets from profiles, untagged | create-only; never writes a tag (decision 20) |
| `cloudflare` (B1) | SSH targets and one SSH Access app per access set, private (`vpc-`) names, sites (DNS, tunnel routes, Access apps), `allow.tunnel` service-token routes and one Gateway WARP rule per `allow.tunnel` port with people (decision 38), one WAF custom rule per zone that blocks encoded slashes (decision 21) | port of the Worker's reconcile; delete guard rails; UDP routes and port ranges are reported, not built |
| `workers` | custom domains of Cloudflare Workers and the Access apps in front of them (`infra-sync: worker …`), each site's staging Worker with its lock (`infra-sync: staging …`) and WARP entries, and the one login on every Worker preview | what `workers/<name>.yaml` asks for ([The Worker file](#the-worker-file)); never deploys a Worker's code, but for a staging Worker's first placeholder; runs last; see [`src/workers/README.md`](src/workers/README.md) |
| `firewall` | DigitalOcean rules implied by `allow:`, `swarm:` and tunnel access | creates and updates [one managed firewall per droplet](src/firewall/README.md); never deletes or detaches one |
| `oneuptime` (B5, F1) | for each owner set of an opted-in monitoring service, three on-call policies: Critical (owners, then `admins` after 15 minutes, repeating), Major and Minor; owners invited to the project from the check | no monitors: the tool never lists or writes one; `oneuptime.mode: observe` reports changes without writing; owned policies are never deleted, only reported; nobody is ever removed from the project |
| `sshconfig` (B6) | the generated ssh config and its README on the `ssh-config` branch | the branch holds nothing else |
| `monitoring` | agent installs, upgrades and removals, the monitoring Worker's versions and the installer SSH grant, based on each node's effective monitoring settings | runs after the ssh config; agent changes need `MONITORING_AGENTS_ENABLED=true`, otherwise they are held; see [Monitoring](#monitoring) |
| `snapshot` | `snapshot.json`: every DigitalOcean droplet (name, region, IPs, size, tags, whether it has a file) on the `snapshot` branch, for the Infra UI | written by `apply` (after a run with no blocking error: one that failed only on deferred errors still writes it) and `drift`; commits only when the droplets changed; see [`src/snapshot/README.md`](src/snapshot/README.md) |
| `monitoring-state` (branch of `infra`) | Monitoring state: what apply remembers about installed agents and Worker versions | written only by apply; never holds a secret; created by the bootstrap; the PR check fails a pull request into it |
| `output` (B7) | the log line, PR comment, apply summary, drift report and Telegram | |

See the module READMEs for API calls and diagnostics, and the links under [Monitoring](#monitoring) for rollout and paging.

## The droplet file

There's one file per droplet: `droplets/<droplet name>.yaml`. The name is the domain the droplet serves (a lowercase name in one of the account's zones) and must equal the file name. The schema is in [`schema/droplet.schema.json`](schema/droplet.schema.json). Editors that support `yaml-language-server` can use it with:

```yaml
# yaml-language-server: $schema=https://raw.githubusercontent.com/Lascade-Co/infra-actions/main/schema/droplet.schema.json
```

```yaml
name: shop.example.com          # = file name; ssh-shop.example.com and vpc-shop.example.com are derived
description: Storefront
repo: https://github.com/example-org/shop  # what it runs: our repo, or the upstream project; required
profile: ubuntu-6               # only for droplets the tool creates; adopted droplets have none
env: prod                       # prod | staging | internal: the region of a droplet the tool creates
frozen: false                   # true: plans show its changes, apply skips them (except SSH access, below)
ssh: [admins, someone@example.com, token:ci-prod]  # required who-list: who may SSH in, always as ubuntu
owners: [shop-team]             # who is paged for its monitoring service: groups and emails only; required with monitoring:

web:                            # the site, through the tunnel (replaces web-staff/web-public + web-config.json)
  origin: http://{ip}:80        # default https://{ip}:443 (certificate not checked)
  hostnames: [shop.example.net] # extra one-level hostnames; they get the same rules (see below)
  access:                       # path -> who-list; "/" is required
    /: [everyone]               # public site: no login on the site itself
    /admin: [staff]             # needs the staff login (404 on shop.example.net)
    /webhooks/payments: [everyone]
    /api/partner: [ip:198.51.100.0/24, token:uptime]
    /healthcheck/: [everyone]   # CI's post-deploy check, on shop.example.com only

allow:                          # who may reach this droplet: its firewall lets in nothing else
  droplet:                      # other managed droplets
    - from: worker.example.com
      ports: [8080/tcp]
      note: queue worker calls the internal API
  tunnel:                       # one port each, through Cloudflare (decision 38)
    - route: shop-db.example.com  # only with a service token: the hostname the tokens use
      port: 5432/tcp
      who: [service-token:etl, shop-team]  # people over WARP (a Gateway rule), tokens through the route
    - port: 9100/udp              # people only: no route; /udp only without tokens
      who: [staff]
  ip:                           # fixed outside addresses that can't use Cloudflare
    - from: 192.0.2.10
      ports: [5432/tcp, 9000-9001/tcp]

swarm:                          # Docker Swarm membership; the tool derives the all-pairs rules
  cluster: jobs
  role: manager                 # manager | worker (default)
  encrypted_overlay: false      # members must agree
```

Only `name`, `repo`, `env` and `ssh` are required. A minimal adopted droplet is `name: build.example.com`, `repo: https://github.com/example-org/build`, `env: prod` and `ssh: [admins]`. For a droplet the tool creates, `env` also picks the region. `env` can't change on a monitored droplet in place: remove its `monitoring:` first, let the removal finish, and add it back in a later change. The tool writes no DigitalOcean tags (decision 20): existing tags stay as they are. A droplet that opts in to [monitoring](#monitoring) as a service of its own also needs `owners:`. `firewall:`, `web.health_path` and `web.health_accept_app_404` are deprecated: files that still have them load, and they are ignored. Every droplet with a file has its [firewall enforced](src/firewall/README.md).

`repo` is a GitHub repo's address, exactly `https://github.com/<owner>/<repo>`: no `.git`, trailing slash or path after it. It names what the droplet runs: our own repo, else the upstream project of software we only host, else the infra repo. Only its format is checked, not that the repo exists. It changes nothing in the plan. A Worker file's `repo` follows the same format.

A new droplet name or site hostname must not already be in use in Cloudflare by something the tool didn't create: an Access app, or a DNS record other than one pointing at the droplet itself (an A/AAAA record to its public IP, or a CNAME to its own name or site hostnames). Otherwise the check fails with `hostname-taken`, but only for names the pull request introduces. A droplet about to be created has no IP yet, so any such record counts, with or without a site. The name of an existing droplet without a site isn't checked at all: the tool writes nothing there, so adopting it never fails. Wildcard records never count. Names already on `main` only warn, so a change made in the dashboard can't block applies. The block lasts only for the push that introduces the name: a later push no longer counts it as new, so the name then gets today's warning and is skipped. The check also can't fire without a base: an apply with no `before`, a base that doesn't load, or an apply run superseded by a newer push (that run applies nothing, and the newer push's base already has the name). In those cases nothing is blocked.

### Who-lists

`ssh:`, each `web.access` path and each `allow.tunnel` entry take the same kind of list:

| Entry | Who | In `ssh:` | In `web.access` | In `allow.tunnel` |
|---|---|---|---|---|
| `admins` (a group) | the emails of `account.yaml` `groups.admins` | yes | yes: one Allow policy with the people | yes: over WARP, the people's emails in the Gateway rule |
| `someone@example.com` | that person (must be in `account.yaml` `email_domain`) | yes | yes: in the same Allow policy | yes: over WARP |
| `staff` | anyone with a staff login | yes: every address in `email_domain` | yes: the reusable "staff" Access policy (WARP sign-in kept) | yes: over WARP, any address in `email_domain` (wins over groups and emails in the same entry) |
| `everyone` | anyone, no login | **no** (error) | yes: no app on `/`, a Bypass app on any other path; must stand alone | **no** (error) |
| `token:<name>` | a machine with that Access service token (`account.yaml` `cloudflare.service_tokens`) | yes: Service Auth on the droplet's `ssh-` route (it still logs in with its own key); never in the infrastructure app | yes: Service Auth | written `service-token:<name>`: Service Auth on the entry's `route:` |
| `ip:<address or CIDR>` | callers from that range | **no** (error) | yes: a Bypass for that range | **no** (error: use `allow.ip`) |
| `ip:<name>` | callers from the ranges listed under that name in `account.yaml` `ip_groups` | **no** (error) | yes: the same Bypass, with every range of the group | **no** (error) |
| `droplet:<name>` | a **droplet caller**: another droplet file, by its public addresses (decision 39) | **no** (error) | yes: a Bypass for its public IPv4 (/32) and, when it has one, IPv6 (/128) | **no** (error) |
| `worker:<name>-staging` | the staging Worker of `workers/<name>.yaml`, with a [key of its own](#staging) | **no** (error) | yes: Service Auth for its token, once the Worker has the key | **no** (error) |

A group can't be named `staff` or `everyone`. The checks fail on an unknown group, IP group or token, an email outside `email_domain`, an empty list, `everyone` with other entries, `everyone`, `ip:`, `droplet:` or `worker:` in `ssh:`, a `droplet:` that names no droplet file (`unknown-droplet`), a `worker:` that isn't the staging Worker of a file with a `hostname` (`worker-caller`; a live Worker can't be a caller), and `everyone`, `ip:`, `droplet:`, `worker:` or an `external_people` address in `allow.tunnel` (people there come in over WARP, which only `email_domain` accounts can enroll).

### Web access rules

`web.access` maps a path to who may reach it (decision 19). A path covers everything under it and the most specific path wins; `/` is required. Each path is one Access app on each hostname:

- `"/"`: `[everyone]` means no app (a public site; it needs no path with a login: it gets its route and CNAME like any other site); anything else is the whole-site app `infra-sync: web <host>`;
- a path whose list has a person (`staff`, a group, an email) is `infra-sync: web-admin <host><path>`, and it needs a login;
- a path open without one (`everyone`, `token:`, `ip:`, `droplet:`, `worker:`) is `infra-sync: web-exception <host><path>`.

**Droplet callers** (`droplet:<name>`, decision 39). Another droplet can call a site through Cloudflare by name. A request through Cloudflare carries the caller's public address, never its private one, so the tool puts that droplet's public IPv4, plus its public IPv6 when DigitalOcean reports one, in the path's Bypass, next to the `ip:` ranges. Only droplet files can be named. Use `ip:` for anything else. A pull request that removes a file a `web.access` still names fails (`removed-droplet-referenced`).
- A caller the same apply creates is "known after create". The site's apps, route and CNAME wait for the re-plan after the droplets are up, so a route never goes up before its gating app.
- A caller with no address (its droplet is gone, several droplets share the name, or it has no public IPv4) is left out with a warning, and the rest of the rule is built. If that leaves the rule with nobody, its app gets a single Block-everyone policy (`infra-sync: web nobody`): the path stays closed and a dead caller's old address leaves the bypass.
- The addresses are copied when apply runs. If the caller's address changes, for example because it was destroyed and recreated, the daily drift report shows the update, and the next apply makes it.

A list that mixes them is one app with up to four policies, in this order: Bypass for the IP ranges, Service Auth for the tokens, the reusable staff policy, one Allow policy for the groups' and emails' people. People get in on their Cloudflare One (WARP) session when the list has a person. The apps open without a login are created before the ones that keep people out, so a webhook never gets the login in between; under `"/": [everyone]`, a token or IP path keeps everyone else out and is created with them.

**Extra hostnames** (`web.hostnames`) get the same rules, with two exceptions. On a site whose `/` is `[everyone]`, a path that needs a login answers **404** in the tunnel on the extra hostnames (no Access app, so a brand domain never shows the staff login page), a list that mixes people and tokens included. And `/healthcheck/: [everyone]` (CI's post-deploy check) is the bypass app `infra-sync: healthcheck <droplet>` on the droplet's own name only. Paths open to `everyone`, `token:` or `ip:` work on every hostname.

**Logins over WARP, zone by zone.** Two settings in `account.yaml` change how people get in. Without them every login works as above, and the tool reads and writes nothing for them. Both apply to the addresses of droplets and of Workers.

```yaml
cloudflare:
  warp_zones: [example.net]     # people reach the logins of these zones over WARP
  login_zones: [example.com]    # only these zones keep the login page
```

- **`warp_zones`.** Whoever a list lets in also gets in with their own WARP device, without signing in: nothing has to be added to the list. For that, requests have to go through WARP, so each address of these zones whose `/` isn't `[everyone]` gets an entry in the WARP include list, with the description `infra-sync: login`, unless an entry such as `*.example.net` covers it already. It goes with the address, once no login there asks for a WARP device any more (for a Worker's address that is the run after its login changed). Every other entry stays, and the list is read right before each write, so don't edit it by hand while an apply runs. A new entry takes about a minute to reach a device. On the same addresses a browser's CORS preflight (`OPTIONS`) gets past the logins that are for people; the site's own CORS rules still decide.
- **`login_zones`.** A zone may stay in it for good, such as the company's own or one whose system may show the company's name; it needn't become empty. On every zone that is not in it, a list whose only people are `staff` has no login page. A device on our WARP gets in, `ip:` and `token:` entries work as before, and anyone else gets a 401 with no redirect, so nothing there names the company. These zones are over WARP without being in `warp_zones`; the page goes only once the address is on the WARP list. For the minute or so until devices know of it, they get the 401 as well. The plan warns for each address that loses its page (`web-login-page-gone`).
- **A group or a single person** needs the page, and keeps it everywhere. In a zone outside `login_zones` that is the warning `web-login-names-company`.
- **Without a page the site isn't told who the person is.** A backend that signs people in by the email from the login needs `login: true` in its droplet's `web:`, which keeps the page on all its addresses. A backend whose `/admin` works that way needs nothing when people open the admin on the server's own address, in a zone that keeps the page: that is where the admin is. On its other addresses `/admin` then refuses everyone.
- **A device on WARP stands for staff** only as long as nobody else can enrol one. The tool reads the enrolment's own policy; when it lets in anyone but the company's people, every login gets its page back, or keeps it, until the enrolment is corrected; when it can't be read, the logins without a page are left as they are. Either way `web-login-enrolment` says so: an error on the pull request that takes a page away, a warning after. When someone leaves, take their device out of WARP too. It also needs exactly one device posture check of type `gateway`, and the device settings must be readable; otherwise those addresses are left as they are (`web-login-held`).
- **To undo it,** put the zones back into `login_zones`, and take them out of `warp_zones` but leave the key there, even if empty: with neither key the tool no longer looks at what it made (the warning `login-zones-gone`).

**How Cloudflare matches paths.** [Cloudflare's documentation](https://developers.cloudflare.com/cloudflare-one/access-controls/policies/app-paths/) says only this much: an app covers the paths under its own ("If no separate, specific rule is set for `dashboard.com/eng/exec`, it will inherit any rules set for `dashboard.com/eng`"); the more specific app wins; a `*` in a path changes what it covers (`example.com/alpha/*` covers `/alpha/one` but not `/alpha`); query strings and `#` are not supported. It does not say whether `/admin` also matches `/administrator`, nor how case and a trailing slash are compared. Requests to live sites (2026-11-19, read-only) showed:

- an app on `host/admin` covers `/admin`, `/admin/` and `/admin/x`, and **not** `/administrator` or `/adminfoo` (whole path segments, as this tool assumes everywhere);
- it covers `/ADMIN` and `/Admin/x` too: Access compares paths without case. The tool compares them the same way, so `/Admin` and `/admin/` are the same path (an error if both are listed);
- a percent-encoded slash (`/admin%2Fx`, `/admin%2fx`) or backslash (`/admin%5Cx`) is **not** covered: it reaches the origin, which may decode it as `/admin/x`. Nothing in Access can match it, so the tool blocks such requests with a WAF custom rule (decision 21, below).

So the loader rejects what would make a rule mean something else: `*` (a wildcard), `%` (Access doesn't decode), `//`, and two spellings of one path. The tunnel's 404 rule on extra hostnames is a regular expression on the path as written (`^/admin(/.*)?$`), and cloudflared matches it with case, so on an extra hostname `/ADMIN` would reach the origin (inferred from the regex, not observed: the probe could not tell the tunnel's 404 from the origin's). A path open without a login under a path that answers 404 there is 404 there too (a warning).

**Encoded slashes are blocked (decision 21).** Every hostname with a path-level login app (a path other than `/` whose list has a person: `staff`, a group or an email; in `web.access`, in a [Worker file's](#the-worker-file) `access`, or on a live Worker login as below) is in its zone's one WAF custom rule `infra-sync: block encoded slashes`, which blocks a request whose path contains `%2F` or `%5C` in any case:

```
(lower(http.host) in {"a.example.com" "b.example.com"}) and (lower(raw.http.request.uri.path) contains "%2f" or lower(raw.http.request.uri.path) contains "%5c")
```

- **Which hostnames:** the droplet's own name; its extra hostnames only when `/` is not `[everyone]` (on a public site those paths answer 404 in the tunnel there, with no Access app). A frozen droplet's hostnames are left out (frozen means no change). Worker hostnames are in it at any depth, the bare zone name too. One in an unfrozen Worker file goes by that file alone. Any other (gone from the files, or in a frozen Worker's) stays while a live `infra-sync: worker …` app on one of its paths below `/` lets people log in, so a login that is kept doesn't lose the block. That includes one the pull request removes: the rule is written before the detach, which may fail, so the hostname leaves the rule in the next run. The query string is not part of the path, so `?next=%2Fadmin` is never blocked.
- **Ownership:** the rule is the tool's by its exact description. Every other custom rule in the zone is left alone. A new rule is added first in the zone's list (no earlier `skip` rule can bypass it); a zone with no custom rules gets its entry point ruleset created with only this rule. A zone with no such hostname has no rule (the tool's is deleted).
- **Limits:** Free zones have 5 custom rules (Pro 20, Business 100, Enterprise 1,000), counted over every rule of the phase. A zone already at its limit gets a conflict warning and a report op instead, and an expression over 4,096 characters too. The PR comment shows the rule with the hosts as its detail.
- **Reads:** a zone whose custom rules can't be read (for example a token without Zone WAF: Edit) is an error: the check fails, still posts its comment, and the apply writes nothing.

What Cloudflare documents, and what was inferred (checked 2026-11-19):

- `http.request.uri.path` is just "the URI path of the request" ([field](https://developers.cloudflare.com/ruleset-engine/rules-language/fields/reference/http.request.uri.path/)). With "Normalize incoming URLs" on (the default), WAF custom rules and Access see the normalized URL ([settings](https://developers.cloudflare.com/rules/normalization/settings/)). Normalization decodes only unreserved characters (letters, digits, `-` `.` `_` `~`), uppercases percent-encodings and turns literal backslashes into slashes ([how it works](https://developers.cloudflare.com/rules/normalization/how-it-works/)). Cloudflare "follows RFC 3986, which specifies that `%2F` should not be automatically normalized to `/`" ([encoded slash example](https://developers.cloudflare.com/rules/transform/examples/normalize-encoded-slash/)). That `%5C` stays encoded is an inference from the same rules, not a stated one.
- `raw.http.request.uri.path` "preserve[s] original request values" (it "may include some basic normalization done by Cloudflare's HTTP server") ([field](https://developers.cloudflare.com/ruleset-engine/rules-language/fields/reference/raw.http.request.uri.path/)). The rule matches it, so a change to the normalization settings can't turn it off. Cloudflare's own `%2F` example matches `lower(raw.http.request.full_uri) wildcard "*%2f*"`.
- `contains` is case-sensitive and `matches` (regex) needs a Business or Enterprise plan ([operators](https://developers.cloudflare.com/ruleset-engine/rules-language/operators/)); custom rules on Free and Pro have no regex ([custom rules](https://developers.cloudflare.com/waf/custom-rules/)). So the path is lowercased with `lower()` ([functions](https://developers.cloudflare.com/ruleset-engine/rules-language/functions/)) and tested with `contains`. An expression is at most 4,096 characters ([expressions](https://developers.cloudflare.com/ruleset-engine/rules-language/expressions/)).
- **The host:** the docs don't say whether `http.host` is lowercased (its [field page](https://developers.cloudflare.com/ruleset-engine/rules-language/fields/reference/http.host/) only says it holds the client's `Host` header), and Access matched a mixed-case `Host` in the probe. So the rule compares `lower(http.host)`, which is right either way. Both pieces are documented: `lower(http.host) == "www.cloudflare.com"` is the example for `lower()` ([functions](https://developers.cloudflare.com/ruleset-engine/rules-language/functions/)), and a function result on the left of an inline list is the example `all(len(http.request.uri.args["filter"][*])[*] in {3 4})` ([values](https://developers.cloudflare.com/ruleset-engine/rules-language/values/)).
- **API** ([create custom rules via API](https://developers.cloudflare.com/waf/custom-rules/create-api/)): `GET /zones/{zone}/rulesets/phases/http_request_firewall_custom/entrypoint` ([view](https://developers.cloudflare.com/ruleset-engine/rulesets-api/view/)), 404 when the zone has none, then `POST /zones/{zone}/rulesets` with `kind: zone` and that phase ([create](https://developers.cloudflare.com/ruleset-engine/rulesets-api/create/)). Otherwise one rule at a time, never a `PUT` of the whole ruleset: `POST …/rulesets/{ruleset}/rules` (added at the end unless `position` says otherwise, [add](https://developers.cloudflare.com/ruleset-engine/rulesets-api/add-rule/)), `PATCH …/rules/{rule}` ([update](https://developers.cloudflare.com/ruleset-engine/rulesets-api/update-rule/)) and `DELETE …/rules/{rule}` ([delete](https://developers.cloudflare.com/ruleset-engine/rulesets-api/delete-rule/)).
- A read-only probe of a live public site (2026-11-19): `/admin/` got the Access login; `/admin%2Fx` and `/admin%2fx` were answered by the origin (a redirect to its own login); `/admin%5Cx` got the origin's 404. A mixed-case `Host` got the Access login on `/admin/` and the origin on `/admin%2Fx`.

**For staff: common changes.**

```yaml
# An internal tool: only staff, with a webhook open to its sender.
web:
  access:
    /: [staff]
    /webhooks: [everyone]
```

```yaml
# Only one team, plus an outside checker's service token.
web:
  access:
    /: [shop-team, token:uptime]
```

```yaml
# A public site with an admin area for two people.
web:
  access:
    /: [everyone]
    /admin: [alice@example.com, bob@example.com]
```

```yaml
# CI deploys to it (production): its token in ssh, its check after a deploy.
ssh: [admins, token:ci-prod]
web:
  access:
    /: [staff]
    /healthcheck/: [everyone]
```

The check warns when `ssh:` has a token whose name starts with `ci-` and the site's `web.access` has no `/healthcheck/`.

### Tunnel access (`allow.tunnel`, decision 38)

Each entry opens one port of the droplet (`8443/tcp`, `9100/udp`; no ranges) to a who-list:

- **People** (`staff`, groups, emails) come in over WARP, straight to the droplet's private address. The tool keeps one Gateway network allow rule per droplet and port, `infra-sync: warp <droplet> <port>/<protocol>`. Its traffic is `net.dst.ip in {<private ip>} and net.dst.port == <port> and net.protocol == "<tcp|udp>"`. Its identity is `identity.email in {"a@example.com" "b@example.com"}` (groups expanded), or, when the entry has `staff`, `identity.email matches "^[^@]+@example[.]com$"` for the account's `email_domain`: Gateway has no email-domain selector, and its documented way to allow an organisation is this regex. Entries of one droplet on the same port share the rule (their people are joined). A rule never goes out without an identity: an entry whose groups resolve to no one keeps the rule it has, with a warning.
- **Service tokens** (`service-token:<name>`) come in through `route:`, a hostname with a tunnel route (`tcp://<private ip>:<port>`), a CNAME and an Access app `infra-sync: tunnel <route>` for those tokens only. `route:` is required when the list has a token and is an error (`route-unused`) when it has none. An entry that loses its tokens loses its route: the CNAME, tunnel route and app are deleted like any other route no file wants (behind the delete guard). Tokens are TCP only, so `/udp` with a token is an error.
- **The firewall** admits the region's tunnel connector on the port either way: WARP traffic to the private address also arrives from the connector.

**Placement.** Gateway evaluates network rules from the lowest precedence up, and the account has a hand-made default deny on the private ranges. The tool finds that rule by what it does, not by its name: enabled, action block, network filter only, no identity or device posture, destination ranges (`net.dst.ip` or `ip.dst`) covering the private address of every droplet that gets a WARP rule. Its rules go just above it: a rule keeps its precedence while it is below the deny and no other rule has it; a new or misplaced rule gets the highest free value below the deny (never one any existing rule has). If no such deny rule exists, or more than one does, the check fails and nothing in Gateway changes. With no `allow.tunnel` people anywhere, no deny rule is needed.

**Ownership.** Only Gateway rules whose name starts with `infra-sync: warp ` are created, updated or deleted; every other rule (the hand-made allow and deny rules included) is only read. Taking over the hand-made rules is a later, separate change. A Gateway read that fails is an error: the check fails and the apply writes nothing. Deletes follow the Cloudflare delete guard.

**WARP session on Access apps.** The tool's `ssh-` route apps, like its site and admin apps, have `allow_authenticate_via_warp` on, so an enrolled device gets in without the login page. Hand-made self-hosted apps that let people in (an allow policy) with it off or unset are listed as notes (`cloudflare-warp-session-off`), never changed.

### SSH access

`ssh:` is the droplet's SSH access list (decision 18), a who-list (above): at least one entry. People on the list log in as `ubuntu` only. Root is reached only through the DigitalOcean web console. The checks fail (and block the apply) on a missing or empty list, an unknown group or token, an empty group, an email outside `email_domain` (in a droplet file or in a group), and `everyone` or `ip:`.

In Cloudflare, the droplets that resolve to the same people (groups expanded, emails lowercased, sorted, deduplicated; `staff` as every address in `email_domain`) share one Access for Infrastructure app, `infra-sync: SSH <set id>`. Each droplet's infrastructure target carries the tag `ssh-access: <set id>`, and its app selects port 22 of the targets with that tag. The set id is the first 12 hex digits of the SHA-256 of the sorted email list (plus `@<domain>` for `staff`). The droplet's `ssh-` route app lets in the same people, and its `token:` entries (Service Auth, policy `infra-sync: ci-deploy (<env>)`, the Worker's name). Tokens never go into the infrastructure app: a service token can't get a short-lived certificate. The PR comment shows, per droplet, who gains and who loses SSH, and says once when root login goes away.

This replaces the Worker's single app (`infra-sync: SSH targets`: every admin on every droplet, as `ubuntu` or `root`). The tool owns it by its name prefix and deletes it once every target it covers carries a wanted set's tag. The apply creates the set apps first, then retags the targets (each retag waits for its set's app), then deletes the apps no set wants. A droplet that isn't managed this run (no file, held) keeps the app it relies on, with a warning.

**Frozen droplets** are the one exception to `frozen`: their SSH access is applied. Only two things change for a frozen droplet: the `ssh-access` tag on its existing infrastructure target (which set's app covers it), and the people on its existing `ssh-` app (the include list of that app's Allow policy for people; its other policies stay as they are). Everything else about a frozen droplet stays plan-only: a new IP or name on its target, its `ssh-` app's CI tokens, DNS, tunnel routes, site and healthcheck apps, monitoring agent and firewall. Nothing is created for it either: a frozen droplet with no target yet gets none until it is unfrozen. The PR comment marks the applied ones "frozen: only SSH access changes are applied"; the rest shows as "frozen droplet, would …" (the target's and `ssh-` app's other changes as separate items, keyed `… (beyond SSH access)`). So the Worker's single app goes once every droplet, frozen ones included, carries its set's tag.

### Profiles and account config

- **`profiles/<name>.yaml`** ([schema](schema/profile.schema.json)) holds `size`, `image` (a pinned slug) and `user_data`, which names a cloud-init file in `profiles/user-data/`. The region isn't part of a profile: it follows the droplet's `env`. The VPC is always the region's default. The tool never resizes, rebuilds or deletes a droplet (create-only).
- **`account.yaml`** ([schema](schema/account.schema.json)) holds account-level values:
  - the Cloudflare account id, team domain and zones;
  - the tunnel per region;
  - the staff policy id;
  - the service tokens by name (every `token:<name>` a who-list may use, CI's included);
  - `cloudflare.protect_worker_previews` (optional, default `false`): the staff login on every Worker preview ([The Worker file](#the-worker-file));
  - the delete guard rails (`cloudflare.guards`): `max_deletes` (default 20) and `max_delete_fraction` (default 0.3) for the whole run, which hold the deletes back as report-only items; and, per tunnel, `max_tunnel_deletes` (default 5) and `allow_emptying_tunnels` (default false): a run that would delete more routes than that from one tunnel, or every route of a tunnel, fails the check and the apply (decision 37). To let such a run through, raise the value (or set `allow_emptying_tunnels: true`) in its own pull request first, and put it back afterwards. `max_worker_deletes` (default 5) is the guard of the Worker files;
  - the region per env;
  - the OneUptime project;
  - the `infra` repo, its ssh-config branch and `github.snapshot_branch` (optional, default `snapshot`; may not be `main`, `master` or the ssh-config branch in any case, nor start with `refs/` or `heads/`);
  - the Telegram chat;
  - the ssh config title;
  - `email_domain`, the only email domain allowed in who-lists (e.g. `example.com`);
  - `groups`, by name, each a non-empty list of emails in that domain (not named `staff` or `everyone`), for `ssh:` and `web.access`:

    ```
    email_domain: example.com
    groups:
      admins: [admin@example.com, ops@example.com]
      shop-team: [dev@example.com]
    ```

  It holds no secrets.

No droplet file may use the UI hostname (`infra.<main zone>`). The Infra UI's Access app and DNS record already hold it, and the PR check's hostname-taken rule rejects a droplet file that names it.

Every schema key carries a `description`, and each multi-value enum an `x-enum-descriptions` map with per-value help; the staff UI shows both.

See [`examples/infra/`](examples/infra/) for a complete fake checkout.

## The Worker file

There's one file per Cloudflare Worker whose hostnames, logins or monitoring the tool manages: `workers/<worker name>.yaml`. The schema is in [`schema/worker.schema.json`](schema/worker.schema.json). The Worker itself is deployed by its own project; a Worker file never uploads code (but for the placeholder of a new [staging](#staging) Worker). The [monitoring](#monitoring) Worker may not have one (`worker-reserved`): the one-time bootstrap made its custom domain and apply deploys its versions. No droplet or Worker file may claim that domain, `monitoring.worker.hostname` in `account.yaml` (`hostname-claimed`).

```yaml
# yaml-language-server: $schema=https://raw.githubusercontent.com/Lascade-Co/infra-actions/main/schema/worker.schema.json
name: site-web                  # = file name, and the Worker's name in Cloudflare
description: Marketing site
repo: https://github.com/example-org/site-web  # what its code is deployed from; required
owners: [admins]                # who is responsible: groups and emails only; required
hostname: www.example.com       # the site's main address; example.com comes with it
proxies: [config.example.net]   # optional: other names, served as they are; open to everyone only
staging:                        # optional: exceptions to who reaches staging.example.com
  tokens: [etl]                 # service tokens, besides the devices on our WARP
  public_paths: [/.well-known/oauth-protected-resource]  # open to everyone; only under /.well-known/
access:                         # host pattern -> path -> who-list; required with hostname
  "*":
    /: [everyone]
  www.example.com:
    /: [everyone]
    /ops: [staff]
frozen: false                   # true: plans show its changes, apply skips them
```

Only `name`, `repo` and `owners` are required. A hostname may be the bare zone name or a name at any depth under a zone, and may not start with `ssh-` or `vpc-` or be claimed by another file.

**The other of www and bare.** `www.<zone>` as `hostname` also gets `<zone>`, and `<zone>` also gets `www.<zone>`; a deeper name gets nothing. The tool attaches the other name only when it is free. When anything else has it (a DNS record or a wildcard's, another Worker, a route, an Access app, another file), it is left alone: nothing is held, nothing fails, and `drift` notes it (`worker-sibling-elsewhere`). One record doesn't count: a proxied placeholder to an address that never answers (`192.0.2.0/24` or `100::`). The attach takes its place, and puts it back if it fails. Check the zone's rules for this name first. It has the main address's access rules, or those of a pattern that is exactly that name. The tool never writes a redirect, and a zone's redirect rule goes on working. Make sure the site itself redirects the other name before that rule is removed. If the site gives the name up again, a placeholder record takes its place, so the rule still works.

**Proxies** are names of other brands this Worker serves directly: no redirect, no www, no staging. Every rule on one must be `[everyone]` (`worker-proxy-login`), since a login would name the company there. A proxy may be on the domain of a site with a file of its own, but not a name that site has: its hostname, the other of www and bare, a proxy (`hostname-claimed`), or anything at or under its staging address (`worker-proxy-staging`).

**The old form.** `hostnames`, a list, still works and means exactly what it lists, with no staging. A file has one form or the other (`worker-hostname-both`). Once such a file changes, names other than its first one and the www or bare form of it must move to `proxies` or go (`worker-hostnames-many`).

**Which rules apply.** A pattern is a hostname, `*.<suffix>` (names under the suffix, not the suffix itself) or `"*"`. A hostname uses only its most specific pattern (the hostname itself, then the longest suffix, then `"*"`); blocks are never merged. Inside a block, paths and who-lists work as in a droplet's `web.access` ([Web access rules](#web-access-rules)). Every hostname needs a matching pattern, and every pattern must apply to some hostname.

<a id="taking-over-a-login"></a>**Taking over a login made by hand.** When a pull request brings a Worker's file, or changes its addresses or `access`, and someone made an Access app for just that address, or for paths of it, the tool takes the app over: it updates it under the same id, with the tool's name and the file's who-list. Its audience id stays, so a Worker that checks it goes on working.

- The pull request has a card for it and the warning `worker-login-taken-over`: who gets in today and after, and every setting that changes. `staff`, and a rule of the app's own for everyone in `email_domain`, are the same people, and it says so.
- **What changes:** the name, who gets in, how long a sign-in lasts (24 hours; 30 days for a [sign-in for Claude](#a-sign-in-for-claude)), whether the app launcher shows it (no), and whether a device on our WARP needs no sign-in (true, as on every login with people). Settings the tool has no opinion on, such as the identity providers or a logo, are sent back as they are, now and in later changes; the plan of such a change and `drift` (under Notes) name them.
- **Only without a doubt:** one app of type self-hosted on the address, for exactly what one login of the file is for: the whole address, or all [paths with one list](#paths-that-share-a-login), no path more or less and no other address. A service token that gets in has to be in that list. Otherwise it stays the error `hostname-taken`, which says why.
- **Not when a policy keeps someone out.** A policy that blocks people, or has an exception or a condition, can't be said in `access` and would be lost. The pull request fails and names it; sort it out by hand in Cloudflare first. The same for an app with SCIM settings, which may hold a password. Every other restriction that goes with a policy, such as an approval, a reason to type in, an isolated browser or a shorter sign-in, is listed, and the plan doesn't speak of "the same people" then. The account's own staff policy is only linked, so it keeps what it has. Any other shared policy is only unlinked from the app, never changed.
- **Never without a login.** It is one request that replaces the app. If it fails, or the run stops there, the app is either as it was or taken over; there is nothing to roll back. Apply looks again right before, and leaves an app that was edited, or joined by another, since the plan.
- After a failure, run the same apply again. A later push doesn't take it over, since its files ask for nothing new: it warns (`hostname-taken`) until the file changes again.
- Undoing the pull request doesn't undo the take-over. The app is the tool's then, and goes with the address like any other login.

<a id="paths-that-share-a-login"></a>**Paths that share a login.** Paths of one hostname with the same who-list, in any order, are one Access app with one audience id, so a service behind them has one id to check. `/` and paths open to `[everyone]` always stand alone. Only on Workers: a droplet keeps one app per path.

- **The login stays with its paths.** It keeps its id while at least one of its paths stays, whether paths come or go or the list changes. When paths spread over several lists, the list with the most of them keeps it. The plan and the name show the paths.
- **A path that gets another list** is added to that login before it leaves the old one, so for a moment it is in both, never in none; either of them lets in only people of its old or its new list. **Not tried yet:** nobody knows whether Cloudflare accepts one path in two apps, even for a moment. Try it on a test name before the first such move; until then, move no path from one list to another.
- **No login is ever exchanged for a new one,** since that would change the audience id, and a service that checks it would refuse everyone. Where paths trade lists while the lists change too, every order of writes lets in the wrong people for a moment. Then the pull request fails (`worker-login-order`), and if it is merged all the same, every login stays as it is, in each later run, until someone acts. Make it two pull requests: the first only moves the paths, with everyone in each list as before, the second changes who is in them. Only a path that is open to everyone and shouldn't be gets a login meanwhile, named `… (for now)`.
- **New and lost logins** always come up, the deepest paths first, so a login may be written twice. What someone deleted or edited by hand is put back in the next run, under the same id as long as the app still has one of its paths or its name. An app with neither is kept and named (`worker-login-edited`): put its paths back by hand first to keep its id.
- **Deletes come last** wherever the order allows. Each write waits for the one before it, so when `max_worker_deletes` holds a delete back, the writes after it wait as well: other deletes, and now and then a login that couldn't change before it. Raise the limit, or delete the login by hand, and the next run goes on. The address itself doesn't wait for a delete.
- **Each hostname has its own.** If the Worker also serves the other of www and bare, the same paths there have a second login with another audience id, and the plan that makes it warns (`worker-login-second-audience`). While something else has that name, the pull request notes that the second login comes once the name is free (`worker-login-second-later`), which can be long after.
- At most 50 paths with one list, [Cloudflare's limit](https://developers.cloudflare.com/cloudflare-one/account-limits/) of addresses per app (`worker-login-paths`). A path covers everything under it, so list one above them instead.
- A hand-made app can be [taken over](#taking-over-a-login) when its addresses are exactly the paths of one list on that hostname.

<a id="a-sign-in-for-claude"></a>**A sign-in for Claude.** With `claude_connector: true` beside `access`, the login on `hostname` is an OAuth sign-in too, so the Worker can be added in Claude as a connector. Cloudflare handles the sign-in, for whoever `access` lets in on `/`.

- It needs a zone that keeps the login page (`login_zones`), and staff, groups or people on `/`; never beside `proxies`. Another path may only be open without a login: a second login would refuse Claude, whose sign-in is for the one on `/`. No rule may stand under `/.well-known`, where clients look the sign-in up (`claude-connector`).
- The settings are the same for all, in [`src/workers/claude-connector.ts`](src/workers/claude-connector.ts), each with its reason: 30 days, tokens of 15 minutes, Claude's two callback addresses and a person's own machine, and straight to the account's one Google Workspace provider. With none or several of those, or when they can't be read, nothing of the Worker changes (`claude-connector-provider`); an apply does everything else.
- Whether a WARP session is enough is left as it is on such a login.
- Taking the line away turns the sign-in off, and the plan warns that Claude loses access (`claude-connector-off`). The same when someone turned it on by hand for a file without the line.
- `staging.<domain>` keeps its normal lock.

**The audience id** of a login, for a service that checks it, is no secret. A pull request that changes a login shows it under Notes. A new login gets its id only when it is made: read it under Notes in the summary of the apply run after the merge, or in Cloudflare under the app's details (Application Audience Tag).

**What the tool creates.**

- **A custom domain** for each name, with preview URLs off (see [Previews](#previews-on-a-hostname) for the exception). A hostname moved from one Worker's file to another's in one pull request is moved, not detached and attached again.
- **One Access app per hostname and who-list**: `infra-sync: worker <host>` for the whole address, `infra-sync: worker <host><path>` for a path, and `infra-sync: worker <host> paths <first path>` for [paths that share a list](#paths-that-share-a-login). `"/": [everyone]` makes no app on the root.
- **A staff login on the Worker's `workers.dev` name**, for every Worker with a file, even while that name is switched off.
- **The WAF rule** that blocks encoded slashes covers every Worker hostname with a login path below `/` (see "How Cloudflare matches paths"), at any depth; a hostname gone from the files, or a frozen Worker's, stays in it while its path login is live, so one the pull request removes leaves in the next run.

Logins are made before the hostname is attached, and a hostname is detached before its logins are deleted. A hostname whose login failed isn't attached.

**Removing.** A hostname is detached only when the base checkout's file (not frozen) listed it, no file lists it now and it is still attached to that Worker; without a base nothing is detached. A login is deleted only when its path is no longer wanted on a hostname still in a file, or no Worker serves its hostname any more (by custom domain or route), or the hostname is detached in the same run; otherwise it is kept (warning `worker-login-kept`). It is also kept when something other than a Worker answers there, or will once the hostname is detached: a proxied A, AAAA or CNAME record of that name or, when the name has no record of its own, the closest wildcard record over it (a DNS-only record doesn't count, because Access never sees its traffic). And it is kept when the hostname is in no zone of the account, so that can't be checked. A second login for the same place is deleted too, and one edited by hand to cover something else is kept. The login on a `workers.dev` name stays while a Worker has that name. Removing a Worker's file while the Worker still exists is an error (`removed-worker-exists`; a warning when the base file is frozen).

A pull request that causes more detaches and login deletions, counted together, than `cloudflare.guards.max_worker_deletes` (default 5) fails with `worker-delete-guard`. Every login counts, one per hostname and path: removing one hostname with five path logins is six. Retiring a Worker counts its `workers.dev` login too. What comes with a site's `hostname` without being listed (the other of www and bare, and all of its staging, with their logins and WARP entries) counts once per site. So a plain site is three, and two of them in one pull request go over the default. Raise the guard first for a larger removal. Leftover logins that the pull request didn't cause never fail it: when they would go over the limit they are kept and reported (warning `worker-leftover-logins`).

A detach or a move between Workers that failed, or that was skipped because an earlier module failed, is not tried again by later merges: their base no longer lists the hostname under the Worker it was on. Until it is done the hostname stays where it is with its login. To finish it:

- if nothing else was merged since, re-run the failed `apply` run before merging anything;
- otherwise start `apply.yml` by hand on `main`, with `sha` = the current head of infra's `main` and `before` = the commit `main` was at before the merge that removed or moved the hostname. That older base also makes everything merged since count as new, so a problem that is only a warning by now can be an error in that run;
- or detach the hostname in Cloudflare.

After a failed detach `drift` reports the hostname (`worker-hostname-unlisted`) and its login is kept (`worker-login-kept`); after a failed move every run warns with `worker-hostname-elsewhere`.

**Droplets.** A droplet site can't take a hostname while it has a Worker's custom domain or one of the tool's Worker logins: the tool makes no app, route or DNS record for it there and warns (`cloudflare-conflict`), whether or not the pull request introduced it. Remove it from the Worker first, in a pull request of its own.

**Conflicts.** A hostname is not taken over when it is attached to another Worker (`worker-hostname-elsewhere`), served by a route (`worker-hostname-route`), held by an A, AAAA or CNAME record (Cloudflare's own records for a custom domain don't count) or by a hand-made Access app that can't be [taken over](#taking-over-a-login) (`hostname-taken`; also such an app on a path under it or on the Worker's `workers.dev` name), or attached with preview URLs on that its file doesn't ask for (`worker-preview-domain`). A Worker that doesn't exist is `worker-not-found`, and one whose `workers.dev` name Cloudflare doesn't say is `worker-no-dev-name`. A hostname attached to the Worker but missing from its file is `worker-hostname-unlisted`. Such a problem is an error on the pull request that introduces the hostname or the Worker (the base has no file for the Worker or has it frozen, so unfreezing counts, or doesn't list the hostname), unless the Worker is frozen. Otherwise it is a warning, and no hostname or login of that Worker is changed until it is fixed (its hostnames still join the WAF rule); other Workers carry on. A pull request that attaches, moves or detaches a hostname of a Worker held by such a warning fails with `worker-change-held`, which names the hostname and what to fix first. An unlisted hostname is the exception: it is an error when the Worker's file is new in this way, and otherwise only reported, by `drift`, with the rest of the Worker still planned. A who-list that can't be resolved (a droplet caller with no address) is the warning `worker-access-unresolved`, and no hostname or login of that Worker is changed (its hostnames still join the WAF rule); `worker-change-held` applies to it too.

**Previews.** With `cloudflare.protect_worker_previews: true` in `account.yaml`, one Access app, `infra-sync: worker previews`, puts the staff login on every Worker preview in the account. Setting it back to `false` doesn't delete the app. It is then reported only while the repo has a Worker file; with none, the tool no longer looks at it. A hand-made app for all previews is `worker-previews-taken`: an error on the pull request that turns the flag on, and otherwise a warning, with no change to the previews login.

**Drift** also warns about Workers with no file (`worker-no-file`; not the monitoring Worker), a `workers.dev` name that is on, belongs to a Worker with no file and has no login that keeps people out (`worker-dev-open`; a bypass for everyone is no login), and Pages projects (`pages-project`; `pages-unread` when they can't be listed).

**Until the repo uses it.** While no Worker file exists (in the checkout or the base) and `protect_worker_previews` is off, the tool makes no Workers request, so the new permissions and `CF_WORKERS_TOKEN` aren't needed yet, and a previews app left from before isn't reported.

### Staging

Every Worker whose file has `hostname` gets a staging: `staging.<domain>`, where `<domain>` is the hostname without `www.`, and each pull request at `pr-<n>.staging.<domain>`. There is nothing to set up in the site's file. It is a Worker of its own, `<name>-staging`, so the live Worker is never touched for it. The site's own project deploys to it; until then it says `Nothing is on staging yet.`

Only a device on our WARP gets in, without signing in. Anyone else gets a plain 401: no login page and no redirect, so nothing there names the company. `staging.tokens` and `staging.public_paths` are the only exceptions.

The tool makes four things, in this order, and each waits for the ones before it, so an address is never up without its lock:

1. **The Worker** `<name>-staging`, with its `workers.dev` name and preview URLs off. One that exists is used as it is: its code and settings are never written.
2. **The lock**, the Access app `infra-sync: staging <host>` on `<host>` and `*.<host>`, and one more app for each public path. It needs exactly one device posture check of type `gateway` in the account (`staging-no-posture`). The lock is read again right before the address goes up. An edited lock is put back.
3. **WARP**: `<host>` and `*.<host>` in the include list of the default device profile, with the description `infra-sync: staging`. An entry someone else wrote for the same host is taken as enough. The API replaces the whole list, so apply reads it right before writing, keeps every other entry in its place, and reads it again to compare. Don't edit the list while an apply runs: an entry added between that read and the write is lost, and nothing notices. A new entry takes about a minute to reach a device; until then the address answers it 401 as well.
4. **The custom domain** on `<host>`, with previews on. Its certificate can take some minutes.

**When something else has the address** (a hand-made Access app, a DNS record, a route or another Worker, on it or on any name under it), every run warns (`hostname-taken`, `worker-hostname-route`, `worker-hostname-elsewhere`) and nothing of that staging changes. The live site goes on as usual.

**Taking it down.** When the site's file goes, or its domain changes, the address is detached first, then the WARP entries go, then the lock. The staging Worker stays, reported as `worker-staging-left`: delete it in Cloudflare. For `max_worker_deletes` it counts once, together with the other of www and bare.

**A key for calling other sites.** A server that keeps strangers out, such as a staging backend, lets a site's staging in with `worker:<name>-staging` in a `web.access` list, or in the `access` of a Worker file:

```yaml
web:
  access:
    /: [staff, worker:shop-staging]
```

The tool then makes a service token for one year and writes three secrets into the staging Worker and into the settings its pull requests' Previews start from: `STAGING_KEY_ID`, `STAGING_KEY_SECRET` and `STAGING_KEY_HOSTS`, a JSON list of host names. Several servers can name one Worker, and one list several Workers.

- **The list holds whole hosts.** It has every hostname whose lists name the Worker, also when only one path does: the Worker may then send its key to any path of that host, and the server's login decides per path what it opens.
- **The secret is never shown.** It goes from Cloudflare's answer straight into those two places. If any write fails, the new token is deleted, the run fails, and the next one starts over.
- **Order.** A login takes the token only once the Worker has the whole key. The pull request lists each such login as waiting for the key. After making it, the same apply plans once more and changes only those logins, and only if letting in the token is all that changes; anything else it finds waits for the next apply. When no list names the Worker any more, the token leaves the logins first, then the key the Worker, and then the token is deleted.
- **Changes.** When only the lists change, only the host list is written. 60 days before its end the token is renewed for a year, with the same secret; that takes an apply, so `drift` shows it. When a part of the key is missing, it is put back, and a missing secret means a new key. The old token goes first, unless a login that can't change now still names it: then it is marked `(replaced)` and goes once that login has changed.
- **When it can't be done now,** the logins are built without the Worker (`worker-key-waits`), or stay as they are when the key can't be read (`worker-key-unread`). A token switched off by hand is left off (`worker-key-off`).
- **Which tokens are the tool's.** Only those named `infra-sync: worker <name>-staging` and then `(unfinished)`, `(hosts <hash>)` or `(replaced)`. Any other is never touched; `drift` reports one that looks alike (`worker-key-foreign`).
- **Coming from a shared token** (`token:<name>`) takes two merges: first add `worker:<name>-staging` beside it, and take the shared token out in a later one, once staging works with its own key. In one merge the shared token would leave before the new key is there.
- The new list reaches `staging.<domain>` within seconds, and a pull request's address at its next upload.
- A key on a staging Worker needs a deploy runner that keeps these three secrets. An older one deletes them on its next deploy, or refuses a new staging Worker that has them.

No other file may claim a name at or under `staging.<domain>` (`worker-staging-claimed`), and `<name>-staging` has no file (`worker-staging-reserved`). Monitoring never counts staging.

`drift` warns while a live Worker's own `workers.dev` name or preview URLs are still on beside its staging (`worker-dev-on`).

### Previews on a hostname

Only for a file with the old `hostnames`; a file with `hostname` has [staging](#staging) instead.

A custom domain can serve production at its own name and the Worker's previews one label under it: with `previews: [www.example.com]`, the preview `staging` is at `staging.www.example.com`. The file must name the hostname; the tool accepts the setting but **never switches it**, because that would be a write to the domain that serves production.

To turn it on, merge `previews` first, then turn Preview on for the domain in Cloudflare (the Worker's Domains tab). To turn it off, switch it off in Cloudflare first, then take the hostname out of `previews`.

| State | Result |
|---|---|
| on, and listed | nothing to do |
| listed, still off | warning `worker-previews-off`; nothing is held |
| on, not listed (also after a pull request took it out) | `worker-preview-domain`, and the Worker is held |
| previews only (production off), or attached to another Worker | `worker-preview-domain`, listed or not |

The previews stay behind the staff login on every Worker preview. `access` doesn't apply to them, not even `everyone`. So `previews` is refused:

- while `cloudflare.protect_worker_previews` is off (`worker-previews-no-login`), which also stops a pull request that turns it off;
- when another Access app can decide instead (`worker-previews-open`): Cloudflare looks at an app on a hostname first, then at one for the Worker, and at the login on all previews last. A wildcard such as `*.example.com` counts, whoever it lets in;
- for a name the file doesn't list (`worker-previews-unlisted`), or while a file claims a name one label under it (`worker-previews-clash`). So `previews: [example.com]` is refused as soon as any file claims `www.example.com`.

If that login is deleted or edited by hand, the next `apply` repairs it. The daily `drift` run only reports it, so until then the previews may be open: start `apply.yml` by hand on `main`, with `sha` = the current head of infra's `main`.

[Monitoring](#monitoring-a-worker) counts only requests to the file's own names, so a preview is never counted as the site.

### Monitoring a Worker

`monitoring:` in a Worker's file turns on health checks: its web traffic, its crashes and its scheduled jobs page its `owners` through the same incidents as a droplet's [monitoring](#monitoring). No agent is involved, and the checks use real requests and real runs, with one exception: once a day the tool [looks at the site's own links](#broken-links).

```yaml
# workers/example-engine.yaml
name: example-engine
owners: [admins]
monitoring: worker              # the profile monitoring/worker.yaml
```

The long form changes single settings:

```yaml
monitoring:
  profile: worker
  mode: shadow                  # record problems, page nobody
  checks:
    scheduled_job: { severity: critical, failures: 1 }
```

A Worker with a `monitoring:` block is live at once. `mode: shadow` turns paging off. Like a live droplet, a live Worker needs `oneuptime.mode: apply` in `account.yaml`.

The profile must exist as a file. A complete one (also in [`examples/infra/monitoring/`](examples/infra/monitoring/worker.yaml)):

```yaml
# monitoring/worker.yaml
name: worker
description: Traffic, crashes and scheduled jobs of a Cloudflare Worker
checks:
  http_unavailable: { enabled: true, severity: critical, duration_minutes: 2 }
  http_5xx: { enabled: true, severity: major, window_minutes: 15, min_ratio: 0.05, min_errors: 3 }
  brand_unreachable: { enabled: true, severity: major }
  http_4xx_spike: { enabled: true, severity: minor }
  worker_crash: { enabled: true, severity: major, window_minutes: 15, min_ratio: 0.05, min_errors: 3 }
  scheduled_job: { enabled: true, severity: major }
  schedule_removed: { enabled: true, severity: minor }
  flapping: { enabled: true, severity: critical, failures: 3, window_minutes: 30 }
incident: { recovery_minutes: 30 }
diagnostics: {}
```

**What is refused.** `workloads`, `service`, `agent` and `diagnostics` describe a server, so a Worker file can't have them. Its file can't tune a droplet's agent check (`monitoring-worker-check`), and its profile can't turn on an agent check or diagnostics (`monitoring-worker-profile`; `{ enabled: false }` in the file switches such a check off). The four traffic checks cover the site's address and the proxies, and the other of www and bare only while this Worker serves it: another host's errors there are not this site's. A Worker without hostnames gets only the other checks, and tuning a traffic check in its file is an error (`monitoring-edge`).

**The three Worker checks**, with the settings above:

| Check | Raised when | Clears when |
|---|---|---|
| `scheduled_job` | a job fails or misses enough runs in a row | a later run succeeds, or its schedule is removed |
| `worker_crash` | at least 3 runs, and at least 5% of runs, crash in 15 minutes, and the last 5 minutes are over both limits too | in the last 5 minutes under 2.5% of runs crash, or the 15 minutes hold fewer than 3 crashes or under 4% |
| `schedule_removed` | a schedule the Worker had is gone (one message for each, naming schedules added at the same time) | the next reading of the schedules |

- **Jobs** are the Worker's Cron Triggers, read from Cloudflare every 10 minutes. The file doesn't list them.
- **How many failures.** A job that runs more often than hourly needs 2 failed runs in a row, any other job 1. `failures` under `scheduled_job` sets the number for every job of the Worker. A run fails when Cloudflare records any status but success.
- **Missed runs.** A run not started 10 minutes after it was due is missed, and counts as failed. A job whose run records have once come late gets 25 minutes. When the tool can't be sure (records unread or late, a schedule changed in the last 15 minutes), the run counts as neither.
- **Schedules the tool can't read** (for example one that restricts both the day of the month and the weekday) are never judged as missed, and need 2 failures in a row unless `failures` says otherwise. The drift report counts them.
- **Crashes** are runs that Cloudflare counts as errors, such as an uncaught exception. A visitor who leaves early is not one, and previews don't count. Scheduled runs aren't counted here: they are `scheduled_job`'s. Crashes are judged about 5 minutes late, and only once a full window has passed since the Worker's current settings went live. `window_minutes` of `worker_crash` is at most 60.

**Missing pages.** On a Worker's site, a 404 is judged by its page and not by how many there are, because most come from scans for pages that never existed. `http_4xx_spike` turns this on, and still watches the other 4xx for a rise. Every 10 minutes the tool looks for pages that answered 404, whoever asked, and reports one when:

- it answered 200 in the 30 days before, and doesn't now (see what doesn't count below), or
- at least 2 addresses came to it from the site itself within a day: a broken link of our own. Cloudflare has the referrer on paid plans only, so this part does nothing on a free zone. Files that browsers ask for by themselves (`/favicon.ico`, `/apple-touch-icon….png`, `/.well-known/`) never count as linked.

Two kinds of 200 and 404 say nothing about a page:

- **A site that answers any address.** Some sites show their home page for an address that doesn't exist, so a scan for `/wp-json` gets a 200. The tool finds the last day on which the site did that for WordPress, `.php` and similar addresses, which none of our sites has. An answer up to that day doesn't count, unless the page answered on 5 different days or more. Addresses with a dot (`/logo.webp`) and without are told apart. A site that still does this is worth fixing, as the tool can miss a page that it loses.
- **An API's own 404.** An address under `/api/` can say "not found" on purpose. It counts only when it answered 404 in 3 different minutes of the last 20, and 200 in none.

Each page is reported once, and again only if it worked on a later day and broke again. The incident closes after `recovery_minutes` even if the page is still missing. Further pages found while it is open become notes in it. A page removed on purpose should redirect or answer **410**, which never alerts. A build's own files (`/_next/`, `.js`, `.css`, `.map`) don't count. Cloudflare samples busy sites, so a page with few visitors can be missed there. A page whose content expires on its own alerts like any other until it answers 410.

<a id="broken-links"></a>**Broken links.** Once a day, from 04:00 UTC and one site every 5 minutes, the monitoring Worker opens each of these sites itself, starting at the home page. It follows the links between its pages and reports each one that leads to a 404 or 410 twice in a row, with the page that has the link. They arrive as missing pages, in the same Minor incident and under the same setting, and a link that stays broken is reported again after 31 days.

- It opens at most 300 pages in 4 minutes, 4 at a time. A larger site gets some of every kind of page, and others each day, so a broken link on one page of thousands can take a while to show.
- It sees links that are in the page's HTML (`<a href>`). It doesn't run scripts, send forms, or check images and other sites.
- It leaves out addresses with a query, `/api/`, links marked `nofollow` or `sponsored`, and whatever the site's `robots.txt` asks every crawler to leave alone. So it can't start searches or purchases that are only a link away.
- It stops after 5 errors in a row (429 or 5xx). A site that it can't read at all, for example because a login or a bot check is in front, is only noted in the monitoring Worker's log (`links_unchecked`).
- Its requests count as the site's traffic, here and in Cloudflare's analytics. Its user agent contains `monitoring-worker link check`.

All problems of one Worker share one incident, so a crash that also shows as a 5xx pages once. It closes once every problem has been clear for `recovery_minutes`; a Worker with hostnames also waits for its site to answer real requests. A Major problem that starts 3 times in 30 minutes becomes Critical (`flapping`). A removed schedule is Minor: whether it calls anyone depends on the owner's OneUptime rule for Minor.

**Logs.** The incident and its alerts link to the Worker's logs at Cloudflare and say what to look for there. Choose the time yourself: the link can't set it. Cloudflare keeps these logs for at most 7 days, and only if logs are on for that Worker.

**Closing an incident by hand** keeps the same failing job quiet until it has succeeded once. For a daily job that can hide days of failures. So acknowledge the alert, which stops its calls, and close the incident only once the job has succeeded.

**When changes take effect.**

- An open incident moves to the new monitoring settings, with its calls. A change waits only when it stops watching what the incident is about, such as a check that is turned off or, for a site problem, any change to the list of hostnames: the apply says "not live yet: this service has an open incident". Run apply again once it closes. `mode: shadow`, or removing `monitoring:`, closes the incident first.
- After a settings change, each job continues from its last decided run, at most 30 minutes back, and its count of failures starts again.
- A hostname that moves to a Worker from another monitored service, as when a Worker with hostnames is renamed, leaves the new owner's monitoring waiting until the next apply at the earliest. See "Retiring a service" in the [rollout runbook](docs/monitoring-rollout.md#retiring-a-service-from-the-worker).
- A Worker's service deploys only while `MONITORING_AGENTS_ENABLED` is `true`. With it off, the plan has no row for the Worker, only the monitoring preview.

The Infra UI's monitoring preview lists droplets only. Before the first Worker opts in, see [Monitoring Cloudflare Workers](docs/monitoring-rollout.md#monitoring-cloudflare-workers) in the runbook.

## Monitoring

A droplet opts in with `monitoring: <profile>` or a map with `profile` and per-node overrides. This is separate from the droplet creation profile. A Cloudflare Worker opts in from its own file: see [Monitoring a Worker](#monitoring-a-worker). Monitoring profiles are data only and do not inherit from other profiles. The override below changes only the 5xx error count. The example uses passive HTTP checks on an existing site and doesn't need an agent.

```yaml
# monitoring/edge-only.yaml
name: edge-only
checks:
  http_5xx: { enabled: true, severity: major, window_minutes: 5, min_ratio: 0.1, min_errors: 10 }
diagnostics: {}
incident: { recovery_minutes: 30 }
```

```yaml
# Fragment of droplets/catalog.example.com.yaml (an existing web droplet with owners)
monitoring:
  profile: edge-only
  checks:
    http_5xx: { min_errors: 20 }
```

The tool applies overrides and checks which settings can run on each node. If a node needs an agent, the plan shows the need for `infra-monitoring` access on its `ssh-` route. This is not proof of a new grant: access may already exist, be held or be unknown. Passive HTTP checks alone need no grant. Derived access adds no human access and does not replace an explicit grant in `ssh:`. A shared profile edit can change access requirements for droplets whose files did not change.

A preview never authorizes installation. The offline [agent intent check](src/monitoring/agent-intent.ts) reconstructs changes from the reviewed base and head, the post-provision plan, and a separate node and service allowlist. It needs a complete inventory, including pending cleanup. A hostname is not an instance identity. The approved instance ID must match the observed droplet and, for an enrolled agent, the ID recorded when it enrolled. Treat replacements as new instances and reconcile the old enrollment first. If any linked member is frozen or not yet provisioned, the service waits rather than activating with only some of its nodes.

An agent needs an exact reviewed release pin: `account.yaml` sets `monitoring.agent.version` for the fleet, and a droplet can override it with its own `monitoring.agent.version`. The matching [`agent-releases/<version>.yaml` manifest](schema/agent-release.schema.json) lists approved SHA-256 digests by Linux architecture. There is no `latest` or automatic update.

A service with a `monitoring:` section is live: problems open an incident and page its owners. Set `mode: shadow` to try a service out first, or to stop its paging. The monitoring Worker only records would-be incidents in shadow; it doesn't write incidents, send pages or notify subscribers. Nothing else pages for a service in shadow. The separate OneUptime apply step can still create or update on-call policies, including for shadow services. The account-level `oneuptime.mode: observe` holds OneUptime writes, agent installs and new installer grants. It is not a service monitoring mode.

Apply installs, upgrades and removes agents over SSH (as `ubuntu` with `sudo -n`, through Access with the `infra-monitoring` service token) and deploys new monitoring Worker versions, but only while the repository variable `MONITORING_AGENTS_ENABLED` is `true`; otherwise every agent change and every new installer grant is held. The PR check and apply plan the same agent changes; apply works them out again from fresh reads right before it acts, and a node whose change differs holds only its own service (its rows say which node and change). A node's first install happens in the apply that attaches its installer grant. Work with no agent change (a pending Worker activation or an unjournaled cohort switch left by an earlier run, an edge-only service's Worker change or a config an earlier update failed to deploy, a retained-data marker to forget, a removal to cancel) gets a plan row of its own, which is what makes apply run it; the row is applied only when the run shows the work done. Held changes are skipped, not failed, so such an apply exits 0; the apply summary and Telegram list them under "Skipped" (see the [rollout runbook](docs/monitoring-rollout.md)). Set the switch to anything else to stop new agent changes on the next run; cancel a run to stop one in progress. The next apply of main's head resumes or settles what a cancelled run left, from fresh evidence only; a cancel during an agent's install or upgrade that apply cannot settle needs a person to run `monitoring-clear-switch` for that service from an operator machine (never CI), which makes the next apply reinstall every agent node of the service with new credentials (see the runbook). People and group Access changes are never held by the switch. The one-time `monitoring-bootstrap` command creates the Worker and its secrets first. Live incident delivery stays off until a service is cut over. `check` and `drift` don't SSH and get no monitoring secrets; without a runtime reader, drift shows monitoring status as unavailable, not healthy. Drift has no base commit to compare with, so its plan always shows agent changes as held, never as changes: only a pull request's check (or apply) has the approved change to plan from. A monitoring change never rebuilds Django. App tracing needs a separate application deployment.

See the [rollout runbook](docs/monitoring-rollout.md), the [shadow comparison](docs/monitoring-shadow.md) and [OneUptime paging compatibility](monitoring-worker/docs/paging-compatibility.md).

## Workflows

| Workflow | Starts on | Does |
|---|---|---|
| `test.yml` | push, pull request | Install dependencies, typecheck and test the tool, monitoring Worker and Infra UI. No secrets. |
| `check.yml` | `repository_dispatch` `infra-check` (`pr`, `head_sha`, `base_sha`) from infra's `dispatch-check`, or by hand | fetches the PR head (`refs/pull/<pr>/head`, must equal `head_sha`) and the base, runs `check --base`, posts or updates the one plan comment (`<!-- infra-actions:plan -->`) on the infra PR, and sets the commit status `infra-actions/check` |
| `apply.yml` | `repository_dispatch` `infra-apply` (`sha`, `before`) from infra's `dispatch-apply`, or by hand | first (after the seal step) fails unless the repository variable `INFRA_APPLY_ENABLED` is `true` (see "Switch-over"); the commit must be on infra's `main` and not older than the last applied one (`.github/scripts/infra-apply-turn.sh`, before the fetch and again right before the apply, so a re-run or an out-of-order dispatch never goes back; the ref `refs/infra/applied` in infra keeps that commit); `validate --notify apply` with only the Telegram token and chat, then `apply --base <before>`. Before any secret, it also bundles the monitoring Worker the applier uploads (`npm --prefix monitoring-worker ci --ignore-scripts`, then its `bundle` script: only esbuild runs). When that build differs from the live Worker, the plan of the apply has a "Monitoring Worker code" row and deploys it, also when nothing else changed; the PR check doesn't show it, because it builds no Worker. One apply at a time (concurrency group `infra-apply`, `queue: max`): a merge during an apply neither stops it nor replaces a waiting run, and each run applies its own merge, in order. To stop a rollout, cancel its run; merging a revert only queues one. Telegram summary from the tool. Then "Refresh the Infra UI" (below). |
| `drift.yml` | daily 03:30 UTC, or by hand | ends early with a success while infra's `main` has no `account.yaml` (the message is in the sealed log at https://ci.lascade.com/?repo=infra-actions); otherwise `validate --notify drift` with only the Telegram token and chat, then `drift` on infra's `main`. Telegram summary from the tool. Then "Refresh the Infra UI" (below). |

**Refresh the Infra UI.** After the apply or drift step, a step runs `.github/scripts/ui-deploy-hook.sh` with the optional repository secret `UI_DEPLOY_HOOK`, the Cloudflare Workers Builds deploy hook URL of the Infra UI's `main` branch, so the UI rebuilds with the fresh snapshot. With no secret it does nothing. It never fails the job and never prints the URL. In `apply.yml` it runs whenever the infra commit was fetched, even if the apply did not pass; in `drift.yml`, whenever the head check said ready.

**One-time setup of the snapshot branch** (admins, once, from a clone of `infra`; the contents API can't create a branch). Until it exists the write warns `snapshot-not-written`:

```sh
git push origin "$(git commit-tree "$(git hash-object -t tree /dev/null)" -m 'Droplet snapshot branch')":refs/heads/snapshot
```

Use the `github.snapshot_branch` name if you changed it. A push to that branch starts no `infra` workflow, because `dispatch-check` and `dispatch-apply` only run on PRs and `main`.

### Switch-over (phase E)

Until the switch-over, an accidental push or merge to infra's `main` must apply nothing. Two things hold it:

- **The apply switch.** `apply.yml` fails the run (the message is in the sealed log at https://ci.lascade.com/?repo=infra-actions), as its first step after the seal step and before any checkout or secret, unless the repository variable `INFRA_APPLY_ENABLED` of this repo is exactly `true`. It is **not set** before phase E.
- **No `account.yaml` on infra's `main`.** The exported files live on a branch with a draft PR until phase E; `drift.yml` skips quietly until `account.yaml` reaches `main`.

At the switch-over, in this order:

1. Announce the freeze on droplet creation and tag changes; stop the Worker's 10-minute sync and its manual `/run`.
2. Re-export from the now-stable state; the check on the export PR must show only the intended changes.
3. Set the variable: `gh variable set INFRA_APPLY_ENABLED --body true -R Lascade-Co/infra-actions` (Settings → Secrets and variables → Actions → Variables).
4. Merge the export PR into infra's `main`. Its push dispatches the first apply; read its Telegram summary.
5. End the freeze.

To stop all applies again at any time, delete the variable or set it to anything but `true`.

Rules kept by all of them (decision 7):

- Only this repo's `main` runs check, apply and drift; every run is pinned to the dispatched `infra` commit.
- Inputs are validated (PR number, 40-hex shas) and reach scripts only through `env:`.
- Actions are pinned by commit SHA.
- Secrets are passed only to the steps that need them.
- Reports go to `$RUNNER_TEMP` and are deleted at the end. They are never uploaded as artifacts, cached or written to the job summary.
- `infra` is fetched with a quiet `git fetch` (`.github/scripts/fetch-infra.sh`), not `actions/checkout`, whose log would show infra commit subjects.

## Infra UI

[`ui/`](ui/) is a staff web page on a Cloudflare Worker (static assets only), behind Access. It reads the `infra` files and the droplet snapshot at build time and runs the tool's loader and checks in the browser. It shows the map, droplets, profiles and account, and sends changes as GitHub links, one file per pull request. It makes no third-party requests. `apply.yml` and `drift.yml` rebuild it through the `UI_DEPLOY_HOOK` secret. Setup and the go-live gate are in [`ui/README.md`](ui/README.md), and its ["Hostname and login"](ui/README.md#hostname-and-login) section covers the login.

## Run it locally

Use Node 22.12 or later in the 22.x series, as in CI. Some root tests import Worker modules, so install the Worker's dependencies before running the root tests.

```sh
npm ci
npm ci --prefix monitoring-worker
npm run typecheck        # tsc --noEmit
npm test                 # vitest
npm --prefix monitoring-worker run typecheck
npm --prefix monitoring-worker test
npm run build            # -> dist/

node dist/cli.js validate examples/infra
node dist/cli.js check  <infra-checkout> --out report.md [--json report.json] [--commit <sha>] [--base <base-checkout>]
node dist/cli.js apply  <infra-checkout> --out report.md [--base <checkout-before-the-push>]
node dist/cli.js drift  <infra-checkout> --out report.md
```

Against a real checkout, `check`, `apply` and `drift` call the live APIs with the tokens in the environment, and `apply` writes to them. `test/e2e.test.ts` runs the example checkout through every module against fakes of every API: it applies, then checks that a second apply plans and writes nothing.

Without `--out` nothing is written, and a failed run only says so. The report files hold real names when run against a real checkout: write them outside the checkout (`infra-report*.md` and `infra-plan*.json` are git-ignored as a backstop).

## Layout

```
schema/              JSON Schemas: droplet, worker, profile, account, monitoring and agent releases
src/cli.ts           command line (validate | check | apply | drift)
src/engine.ts        run order, stages, frozen droplets, apply gating
src/registry.ts      the modules and their order
src/core/            model types, loader, schema validation, desired state, plan format,
                     Provider interface, report, naming, values, http client, secrets
src/cloudflare/      B1  Cloudflare reconcile (port of the Worker)
src/checks/          B2  cross-file and account checks
src/firewall/        B3  DigitalOcean firewall plan and enforcement
src/droplets/        B4  droplet creation (create-only; tag only legacy droplets)
src/oneuptime/       B5  OneUptime on-call policies, members and invites (F1)
src/sshconfig/       B6  ssh config on the ssh-config branch
src/workers/         Worker hostnames and logins
src/monitoring/      monitoring settings, review, agent and Worker plans
monitoring-worker/   passive edge checks, incident coordination and shadow records
src/snapshot/        droplet snapshot (snapshot.json) on the snapshot branch
src/output/          B7  PR comment, log line, Telegram, drift report, load-failure alert
src/export/          phase D export of the Worker's live state
examples/infra/      a fake infra checkout
test/                vitest; per-module tests go in test/<module>/
```

## Writing a module

Each module folder has an `index.ts` (the typed contract) and a `README.md`.

- **Providers.** Every provider implements `Provider<O>` from `src/core/plan.ts`:
  - `observe()` is read-only;
  - `diff()` is pure and returns a `ModulePlan`;
  - `apply()` performs only its own create/update/delete ops.
- **Wiring.** Modules are wired in `src/registry.ts`.

A plan is a list of ops:

```ts
{
  provider: "cloudflare",            // digitalocean | cloudflare | oneuptime | github
  module: "cloudflare",              // which module produced it
  kind: "dns-record",                // droplet | firewall | firewall-rule | infra-target | infra-app
                                     // | access-app | tunnel-ingress | dns-record | waf-rule | gateway-rule | worker-domain
                                     // | team-member | on-call-policy | ssh-config
  key: "A vpc-shop.example.com",     // stable per kind (conventions in src/core/plan.ts)
  action: "create",                  // create | update | delete | report (shown, never applied)
  before: null,
  after: { content: "10.0.0.11", proxied: false, ttl: 60 },
  reason: "private name for a managed droplet",
  droplet: "shop.example.com",       // groups the PR comment; frozen droplets turn into report (except SSH access)
                                     // (a Worker's op carries worker: "<name>" instead; only two have none:
                                     // the previews login, and the delete of a login whose Worker is unknown)
  pending: true                      // optional: a value is "(known after create)"; apply re-plans first
}
```

## Safety rules

- **`check` and `drift` can't write,** with two narrow exceptions (the second, the droplet snapshot, is below). Their API clients refuse every write before it is sent (`ApiClient` with `allowWrites: false`); the only non-GET requests they allow are OneUptime's list endpoints, which are POST reads marked `read: true`. The first exception (decision 23): a passing check in `oneuptime.mode: apply` invites missing owners through `InviteOnlyClient`, which permits only listing team members and `POST /team-member` to the configured team for an `email_domain` address. The mode, team, OneUptime project and `email_domain` it uses come from the base checkout (`--base`); a pull request that changes any of them invites nobody until it is merged.
- **The second exception: the droplet snapshot.** `apply` and `drift` write the droplet snapshot (`snapshot.json`, every DigitalOcean droplet's name, region, IPs, size, tags and whether it has a file) to `account.yaml` `github.snapshot_branch` through `SnapshotOnlyClient`, which permits only the contents-API GET and PUT of that one file on that one branch and refuses everything else before it is sent. It commits only when the droplets changed. `check` never writes it. A failed write is a warning (`snapshot-not-written`) and never fails the run. `apply` writes it only when nothing blocked the run (no failed stage or op and no error other than a deferred one); an empty droplet list is never written.
- **OneUptime credentials go only to a trusted url.** A check talks to OneUptime only when the base checkout names the same `oneuptime.url` and `project_id` as the pull request; otherwise it makes no OneUptime request (warning `oneuptime-not-checked`), so the pull request that adds the section shows no live OneUptime plan. The engine's fetch also refuses any request carrying a OneUptime credential to another origin. Every other API host is fixed in code.
- **OneUptime writes are gated by the engine.** The run's fetch refuses every OneUptime write except inside the `apply oneuptime` stage of an apply in `oneuptime.mode: apply`, or the check's invite step (then only `POST /api/team-member`). In `mode: observe` every OneUptime change is shown as report-only and the module's apply is never called.
- **Apply is all-or-nothing.** `apply` writes nothing if any check fails, any read fails or any plan has an error, and the first module that fails stops the run (a failed OneUptime, ssh config or monitoring step doesn't stop Workers, nor the logins that wait for a new key, but the run still fails). The one exception to the first rule is a deferred error, a failure contained to one monitored node: an emergency revocation of its installer access that could not be recorded in Monitoring state, or a revoked installer grant re-added by hand. That node is held, everything else is applied (the droplet snapshot is still written, and a check still sends its OneUptime invites), and the run still ends failed (red check, exit 1, listed in the summary) until a person resolves it.
- **Taken names fail the check.** A droplet name or site hostname a pull request introduces, and that an Access app or DNS record the tool didn't create already holds, is the error `hostname-taken`. It blocks only the push that introduces the name, and only when that run has a base to compare with; without one (no `before`, a base that doesn't load, an apply superseded by a newer push) nothing is blocked. Names already on `main` only warn, and the name of an existing droplet without a site isn't checked.
- **Create-only droplets.** The tool creates droplets but never resizes, rebuilds or deletes one.
- **Ownership by marker.** The tool changes only objects marked `managed-by:infra-sync` (and, in WAF custom rules, only the rule described exactly `infra-sync: block encoded slashes`; in Gateway, only rules named `infra-sync: warp …`; for Workers, only Access apps named `infra-sync: worker …`, while a custom domain carries no marker and is detached only under [The Worker file](#the-worker-file)'s rules); everything else is left alone. The one exception is tunnel routes, which have no marker: every route in a tunnel listed in `account.yaml` is the tool's (decision 37), and one no droplet file wants is deleted, behind a per-tunnel delete guard. Tunnels `account.yaml` doesn't list are never read or written. Owned on-call policies are never deleted (parts of an owned policy, its rule users or its second rule, may be).
- **Every droplet with a file is enforced.** Each gets one managed firewall, created or updated and attached by the ID resolved from its name; there is no opt-out. Legacy overlap is reported as a warning. No firewall is deleted or detached. A tunnel connector is enforced too, and must already exist in its own region: its firewall admits SSH from the region's connectors (itself included), because SSH over WARP reaches it through whichever connector carries the flow.
- **Frozen droplets** (`frozen: true`) are planned but never applied, except their SSH access (the `ssh-access` tag on the existing target and the people on the existing `ssh-` app; see "SSH access").
- **The loader never follows symlinks.** It reads nothing outside `account.yaml`, `droplets/`, `workers/`, `profiles/`, `monitoring/` and `agent-releases/`, so a pull request can't make the tool read other files.
- **Never add real data to this repo.**
