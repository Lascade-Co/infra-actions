# oneuptime (B5): uptime monitors in OneUptime

OneUptime handles ongoing health (decision 3). The tool creates each site's monitors in OneUptime from the droplet files. Kuma is not used, because it has no supported API for creating monitors.

**F1 (in progress).** Monitors move to a dedicated project, each droplet's `owners:` are paged through an on-call policy per owner set, and droplets without a site can declare `health:` (decisions 22–32). F1.1 added the inputs; F1.2 rewrites this module to use them. Until then the module below still plans one monitor per site hostname, paging no policy.

## Inputs from the files (F1.1)

- **`account.yaml` `oneuptime`:** `url`, `project_id`, `mode` (`observe`: read and show the plan, write nothing, invite no one; `apply`: write), `team_id` (the hand-made team new owners are invited to) and `probes` (region slug → probe id). `on_call_policy_ids` is gone. The section's presence also makes two checks errors (owners, monitored paths; see `src/checks/README.md`). `mode` is read by the engine wiring in F1.3; nothing reads it yet.
- **`DesiredDroplet` (`src/core/desired.ts`):**
  - `monitors`: the site monitors, one per name (decision 24 as amended): the droplet's own name (`role: "origin"`, title `<droplet>: origin down`) and each extra hostname (`role: "brand"`, title `<droplet>: <brand> failed`), at the health path; an explicit `monitors:` list replaces them, `[]` means none.
  - `healthMonitor`: from `health:` (droplets without `web:` only): `http` port and path, or `tcp` port, with the droplet's `region`, its region's `probeId` and its `privateIpv4` when known.
  - `ownerEmails`: `owners:` expanded (groups to their members, lowercase, deduplicated, sorted); `ownerSetId`: its id, hashed as SSH access sets are (`peopleSetId` in `src/core/naming.ts`), undefined without owners.

## What it must do

- **`observeMonitors(ctx)`:** list the project's monitors (`account.oneuptime.url`, `project_id`).
  - **Access:** OneUptime sits behind the staff login, so every request carries the Access service-token headers (`CF-Access-Client-Id: ONEUP_ACCESS_CLIENT_ID`, `CF-Access-Client-Secret: ONEUP_ACCESS_CLIENT_SECRET`) as well as the API key (`ONEUPTIME_API_KEY`, in the header OneUptime documents).
  - **Read-only runs:** if OneUptime's list or query endpoints are POST, call them with `ApiClient.request(..., { read: true })`. Never do that for an endpoint that changes anything.
  - **Ownership:** a monitor is the tool's when its description starts with `managed-by:infra-sync` (`DNS_COMMENT_MARKER`). Count the others; never return or touch them.
- **`planMonitors(desired, observed)`** (pure):
  - **One HTTP monitor per entry in `DesiredDroplet.monitors`.** Defaults are already applied: with no `monitors:` key, every site hostname gets one at `web.healthPath`. Its key is `"<hostname><path>"`.
  - **What it checks:** the URL is `https://<hostname><path>`. It is healthy on 2xx/3xx. With `acceptApp404: true`, an app 404 with a non-empty body is healthy too, but the tunnel's empty 404 still fails (see the Worker's `src/health.ts` `classifyResponse`).
  - **Alerts:** none yet; F1.2 pages the owner set's on-call policy.
  - **Ops:** create, or update when an owned monitor differs. An owned monitor that no file wants any more becomes a `report` op, deleted by hand (build plan: create and update only).
  - **Paths behind a login:** checked offline by `src/checks` (`monitor-health-weak`, decision 29), no longer here.
- **`applyMonitors(ctx, ops)`:** create and update through the API, never delete.

## Inputs and outputs

- **Input:** `DesiredState` (`droplets[].monitors`, `droplets[].web`, `account.oneuptime`).
- **Observed:** `OneUptimeObserved`.
- **Output:** a `ModulePlan` and an `ApplyResult`.

If `account.oneuptime` is missing, return an empty plan with an info diagnostic.

## Port from

From the infra-sync Worker, take the probe rules and target list from `src/health.ts` (`classifyResponse`, `healthTargets`), but not the probing itself: OneUptime probes now. Tests go in `test/oneuptime/` and use fake data only.

## How it is built

`api.ts` holds everything specific to OneUptime's API: endpoints, headers, the `monitorSteps` wire format and how a monitor is read back. It was written from OneUptime 16.0.0's source and API reference without calling any instance, so if the first live read-only run disagrees, fix that one file. `index.ts` decides what to do.

**Requests** (base `account.oneuptime.url` + `/api`). Every request carries `CF-Access-Client-Id`, `CF-Access-Client-Secret`, `ApiKey` and `ProjectID: <project_id>`.

