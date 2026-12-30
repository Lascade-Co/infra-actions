# Monitoring rollout runbook

This runbook describes how one service moves from shadow monitoring to live paging, and how to undo that. The old
OneUptime health-check monitors are gone: a service that is not live here has no paging at all. It is for the person
running the rollout and for the reviewers of each per-service pull request.

**Agent changes wait for a switch.** The repository variable `MONITORING_AGENTS_ENABLED` is the switch, and it takes
effect in this build. Once the one-time bootstrap has run (see "Worker bootstrap") and the switch is exactly `true`,
apply attaches the installer SSH grant to opted-in nodes, installs, upgrades and removes their agents, and deploys new
monitoring Worker versions. With the switch unset or anything else, every agent change and every new installer grant is
held, and the plan says so on each row. Live paging is still a separate, per-service decision (see "Cutover"). A
service with a `monitoring:` section is live unless it says `mode: shadow`, so adding one without a mode is that decision.

**What the plan shows.** With the switch on, the PR check and apply plan the same agent changes: each change row is the
exact change apply will make, and every other node's row says why it is held. Apply works out those changes again from
fresh reads right before it acts. A node whose change differs (a link removed in the dashboard, a grant the plan expected
that was not attached, a journal moved) holds its own service: that service's changes are skipped, each saying which
node and which change differed ("held: the planned create (install 1.2.3) of <node> differs at apply time ..." or "...
is not in the approved agent plan at apply time: <why>", and "held: its service's cohort is held at apply time: <node>
changed between the plan and the apply" for its siblings). Every other service goes ahead. Only when a difference
cannot be tied to a node is every change skipped with "held: the planned agent changes do not match the approved agent
plan". Run apply again; it plans from the new state.

**A held apply still succeeds.** Skipped changes are not failures: an apply whose agent changes were all held exits 0
and its check is green. Look at the apply summary (the "Skipped: <reason>" sections) or the Telegram message (the
"Skipped" list) for the held rows and their reasons.

**A node's first install happens in one apply.** The Cloudflare stage runs before monitoring in the same apply. When its
plan attaches a node's installer grant, the monitoring plan of that run expects the grant and plans the install, and
the monitoring apply, which reads the grant afresh, makes it. If the attach did not happen, that node's service is held
as above and the next apply installs it. A node whose grant the run does not attach (the attach is held, for example)
says "no installer grant on the node yet: it installs in the apply whose Cloudflare plan attaches the grant".

**Work with no agent change still runs.** Some work is done only by apply's monitoring step: resuming a Worker
activation an earlier run left pending, resuming a cohort switch an earlier run left unjournaled, deploying the Worker
change of an edge-only service (one with no agent node: its first deploy, a check threshold, or a reviewed config that
an earlier update failed to deploy), retiring a service head no longer publishes (see "Retiring a service from the
Worker"), forgetting the retained-data marker of a gone node, cancelling the recorded opt-out of a
node opted in again before its removal started, and recording a held removal's opt-out. The plan shows each as a change row of its own, naming its
cause: a "Monitoring Worker cohorts" row per service, a "Monitoring agent records" row per node. That row is what makes
apply run the step. Apply reports each row from what the run left, read back afterwards (the journal, the Worker pass):
a row is applied only when the work shows as done. A row whose work was already done by the time apply acts is skipped
with "no longer due at apply time: nothing left to do"; one whose service or node is held by then is skipped with that
hold; a Worker row whose pass had nothing to deploy for its service is skipped with "no-op: the Worker pass had nothing
to deploy for this service".

Every name below is a made-up example (`staging-app.example.com`, `service-a.example.net`,
`service-a-worker.example.net`). Real hostnames, droplet names, IDs and people belong only in the private `infra` data
repo and never appear in this repo.

## The readiness gate

`src/monitoring/readiness.ts` exports `readiness(evidence)`, which returns `{ready, blockers}`. It is an offline, pure
function over evidence that people gathered. It makes no network calls, holds no credentials and cannot change a
service's mode.

- `ready: true` means the evidence is complete and every part of it passes. That is input to a sign-off decision. It
  does not switch anything on; each service goes live through its own pull request (see "Cutover").
- The gate fails closed. A value that is missing, `null`, not a finite number, negative or of the wrong type is a blocker,
  and so is a measurement with no configured limit to compare against. Unknown never counts as passing.
- Each blocker is one line that begins with the name of the field or service it concerns, so a reviewer can see what is
  missing. All blockers are listed together, not just the first.

The evidence has two parts.

**Per service.** Take each canonical service name and its environment in `expectedServices` from the approved pilot
scope, not from the list of services that reported. Record the reviewed UTC comparison window once. For each service,
record its completed whole `days` in shadow, its own `ownerReviewedDifferences`, and the shadow store's measured span
(`service`, `environment`, `from`, `through`) together with all of its unknown intervals (`coverage.gaps`). Use a single
complete snapshot for both the span and the gaps. Supply `[]` only when that snapshot recorded no gaps; do not substitute
an empty list for missing or partial data, or trim the list to an earlier review window. The gate runs the
[shadow comparison](monitoring-shadow.md) itself using just those records and the reviewed window. It does not accept a
precomputed availability value. An absent, duplicate, or out-of-scope service entry blocks the pilot, even if its
neighbors passed.

Each service needs at least seven whole shadow days and at least seven days of measured coverage **inside** the reviewed
window. Coverage is not uptime. A window can include quiet periods, failures, and unknown intervals; it does not need
constant traffic or perfect health. The readiness check counts time outside the measured span and unknown time within it
against that service's uncertainty limit. Zero usable coverage blocks even if the limit would otherwise allow it. Keep
service-level evidence and blocker details private.

**Pilot-wide.** These apply across the pilot as a whole:

- Shadow ran on both a 512 MB node and a 1 GB node under representative load. For each node size, agent memory, CPU,
  local recording disk, queue depth and ingest stayed inside the limits configured for that size. Report the worst value
  seen on any node of that size. The limits come from the reviewed monitoring settings, not from whoever fills in the
  evidence, so reviewers should read them: a limit loosened to fit the numbers defeats the gate.
- Monitoring caused no outage, shadow missed no confirmed Critical outage, and replayed data triggered no page. Each is a
  measured zero rather than an absence of reports.
- Telemetry drops and uncertain data were within their reviewed limits. Record the measurements and limits as fractions
  from 0 to 1. The uncertainty limit also applies to each service independently.
- Real paging and acknowledgement worked in an approved isolated test, as described under "External actions".
- An actual rollback worked: the previous agent and its matching config were restored, and the service was in shadow
  again. Neither an install test nor a paging test substitutes for this exercise.
- The node checks listed under "Pilot" were all done.
- Keep publication and privacy evidence separate: record the approved, published and verifiable agent release, and
  independently verify the Worker trace privacy controls on the candidate build. The installer must have an exercised
  real transport; the Django tracing integration must work; and request-stall detection needs its own proof from the
  response finish stream. A passing shadow comparison satisfies none of these prerequisites on its own.

An example of a result that is not ready:

```
ready: false
blockers:
  services.service-a.example.net.days: shadow ran 6 days, at least 7 required
  services.service-b.example.net: no evidence for this expected service, which blocks
  nodes.node512Mb.agentMemoryMb: agent memory in MB on the 512 MB node 70 is over the configured limit 64
  cancelOnRecovery: a pending call is cancelled on recovery (the evidence shows it does not)
  prerequisites.releasePublished: the agent release is published and verifiable (no evidence, which blocks)
```

## External actions

Building and testing the monitoring code is not permission to act outside it. Every step below reaches into a real
system and needs its own recorded approval. Approval for one never carries over to another.

- Source and releases: creating or publishing the agent repository, and cutting a release from it.
- Secrets and access: storing credentials in the secret manager, issuing the monitoring service token with the SSH
  access it needs, and marking each node's host identity as trusted.
- Deployed parts: deploying the Worker, and creating the OneUptime routes and policies.
- Live use: choosing the real pilot nodes, switching on live telemetry, and placing test calls or pages.

Do all paging tests against a throwaway project whose recipients have agreed to be called and messaged. Check each of
the following against the OneUptime version that is actually installed, not against its documentation:

- the request and response shapes the tool depends on
- which severity pages which channel
- that the Telegram acknowledge link works through Access
- that a Minor incident does not notify again
- that a pending call is withdrawn at minute 14:59 and not later
- that a Critical incident pages without delay
- that repeated failures escalate the existing incident (flapping) instead of opening a second one
- that a retried note does not duplicate
- that one outage reads as a single timeline

Use the evidence checklist in [OneUptime paging compatibility](../monitoring-worker/docs/paging-compatibility.md). The
private incident is the timeline; only a linked alert pages, and OneUptime owns the call timer. Verify that the installed,
pinned build supplies authoritative ACK timing: the incident's ACK interval and the alert's state history must be
complete and ordered on the same provider clock, including after cleanup and a restart. Check both alert ACK and human
incident ACK or resolution with the coordinator's pending-page sync wired; isolate provider behaviour by checking with
and without sync in the test project. Record actual calls and their suppression at the deadline, including recovery at
14:59, and show that a later Critical promotion still pages. A successful API response or a mock does not prove the call
stopped. If timing or cancellation is not proven on the pinned build, keep live delivery off.

Any behaviour you cannot demonstrate keeps the service in shadow. Local unit tests cannot tell you whether a real phone
rings, or whether the smallest droplet has room to spare. Only the pilot can.

## Worker bootstrap

Apply never creates the monitoring Worker, its Durable Object namespace or its secrets. A person does that once, from an
operator machine, with `monitoring-bootstrap`. Run it only after the heartbeat privacy checks below pass and after the
OneUptime and Cloudflare API shapes listed in the bootstrap's report have been verified read-only.

1. Create the two Cloudflare tokens in the Cloudflare dashboard and paste each straight into Infisical (`/monitoring`
   folder, `infra` project, `prod` environment). They are `MONITORING_WORKER_TOKEN` (Workers Scripts edit only) and `ANALYTICS_TOKEN`
   (the analytics read token; see [Monitoring Cloudflare Workers](#monitoring-cloudflare-workers) for what a monitored Worker adds to it). Bootstrap refuses to start without both. The bootstrap never creates Cloudflare tokens.
2. Run `node dist/cli.js monitoring-bootstrap <infra-dir> --dry-run`. It does every check that needs no created object
   and stops before the first write. Fix whatever it reports.
3. Run it again without `--dry-run`. It writes every generated value to Infisical before it creates anything. Then it
   creates the heartbeat monitor and ingestion key, uploads the Worker with seven secrets (the six fixed ones plus
   `MONITORING_VERIFIERS`), copies the apply secrets, including `MONITORING_WORKER_TOKEN`, to the GitHub `production`
   environment through stdin, and creates the `monitoring-state` branch.
4. If it stops part way, run it again with `--resume`. It reads the values back from Infisical and generates nothing new.
5. Make sure `MONITORING_SSH_KEY`, `MONITORING_ACCESS_ID` and `MONITORING_ACCESS_SECRET` exist in the `production` environment. The repository variable `MONITORING_AGENTS_ENABLED` takes effect: set it to `true` only when you want apply to start attaching installer grants and changing agents. Until then every agent change and installer grant stays held with "rollout guard closed".

The Worker has `workers.dev` and preview URLs off and the `Coordinator` namespace at migration `v1`. The six fixed
secrets are `OPERATOR_READ_SHA256`, `OPERATOR_WRITE_SHA256`, `ANALYTICS_TOKEN`, `WORKER_HEARTBEAT_URL`,
`WORKER_HEARTBEAT_ORIGIN` and `WORKER_HEARTBEAT_SECRET`. Later versions inherit these secrets by name; the uploader
cannot read secret values, so it refuses a serving version that lacks any of them. Live paging also needs the Worker's own
OneUptime login: the six `MONITORING_PAGING_*` secrets of the `production` environment, all or none. Apply sets them on
every version it uploads, as the Worker's `ONEUPTIME_*` secrets, so a changed value takes effect with the next upload. Never
add or change a Worker secret in the Cloudflare dashboard: that makes a version apply doesn't know, and every later upload is refused. An upload keeps 13 of the Worker's 64 binding slots for these twelve
secrets and the namespace, so payload chunks may use at most 51. The Worker serves only on the hostname recorded in
`account.yaml` `monitoring.worker.hostname`.

## Production secrets and state

Apply reads these secrets from the `production` environment of this repository. The source of record for every value is
the Infisical `/monitoring` folder. A value never appears in a pull request, a log or the state branch.

| Secret | Who creates it |
|---|---|
| `MONITORING_CREDENTIAL_KEY` | Bootstrap generates it. Every node's coordinator token derives from it. |
| `MONITORING_OTLP_TOKEN` | OneUptime returns it when bootstrap creates the ingestion key. |
| `MONITORING_OPERATOR_TOKEN` | Bootstrap generates it. Write access to the Worker's operator API. |
| `MONITORING_OPERATOR_READ_TOKEN` | Bootstrap generates it. Read access. The deployer needs both operator tokens. |
| `MONITORING_WORKER_TOKEN` | A person creates it in the Cloudflare dashboard (Workers Scripts edit only). |
| `MONITORING_SSH_KEY` | The existing `ci-deploy-permanent` Deployment key. Its private half is stored in Infisical `prod` under `/monitoring`, next to the other monitoring values, and is synced to this repository's secrets. |
| `MONITORING_PAGING_ORIGIN`, `_PROJECT_ID`, `_VERSION`, `_API_KEY`, `_ACCESS_ID`, `_ACCESS_SECRET` | The Worker's own OneUptime login, needed once a service is live. A restricted key, not CI's `ONEUPTIME_API_KEY`. After a OneUptime upgrade, change `_VERSION` too. |
| `INFRA_APP_CLIENT_ID`, `INFRA_APP_PRIVATE_KEY` | The infra GitHub App. Apply mints a short-lived `INFRA_GH_TOKEN` from them, and also uses it to read and write the `monitoring-state` branch. |
| `MONITORING_ACCESS_ID`, `MONITORING_ACCESS_SECRET` | A person copies them from the `infra-monitoring` Cloudflare service token. |

If any of these is missing, apply holds every agent row with a reason that names the missing input. It makes no SSH
connection and no Worker call, and other modules run as usual.

**Monitoring state** lives on the `monitoring-state` branch of the private `infra` repo. Only apply writes it (and, for one service at a
time, the person-run `monitoring-clear-switch` below), and it holds no secrets: hashes, counters, IDs, proofs, manifests and journals. `ssh-config`, `snapshot` and `monitoring-state`
are the apply-owned branches. The PR check fails an infra pull request whose base is one of them. That check is
advisory (the free plan has no required checks) and cannot catch a direct push, so only apply should ever write those
branches. If the check cannot read the pull request's base, it warns and skips. A hand-edited, unknown-version or
out-of-order state file holds every monitoring change until a person fixes it.

Apply logs in to a node as `ubuntu` with `sudo -n`, using the Deployment key, through Cloudflare Access with the
`infra-monitoring` service token. It does not check the node's host key, so a new node needs no host key step
([ADR 0021](adr/0021-no-ssh-host-key-check.md)).

**Deployment key check on adopted droplets.** A droplet the tool did not build may not have the Deployment key or
passwordless sudo. Before you opt one in, use the web console to confirm that the key is in the `ubuntu` user's
authorized keys and that `sudo -n true` works for that user. If either fails, fix the droplet first. Apply cannot repair
a login it cannot make.

## Emergency stop and revocation

**Stop everything.** Set the repository variable `MONITORING_AGENTS_ENABLED` to anything other than `true`. A run reads
it once at the start, so the next run is affected. To stop a run already in progress, cancel it. Its journals are
write-ahead: the next apply, of whatever commit is then the head of main, resumes or settles what the cancelled run left,
from fresh evidence only (see "If an agent rollout stops midway"). One cancel point still needs a person: during an
agent's install, before that agent switched; its row says so. With the switch off:

- apply makes no new agent installs, upgrades or removals;
- no new installer SSH grant attaches or detaches (existing grants stay);
- people and group Access changes, including revocations, still go through. They never wait on the switch or on any
  monitoring state.

**Revoke installer SSH access for one node.** Remove the `infra-monitoring` grant from that node's SSH app in the
Cloudflare Access dashboard. The next apply records the node as revoked and never attaches the grant again. To bring the
node back:

1. Remove its monitoring opt-in in a pull request.
2. Let the removal finish. Apply can no longer log in, so a person must uninstall the agent by hand.
3. Opt the node in again.

Do not add the grant back by hand. Apply leaves such a link as it is and never uses it: the node stays revoked (no SSH,
no agent changes), people and group changes on its app still go through, and every run ends failed with a security
finding naming the node until a person removes the link.

## Removing a node and replacement nodes

To take a node out of monitoring, remove its opt-in in a pull request. Apply then does these steps in order:

1. Bumps the node's token counter.
2. Activates the service's next Worker version without the node. From this point its token is rejected, and nothing pages
   for its silence.
3. Uninstalls the agent over SSH. Local recordings stay on the host.
4. Checks that the Worker no longer knows the node.
5. Revokes its SSH grant and deletes its record.

If SSH fails (the droplet is down or has no route), the removal waits and retries on each run. The node is already cut
off. If the droplet is deleted, the removal finishes on its own once DigitalOcean shows it gone. When a removal is held,
the plan says in words what a person must do.

**Opting a node in again before its removal finished** needs no manual step. If the removal had not started (only the
opt-out was recorded), apply cancels it and the agent stays. If it had started, or the removal of its service's root had,
apply finishes it first, in the steps above; the node's row says "finishing the removal before reinstalling". The next apply (dispatch it by hand if no push
follows) installs the agent fresh, with a new grant and new credentials. The node is not monitored in between. Other
services are not affected. A node that is frozen, or whose installer access is denied or revoked, stays held as usual.

A droplet replaced under the same name (a new instance) is **held**. Apply does not reinstall it; automatic replacement
is a follow-up. Remove the node's opt-in, let the removal finish, then opt it in again.

Do not remove `account.monitoring`, or the `infra-monitoring` entry under the Cloudflare service tokens, from
`account.yaml` while any node is opted in or any installer record exists in Monitoring state, including revoked and held
ones. Remove the opt-ins first and let every removal finish. Otherwise people changes on those SSH apps can be held and
stale links can be misread.

**Traces** need agent 0.2.0 or later; a node with traces on and an older agent is held. Turning them on lets the agent
accept traces from containers on its own server, on port 4318 of Docker's internal network. It needs no token, and
nothing outside the server can reach it. The application must also be built on the shared Django image with tracing and
set `INFRA_AGENT_TRACING=true` and `OTEL_SERVICE_NAME=<service name>`. OneUptime gets failed and slow requests only.

## Retiring a service from the Worker

A service leaves the Worker when head no longer publishes it: every node of it opts out, its droplets are deleted, or
monitoring is turned off for it. What happens depends on whether it still has agent nodes.

- **A service with agent nodes** is retired by its nodes' removals: their delete rows carry it (bump every node's counter,
  then the Worker's retirement, then each node's removal; see "Removing a node and replacement nodes").
- **An edge-only service** (no agent node: watched only from Cloudflare traffic, such as the `web` profile) gets a
  "Monitoring Worker cohorts" row of its own, in check and in apply: "retire the service from the Worker: head no longer
  publishes it and it has no agent node (revoked under a new tombstone generation if the Worker still serves it; then
  read back from the Worker and recorded in its journal)". Check computes it read-only, from the service's rollout
  journal (it still holds the service's committed Worker receipt) and the checkout. A drift run has no reviewed base, so
  it holds the agent plan as a whole and shows no such row.

Apply retires it with the Worker deployment's own retirement, in a pass of its own after the run's main Worker pass:

1. It marks the retirement in the service's journal (write-ahead), then publishes a tombstone for the service with a
   generation above the Worker's high-water mark, every earlier tombstone and every slot.
2. It sends the Worker's revoke for that generation. If the service is live and has an incident open or work queued, the
   Worker first closes it out on the still-serving live writer, as a switch to shadow does (see "Rollback"): it sends
   the cancel, a note ("Monitoring removed: this service is no longer monitored, so this incident is closed") and the
   resolve to OneUptime, and answers the revoke 409 "closing-out" until that work is sent. Apply resends the same revoke
   every 5 seconds for up to two minutes. Once the work is sent, the revoke lands and the Worker stops evaluating the
   service. Nothing is left suspended, so the same service can later be opted in again, in shadow or live.
3. It publishes a version without the service's slots. The tombstone stays.
4. It reads the Worker back: no slot of the service, its status with no active generation, no candidate and the
   high-water mark at the tombstone. Only then does it record the retirement in the service's journal (the committed
   receipt and the mark are dropped). The row is applied only when the journal shows that record afterwards. If the
   Worker has no tombstone it can read back (say it was bootstrapped again, or a version was made by hand) but serves
   nothing of the service, with no active or prepared generation in its status, the retirement is recorded on that
   readback: nothing is left to retire.

A later plan has no row for it. A plan made before an earlier apply finished the retirement is skipped at apply time with
"no longer due at apply time: nothing left to do". Opting the service in again later deploys a fresh first generation
above the tombstone.

**Opted in again before the retirement landed.** While the journal still holds the retirement's mark (the Worker was
still closing out, or the run stopped before the record), any plan whose head publishes the service again has the row
"withdraw the service's stalled retirement from the Worker: head publishes it again, but the journal shows its
retirement never landed ...", whatever its base: also when the revert's own apply never reached the monitoring step.
If the service is held, a report row names the hold instead. Apply's main Worker pass stops publishing the tombstone
above the serving slot (an unchanged config), or deploys the service afresh above it (a changed one). The Worker then
withdraws its close-out, and the still-serving writer goes on evaluating the service. Apply reads the Worker back (a
served slot, no tombstone above it) and clears the mark; the row is applied only then. If the retirement had landed
after all, apply records it first and deploys the service again in the same run. A Worker change to the service in the
same commit shows in the same row ("...; with it, deploy the reviewed Worker change: ..."), and that row is applied only
once both have landed. A row whose activation is left pending fails with "activation pending"; the next apply resumes
the activation, and once the Worker serves the new slot with no tombstone above it, clears the mark. A failed row reads
"not withdrawn: <why>; the next apply withdraws it again from the journal's mark".

That is an edge-only service, or one none of whose removals has started. A service with agent nodes whose root's removal
has started is not withdrawn: the root leaves the Worker only with its service, so apply finishes the removals it
recorded, siblings included ("finishing the removal before reinstalling", see "Removing a node and replacement nodes"),
and the retirement lands with them. The next apply records it (the receipt and the mark are dropped) and installs the
nodes afresh above the tombstone. No manual step is needed.

A service with agent nodes is retired the same way, from its nodes' removals. While its retirement has not landed, no
node of it is cut off or uninstalled. The root's row says "cleanup pending: the service root's removal retires the
service", and the run's removals stop there, as after any failed removal. A node whose removal comes before the root's
in the plan says "cleanup pending: the service's retirement has not landed: the Worker still serves it" (or, once head
publishes the service again, that its stalled retirement is being withdrawn). The next apply resumes them once the
retirement lands or is withdrawn.

A hostname moved in one commit from one monitored service to another waits, once a Cloudflare Worker's service is or was
monitored: one Worker version cannot give a name to two services, and the old owner serves it until its own change or
retirement lands. Only the service that takes the name is left out of that apply, and its agents' installs with it. Its
row says "held: ... is still published for ...; deployed by the next apply", and every other change goes ahead. The next
apply deploys it. In a chain (C takes a name from B, which takes one from A) each link takes one more apply. The pull
request warns about such a move, and refuses two services that take names from each other: split that change. Two rows
need a person: one that says the old owner "was never activated" (deploy that service once without the name; the
`monitoring-clear-switch` command resets only its journal), and one that says the journal doesn't show what the service runs now (change something else in its monitoring).

With no Worker's service ever monitored, such a move still fails the run's main Worker pass, which runs first, and with
it every other service's Worker change and every agent install or upgrade in that run. Once the old owner's retirement
has landed, the next apply deploys the move and the agent changes. To avoid the failed run, retire the service in one
pull request and move the hostname in a later one.

**A close-out that cannot drain.** A live service's retirement lands only once its writer has sent the close-out
(cancel, note, resolve). Three cases keep that from happening, run after run:

- OneUptime cannot be reached;
- OneUptime keeps rejecting one of those calls: the Worker retries a rejected call that is not a page indefinitely,
  with backoff;
- either of the above while the service's nodes were also opted out after an emergency revocation of installer access
  (see "Emergency stop and revocation"). Their counters are bumped, so no new token is issued, but the Worker still
  accepts the tokens they hold until the retirement lands: the service's slot and its verifiers stay published. While
  it closes out, the writer announces nothing newer than the closed incident, so a node's reports page no one.

No person-run step exists today to force such a retirement or to drop a closing-out service's verifiers: there is no
break-glass command for it, and apply never suspends a writer that is still installed. Restore OneUptime (or fix what
it rejects), then re-run apply. Meanwhile acknowledge the incident in OneUptime so the calls stop.

**Holds and failures.** A retirement is never planned while the service has a pending activation (that is resumed
first, then the retirement is planned) or while its service or root node is held. A pending activation that never
landed is not resent once head no longer wants its slot, so it holds the retirement until a person resolves it. For a
service with agent nodes in Monitoring state, reset it (see "Resetting a stuck service"): the reset clears that
activation and keeps any retirement mark, and the next apply settles the retirement. The reset refuses an edge-only
service ("no agent node for that service"): for one, revert the change so that head wants the pending slot again, let
its apply settle the activation, then retire the service. Meanwhile the service's previous generation keeps serving, and, if live, paging.
A held service or root shows a report row instead, naming the hold: "held: <node> is held (<why>): would retire the
service from the Worker (head no longer publishes it) once the hold clears", for example while its root droplet is
frozen. A node of the service held at apply time skips the row with "held: <node> is held (<why>)". A deleted droplet does not hold it: retirement touches only the
Worker. Each retirement runs in a Worker pass of its own that names only that service, so a failure there fails that
service's row alone: every other service's changes in the same run go ahead, another retirement included. A failed row reads "not
retired: <why>; the next apply resumes or records it from the Worker's readback". The next apply does exactly that:

| Why | What the next apply does |
|---|---|
| "the Worker pass failed (revoke-failed)" or another pass failure | The service is still served (a tombstone may already be published). Apply publishes a new tombstone above it, revokes and reads back. |
| "the journal did not record it (...)" | The Worker already retired it (the run was cancelled before the record). Apply reads it back and records it with no Worker write. |
| "the Worker's live writer is still closing out its open incident (cancel, note, resolve) and still serves it until that drains" | The close-out did not drain in the two minutes. The service is still served, with its tombstone published. Apply resends the revoke under a new tombstone and waits again. Acknowledge the incident in OneUptime meanwhile so the calls stop. If it repeats, see "A close-out that cannot drain" above. |
| "the Worker status could not be read" | Apply leaves the service exactly as it is. Restore the operator read, then re-run. |
| "the Worker's status names a slot the serving version does not serve" | The Worker's own state and its serving version disagree about the service. Apply leaves it as it is. Compare the Worker's status for the service with its serving version before re-running. |
| "the journal's outstanding activations could not be read" or "the journal could not mark the retirement before its tombstone" | Apply did not touch the Worker for it. Re-run once Monitoring state answers. |

A service with agents whose removals all finished also gets this row once, after the removals: the Worker already
retired it, but its journal still holds the committed receipt, which would refuse the service's first activation if it
were opted in again. The next apply records the retirement from the Worker's readback alone, with no Worker write. The
first apply after this change does the same for every agent service retired earlier. If the service is opted in again
first, the apply that installs it records the retirement before it deploys. If it cannot, only that service waits
("held: its service's earlier retirement landed, but ...; the next apply tries again").

## Apply problems and their fixes

| What you see | What to do |
|---|---|
| `Cause: the installer inventory could not be read (...); its links are kept, not dropped. Fix: restore the read (INFRA_GH_TOKEN, the monitoring-state branch, or the Cloudflare token's Access policy read) and re-run.` | Do what the message says, then re-run. Apply keeps the existing installer links meanwhile. |
| A node held with "attached without its record in Monitoring state" | The node's SSH app carries an `infra-monitoring` grant that Monitoring state has no record of: an attach worked but its record did not save, or someone added the grant by hand. Remove the grant in the Access dashboard. The next apply attaches it again and records it. Meanwhile the node's agent changes stay held, and people and group changes on its SSH app, revocations included, still go through with the grant left exactly as it is. Only when the app is in some other shape (the grant not last, or another link next to it) is the app held as a whole until you clean it up. |
| Nodes held because no installer policy was found, or several | Apply finds the policy itself: the one reusable account Access policy whose only rule is the `infra-monitoring` service token. Make sure exactly one exists. Do not create a second. |
| A node held as a replacement | See "Removing a node and replacement nodes". |
| A service's agent changes skipped with "differs at apply time", "is not in the approved agent plan at apply time" or "its service's cohort is held at apply time" | Something the plan read for the named node changed before apply acted: a link removed in the dashboard, a planned grant attach that did not happen, or a journal moved. That service wrote nothing; other services went ahead. The run still exits 0. Run apply again (dispatch it by hand if no push follows); it plans from the new state. |
| Every agent change skipped with "held: the planned agent changes do not match the approved agent plan" | A difference apply could not tie to a node. Nothing was written. Run apply again. |
| A node's row says "no installer grant on the node yet" | This run's Cloudflare plan attaches no grant for the node (the attach is held, or the node is not ready for one). The install is planned in the apply that attaches it. |
| A node's row says "activation pending" | An earlier run's Worker activation of this service is unresolved. The plan's "Monitoring Worker cohorts" row for the service makes apply resume it (see "If an agent rollout stops midway"). The service's agent changes wait until it is resolved. |
| A row fails with "not live yet: this service has an open incident, ..." | An open incident moves to a live service's new agent version or settings together with its calls, and stays the same incident in OneUptime. It holds the change back only when the new settings would never see it end: they no longer watch the server, workload or check it is about, a site problem is open and the list of hostnames changes, a diagnostics source of that server is turned off, or the OneUptime severities changed. A server that leaves also waits until its service had no lost container for the `restart_loop` window. Run apply again once the incident closes. Other services are not affected. |
| A row fails with "not live yet: no fresh heartbeat from ..." | Only the service's settings changed, and the named agents did not check in with the new generation within the wait. Check `systemctl status infra-agent` there, then run apply again. |
| A "Monitoring Worker cohorts" row fails with "activation pending: still unresolved after this run (...)" or "switch unresolved: ... (...)" | The journal still has the service's activation pending, or a switch an earlier run never journaled, after the run. The text in brackets says why. Every apply retries it by itself and fails the row (and the run) until it is resolved; other services go ahead. The exception is an apply whose agent step is held as a whole (the "held: ..." rows at the end of this table): the row is then skipped with that reason, and the run is green. See "If an agent rollout stops midway" for each reason and the one or two that need a person. |
| A "Monitoring Worker cohorts" row fails with "not deployed: the earlier run's activation never landed and the Worker serves the previous config; ..." | The earlier run's candidate was withdrawn before it activated, so the pending row was cleared and the reviewed config is not live. Run apply again (dispatch it by hand if no push follows). An edge-only service's plan then deploys it again ("deploy the service's first Worker generation" or "...the service's last committed Worker config differs from it"). A service whose agents still carry that switch instead shows "the Worker does not hold its candidate prepared": see "If an agent rollout stops midway". |
| A "Monitoring Worker cohorts" row fails with "the Worker refused this service's resent activation (activation-refused): ..." | The Worker definitely refused the resend (for example a member rebooted while it waited), and the row was cleared. Run apply again: it plans the change afresh, or resumes the cohort's switch from fresh evidence. |
| A node's row says "switch unresolved: an earlier run switched this node and never journaled its activation" | An earlier run was stopped after this node's switch started and before the activation was journaled. The plan's "Monitoring Worker cohorts" row for the service makes apply adopt and finish it (see "If an agent rollout stops midway"). The service's agent changes wait until it is resolved. |
| A node held with "agent is outside the ready, allowed installer scope" | Apply cannot reach the node over the installer grant. Check, in this order: the droplet is active; its file is not frozen; its SSH app carries the installer grant (the Cloudflare part of the same plan says why an attach is held). Fix that and run apply again. |
| A node's row says "finishing the removal before reinstalling" | The node was opted in again while its removal was under way. Apply finishes the removal in this run and installs the agent in the next one: see "Removing a node and replacement nodes". Held with "reviewed cleanup awaits independent reconciliation or access", clear the hold its rows name (a freeze, its access), then run apply again. |
| A re-opted-in service root fails with "cleanup pending: the service root's removal retires the service" | The Worker still serves the root while other nodes of its service stay monitored, and a root leaves the Worker only together with its service. Remove the opt-in of every node of the service, let that apply finish, then opt them in again. |
| Every agent row held with "rollout guard closed" or "monitoring is not configured: ..." | The switch is not exactly `true`, or an apply input is missing (the reason names it). The plan has no agent change, so nothing is written and no SSH connection is made. If the reason names `monitoring-worker/dist/worker.js`, the "Bundle the monitoring Worker" step of the apply workflow failed (its warning says so): run apply again. |
| Every agent row held with "held: oneuptime.mode is observe: ..." | Agent changes need the routes that only `oneuptime.mode: apply` verifies. Set that mode in `account.yaml`, or leave the changes held. |
| Every agent change skipped with "held: the Cloudflare zones or OneUptime routes this run verified are unavailable" | The Cloudflare or OneUptime step of this run did not finish with verified results. Read that step's rows first, fix what they say, then run apply again. |
| Every agent change skipped with "held: the operator tokens do not match the Worker bootstrap record" | `MONITORING_OPERATOR_TOKEN` or `MONITORING_OPERATOR_READ_TOKEN` in the GitHub `production` environment is not the one bootstrap recorded. Store both again from Infisical, then run apply again. |
| Every agent row held with "held: monitoring.worker.hostname is claimed by a droplet or Worker file ..." | A file of this change or of its base lists the monitoring Worker's hostname, so apply sends no operator token there. Remove it from the file. The change that removes it is held too, because the hostname is detached only after monitoring ran. Work with no agent change (a Worker-only change, or retiring a service) waits too, without a row. Check in Cloudflare that the hostname is a Custom Domain of `monitoring-worker`. Then the next merge's apply makes the changes, or start `apply.yml` by hand with `sha` = the current head of infra's `main` and `before` = a commit without the claim, such as that same head. With `before` empty the changes are held as "base unknown"; with the old base they are held for the claim again. One exception: a node opted out in the held change needs a `before` that still monitors it, or its removal is held with "no reviewed removal". If no commit without the claim does, opt the node in again, and out again in a later pull request. |
| Every agent change skipped with "held: MONITORING_SSH_KEY or the Access service token is malformed" | One of `MONITORING_SSH_KEY`, `MONITORING_ACCESS_ID` or `MONITORING_ACCESS_SECRET` was stored with wrong line endings or cut short. Store it again from Infisical through stdin, never by pasting, then run apply again. |
| Every agent change skipped with "held: the Worker uploader could not be configured (account or token)" | Check `MONITORING_WORKER_TOKEN` in the `production` environment and `cloudflare.account_id` in `account.yaml`, then run apply again. |
| Every agent change skipped with "held: the Worker configuration could not be built from desired state" | The monitoring settings in the infra repository do not make a valid Worker configuration. Look at the last merged monitoring change and run `infra validate` on the checkout. If it reports nothing, revert that change and escalate to the owner. |
| Every agent change held with "held: Monitoring state is malformed: the rollout journals do not open for this roster" | A journal on `monitoring-state` was edited by hand, or a node is enrolled in two services. Do not edit it. Escalate to the owner. |
| Every agent change skipped with "held: the agent applier could not be built (...)" | A read failed while apply prepared its agent step; the brackets name a Monitoring state error code or "unexpected error". Run apply again. If it repeats, escalate to the owner with that text. |

## Heartbeat privacy and operator access

Before deploying even in shadow, check these two destinations independently. Neither comes from a droplet file or a
pull request.

**Heartbeat.** Keep Worker tracing on. A URL path can appear in a trace even when the query string is redacted. Use a
disposable heartbeat monitor and test values first. Require a separately generated, random `X-Lascade-Heartbeat-Secret` at
the receiver. Never reuse an analytics, operator, node, Access or notification credential for the header or URL token.
The origin is the exact approved HTTPS origin of the receiver; never follow a redirect with this header. Keep the real
values of `WORKER_HEARTBEAT_URL`, `WORKER_HEARTBEAT_ORIGIN` and `WORKER_HEARTBEAT_SECRET` out of the checkout and logs.
Do not use `X-OneUptime-Secret`: OneUptime takes that name for its own project secret and removes it before a
monitor's criteria run, so a heartbeat carrying only that header can never mark the monitor up. OneUptime also writes
the criteria's value, the secret, into the monitor's logs, so treat the secret as readable by the OneUptime project.

In a separately approved test:

1. Verify that a request with only the URL, or with an incorrect header, does **not** advance the monitor.
2. Check that an authenticated request advances it and that stopped heartbeats are detected. A successful HTTP response
   alone is not evidence that the monitor was updated.
3. Inspect an actual outbound trace and the logs using synthetic markers for the path and header. Absence of a sampled
   request is not proof of redaction. If the header is exposed, the path alone authorizes a heartbeat, or the receiver
   cannot enforce independent authentication, stop. Do not set `workerTracePrivacy` to true.

**Operator API.** Confirm the exact HTTPS hostname against the independently managed Worker route, account and deployment
records. A DNS answer, a URL in the proposed config or a second copy of the same environment variable is not a trust
anchor. Record the verified origin privately. Only then review enabling the separate read-only drift credential. Verify
it can read status but cannot issue configuration commands. Until then, leave the reader disconnected and treat
coverage as unavailable.

## Pilot

Start with one staging Django service (for example `staging-app.example.com`), then the two internal services chosen for
the pilot (for example `service-a.example.net` and `service-b.example.net`). Each starts in `mode: shadow`, which records
would-be events and never opens a real incident, sends a page or messages a subscriber.

On the selected nodes, confirm that:

- the agent installs and runs on plain Ubuntu with no Swarm
- container starts and stops are reported
- a planned rolling update is not reported as a failure, while a replaced failed task is
- the node-local OTLP endpoint receives telemetry
- each bridge network keeps its own access limits
- an out-of-memory kill is labelled as one, and an exit with no known cause stays "unknown"
- local replay stays within its size bound
- a rollback works
- the normal app redeploy still works with the agent installed, and changing a monitoring profile never rebuilds the app

Before counting the installer as proven, exercise two recovery cases on separately approved targets:

- **Interrupted removal:** prove that a later, approved apply can find the pending removal record and finish cleanup
  safely. Keep the trusted route and any needed derived access available until cleanup is confirmed, unless an operator
  revokes it in an emergency. In that case do not restore the grant; record the remaining manual work and get approval
  before acting. A partial removal or unverified residue is not completion; record what remains and how it will be handled.
  Removal never deletes recordings or agent state under `/var/lib/infra-agent`. Once the node proves the agent's units
  and files are gone, apply revokes the node's credentials and the derived installer grant, marks the node as holding
  retained data, and stops retrying. The apply summary and Telegram say which node still holds recordings; delete them
  by hand. Turning monitoring back on installs over them with new credentials; a revoked credential is never issued
  again. When the droplet inventory shows the instance is gone or replaced, the marker clears by itself. That proves
  only that the instance is gone: snapshots, or a replacement built from one, can still hold the recordings. At most 128 retained markers are kept; beyond that the node stays at `node-revoked`
  and apply keeps retrying until markers clear.
- **Upgrades and reloads:** every agent change needs fresh node credentials from the trusted credential store for that
  exact configuration. Without them the installer refuses before connecting, rather than keeping the old credentials.
- **Cloud-init delay or failure:** show that install waits within a bounded time for first-boot setup and trusted access,
  reports pending or failure rather than ready if it cannot proceed, and can recover through an approved retry after
  cloud-init completes or is repaired. Check the expected release and config on a fresh heartbeat after the retry. Do not
  skip cloud-init or host identity checks to make the test pass.

Review each service for at least 7 days, with its own owners looking at the incidents shadow recorded and at any outage
it missed. Nothing pages for a service in shadow, so its owners watch it themselves until it goes live. Gather the
per-service evidence and the pilot-wide measurements, then run the gate.

## Cutover

A service with no `mode` is live from its first install: its problems page its owners. Before you add one, check that its
owners' OneUptime rules call them the way they expect, because Minor problems reach them too. To try a service out first,
or if it is new and untuned, add it with `mode: shadow`, and later go live like this. One healthy service at a time.

1. Open a pull request for that service in the private data repo. Remove `mode: shadow` from the service's existing
   `monitoring` block and leave everything else in it (profile, overrides) as it is.

   If the service spans more than one node, the node that is the service root and every node linked to it must change
   together in the same pull request, because the resolver rejects a linked node whose mode differs from its root:

   ```yaml
   # droplets/service-a.example.net.yaml (service root)
   monitoring:
     profile: web

   # droplets/service-a-worker.example.net.yaml (linked node)
   monitoring:
     profile: web
     service: service-a.example.net
   ```

   The description links the sign-off and the gate result, and lists every access grant the change adds, including
   indirect ones. A shared profile edit changes every node that uses the profile, so keep profile edits out of this
   pull request.
2. Before merging, check that no hand-made OneUptime monitor pages for the same service, so one problem never notifies
   twice. Live routing starts when the merge is applied.
3. Watch the service through a full healthy observation window. There is no older monitor to compare with or fall back
   on: to stop paging, put the service back in shadow (see "Rollback").
4. Start the next service only once this one is healthy, with its own pull request.

## Site metrics for dashboards

Each minute the monitoring Worker also sends OneUptime what it read from Cloudflare: `site.requests`, `site.errors` (5xx) and
`site.rejected` (4xx), per hostname (`site.host`) of each service (`resource.service.name`). OneUptime dashboards chart them.
This makes no extra Cloudflare request. A minute that could not be read or sent is a gap in the graph: checks, incidents and
the heartbeat never depend on it. The Worker sends with the agents' telemetry key (its `TELEMETRY_OTLP_TOKEN` secret, set by
apply from `MONITORING_OTLP_TOKEN`), and a service in shadow is sent too.

