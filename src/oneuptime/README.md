# oneuptime: on-call policies and owners in OneUptime

From the droplet and Worker files the tool keeps, in one dedicated OneUptime project (decision 22), the on-call policies that opt-in monitoring (`monitoring:`) pages, and the owners on them as project members (invited from the pull request check).

**The tool manages no monitors.** The health-check monitors it used to make (decisions 24, 25, 28, 29, 33, 34) are retired: it never lists, creates, changes, deletes or reports one, so whatever monitors the project holds are a person's to keep or delete. The one exception is outside this module: the one-time `monitoring-bootstrap` creates the monitoring Worker's heartbeat monitor (`src/monitoring/bootstrap.ts`).

## How a run goes

One provider (`createOneUptimeProvider` in `index.ts`) is the engine's `oneuptime` module. Inside it:

| Step | Order |
| --- | --- |
| observe (reads only, a read-only client) | members (`/team-member`) → on-call policies, their rules and rule users → incident and alert severities, only when some droplet or Worker opts in to `monitoring:` |
| plan (pure) | invites (`team-member`) → policies (`on-call-policy`), in one plan, plus the routing check (below) |
| apply (`mode: apply` only) | `applyPolicies` gets the policy ops. Then members and policies are read back, and the verified ids are published for the monitoring module. Invite ops are skipped: only the check sends invites. Any other kind is skipped as not a OneUptime object kind. |
| the check's invite step | the engine, not this module: after the plan of a passing check in `mode: apply`, `sendInvites` sends the plan's invites through the invite-only client. |

**`account.yaml` `oneuptime.mode`.** The engine enforces it (`src/engine.ts`), so nothing in this folder can get around it:
- **`observe`:** OneUptime is read and planned in every run. Every OneUptime change becomes a report op (`heldAction` = what `apply` mode would do, reason `observe mode: nothing will be written, would …`), so the PR comment shows the full plan under "OneUptime (observe mode: nothing will be written)". The apply never calls this module's apply (stage skipped), the check sends no invites, and the run's fetch refuses every OneUptime write anyway. Cloudflare, DigitalOcean and the ssh config are applied as usual. A OneUptime read that fails, or an error in its plan, still fails the run and blocks the whole apply (all-or-nothing, decision 16), as in `mode: apply`.
- **`apply`:** the apply writes policies; the check invites.
- **Fetch guard (both modes):** the engine wraps the run's fetch. A request to the OneUptime origin passes only when it reads (a POST to a `…/get-list`; never a GET, since 11.6.2 also writes through GET `/:id/update-item` and `/:id/delete-item`), inside the `apply oneuptime` stage of an apply run in `mode: apply`, or inside the check's invite step (then exactly `POST /api/team-member` with no query). Drift never writes.
- `applyPolicies` and `sendInvites` also refuse `mode: observe` themselves (defense in depth).

**The OneUptime url in a check comes from the base.** Every OneUptime request carries `ONEUPTIME_API_KEY` and the Access service token, and the url is in `account.yaml`, so a pull request could otherwise point them at a host of its own. A check therefore talks to OneUptime only when the base checkout's `account.yaml` names the same `oneuptime.url` and `project_id`. When the pull request adds the section, moves the url or project, or there is no base, the check makes no OneUptime request at all: the module isn't observed, its plan is empty, and warning `oneuptime-not-checked` says "OneUptime is checked after this account.yaml change is merged". So the pull request that first adds the `oneuptime` section shows no live OneUptime plan; the daily drift report (on `main`) and the next pull request's check do. Belt and braces, the engine's fetch refuses any request carrying a OneUptime credential (by header name or value) to any origin but the trusted one. Apply and drift run on `main` and trust its `account.yaml`. The other providers' API hosts are fixed in code, not read from `account.yaml`.

**Routing for monitoring.** `monitoringIds(ownerSetId)` answers the incident severity, alert severity and policy id of each level (Critical, Major, Minor) only when all of them were read completely, are distinct and match the wanted audience. Anything less is a warning for a service in shadow and an error for a live one (`oneuptime-monitoring-severities`, `oneuptime-monitoring-members`, `oneuptime-monitoring-policies`, `oneuptime-monitoring-disabled`). A severity list that can't be read counts as empty. A live service whose routing isn't verified after the policies were applied stops the apply ("Live monitoring routing could not be verified").

**Owners of incidents.** `ownerUserIds(ownerSetId)` answers the user ids of that set's owners, verified with its routing. The Worker names them as owners of each incident and alert it opens. They never block a service: without them OneUptime tells its project owners.

**Frozen droplets and Workers.** Policies and invites are per owner set and per person, not per file, so a frozen service's owners are still invited and its owner set still gets its policies.

## Inputs from the files (F1.1)

