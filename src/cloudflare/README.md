# cloudflare (B1): Cloudflare reconcile

Port the infra-sync Worker's reconcile logic to this tool. The input changes from DigitalOcean tags plus `web-config.json` to the desired state built from droplet files. The ownership marker stays the same (`managed-by:infra-sync`, `infra-sync:` name prefixes; see `src/core/constants.ts`), so the tool adopts everything the Worker created and nothing needs importing.

## Ownership

- **Access apps, DNS records, infrastructure targets, WAF and Gateway rules** live in a shared account and zones, beside many hand-made objects. The tool owns only the ones with its marker or name prefix; every other one is left alone, and one that holds a name the tool wants is a conflict (the droplet or name is held, a warning) or, for a name the PR introduces, `hostname-taken` (an error).
- **Tunnel ingress rules: the managed tunnels are authoritative (decision 37).** The tunnels listed in `account.cloudflare.tunnels` are used only by the tool, so every rule in them that has a hostname is the tool's. A rule has no comment field to carry a marker, and nothing else proves it is the tool's: no Access app, marked CNAME or declared hostname is needed. Per hostname, the plan:
  - **wants** it (an `ssh-` route, a site hostname, an `allow.tunnel` route with a service token): the rule group is created, or rewritten in place to match the file, whoever wrote it. Its `originRequest` is whatever the file implies (`noTLSVerify: true` for an HTTPS origin, nothing for HTTP, SSH and TCP); a hand-set one, `originServerName` included, is replaced;
  - **keeps** it as it is (a droplet with no file, a held or skipped droplet, a hostname of a droplet that still exists but has no `web:`, a site not manageable this run);
  - otherwise **deletes** it ("no droplet file declares the route"), behind the delete guard rails and the per-tunnel guard below. The PR comment lists every tunnel route it deletes under its own heading.
  - Rules with no hostname are kept as they are; the catch-all (`http_status:404`) stays last and is added if missing. Top-level keys (`warp-routing`, `originRequest`, unknown keys) round-trip unchanged, and a configuration with no `ingress` key gets one only when a rule is written. Tunnels that `account.yaml` doesn't list are never read or written.
  - Each hostname is planned once: `ssh-` names by the SSH steps, `allow.tunnel` route names (declared, or carrying a tunnel-route app) by `planRoutes`, every other name by `planWeb`.

## What it must do