| What | Request |
| --- | --- |
| List monitors (read) | `POST /api/monitor/get-list?skip=N&limit=100` with body `{ query: {}, select: {...}, sort: { createdAt: "ASC" } }` |
| Monitor statuses (read) | `POST /api/monitor-status/get-list` (the same paging) |
| Incident severities (read) | `POST /api/incident-severity/get-list` |
| Create | `POST /api/monitor` with body `{ data }` |
| Update | `PUT /api/monitor/<id>` with body `{ data }`, never with `monitorType` (OneUptime can't change it) |

**A monitor.**
- **Fields:** a `Website` monitor named `<hostname><path>`, every minute (`* * * * *`), one step: `GET https://<hostname><path>` without following redirects (as the Worker's `redirect: "manual"`), a 10 s request timeout (`requestTimeoutInMs`) and 2 retries within the check (`retryCount`, as the Worker's re-probe of a failed check). Its description is `managed-by:infra-sync <key> (droplets/<file>; edits made here are overwritten)`.
- **Ownership and identity:** the description's first word is the marker (so a description starting `managed-by:infra-sync2` is not the tool's), and its second word is the key, so a monitor renamed by hand keeps its identity. When that word isn't shaped like `<hostname><path>`, or the description is only the marker, the monitor's name is the key.
- **Criteria,** judged in order, where the first match decides:
  1. *(only with `acceptApp404`)* `infra-sync: app 404 counts as up`. All of: online, status 404, and the body does not contain `error code: 1`. That body filter matches nothing on an empty body, so the tunnel's empty 404 still fails.
  2. `infra-sync: online`. All of: online, status 200–399. It sets the operational status.
  3. `infra-sync: offline`. Any of: not online, status ≥ 400, status < 200, **each judged over the last 3 minutes** (`evaluateOverTime`, `All Values`, 3 minutes). It sets the project's offline status and opens an auto-resolving incident at the most severe incident severity (paging no policy until F1.2).

  The healthy criteria come first on purpose. A windowed filter is judged from the stored samples only, and the source doesn't make clear whether the current check is already stored when the criteria run. With healthy first, a check that is healthy now always matches it and is never marked down, either way.
- **Paging noise (owner, 2026-11-19).** A site is marked offline, and paged, only after **3 failing minutes in a row**, as the Worker's `FAILS_TO_ALERT`. OneUptime's per-step `retryCount` only retries inside one check, so the 3 minutes come from "evaluate over time" on each offline filter: `All Values` fires only when every check of the window matched and the checks cover the whole window, so a new monitor or one bad minute never pages. Recovery (`online`, `app 404`) is judged on the latest check and comes first, so it is immediate. In the minutes before the window fills, no criteria matches and the monitor takes the default (operational) status.
- **Timeouts.** The Worker counted a timeout, a network error or a 429 as inconclusive (neither a failure nor a reset). OneUptime has no such outcome, so as close as it allows:
  - each check retries twice (10 s each) before it counts, so one slow answer is not a failed minute;
  - a check with no answer records no status code, so the status-code windows skip it, as the Worker did;
  - but it is "not online", so 3 minutes of nothing but timeouts do page (the Worker never paged on timeouts alone);
  - a 429 is an error answer and counts toward the status ≥ 400 window.

  There is deliberately no "inconclusive" criteria that matches timeouts without changing the status: a check that matches another criteria, or none, resolves an open auto-resolving incident (`MonitorIncident.shouldCloseIncident`), so it would resolve and reopen the incident mid-outage, which is more noise, not less. For the same reason, an outage that alternates between error answers and timeouts can drop out of the window for a minute.

  All of this is read from OneUptime's source (`main`, version 16.0.0, 2026-11-19: `CriteriaFilter.ts`, `EvaluateOverTime.ts`, `APIRequestCriteria.ts`, `MonitorMetricUtil.ts`, which writes a status-code sample only when the check got a status code, `MonitorIncident.ts`, `MonitorStep.ts`), not from a live instance.

**First live run: confirm these.**
- `requestTimeoutInMs`, `retryCount`, `evaluateOverTime` and `evaluateOverTimeOptions` come back from the list endpoint as written. If the server drops or renames one, every plan shows an update to every monitor forever; fix the field names in `api.ts`.
- A test outage pages once, after 3 minutes, and recovers once.
- **Project ids:** the operational status, the offline status and the severity are read from the project (lowest priority, lowest order). A project missing one is an error diagnostic.
- **Plan and ids:** the plan compares a normalised view of each monitor (`MonitorView`: URL, interval, redirects, criteria as text, on-call ids, status and severity names), never raw JSON. An update carries the existing step, criteria and incident ids so OneUptime keeps their history.

**Ops.**
- `create` and `update` on owned monitors only.
- `report` for an owned monitor that no file wants, an owned duplicate of a key, or an owned monitor whose type isn't `Website`.
- No deletes.
- Apply stops at the first failure and skips the ops after it.

**Diagnostics.**
- error `duplicate-monitor` and `oneuptime-project`.
- info `oneuptime-not-configured`.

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