## Monitoring Cloudflare Workers

A Worker's file opts in with `monitoring:` (see "Monitoring a Worker" in the [README](../README.md#monitoring-a-worker)).
Do these before the first one.

**Token.** The token behind `ANALYTICS_TOKEN` needs two more permissions. Add them in the Cloudflare dashboard:

- **Account Analytics: Read**, for scheduled runs and crashes;
- **Workers Scripts: Read**, for the schedules. It also allows reading the source code of every Worker in the account,
  but no secret values.

Adding permissions keeps the token's value, so nothing is redeployed. Without them the monitoring Worker withholds its
heartbeat from the moment the first Worker service with a job or crash check is active, in shadow too, and OneUptime
reports monitoring itself as broken.

**Switch.** A Worker's service needs `MONITORING_AGENTS_ENABLED` to be `true`, like an agent change. With anything else
nothing of it is deployed, and the plan has no row for it.

**Read the first plan.** The pull request that adds the first monitored Worker can also list an existing service with
agents as due ("the service's last committed Worker config differs from it"). That happens when an earlier change of
only its hostnames never landed, and the apply deploys what its file says now. Read those rows before merging.

**Rehearse.** `monitoring-worker/scripts/replay.ts` runs the Worker checks over a Worker's recorded Cloudflare data and
lists what they would have sent, so that the expected pages are known before the Worker opts in. Its header comment says
how to run it. The data holds real names: never commit it here, and delete it afterwards.