- **`observeCloudflare(ctx)`** (read-only). Read the account's zones, infrastructure targets and Access apps. Read the configuration of every tunnel in `account.cloudflare.tunnels`, every DNS record of every zone, each zone's WAF custom rules (decision 21) and the account's Gateway rules (decision 38). Return `CloudflareObserved` (`types.ts`). A failed tunnel, zone, WAF or Gateway read becomes `{ error }`, never an exception, so the plan can fail closed. Build the client from `ApiClient` (`src/core/http.ts`) with `CF_API_TOKEN` and `ctx.allowWrites`.
- **`planCloudflare(desired, observed)`** (pure). Do what the Worker's `buildPlan` + `planWeb` do, emitting `PlanOp`s:
  - **for each droplet with an SSH route:** an infra target, an ssh- Access app, a tunnel ingress rule, the ssh- CNAME and the vpc- A record;
  - **account-wide:** one infrastructure app per SSH access set (see "SSH access" below);
  - **for `web.access` `"/healthcheck/": [everyone]`:** the healthcheck bypass app on the droplet's own name;
  - **for sites:** the apps of `web.access` (site, admin and exception apps; "Web access rules" below), the route (with 404 rules on extra hostnames for the paths that need a login, when `"/"` is `[everyone]`), the site CNAME, and dependents/implicit hostnames (guard rail 1). A site open to everyone with nothing that needs a login gets its route and CNAME like any other (no Access app);
  - **deletes:** stale objects, in the Worker's fail-closed rules; in the managed tunnels, every rule no droplet file wants ("Ownership" above).
  - **New:**
    - `allow.tunnel` (decision 38): for an entry with `service-token:<name>`, its `route:` plus an Access app with only a Service Auth policy for those tokens (`account.cloudflare.service_tokens[name]`); for an entry with people, a Gateway WARP rule ("Gateway WARP rules" below);
    - who-lists (decision 19): groups and emails, tokens and mixed lists on site paths; tokens and `staff` in `ssh`.
  - **Which droplets to plan:**
    - A droplet with `status: "create"` gets ops with `pending: true` and `KNOWN_AFTER_CREATE` in place of IPs.
    - Droplets with `status: "missing" | "conflict"`, or with a `namingError`, are held: never deleted, never managed (like the Worker's `heldNames`).
  - **Diagnostics:** the Worker's `skipped`/`conflicts`/`warnings`/`errors` become diagnostics. Mind the severity: **any error-level diagnostic blocks the whole apply**, so map them like this:
    - Worker `errors` (a read failed, a dependent that will break) → `error`;
    - `conflicts` (a name held by a record or app the tool doesn't own) and `skipped` (a region with no tunnel, no private IP yet) → `warning`. The Worker managed everything else and held these back, and the tool does the same. On top of those, a separate pass raises the error `hostname-taken` for a droplet name or `web.hostnames` entry the PR introduces (absent from the base) that an Access app or an exact-name DNS record the tool didn't create holds. A tunnel ingress rule never counts: only the managed tunnels are read, and their rules are the tool's. A DNS record pointing at the droplet itself never counts. Only droplets with a site and droplets about to be created are checked: the name of an existing droplet without a site is skipped, because the tool writes nothing there. The message ends by telling the author to update the branch from main if the PR didn't add the name. The warning still shows beside the error;
    - Worker `warnings` → `warning`.
  - **Zones:** names are matched against `account.cloudflare.zones`, but the Worker matched against every zone in the account. Longest-suffix matching means an extra or missing zone changes labels. Emit an `error` when the observed account zones and `account.cloudflare.zones` differ.
  - **Guard rails:**
    - if deletes exceed `account.cloudflare.guards` (`max_deletes`, `max_delete_fraction`) or a read failed, turn the deletes into `report` ops with the reason (the warning `cloudflare-guard`);
    - **per tunnel (decision 37):** the error `cloudflare-tunnel-guard`, which blocks the whole apply, when one run would delete more than `guards.max_tunnel_deletes` routes (default 5) from one tunnel, or every route of a tunnel that has any unless `guards.allow_emptying_tunnels: true` (default false). It counts hostnames (a site's 404 rules and main rule are one route), both routes no file wants and the old route of a droplet that moved region, whether or not the rails above hold the deletes back. The plan still lists the deletes so the reviewer sees them. Override: raise `max_tunnel_deletes`, or set `allow_emptying_tunnels: true`, in `account.yaml` in its own pull request, merge it, then merge the deleting one, and put the value back afterwards.
- **`applyCloudflare(ctx, ops, observed)`.** Use the Worker's order (`sync.ts`):
  - creates: target → app → ingress → DNS;
  - deletes: DNS → ingress → app → target, stopping a hostname's chain at its first failure;
  - each tunnel configuration: read, modify and write as one document.
- **Not ported:** cutover, rollback and the minute health watch (they stay in the Worker until Phase F), and the KV/Telegram code (B7).

Op keys and kinds: see `ResourceKind` in `src/core/plan.ts`. Always set `droplet` on per-droplet ops, so that frozen droplets work.

## Port from (in `../infra-sync/` of the audit folder, not in this repo)

`src/plan.ts`, `src/ingress.ts`, `src/dependents.ts`, `src/sync.ts`, `src/clients/cloudflare.ts`, `src/config.ts` (its constants are already in `src/core/constants.ts`: markers, app name prefixes, `LEGACY_INFRA_APP_NAME` (the Worker's single app), `HEALTH_BYPASS_PATH`, `VPC_TTL`, `MAX_CNAME_CHAIN` and the web defaults; who may SSH comes from each droplet file's `ssh` list, never from code), and the tests `test/sync.test.ts`, `test/ingress.test.ts`, `test/guardrails.test.ts`, `test/fake.ts`. **Port tests with fake data only** (`example.com`, RFC 5737 IPs, placeholder UUIDs): the Worker's tests and `web-config.json` carry real names and must not be copied into this public repo.

## Mapping: Worker input → droplet file → desired state

| Worker input | Droplet file | `DesiredDroplet` |
|---|---|---|
| droplet name | `name` (= file name) | `name`, `zone`, `label`, `sshHostname`, `vpcHostname` |
| region → `TUNNELS_BY_REGION` | (observed) | `region`, `tunnelId` (from `account.cloudflare.tunnels`) |
| `networks.v4[type=private]` | (observed) | `privateIpv4` |
| tag `env-prod` / `env-staging` / `env-internal` | `env` | `env` (names the ssh- app's token policy) |
| tag `ci-deploy` + `CI_SERVICE_TOKEN_IDS[env]` | `token:<name>` in `ssh` (names from `account.cloudflare.service_tokens`) | `sshTokens` (ids via `service_tokens`: Service Auth on the ssh- app) |
| tag `ci-deploy`: the public `<name>/healthcheck` | `web.access` `"/healthcheck/": [everyone]` | `web.publicHealthcheck` |
| tag `web-staff` | `web.access` `"/": [staff]` | `web.access`, `web.rootOpen` false |
| tag `web-public` | `web.access` `"/": [everyone]` | `web.rootOpen` true |
| `web-config.json` `origin` | `web.origin` | `web.origin` (default `https://{ip}:443` applied) |
| `hostnames` | `web.hostnames` | `web.extraHostnames`; `web.hostnames` = name + extras |
| `protected_paths` (default `/admin`, public only) | `web.access` `"<path>": [staff]` | `web.access` |
| `exceptions[{path, allow: "everyone" \| {ips}}]` | `web.access` `"<path>": [everyone]` or `[ip:<cidr>..., token:<name>...]` | `web.access` (who-lists parsed; CIDRs normalised) |
| `health_path` | none (deprecated `web.health_path`) | none |
| `health_accept_app_404` | none (deprecated `web.health_accept_app_404`) | none |
| `SSH_ADMIN_EMAILS` (every droplet, ubuntu and root) | `ssh` per droplet: a who-list, groups from `account.yaml` `groups`, emails in `email_domain`, `staff` (ubuntu only; decision 18) | `sshEmails` (groups expanded, lowercase, sorted), `sshStaff` |
| `STAFF_POLICY_ID`, `TEAM_DOMAIN`, `CF_ACCOUNT_ID` | `account.cloudflare.staff_policy_id`, `team_domain`, `account_id` | same |
| `MAX_DELETES`, `MAX_DELETE_FRACTION` | `account.cloudflare.guards` (`max_deletes`, `max_delete_fraction`; new: `max_tunnel_deletes`, `allow_emptying_tunnels`) | same |
| `ALLOW_MASS_DELETE`, `DRY_RUN` | none: check is the dry run; apply is the merge | n/a |

`src/export/convert.ts` writes exactly this mapping, and `test/cloudflare/fake.ts` runs every ported Worker scenario through it.

### Worker states the droplet file can't express (for the phase D export)

- **A droplet with both `web-staff` and `web-public`.** The Worker builds no site for it. The export must flag it; there's no file equivalent.
- **A `web-config.json` entry for a droplet with no web tag.** It's inert in the Worker. The export drops it (zero Cloudflare change) and lists it.
- **`protected_paths` on a `web-staff` site.** It's inert in the Worker, and the schema rejects it. The export drops it and lists it.
- **Several `env-*` tags.** The Worker warns and treats the droplet as having no env. A file has at most one env, so the export flags it.
- **A droplet with no `env-*` tag.** Allowed: leave out `env` (without a `profile`).
- **A `ci-deploy` droplet with no web tag.** The Worker gives it the public `<name>/healthcheck` bypass anyway. `web.access` can only ask for one with a site, so the planner holds an existing bypass of a droplet with no `web:` (never creates or deletes it). Without an Access app on its host it changes nothing.

## How it is built (B1)

- `plan.ts` is the Worker's `buildPlan`/`planWeb`, step by step, after an adapter (`adaptDroplets`, `snapshotFrom`, `cfgFrom`) that turns the desired state and account.yaml into the Worker's inputs. `bodies.ts` holds the request bodies and every comparison that decides create / update / noop, unchanged from the Worker. `ingress.ts` and `dependents.ts` are the Worker's files.
- A hostname that is a Worker's (its record has `meta.origin_worker_id`, or an `infra-sync: worker …` app covers it) is held for every droplet that claims it, introduced or not: no app (the healthcheck bypass included), route or CNAME, and a `cloudflare-conflict` warning. An open path there would let everyone into a private Worker.
- `ops.ts` turns the plan into `PlanOp`s. Each op carries what apply needs: the request body in `after`, the object, zone and tunnel ids in `ids`, its step in `ids.phase`, the ops it waits for in `ids.deps`, and for an app create the route to take down if it fails (`ids.failRemove`). One `tunnel-ingress` op per hostname, so frozen and pending filtering works per droplet.
- `apply.ts` runs the phases in the Worker's order. An op runs only when every op it depends on that is in this apply succeeded; one that isn't in the apply is already in place. Each tunnel configuration is read fresh, and a route op whose rules changed since the plan fails rather than overwrite them.
- **Severity:** read failures, breaking dependents and the per-tunnel guard (`cloudflare-tunnel-guard`) are errors. Conflicts, skipped droplets, Worker warnings, "awaiting cutover", a route with no Access app where one is wanted (`cloudflare-repair`: an `ssh-` route with no Access app at all, or a site that gates someone out whose apps are gone; an error would block the apply that repairs it) and a guard-rail trip (`cloudflare-guard`: the deletes become `report` ops, creates and updates still apply) are warnings.
- **allow.tunnel routes:** only an entry with a service token declares its `route:` (decision 38; people use WARP). A TCP port becomes an Access app `infra-sync: tunnel <route>` (one Service Auth policy for the entry's tokens, nothing else), the rule `tcp://<private ip>:<port>` in the region's tunnel and a proxied CNAME with the marker. The prefix keeps the Worker-era rules from taking these apps for ssh- apps. An app made before decision 38 (tokens, then the reusable staff policy) is updated to the tokens only. `/udp` and port ranges with a token (both check errors) are shown as `report` ops with a `cloudflare-route-not-built` warning. A route hostname is never deleted while a file declares it for a token; a route on an entry without one is not declared, so its objects go as stale (behind the guard rails).
- **Not expressible, so not ported:** a droplet whose file drops `web:` loses the hold the Worker kept on the extra hostnames listed in `web-config.json` for it; their objects become stale (see the phase D export notes above). Its own name keeps its route (the keep rule), with a warning.

## Web access rules (decision 19)

**How a login behaves on a zone** is decided in `login-form.ts`, for `planWeb` and the `workers` module alike, from `cloudflare.warp_zones` and `cloudflare.login_zones`. With neither key, no body carries `options_preflight_bypass` or `service_auth_401_redirect`, so no app is compared on them. With either, both are written on every site app, `false` included, so that leaving a list takes them back. `login-warp.ts` plans the WARP include entries (kind `warp-include`): created before the site apps, deleted after them, each phase with one read and one write. An app that goes without a page, new or changed, depends on its address's entry; the `workers` module, which runs later, reads the list right before such a write instead. An entry is deleted only when no app on its address asks for a device any more, in the plan and again right before the write, so one that waits for a Worker's login goes in the next run. When the enrolment is known to let in more than staff, every login is planned with its page (`keepPages`). When a login can't go without its page for any other reason (`staffDevices`), its hostname is blocked like one with a conflict: it keeps what it has, and a new one isn't built.

`planWeb` builds each hostname's apps from `web.access` (`bodies.ts` `webAccessAppBody`, `accessPolicies`):

| Who-list (one path, one hostname) | Access app |
|---|---|
| `"/": [everyone]` | none |
| `"/"`: anything else | `infra-sync: web <host>` (kind `site`), gating |
| a path with a person (staff, group, email), maybe tokens/IPs too | `infra-sync: web-admin <host><path>` (kind `admin`), gating |
| a path with only `everyone` | `infra-sync: web-exception <host><path>`: Bypass everyone |
| a path with only tokens, IPs and/or droplet callers | `infra-sync: web-exception <host><path>`: Bypass by IP, then Service Auth; gating under an `everyone` parent |
| `"/healthcheck/": [everyone]` | `infra-sync: healthcheck <droplet>` on the droplet's own name only (step 4c) |

A droplet caller (`droplet:<name>`, decision 39) becomes the public addresses of that droplet file (`desired.droplets`, any region): IPv4 `/32` plus IPv6 `/128` when observed, merged with the `ip:` ranges. While that droplet is being created, the address is `KNOWN_AFTER_CREATE` and the whole site (apps, route, CNAME) is `pending`. If its droplet is missing, duplicated or has no public IPv4, the entry is left out with a warning. A rule left with nobody is still built, with one Block-everyone policy (`infra-sync: web nobody`), so an existing app loses the dead address instead of keeping it. IP rules are compared in one canonical spelling (`canonicalCidr`: `/32` added, IPv6 compressed and lowercased), so an address Cloudflare or DigitalOcean writes differently plans no update.

Policies, in order: `infra-sync: web exception` (Bypass, the IPs or everyone), `infra-sync: web exception service tokens` (Service Auth), the reusable staff policy (by id), `infra-sync: web people` (Allow, the groups' and emails' people); a list that resolves to nobody gets `infra-sync: web nobody` (Block everyone) alone. `allow_authenticate_via_warp: true` when the list has a person. For `[staff]`, `[everyone]` and IP lists these are the Worker's bodies exactly, so its apps plan as noop. Non-gating apps are created first, then the root app, then the gating path apps (the Worker's order: exceptions before the login). On an extra hostname of a site whose root is `[everyone]`, a path with a person becomes a 404 rule in the tunnel instead of an app. A site whose root is `[everyone]` with nothing that needs a login gets its route and CNAME and no Access app. (The Worker refused such a site, and so did this tool before decision 37: no Access app would have proved the route was its own.)

Mixed lists put reusable and inline policies on one app (as `allow.tunnel` route apps did before decision 38); the API accepting that is untested live.

## SSH access (decision 18)

This is the one intended difference from the Worker in the phase D parity plan: root is removed and each droplet gets its own list.

- **Access sets.** A droplet's `sshEmails` (its `ssh` list resolved in `core/desired.ts`), plus every address in `email_domain` when the list has `staff`, is its access set. The set id is the first 12 hex digits of the SHA-256 of the sorted emails (plus `@<domain>` for staff; `sshAccessSetId`), so droplets with the same people share a set, however their lists are written. `token:` entries are not part of the set: they go only to the droplet's `ssh-` app (Service Auth, policy `infra-sync: ci-deploy (<env>)`, or `infra-sync: ci-deploy` without env), never to the infrastructure app (a service token can't get a short-lived certificate).
- **Targets.** Each target carries `managed-by: infra-sync` (ownership, unchanged) and `ssh-access: <set id>`. Tags the tool doesn't manage are kept. A target whose tags differ is updated in place.
- **WARP session.** Each `ssh-` app has `allow_authenticate_via_warp: true` (decision 38), compared like its policies (`sameSshApp`), so an existing app without it is updated once. A frozen droplet's list-only body keeps the app's current value.
- **Apps.** There is one infrastructure app per set: `infra-sync: SSH <set id>`. Its `target_criteria` is port 22/SSH for the tag `ssh-access: <set id>`. It has one Allow policy, `infra-sync: ssh-access`, for the set's emails with `connection_rules.ssh.usernames: ["ubuntu"]`. Each droplet's `ssh-` route app lets in the same emails. Its policy keeps the Worker's name `infra-sync: ssh-admins`, so a droplet whose list equals the Worker's admins shows no change there.
- **Ownership.** Every infrastructure app named `infra-sync: SSH …` is the tool's, including the Worker's `infra-sync: SSH targets`. An owned app that no set wants is deleted, as is a duplicate.
- **Never leave a droplet without an app.** The plan keeps an unwanted app, as a `report` op with a `cloudflare-warning`, while any owned target that remains after the apply has no wanted set's tag and the app selects it. That covers a droplet with no file and a held droplet. A frozen droplet is retagged like any other (below), so it doesn't hold an app back. The deletes count toward the guard rails. With deletions blocked, nothing is deleted.
- **Order** (`ops.ts` `PHASE`):
  1. The set apps are created or updated (phase `infraApp`, before every target).
  2. Targets are created or retagged. Each waits for its set's app op (`ids.deps`), so a failed app create leaves its droplets on their current app.
  3. The unwanted apps are deleted last (`infraAppDelete`), after every app and target op of the run succeeded.
- **Frozen droplets** (Rohit's option b). Their SSH access is the one thing applied. For an existing target with another `ssh-access` tag, `ops.ts` emits an `infra-target` update whose body is the existing target with only that tag changed, marked `appliesWhenFrozen`. For an existing `ssh-` app whose people differ, it emits an `access-app` update whose body is the existing app with only the include list of its `infra-sync: ssh-admins` policy replaced (`sshListOnlyAppBody`), also marked. `freezeOps` (`engine.ts`) lets exactly these through (cloudflare `update`s of those two kinds) with the reason "frozen: only SSH access changes are applied". Anything else the full plan would change on the same target or app is a second op keyed `<key> (beyond SSH access)`, frozen to a report like every other op of the droplet. Nothing is created for a frozen droplet.
- **PR comment.** An `infra-target` op whose change alters who may SSH carries `sshAccess: {before, after}` (emails and usernames, never sent to the API). "Before" is what the owned apps select now. "After" is the wanted apps plus the unwanted ones that stay. `src/output` turns it into the droplet's "SSH access" line (who gains, who loses) and one note when root login goes away.

## WAF custom rule: block encoded slashes (decision 21)

An Access app on `host/admin` does not cover `/admin%2Fx` (Access doesn't decode the path; the origin may). `waf.ts` plans one WAF custom rule per zone that blocks those requests on every hostname with a path-level login app. The facts and their sources are in the top-level README ("Encoded slashes are blocked").

- **Hostnames** (`loginPathHosts`): a droplet whose `web.access` has a path other than `/` with a person (`staff`, a group, an email). Its own name, and its extra hostnames only when `/` is not `[everyone]` (otherwise those paths are 404 rules in the tunnel there). Taken from the droplet files, so a site held back this run by a conflict keeps its hostnames in the rule, plus the implicit hostnames (`plan.web`) that get a `web-admin` app. Never a frozen droplet's. Only names a site can have: in an account zone, one level under it, not `ssh-`/`vpc-`. Worker hostnames join their own zone's rule at any depth, the bare zone name too, in observed zones only: one in an unfrozen file when its rules have such a path; any other (gone from the files, or a frozen Worker's) while a live `infra-sync: worker …` app has a destination with a path and an `allow` policy, unless this change removes it (in an unfrozen `baseWorkers` file and in no head file).
- **The rule:** description `infra-sync: block encoded slashes` (`WAF_RULE_DESCRIPTION`, the ownership marker: an exact match), action `block`, enabled, expression `(lower(http.host) in {<sorted hosts>}) and (lower(raw.http.request.uri.path) contains "%2f" or lower(raw.http.request.uri.path) contains "%5c")` (`wafExpression`).
- **Ops:** kind `waf-rule`, key the zone name, no `droplet` (so `freezeOps` never touches it; frozen droplets are left out of the hosts instead). `before`/`after` are `{ hosts }`, which the PR comment shows; a rule not in the tool's form shows its `expression` (and `action`/`enabled` when they differ). Apply rebuilds the body from `after.hosts` with `wafRuleBody`. `ids`: `zone`, `ruleset` (absent when the zone has no entry point ruleset), `id` (the rule). Phase `PHASE.waf`, the last one, with no dependencies.
  - The zone has hostnames, and no rule of the tool's: `create`. With no entry point ruleset, `POST /zones/{zone}/rulesets` (`kind: zone`, phase `http_request_firewall_custom`) with only this rule; otherwise `POST …/rulesets/{ruleset}/rules` with `position: {before: ""}` (first; also valid on an empty ruleset, where an index is out of range), so no earlier rule's `skip` can bypass it.
  - The tool's rule differs (hosts, expression, action, disabled): `update`, `PATCH …/rules/{rule}`.
  - No hostnames left, or a second rule with the description: `delete`, `DELETE …/rules/{rule}`. Deletes follow the guard rails like every other delete (a `report` op while deletions are held back).
  - Never a `PUT` of the ruleset, and rules with any other description are never sent.
- **Conflicts** (warning `cloudflare-conflict`, a `report` op, nothing written): the zone's entry point ruleset already has as many rules as its plan allows (`WAF_RULE_LIMITS` by `zone.plan.legacy_id`: free 5, pro 20, business 100, enterprise 1,000; Free's 5 when the plan isn't given), or the expression would be over 4,096 characters.
- **Read errors:** `GET /zones/{zone}/rulesets/phases/http_request_firewall_custom/entrypoint` answers 404 when the zone has no custom rules (null); any other failure (e.g. 403, a token without Zone WAF) is the error `cloudflare-waf-read-error`: one per distinct failure, naming the permission first, then the zones it hit and the API error. Nothing is planned for those zones. It blocks the apply, but it is not a read failure of the rest: the rest of the plan is made as usual and deletions elsewhere are not held back.

## Gateway WARP rules (decision 38)

People in `allow.tunnel` (`staff`, groups, emails) reach the droplet's private address over WARP. `warp.ts` plans one Gateway network rule per droplet and port that has people; the facts and their sources are in the top-level README ("Tunnel access").

- **Rules** (`planWarp`): name `infra-sync: warp <droplet> <port>/<protocol>` (`WARP_RULE_PREFIX`, the ownership marker), action `allow`, enabled, filters `["l4"]`, traffic `net.dst.ip in {<ip>} and net.dst.port == <port> and net.protocol == "<tcp|udp>"` (`warpTraffic`), identity `identity.email in {"<email>" ...}` or, with `staff`, `identity.email matches "^[^@]+@<domain, each . as [.]>$"` (`warpIdentity`), empty device posture, a description naming the droplet file. Entries of one droplet on one port are joined. An entry that resolves to no one, or whose emails can't be written safely in an expression, keeps the rule it has (a `cloudflare-warp` warning): never an allow rule without an identity.
- **Which droplets:** status `exists` with a private IP, or `create` (then `pending`, the IP `(known after create)`), in a region with a tunnel. A missing or conflicting droplet, or one with no private IP yet, keeps its rules.
- **The default deny:** every rule that is not the tool's, enabled, `block`, filters exactly `["l4"]`, with no identity or device posture and IPv4 destination ranges (`net.dst.ip` or `ip.dst`, `in {…}` or `==`) is a candidate; the one whose ranges cover every known private IP of the wanted rules is the deny. None or several: the error `cloudflare-gateway-block-rule` and no `gateway-rule` op at all. It is needed only when some entry wants a rule.
- **Precedence:** a wanted rule the tool already has keeps its value while it is below the deny's and no other rule has it. Every other wanted rule gets the highest value below the deny that no existing rule (owned ones included) and no rule of this plan has, so no request ever collides with a rule still there. No room left: the same error.
- **Ops:** kind `gateway-rule`, key the rule name, `droplet` set (frozen droplets become `report`). `after` is the whole request body (`POST` to create, `PUT` to replace); `ids.id` the rule. An owned rule no entry wants, and a duplicate, is deleted (a `report` op while deletions are held back). Phase `PHASE.gateway`, after every other step, no dependencies.
- **Read failure:** `cloudflare-gateway-read-error` (an error: the check fails, the apply writes nothing). Token permission: Zero Trust Write (dashboard "Zero Trust: Edit"); the list alone also accepts Zero Trust Read.
- **Hand-made apps** (`warpSessionReport`): a self-hosted Access app the tool didn't create, with an `allow` policy and `allow_authenticate_via_warp` not `true`, gets one `info` note `cloudflare-warp-session-off` (shown under Notes in the PR comment, not in the Telegram warning count). Nothing is changed.