- **`account.yaml` `oneuptime`:** `url`, `project_id`, `mode` (`observe` or `apply`, above) and `team_id` (the hand-made team new owners are invited to). `on_call_policy_ids` and `probes` are gone.
- **`DesiredDroplet` (`src/core/desired.ts`):**
  - `monitoring`: the service settings of an opted-in droplet. The droplet is a service's root when `monitoring.service` is its own name; only roots need owners here.
  - `ownerEmails`: `owners:` expanded (groups to their members, lowercase, deduplicated, sorted); `ownerSetId`: its id, hashed as SSH access sets are (`peopleSetId` in `src/core/naming.ts`), undefined without owners.
- **`DesiredWorker`:** the same three fields for a Worker file with `monitoring:`. Each is a service of its own. `monitoredMembers` lists droplets and Workers together.

## Files

- `api.ts`: the API client, the list format and the severity catalogs, written for **OneUptime 11.6.2** from its source, plus the few monitor endpoints `monitoring-bootstrap` uses. If a live run disagrees, fix that one file.
- `api-people.ts`: the endpoints and wire shapes of members, invites, on-call policies, escalation rules and rule users, plus the invite-only client.
- `members.ts`: observe members, plan invites, `sendInvites`.
- `policies.ts`: observe, plan and apply on-call policies; `buildRefs`.
- `refs.ts`: `OneUptimeRefs`, how monitoring finds the ids it pages through, and the severity matching.
- `index.ts`: the provider (above).

## Requests