## If an agent rollout stops midway

**Do not retry or roll back an uncertain switch.** Keep both generations of configuration and their corresponding
credentials until you have reconciled both the serving Worker slot and the service's cohort journal. A serving-slot
readback alone is not enough. Never undo an emergency access revocation. If the
service is not live yet, nothing pages for it while the rollout is on hold.

| Apply message | What happens next |
|---|---|
| `transport reported unchanged` | The agent already matched the target, but this run cannot prove who switched it or when. The run keeps every journal entry of the service. When every member of the cohort had started its switch, the next apply resumes it as in the table below, from fresh evidence of every member, siblings that switched earlier included; it never takes this run's word for it. When only some had, the row says "the switched members do not match the activation's cohort": see the "`<node>` has no heartbeat of its candidate" row under "When apply cannot settle it", and "Resetting a stuck service". |
| `Worker service activation is pending` | A lost response is not evidence of a failed activation. The next apply reads back the serving generation and its configuration hash itself and resumes as below. Do not deploy the Worker by hand. |
| `cohort commit is unknown` | The next apply reopens the journal: a cohort that committed shows as settled; one that did not is settled from the Worker's readback and fresh heartbeats, as below. Do not clear an individual node's record to force a retry. |

**What the next apply does by itself.** A row in the journal's `pending` slot makes the next plan show a "Monitoring
Worker cohorts" row for the service ("resume the Worker activation an earlier run left pending"), and so does a switch
an earlier run started and never journaled ("resume the cohort switch an earlier run left unjournaled"). That row makes
the next apply run the Worker pass for it even with no agent change. It is the next apply of the head of main, whatever
commit that is by then: nothing needs the commit that started it. What the pass does depends on where the earlier run
stopped:

