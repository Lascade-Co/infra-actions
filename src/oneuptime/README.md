# oneuptime (B5): uptime monitors in OneUptime

OneUptime handles ongoing health (decision 3). The tool creates each site's monitors in OneUptime from the droplet files. Kuma is not used, because it has no supported API for creating monitors.

**F1 (in progress).** Monitors move to a dedicated project, each droplet's `owners:` are paged through an on-call policy per owner set, and droplets without a site can declare `health:` (decisions 22–32). F1.1 added the inputs; F1.2a (this file's monitor sections, `monitors.ts`) plans and applies the monitors; the policies and members are F1.2b; the engine wires them together in F1.3.

## Inputs from the files (F1.1)

- **`account.yaml` `oneuptime`:** `url`, `project_id`, `mode` (`observe`: read and show the plan, write nothing, invite no one; `apply`: write), `team_id` (the hand-made team new owners are invited to) and `probes` (region slug → probe id). `on_call_policy_ids` is gone. The section's presence also makes two checks errors (owners, monitored paths; see `src/checks/README.md`). `mode` is read by the engine wiring in F1.3; nothing reads it yet.
- **`DesiredDroplet` (`src/core/desired.ts`):**
  - `monitors`: the site monitors, one per name (decision 24 as amended): the droplet's own name (`role: "origin"`, title `<droplet>: origin down`) and each extra hostname (`role: "brand"`, title `<droplet>: <brand> failed`), at the health path; an explicit `monitors:` list replaces them, `[]` means none.
  - `healthMonitor`: from `health:` (droplets without `web:` only): `http` port and path, or `tcp` port, with the droplet's `region`, its region's `probeId` and its `privateIpv4` when known.
  - `ownerEmails`: `owners:` expanded (groups to their members, lowercase, deduplicated, sorted); `ownerSetId`: its id, hashed as SSH access sets are (`peopleSetId` in `src/core/naming.ts`), undefined without owners.

## Files

- `api.ts`: everything specific to OneUptime's API (endpoints, headers, the `monitorSteps` wire format, how a monitor is read back), written for **OneUptime 11.6.2** from its source. If a live run disagrees, fix that one file.
- `monitors.ts`: observe, plan and apply the monitors.
- `refs.ts`: `OneUptimeRefs`, how the monitors find the ids they point at without building them:
  ```ts
  interface OneUptimeRefs {
    policyIdForSet(ownerSetId: string): string | undefined; // undefined = policy not created yet
    userIdForEmail(email: string): string | undefined;      // undefined = not a project member yet
  }
  ```
- `index.ts`: the provider. `createOneUptimeProvider(ctx, refs?)` takes a `RefsSource` (`() => OneUptimeRefs`), called once by `diff` and again by `apply`. **The engine must apply the policies (and members) first and make the source return refs refreshed after that**, so a policy created in this apply resolves when the monitors are written. Without a source (until F1.3 wires one) the monitors page no policy and their owners are left as they are (info `oneuptime-owners-not-wired`); everything else is managed.

## Monitors (decisions 24, 25, 27)