Base `account.oneuptime.url` + `/api`. Every request carries `CF-Access-Client-Id`, `CF-Access-Client-Secret` (OneUptime sits behind the staff login) and `ApiKey`. It also sends `ProjectID`, which 11.6.2 ignores for API keys (the project is the key's own). Lists are `POST .../get-list?skip=N&limit=100` with `{ query, select, sort: { createdAt: "ASC" } }`, reads that are allowed in read-only runs.

## Members, invites and on-call policies

`members.ts` and `policies.ts`, with their endpoints and wire shapes in `api-people.ts`. Written from OneUptime 11.6.2's source (the version that runs); the first live `mode: observe` run must confirm the list shapes.

**Who must be in the project.** Every owner of an opted-in service (its root's `owners:`), plus every member of the `admins` group in `account.yaml` (they are level 2 of every policy). A person counts as a member when any team of the project has a row for them, accepted or not.

**Members (`planMembers`).**
- Observes by listing `/team-member` with `user { email, name }` (an API key can't use `/user`). Rows are grouped by email across teams.
- A needed person in no team at all gets a `create` op, kind `team-member`, key the email: an invite to `oneuptime.team_id` (the hand-made Viewers team).
- Never for an address outside `email_domain` (error `oneuptime-invite-domain`).
- If any member row has no readable email, nobody is invited that run (warning `oneuptime-members-unreadable`; a warning so it doesn't block the rest of the apply). OneUptime sends the invitation email before it rejects a duplicate, so the tool must know every member first.
- Warning `oneuptime-invite-pending` per needed person who hasn't accepted: they are not paged until they accept.
- Info `oneuptime-member-unneeded` per member of the Viewers team whom nothing needs any more. Nobody is ever removed.
- No "no contact method" warning (decision 23 asked for one). In 11.6.2 an API key appears to read every member's phone and Telegram chat id, which looks like a OneUptime bug, so the tool doesn't rely on it. Owners set up their phone, Telegram and on-call rules in the project themselves.

**Invites (`sendInvites`).** The check sends the invites, so the email goes out before the merge (decision 23). The engine calls it only in a check, only in `mode: apply`, and only when the check otherwise passed (an invitation email can't be taken back). **Where and whom it invites never comes from the pull request:** `oneuptime.mode`, `team_id`, `url`, `project_id` and `email_domain` are taken from the base checkout's `account.yaml` (`--base`), and when the pull request changes any of them (or there is no base) the check invites nobody, with warning `oneuptime-invites-wait` ("invites wait until this account.yaml change is merged"). Owners may come from the pull request's droplet files and groups, but an address outside the base `email_domain` is never invited. So the pull request that switches `mode` to `apply` invites nobody itself; the first check after it is merged does; a failed invite is an error (`oneuptime-invite-failed`), and running the check again retries it. The apply never invites: its invite ops are skipped ("sent by the pull request check only"). The PR comment lists who this check invited, who wasn't invited and why, and who hasn't accepted yet.
- They go through `InviteOnlyClient`. It allows exactly `POST /team-member/get-list` (marked read) and `POST /team-member` with the body `{ data: { teamId: <oneuptime.team_id> }, miscDataProps: { email: <an email_domain address> } }` and nothing else. Every other method, path, query or body is refused before a request is made. This includes OneUptime's write aliases `/:id/update-item` and `/:id/delete-item`.
- Nothing is sent in `mode: observe` or in drift.
- The members are listed again just before sending, and anyone already in any team is skipped.
- A failed invite is recorded, never retried, and the others still go out.

**On-call policies (`planPolicies`, `applyPolicies`).** Three policies per distinct owner set of an opted-in service: Critical (key: the set id), Major (`<set id>:major`) and Minor (`<set id>:minor`). The rules below describe Critical. Major doesn't repeat and hands over to the admins who aren't owners after 30 minutes; Minor pages the owners once.
- Name `infra-sync: owners <set id>`. The description starts with the marker and the set id, then lists the owners.
- Ownership: the marker (`managed-by:infra-sync`, with `:major` or `:minor`) must be the description's first word.
- Rule 1 `Owners` (order 1): every owner. Rule 2 `Admins` (order 2): the `admins` group. Rule 2 is left out when the owners include every admin.
- Both rules have `escalateAfterInMinutes: 15`. In 11.6.2 this is how long the worker waits after running a rule before it runs rule order+1. After the last rule, it is the wait before the chain repeats. So with null or 0 on the last rule, the owners would be paged again the next minute.
- `repeatPolicyIfNoOneAcknowledges: true` and `repeatPolicyIfNoOneAcknowledgesNoOfTimes: 3`. The worker reads only the number: 3 means three passes after the first.
- Unacknowledged, a two-level policy pages the owners at minutes 0, 30, 60 and 90, and admins at 15, 45, 75 and 105. A one-level policy pages at 0, 15, 30 and 45. Each rule user added gets OneUptime's "added to on-call policy" notice, so the first apply sends each admin one per policy.
- Rule users go through `/on-call-duty-policy-escalation-rule-user`, both on create and on update (not `miscDataProps.users`). Only rows that differ are added or deleted, because OneUptime notifies a user on each add and each removal. A policy left half-made by a failed apply is completed by the next one.
- An owner or admin who isn't a project member yet is left out of the rules (warning `oneuptime-policy-user-missing`). The next apply adds them.
- While some member row has no readable email, no policy is created or changed (warning `oneuptime-policies-blocked`): that person would look like a stranger on a rule and be removed from it.
- `create` and `update` only touch owned policies, and include their rules and rule users. An update may delete parts of an owned policy: rule users who are no longer wanted, and rule 2 when it is no longer wanted (highest order first, since OneUptime renumbers the rules above a deleted one). A policy is never deleted.
- `report` covers three cases: an owned policy no service needs any more (delete it by hand), an owned duplicate of a set, and an owned policy whose rules aren't numbered 1, 2, … (renumbered by hand). In the last case, fix the numbering by hand, or delete the policy and the next apply recreates it.
- Policies the tool doesn't own are counted and never changed (their rules are listed with everyone else's, then ignored).
- Apply stops at the first failure. `mode: observe` writes nothing.
- Teams or schedules added by hand to a managed rule are not read or changed.

**Refs.** `buildRefs(members, policies, severities, alertSeverities)` returns `policyIdForSet(setId)`, `userIdForEmail(email)` (an invited person who hasn't accepted is a user already) and `monitoringIds(setId)`. The apply builds them again from what it reads back.

**Wire bodies (unconfirmed live).** `mode: observe` only exercises the list calls. The first real invite and the first apply are the first test of the write bodies. Ids are sent as plain strings: `BaseModel.fromJSON` assigns them as they are, and `ObjectID.toDatabase` accepts strings. The `_id` of a created object is read from the create answer (`BaseModel.toJSON`).

**Op kinds** (`ResourceKind`, `src/core/plan.ts`): `team-member` (key: the email), `on-call-policy` (key: the owner set id, plus `:major` or `:minor`).

## Output

The PR comment has one folded OneUptime section (`src/output/markdown.ts`): invites (sent by this check, not sent with the reason, would be or still to be invited, not accepted yet) and on-call policies. Warnings about people are with the other warnings. In observe mode its summary says "observe mode: nothing will be written" and each item reads "would create" / "would update". The apply summary, the drift report and Telegram note observe mode and invites still to send; the log line adds `oneuptime observe` and, after a check's invite step, `invites sent N failed N not sent N`. Invites are never counted as changes the apply makes or as hand-made drift.

## OneUptime 11.6.2: what to know

- **Invites always email**, even a duplicate (rejected only afterwards), so the tool lists every member first and invites only people in no team.
- **Every rule-user add or remove notifies the person**, so only differing rows are changed; the first apply sends each admin one "added to on-call policy" notice per policy.
- **The paging timing** (above): owners at 0/30/60/90 min, admins at 15/45/75/105 for a two-level policy, until someone acknowledges.
- **Contact methods** appear readable by an API key (a probable OneUptime bug); the tool doesn't use them.

## First live run (`mode: observe`): confirm these

- The list shapes: team members with `user.email`, policies, rules (`order`, `escalateAfterInMinutes`) and rule users.
- No warning `oneuptime-members-unreadable` (every member's email reads), and the plan is the same on two runs.
- Then, in `mode: apply`: the first invite (the write body), the first policy creates (their bodies, the `_id` in the answer), and a second check with no OneUptime change.

Tests are in `test/oneuptime/` (fake data only: `fake-oneuptime.ts` for severities and the monitors the tool must not touch, `fake-policies-members.ts` for people and policies, `fake-all.ts` both behind one fetch) and `test/engine-oneuptime.test.ts` (the engine's gates).