| Where the run stopped (cancelled, timed out or failed) | What the next apply does |
|---|---|
| Before the Worker prepared anything, or after preparing it but before any agent's switch started | Nothing is pending. The next apply plans the same change again and reuses the prepared candidate. |
| During an agent's install, before that agent switched (its journal entry has a transition; the agent still runs its old release, or none) | Not settled by apply. The row fails with "switch unresolved: ... (`<node>` has no heartbeat of its candidate)" on every apply, and nothing is written. Needs a person: see "When apply cannot settle it" below. |
| After every member of the cohort switched, before the activation was journaled | The pass adopts the switch as this commit's own activation, then activates and commits it (see the evidence below). It does so only when this commit still wants exactly that candidate. |
| After the activation was journaled, before it reached the Worker (or its response was lost and it did not land) | The pass sends the activation again with proofs from the evidence below, then commits it. |
| After the activation landed, before its commit (an edge-only service, or a host cohort) | The pass reads the slot back and commits it: on that readback alone for an edge-only service, and on each switched member's fresh authenticated heartbeat for a host cohort. No Worker write. |
| An activation still closing out (`activation-pending` after OneUptime could not be reached) | The pass resends the exact switch the journal kept, then commits it as above, once OneUptime answers. |
| An edge-only service's update that failed before its activation was journaled (its upload or prepare failed) | The plan compares the config the service last committed (recorded with each activation) with head, and plans "deploy the reviewed Worker config: the service's last committed Worker config differs from it (an earlier update did not land)". The next apply deploys it. A service committed before this record existed is not compared until its next deploy. |