**Which.** Keys identify a monitor across runs (the description's second word):
- **Site monitors:** one `Website` monitor per entry in `DesiredDroplet.monitors`, so one per name: the droplet's own name (title `<droplet>: origin down`) and each brand hostname (`<droplet>: <brand> failed`), at the health path, `https://<hostname><path>`. Key `<hostname><path>`. When the origin is down every name fails, so the origin's incident is the one to read first.
- **`health:` monitors** (droplets without `web:`): `http` → a `Website` monitor on `http://<private ip>:<port><path>`; `tcp` → a `Port` monitor on the private IP and port. Title `<droplet>: health check failed`. Key `health:<droplet>`, so a changed port or path updates the same monitor (the IP is never part of the key). Pinned to its region's probe (below). A droplet created in this apply has no IP yet: its op is `pending` and planned again once the droplet is up. No probe in the region: nothing is planned (`src/checks` reports it) and an existing monitor is left alone. An existing droplet without a private IP: warning `health-monitor-no-ip`.

**The monitor's name is its incident title.** Its description is `managed-by:infra-sync <key> (droplets/<file>; edits made here are overwritten)`. Ownership: the description's first word is the marker (so `managed-by:infra-sync2` is not the tool's); when the second word isn't shaped like a key, the monitor's name is the key, which (names being titles now) matches no wanted key: such a monitor is reported and a new one created.

**Fields:** every minute (`* * * * *`); **one step** (11.6.2 accepts several but judges only the first); a 10 s request timeout (`requestTimeoutInMs`) and 2 retries within the check (`retryCount`, as the Worker's re-probe; **never 0**, which the probe reads as 5). Website steps: `GET` without following redirects (as the Worker's `redirect: "manual"`). Port steps: `monitorDestination {_type: "IP"}`, `monitorDestinationPort {_type: "Port"}`.

**Criteria,** judged in order, where the first match decides; each has a non-empty description (11.6.2's dashboard refuses to save criteria without one):
1. *(Website with `acceptApp404` only)* `infra-sync: app 404 counts as up`. All of: online, status 404, and the body does not contain `error code: 1`. That body filter matches nothing on an empty body, so the tunnel's empty 404 still fails.
2. `infra-sync: online`. Website: online and status 200–399; Port: online. Sets the operational status.
3. `infra-sync: offline`. Any of (Website): not online, status ≥ 400, status < 200; (Port): not online; **each judged over the last 3 minutes** (`evaluateOverTime`, `All Values`). Sets the offline status and opens an auto-resolving incident titled with the monitor's title, at the project's most severe incident severity, paging the droplet's owner-set policy (`CriteriaIncident.onCallPolicyIds`).

Healthy comes first on purpose: a check that is healthy now always matches it and is never marked down, so recovery is immediate.

**Paging noise and 11.6.2.** A failure pages only after every check of the last 3 minutes failed, with one gap: **11.6.2 has no window-coverage check** (`EvaluateOverTime.ts` returns whatever samples the window holds; newer versions added `isWindowCovered`). A window with a single failing sample satisfies "All Values", so **a brand-new monitor can page on its first failing check**, and so can a monitor right after a gap in its samples. Accepted for now; OneUptime 16.0.0 has the check, so an upgrade removes the gap. Windows are per monitor, across its probes.

**Timeouts.** The Worker counted a timeout, a network error or a 429 as inconclusive. OneUptime has no such outcome, so as close as it allows: each check retries twice before it counts; a check with no answer records no status code, so the status-code windows skip it; but it is "not online", so 3 minutes of nothing but timeouts do page; a 429 counts toward the status ≥ 400 window. There is deliberately no "inconclusive" criteria: a check that matches another criteria, or none, resolves an open auto-resolving incident (`MonitorIncident.ts`), which would resolve and reopen it mid-outage.

## Owners and paging (decision 27)

- **Policy:** the incident pages `refs.policyIdForSet(droplet.ownerSetId)`. When the policy doesn't exist yet the plan shows `owners <set id> (policy created in this apply)` in `onCall` and the reason, and apply resolves the id from the refreshed refs; if it still doesn't resolve, that op fails (the policies must be applied first).
- **Monitor owners:** the owner set's users. A create sends them as `miscDataProps.ownerUsers`; an update adds missing `/monitor-owner-user` rows (`isOwnerNotified: true`, as a create does) and deletes the rows of users who aren't owners. Only user rows: owner **teams** are never read or touched.
- **At apply** every planned owner must still resolve (the refreshed refs must include the members), or the op fails rather than delete that owner's row.
- **Owners who aren't users yet** are left out, with warning `monitor-owners-not-users` per droplet naming how many and who; the next apply adds them once they joined.
- The plan shows people as emails (`owners`), and policies as `owners <set id>`; an id the refs don't know shows as itself (`user <id>`).

## Probes (decision 25)

A `health:` monitor runs only on its region's probe (`account.yaml` `oneuptime.probes`): that `/monitor-probe` row enabled (created when missing) and every other row of the monitor disabled. Site monitors keep the probes OneUptime gives them.

A create is not atomic in 11.6.2: after answering, OneUptime attaches its auto-enabled probes (and the `miscDataProps` owners) in an un-awaited chain. So apply waits 5 s (`PROBE_SETTLE_MS`) after creating a health monitor, reads its probe rows, then pins; "Probe is already added" counts as done. Whatever arrives later (an extra probe, missing owners) shows in the next plan as an update and is repaired by the next apply; until then a wrong-region probe feeds the same 3-minute window.

## Ops and diagnostics

- `create` and `update` on owned monitors only. An update writes only what differs: the monitor (`PUT`, never with `monitorType`, keeping its step, criteria and incident ids so OneUptime keeps their history), its owner rows, its probe rows.
- `report` for an owned monitor that no file wants, an owned duplicate of a key, or one whose type isn't the wanted one (OneUptime can't change a type: delete it by hand and the next apply creates it).
- No monitor deletes. Apply stops at the first failure and skips the ops after it.
- The plan compares a normalised view (`MonitorView`: URL, interval, redirects, criteria as text, incident title, on-call, owners, enabled probes, status and severity names), never raw JSON.
- Diagnostics: error `duplicate-monitor`, `oneuptime-project` (the project lacks an operational status, an offline status or a severity); warning `monitor-owners-not-users`, `health-monitor-no-ip`; info `oneuptime-not-configured`, `oneuptime-owners-not-wired`.

## Requests

Base `account.oneuptime.url` + `/api`. Every request carries `CF-Access-Client-Id`, `CF-Access-Client-Secret` (OneUptime sits behind the staff login) and `ApiKey`. It also sends `ProjectID`, which 11.6.2 ignores for API keys (the project is the key's own). Lists are `POST .../get-list?skip=N&limit=100` with `{ query, select, sort: { createdAt: "ASC" } }`, reads that are allowed in read-only runs.

| What | Request |
| --- | --- |
| Monitors, statuses, severities (read) | `POST /api/monitor/get-list`, `/api/monitor-status/get-list`, `/api/incident-severity/get-list` |
| Owner and probe rows (read, project-wide, kept for owned monitors) | `POST /api/monitor-owner-user/get-list`, `/api/monitor-probe/get-list` (after a create: `query: { monitorId }`) |
| Create a monitor | `POST /api/monitor` with `{ data, miscDataProps: { ownerUsers } }` |
| Update a monitor | `PUT /api/monitor/<id>` with `{ data }` |
| Owner rows | `POST /api/monitor-owner-user` `{ data: { monitorId, userId, isOwnerNotified: true } }`; `DELETE /api/monitor-owner-user/<row id>` |
| Probe rows | `POST /api/monitor-probe` `{ data: { monitorId, probeId, isEnabled: true } }`; `PUT /api/monitor-probe/<row id>` `{ data: { isEnabled } }` |

**First live run (observe): confirm these.**
- `requestTimeoutInMs`, `retryCount`, `evaluateOverTime`, criteria descriptions and `monitorDestinationPort` come back from the list endpoint as written; otherwise every plan shows an update forever (fix `api.ts`).
- The owner-user and probe lists answer the API key, and a `get-list` `query` on `monitorId` filters.
- A test outage pages once, after 3 minutes, and recovers once.

Tests are in `test/oneuptime/` (fake data only; `fake-monitor-rows.ts` adds the owner and probe rows to the in-memory OneUptime).

## Members, invites and on-call policies (F1.2b)

`members.ts` and `policies.ts`, with their endpoints and wire shapes in `api-people.ts`. Written from OneUptime 11.6.2's source (the version that runs); the first live `mode: observe` run must confirm the list shapes.

**Who must be in the project.** Every owner of a droplet with a monitor (site monitors or `health:`), plus every member of the `admins` group in `account.yaml` (they are level 2 of every policy). A person counts as a member when any team of the project has a row for them, accepted or not.

**Members (`planMembers`).**
- Observes by listing `/team-member` with `user { email, name }` (an API key can't use `/user`). Rows are grouped by email across teams.
- A needed person in no team at all gets a `create` op, kind `team-member`, key the email: an invite to `oneuptime.team_id` (the hand-made Viewers team).
- Never for an address outside `email_domain` (error `oneuptime-invite-domain`).
- If any member row has no readable email, nobody is invited (error `oneuptime-members-unreadable`). OneUptime sends the invitation email before it rejects a duplicate, so the tool must know every member first.
- Warning `oneuptime-invite-pending` per needed person who hasn't accepted: their monitors run, but they are not paged until they accept.
- Info `oneuptime-member-unneeded` per member of the Viewers team whom nothing needs any more. Nobody is ever removed.
- No "no contact method" warning (decision 23 asked for one). In 11.6.2 an API key appears to read every member's phone and Telegram chat id, which looks like a OneUptime bug, so the tool doesn't rely on it. Owners set up their phone, Telegram and on-call rules in the project themselves.

**Invites (`sendInvites`).** The check sends the invites, so the email goes out before the merge (decision 23).
- They go through `InviteOnlyClient`. It allows exactly `POST /team-member/get-list` (marked read) and `POST /team-member` with the body `{ data: { teamId: <oneuptime.team_id> }, miscDataProps: { email: <an email_domain address> } }` and nothing else. Every other method, path, query or body is refused before a request is made. This includes OneUptime's write aliases `/:id/update-item` and `/:id/delete-item`.
- Nothing is sent in `mode: observe` or in drift.
- The members are listed again just before sending, and anyone already in any team is skipped.
- A failed invite is recorded, never retried, and the others still go out.

**On-call policies (`planPolicies`, `applyPolicies`).** One policy per distinct owner set of a monitored droplet (key: the set id).
- Name `infra-sync: owners <set id>`. The description starts with the marker and the set id, then lists the owners.
- Ownership uses the monitors' rule: the marker must be the description's first word.
- Rule 1 `Owners` (order 1): every owner. Rule 2 `Admins` (order 2): the `admins` group. Rule 2 is left out when the owners include every admin.
- Both rules have `escalateAfterInMinutes: 15`. In 11.6.2 this is how long the worker waits after running a rule before it runs rule order+1. After the last rule, it is the wait before the chain repeats. So with null or 0 on the last rule, the owners would be paged again the next minute.
- `repeatPolicyIfNoOneAcknowledges: true` and `repeatPolicyIfNoOneAcknowledgesNoOfTimes: 3`. The worker reads only the number: 3 means three passes after the first.
- Unacknowledged, a two-level policy pages the owners at minutes 0, 30, 60 and 90, and admins at 15, 45, 75 and 105. A one-level policy pages at 0, 15, 30 and 45. Each rule user added gets OneUptime's "added to on-call policy" notice, so the first apply sends each admin one per policy.
- Rule users go through `/on-call-duty-policy-escalation-rule-user`, both on create and on update (not `miscDataProps.users`). Only rows that differ are added or deleted, because OneUptime notifies a user on each add and each removal. A policy left half-made by a failed apply is completed by the next one.
- An owner or admin who isn't a project member yet is left out of the rules (warning `oneuptime-policy-user-missing`). The next apply adds them.
- While some member row has no readable email, no policy is created or changed (warning `oneuptime-policies-blocked`): that person would look like a stranger on a rule and be removed from it.
- `create` and `update` only touch owned policies, and include their rules and rule users. An update may delete parts of an owned policy: rule users who are no longer wanted, and rule 2 when it is no longer wanted (highest order first, since OneUptime renumbers the rules above a deleted one). A policy is never deleted.
- `report` covers three cases: an owned policy no droplet needs, an owned duplicate of a set, and an owned policy whose rules aren't numbered 1, 2, … (renumbered by hand). In the last case, fix the numbering by hand, or delete the policy and the next apply recreates it.
- Policies the tool doesn't own are counted and never changed (their rules are listed with everyone else's, then ignored).
- Apply stops at the first failure. `mode: observe` writes nothing.
- Teams or schedules added by hand to a managed rule are not read or changed.

**Refs for the monitors.** `buildRefs(members, policies)` returns `policyIdForSet(setId)` and `userIdForEmail(email)`. `applyPolicies(ctx, ops, { refs })` records the policies it creates, so the monitors applied after it can page them.

**Wire bodies (unconfirmed live).** `mode: observe` only exercises the list calls. The first real invite and the first apply are the first test of the write bodies. Ids are sent as plain strings: `BaseModel.fromJSON` assigns them as they are, and `ObjectID.toDatabase` accepts strings. The `_id` of a created object is read from the create answer (`BaseModel.toJSON`).

**Op kinds.** `team-member` (key: email) and `on-call-policy` (key: owner set id) are not yet in `ResourceKind` (`src/core/plan.ts`).