The evidence, which apply checks afresh each time. The Worker's own status shows exactly the journaled slot, and the
serving Worker's bindings hash to it. The members are that slot's own cohort (its agent nodes new since the previous
slot), and every one of them has a journal entry for this switch. Each member sends a fresh authenticated heartbeat with
the candidate release and configuration, after the check began. Before apply sends an activation, each member's own
status over SSH must also show that release and configuration running on the same boot. A member that is held (frozen,
revoked, outside the installer scope, or changed since the plan) is never used: the row stays pending and names it. If
any evidence is missing or disagrees, apply writes nothing for that service, keeps the row pending and fails it with the
reason. The other services go ahead, and the run still fails.

**When apply cannot settle it.** The reason in the row's brackets says which case this is:

| Reason in the row | What to do |
|---|---|
| "the activation has not landed, and this commit no longer wants its slot: ..." | A commit after the one that started it changed the service's monitoring before the activation landed, so apply will not send the old activation. Revert that later change to the service's monitoring in a pull request, so that the head of main wants exactly the pending config again. Its apply sends and commits the pending activation. Then re-apply the change in a new pull request. Exception: if the later change opted out a node that had already switched, reverting it does not resume the activation (see the "re-opted-in agent cleanup" row): reset the service instead. |
| "an earlier run's switch is unresolved: this commit does not want its candidate" | The adopt counterpart of the row above: an earlier run switched the cohort and never journaled it, and a later commit changed the service's monitoring. Do the same: revert that later change in a pull request so the head of main wants exactly the switched candidate again; its apply adopts, activates and commits the switch. Then re-apply the change in a new pull request. |
| "`<node>` has no heartbeat of its candidate", or "the switched members do not match the activation's cohort" | The run was cancelled during an install or upgrade: the node never proved the new release, so apply neither finishes the switch nor rolls the node back, and no later apply clears it. Keep legacy monitoring on. Do not edit `monitoring-state` by hand. Whether or not the node switched, and also for a cohort stopped half switched: reset the service, as in "Resetting a stuck service" below. |
| "re-opted-in agent cleanup needs independent reconciliation: its service is held, so its recorded removal is neither cancelled nor run until the service's other hold clears" (alone, or after another reason for the same node) | A node whose opt-out was recorded, with its removal not started, is opted in again while its service is held. (One whose removal had started is not cancelled: apply finishes it first, see "Removing a node and replacement nodes".) Only that service waits: its recorded removal is neither cancelled nor run, and every other service's agent and Worker work goes ahead. Clear what holds the service, and the next apply cancels the opt-out and installs the node. A freeze (unfreeze the droplet) or an installer access hold (its row says how to clear it) is named before this reason or on the service's other rows; the reset does not clear those. A pending activation or an unjournaled switch: if the re-opted-in node had itself switched (its opt-out was recorded over that switch, so its row also says "agent ownership, service or recovery is unresolved"), no apply resends it, and reverting the opt-out does not help: reset the service. Otherwise the re-opt-in itself keeps apply from resending it: revert the re-opt-in, let an apply settle the activation, then opt the node in again; or reset the service. A switch no apply settles (the other rows of this table that send you to the reset): reset the service, as in "Resetting a stuck service" below. The reset keeps the opt-out, so with head opting the node in the next apply cancels it and reinstalls the node with the rest. |
| "an earlier run's switch is unresolved: the Worker does not hold its candidate prepared" | The node started a switch to a candidate the Worker no longer holds, so no activation can match it, and no commit brings that candidate back. Reset the service, as in "Resetting a stuck service" below. |
| "the activation has not landed: a member's switch predates its candidate", or "an earlier run's switch is unresolved: a member's switch predates its candidate" | The switch time apply journaled (the runner's clock) is earlier than the time the Worker prepared the candidate (Cloudflare's clock), so apply cannot prove the switch was to this candidate and never sends it. The journaled times do not change, so no later apply settles it. Reset the service, as in "Resetting a stuck service" below. To keep it from recurring, check the runner's clock is synchronized before the next rollout: a runner clock behind Cloudflare's by more than the seconds between preparation and switch causes it. |
| "the journal did not settle it (...)" or "an earlier run's switch is unresolved: the journal did not adopt it (...)" | Monitoring state changed between apply's checks and its write, or the write's reply was lost ("unknown"). Nothing else was written. The next apply reads the journal afresh: a write that did land shows the row settled; otherwise it checks again. If the same text repeats on every apply, the service's node rows name the entry that disagrees (a hold, an unknown state); deal with that. |
| "the activation did not land: the Worker withdrew its candidate and serves the previous config, so the Worker pass clears the row" | Shown only if the pass stopped before clearing it. The next apply clears the row and reports "not deployed: ..." (see "Apply problems and their fixes"). |
| "the activation has not landed" (with nothing after it), or "(verification)" | The Worker serves neither the journaled slot, nor its predecessor with that candidate prepared, nor the predecessor alone: something changed the Worker outside apply. Apply leaves that service exactly as it is, and fails its row on every apply; other services go ahead, unless the change also left the Worker's status disagreeing with the bindings it serves (for example a Worker version rolled back from the dashboard, so a generation's slot hash is gone): then the whole Worker pass fails before any service ("the Worker pass failed (verification)", or "the Worker pass failed (activation-pending)" while a row is pending, on the rows with Worker work), and no service's agent or Worker change runs until the Worker is repaired. Escalate as above. Do not deploy or roll back the Worker by hand: the Worker keeps its own stored state (generations, candidate), which a version rollback does not restore. Find the change in the Cloudflare audit log and escalate to the owner; no apply path settles it. One exception: after apply deploys a Worker version it waits up to 90 seconds for Cloudflare to roll it out everywhere. When that is not enough, it puts the previous version back and the pass fails with this same "the Worker pass failed (verification)". So run apply again once first, and escalate only if it repeats. |
| "`<node>` is held (...)" | Clear that hold (unfreeze the droplet, restore its installer access, and so on). The next apply settles the row. Never undo an emergency revocation to do so. |
| "`<node>` has no fresh authenticated heartbeat of its candidate", or "`<node>`'s own status does not show its candidate running on the heartbeat's boot" | The agent is down, restarting or on another release. Get it running and reporting (check it on the node). The next apply settles the row. |
| "the Worker status could not be read", "the serving Worker could not be read" or "Monitoring state could not be read" (on their own or after "an earlier run's switch is unresolved: ") | A read failed. The next apply tries again. |
| "the activation has not landed: the Worker pass resends its journaled activation", "the activation has not landed: the Worker pass activates it on its members' fresh evidence" or "adopted an earlier run's switch: the Worker pass activates it on its members' fresh evidence" | The pass sent the activation and it did not land: held again while OneUptime is unreachable (Rollback step 1), lost on the way, or refused because a member's evidence changed meanwhile (say it rebooted). The journal keeps the row; that service's bindings are untouched, and other services' Worker changes go ahead. The next apply tries again from fresh evidence. If OneUptime is unreachable, acknowledge the incident there meanwhile. If it repeats while OneUptime answers, check the members' agents are running and reporting. |

A node whose row says "agent state unknown after an unverified rollback: check the node by hand" is not part of this:
an earlier run tried to roll it back and could not prove the result, and no apply clears it. Look at the node, then
reset the service, as in "Resetting a stuck service" below.

### Resetting a stuck service

Use this for every row above that sends you here. It is a command a person runs from an operator machine for one named
service, never CI: no workflow and no apply, check or drift runs it. It resets that service in Monitoring state so the
next apply reinstalls **every** agent node of the service from scratch, with new credentials, and deploys a new Worker
generation for it the normal way.

**The service's monitoring is off from the reset until that apply finishes.** Use it only while an engineer is working
on the service. A **live** service's Worker may raise a missing-heartbeat alert during the window: the engineer
acknowledges it.

What it changes, in one write to that service's journal on `monitoring-state`: every unfinished switch, every entry
"unknown after an unverified rollback" and every recovery fence of the service go, and each agent node becomes a bare
enrollment on the next credential generation, marked for reinstall. A recorded removal is carried through: a node
opted out (even one whose removal was held behind the stuck switch) keeps its opt-out and its cleanup stage, so the next
apply removes it the normal way. If head opts it in again by then, that apply cancels the opt-out and reinstalls the
node with the rest, or, when its removal (or its service root's) had already started, finishes the removal, and the apply after it reinstalls
the node. A retirement mark is kept too (see "Retiring a service from the Worker"): the next apply lands and records that
retirement, or withdraws it. The service's pending activation, if any, follows the Worker: recorded as committed if the Worker serves it (the
activation landed and was never journaled), cleared if the Worker serves anything else, and **kept** if the Worker could
not be read. The Worker read decides only this, and never refuses the reset. It never writes the Worker, never connects to
a node to change it, and never touches another service. It reads each node's status (over the installer's SSH
transport, through Access) and the Worker's status only to report them; a failed read never stops it.

1. **Check.** Apply runs in **this** repository's `apply.yml` workflow (concurrency group `infra-apply`); the infra
   repository only dispatches it. No run of it may be unfinished: `gh run list -R <this repo> --workflow apply.yml
   --status in_progress`, and the same for `queued`, `waiting`, `requested` and `pending`. Do not push to the infra repo
   or start apply until step 3. The command checks this itself, before its first read and again just before its write, and refuses while any run is
   unfinished or when it cannot tell; this step only saves a wasted run. (The command runs outside apply's concurrency
   group. The journal's revision check refuses its write if an apply wrote first; these two checks keep an apply from
   starting on the old journal.) The service is the one the failed row names (a service root's own node name).
2. **Run** it from a clean checkout of this repository at main (`npm ci && npm run build`), with the infra checkout
   at main's head:

   ```sh
   INFRA_GH_TOKEN="$(gh auth token)" INFRA_ACTIONS_REPO=<this repo> infisical run --env=prod --path=/monitoring --silent \
     ${INFISICAL_PROJECT_ID:+--projectId="$INFISICAL_PROJECT_ID"} -- \
     node dist/cli.js monitoring-clear-switch <infra-dir> --service <service> --cloudflared "$(command -v cloudflared)"
   ```

   As with bootstrap, `INFISICAL_PROJECT_ID` names the `infra` project; without it the Infisical CLI uses the
   `.infisical.json` of the working directory. `INFRA_GH_TOKEN` (your own GitHub token, with write access to the infra
   repo) is required, and so is `INFRA_ACTIONS_REPO` (`owner/name` of this repository, whose `apply.yml` runs apply);
   without either the command names it and reads nothing else (exit 2). `MONITORING_SSH_KEY`,
   `MONITORING_ACCESS_ID`, `MONITORING_ACCESS_SECRET` and `MONITORING_OPERATOR_READ_TOKEN` come
   from Infisical; without them the nodes or the Worker are reported "not read". None of them is ever an argument.
   `--cloudflared` is needed only when `cloudflared` is not at `/usr/local/bin/cloudflared`.
3. **Success** is one line, exit 0 (exit 3 when it says KEPT, below: not done yet): `monitoring-clear-switch: cleared <n> agent node(s) in one journal write ...
   (the Worker was not changed); before: node status: ...; Worker: ...`.
   - If the line says `its pending activation KEPT (the Worker was not read)`, the nodes were reset but the service's
     pending activation was left as it was, because without the Worker's status the command cannot tell whether that
     activation landed. Until it is settled, every apply holds the service with "activation pending" and changes
     nothing. Fix the Worker read (`MONITORING_OPERATOR_READ_TOKEN` from Infisical, the network path to the Worker),
     then run the command again (step 2): the second run records the activation as committed or clears it, and says
     which. Only then go on.

   Then dispatch apply by hand (or let the next push run it). Its plan shows every agent node of the service as a
   fresh install (`create`), and every opted-out node as a removal (`delete`), with nothing held. Its apply installs
   each node over whatever it runs, waits for each node's authenticated heartbeat as for any install, activates a new
   Worker generation, and ends green. The service is monitored again from then on. If that apply fails for a node, read its row: an install that fails over a
   running agent leaves it "unknown after an unverified rollback", and the reset can be run again. A node opted out
   between the reset and that apply is removed by it as any opt-out is. If a node of the service has not beaten since
   the new generation was prepared, the activation waits for it for up to 2.5 minutes (infra-agent v0.1.1 beats every
   minute; the same bound apply gives any agent's beat), then fails that row with "heartbeat" as before.
4. **Refused** prints `monitoring-clear-switch: refused: <reason>; nothing changed; ...`, exit 1. Nothing was written:

| Reason | What it means and what to do |
|---|---|
| "Monitoring state has no agent node for that service: nothing to clear" | Wrong service name (give the service root's node name), or the service has no agent. |
| "a run of the apply workflow is in progress or queued: run it again once none is" | An apply is running or waiting to run. Let it finish (it may settle the service, so read its rows), then repeat from step 1. |
| "whether the apply workflow is running could not be read (the actions repository, the GitHub token or the network): run it again once it can be read" | The GitHub read failed: a wrong `INFRA_ACTIONS_REPO`, a token without read access to it, a rate limit or the network. Fix it and run it again. It never resets without that answer. |
| "Monitoring state changed since it was read, or the write failed: run it again once no apply is running" | An apply (or another person) wrote the journal meanwhile, or the write's reply was lost. Repeat step 1, then run it again. |
| "monitoring.worker.hostname is claimed by a droplet or Worker file of the checkout, ..." | The operator read token would go to that file's service. Nothing was read. Remove the hostname from the file, or use the current head of `main`. The command sees only that checkout, so it can't tell when a removed hostname is still attached: check in Cloudflare that the hostname is a Custom Domain of `monitoring-worker`, then run it again. |
| "Monitoring state could not be opened ...", "the infra checkout does not load ..." or "Monitoring state or an input could not be read" | An input is wrong or missing. Fix it and run it again. |

## Rollback

For a **completed** cutover, undo the change in this order:

1. Return the service to shadow first, by adding `mode: shadow` to its root and every linked node together, and
   wait for the apply to finish. This stops the new system from paging. If a live incident is open, the switch first
   closes it out: the Worker sends the cancel, a "switched to shadow" note and the resolve to OneUptime, and only then
   completes the switch. Apply waits up to two minutes for that, and the drift report shows a service still closing out.
   If OneUptime cannot be reached in that time, apply stops with `activation-pending` and the journal keeps the exact
   switch it sent. The next apply (of the head of main, whatever commit that is) resends it, and commits the cohort once
   the Worker reads it back and each agent sends a fresh heartbeat (see "If an agent rollout stops midway"). Until then,
   push no other change to that service's monitoring: a commit that wants a different config holds the resend, and its
   row says so. Acknowledge the incident in OneUptime meanwhile so the calls stop.
2. The service now has no paging: shadow pages nobody, and there is no older monitor to restore. Tell its owners, and
   have them watch it by hand until it is live again.

**The action itself: roll forward, never back.** Once any activation has been journaled by this version of the action,
do not move the infra repo's pin of the action back to an older one. Journal rows now record each slot's content (and,
while a retirement is under way, its write-ahead mark), and older versions refuse to read such a row: they hold every monitoring row and write nothing (other modules' applies,
people and group Access changes included, still run). Fix forward with a newer pin instead.

**A second reason, once Workers are monitored.** A version from before Worker health checks can't load a Worker file with
`monitoring:`, or a profile that names `worker_crash`, `scheduled_job` or `schedule_removed`: it then stops before any
module runs, so no other change is applied either. And while a Worker service is published, the monitoring Worker's config
carries `account`, which that version refuses: its Worker pass fails, and no monitoring change that needs the Worker goes
through. Anyone who must go back first removes every Worker's `monitoring:` and those profiles, lets the retirements land
(`account` goes with the last one), and only then moves the pin, in a later commit. None of this lifts the first reason.

For an agent regression, revert the version pin so the previous reviewed release and its matching config return, and
wait for a fresh heartbeat that reports the expected version and config hash. An old heartbeat proves nothing.

Hosts and the Worker should keep their clocks in sync (NTP). Times up to 60 seconds ahead are accepted and capped at
the receiving clock; anything further ahead is refused, as is a stale proof.

Silence from the agent or the Worker is not evidence that a service is healthy. If reports stop, treat the service as
unknown and watch it by hand until reports come back.

## The old schema

The tool no longer lists, creates, changes, deletes or reports any OneUptime monitor, so a person deletes the ones it
made before by hand and nothing recreates them. The one monitor it can still create is the Worker's heartbeat monitor,
once, in `monitoring-bootstrap`: never delete that one.

- **`monitors:`** in a droplet file is still accepted and ignored. Remove it from the files, then drop it from the
  schema in a change of its own.
- **`health:`** and `account.yaml` `oneuptime.probes` are gone; a file that has them fails to load.

Keep the `/healthcheck/` endpoint: CI's post-deploy check and Docker health checks still call it.
