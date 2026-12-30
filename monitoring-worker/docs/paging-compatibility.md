# OneUptime paging compatibility

How the incident coordinator delivers to OneUptime (`src/delivery.ts`, `src/oneuptime.ts`), what that relies on, and what was proven. Spec: §§8–9 and 16 of the monitoring design. All examples are synthetic.

**Status (2026-12-23): proven on OneUptime 18.0.0.** Every timeline and linked-alert capability below passed a live test, so live delivery is allowed when `ONEUPTIME_VERSION` is exactly `18.0.0`. On any other version `createOneUptimeProvider(env)` returns `null` for every context, the coordinator answers a live activation with 503, and the service stays in shadow. Nothing reads the installed version, so upgrading OneUptime doesn't switch this off by itself: put live services back in shadow first, set `ONEUPTIME_VERSION` to the new version, and repeat the live test before changing `verifiedVersion`.

## Route

- **One private incident per incident generation.** This is the timeline. `open` creates it with the active severity, a title naming the service and symptom, and a description with bounded evidence. The description and each alert link to the logs: for a droplet its logs and traces in OneUptime around that time, for a Worker its logs at Cloudflare ("Links to a Worker's logs" below). Notes are internal only. A `note` raises the incident severity to the peak, even while acknowledged, and never lowers it. `resolve` moves the incident to the resolved state. The incident carries no monitors, labels or status pages. It carries an on-call policy only when it opens as Minor (next point).
- **An incident that opens as Minor sends its first message itself**, through the Minor policy, so the message links to the incident and OneUptime leaves out its own "New Incident" notice for the people it reached. The `open` effect names that page (`pageId`), the description records it as `page: <effect id>`, and the `page` effect then creates no alert. This is safe only for Minor: it messages once, so there is never a pending call to stop. That covers its owners too, since they are the people the policy pages. An ACK of such an incident covers Minor. When the same Minor problem comes back in the same incident it is only a note there. Another Minor problem is sent as an alert.
- **One linked notification alert per other page effect.** This is the paging source. `page` creates an alert with the page's alert severity and the routed on-call policy, then links it to the incident (`IncidentAlert`). The page is confirmed as soon as the alert exists; a failed link is logged (`link_pending`) and repaired by a later call. `cancel` moves that page's alert to the resolved state. At most one alert per incident has a running ladder: the coordinator cancels the pending page before it sends a new one. Minor alerts are one-shot (policy without repeats, T12).
- **A person may act on the incident instead of the alert.** The incident severity is a historical peak, not the severity the responder answered. An incident ACK covers the highest severity among owned alerts that were open **when the person acknowledged the incident**, even if cleanup has since resolved them. The adapter stops those ladders, never a later promotion. A resolved or deleted incident is a closure: the adapter resolves every owned alert and reports `resolved:true`. This happens on the next effect, or on `sync` (below) with no effect at all.
- **Every incident and alert belongs to the service's owners** (`owners` in `MONITORING_CONFIG`, the user ids of the droplet or Worker file's `owners`). OneUptime tells a record's owners when it is created and when its state changes, and tells the **project owners** instead when a record has none. See "Owners" below.
- **OneUptime owns every call**, including Major's call at +15 minutes. That call comes from each person's notification rules for the alert severity. The Worker never schedules a call, and `page.callAt` is descriptive only.
- **Native incident paging is not used above Minor.** An open incident has no API operation that stops its pending ladder without acknowledging or resolving the whole timeline (spec §8 readiness gate). So "prefer one private timeline plus one linked notification alert" applies.

## Capability record

`CAPABILITIES` in `src/delivery.ts` is the source of truth. Live needs every **timeline** and **alert** entry to be `verified`, and `verifiedVersion` must equal `ONEUPTIME_VERSION`. Statuses:

- `verified`: proven by the live test on `verifiedVersion`.
- `upstream-source`: the request shape was read from OneUptime's public source. Its behaviour isn't proven.
- `unverified`: a behavioural assumption.
- `unsupported`: there is no known operation for it.

| Group | Capability | Status | What must hold |
|---|---|---|---|
| timeline | privateCreate | verified | An incident created without a policy, owners or monitors pages nobody, and the server assigns its created state. (It does tell the project owners: "Owners" below.) |
| timeline | noSubscriberNotice | verified | `isVisibleOnStatusPage:false`, `shouldStatusPageSubscribersBeNotifiedOnIncidentCreated:false`, no status pages, and resolution with `shouldStatusPageSubscribersBeNotified:false` publish or email nothing. |
| timeline | internalNote | verified | `incident-internal-note` stays private and notifies nobody. |
| timeline | severityChange | verified | Raising `incidentSeverityId` on a policy-free incident notifies nobody and does not start a new ACK interval. |
| timeline | incidentAckEvidence | verified | Exactly one open incident ACK interval has a stable `startsAt`, on the same trusted server clock as the alerts' `createdAt`. The project key reads these fields. |
| timeline | alertStateHistory | verified | Complete alert state intervals and their resolved flags remain readable after cleanup. Their boundaries and the incident ACK use the same clock. A cold retry reconstructs the original coverage. |
| timeline | humanClosureRead | verified | `currentIncidentStateId` reflects a person's acknowledgement or resolution, and a deleted incident reads back as an exact empty `_id` list. |
| timeline | resolve | verified | A state-timeline row to the single resolved state resolves the incident. |
| timeline | correlatedLookup | verified | `{_type:"Search"}` on `description` or `note` is a case-insensitive substring filter, and `count` is exact. |
| alert | pageOnCreate | verified | Creating an alert with `onCallDutyPolicies` runs the policy at once. |
| alert | ackRead | verified | The Telegram or Access acknowledge link moves the alert to an `isAcknowledgedState` state. |
| alert | cancelOnRecovery | verified | Resolving the alert stops its policy and any pending person-rule call, including the +15 call. |
| alert | promotionPaging | verified | A new Critical alert pages at once, even when the incident has an earlier Major alert. |
| alert | resolutionStopsLadder | verified | **Coordinator assumption (T6 fix 1).** A confirmed `resolved:true` fences the generation and drops queued cancels. Before it reports `resolved`, the adapter resolves every owned open alert, so this depends on cancelOnRecovery. It also requires that a person resolving the incident leaves no alert ladder running. |
| alert | ownsDelayedCall | verified | Person rules for alert severities place Major's +15 call. Those rules must exist; the onboarding note must cover alert severities as well as incident severities. |
| alert | link | verified | `POST /api/incident-alert` exists in the installed build. |
| alert | noGrouping | verified | No alert grouping, alert-episode or alert-to-incident rule groups these alerts, suppresses their pages or opens a second incident. |
| alert | incidentAckStopsLadder | verified | A person acknowledging the **incident** (not the alert), with no further effect, gets no +15 call. The adapter resolves owned unacknowledged alerts created before that ACK on the next effect or `sync`. Whether OneUptime itself stops the alert sooner is unknown. |
| alert | incidentResolutionStopsLadder | verified | A person resolving the incident, with no further effect, gets no +15 call. The adapter resolves every owned alert on the next effect or `sync`. |
| incident | pageOnCreate | upstream-source | Not used. |
| incident | ackRead | unverified | Native incident paging is unused. Linked alerts rely on the ACK interval, not the incident severity. |
| incident | cancelOnRecovery | **unsupported** | No operation exists for it, which is why this route is not used. |
| incident | promotionPaging | unverified | A severity edit is not known to page again (spec §§8, 14). |
| incident | resolutionStopsLadder | unverified | The same coordinator assumption, for native paging. |
| incident | ownsDelayedCall | unverified | Person rules for incident severities. |

`deliveryReadiness(env)` lists exactly what is missing, for example `version` and `alert.cancelOnRecovery`, without contacting OneUptime.

## Requests and their provenance

The live test on 18.0.0 confirmed the shapes below that the adapter uses. The infra-actions CLI's `src/oneuptime/api.ts` says it was written for 11.6.2. Upstream `main` at `daaf4a7` is 18.8.0, and its server was rewritten in Rust. The table records where each shape first came from.

| Use | Request | Source |
|---|---|---|
| List (read) | `POST /api/<model>/get-list?skip=0&limit=N`, body `{query, select (+createdAt), sort:{createdAt:"ASC"}}`. The answer is `{count, data}`. | infra-actions `api.ts` (11.6.2); upstream `rust/crates/ou-base-api/src/router.rs` |
| Create | `POST /api/<model>`, body `{data}`. The answer carries `_id`. | Both of the above |
| Update | `PUT /api/<model>/<id>`, body `{data}`. Incident severity only. | Both of the above |
| Auth | `ApiKey` header (the key's own project wins over `ProjectID`, which is still sent), plus `CF-Access-Client-Id` and `CF-Access-Client-Secret` on every request | `api.ts`; upstream `ou-base-api/src/auth.rs` |
| Open | `incident` `{title, description, incidentSeverityId, declaredAt, telemetryQuery, isVisibleOnStatusPage:false, shouldStatusPageSubscribersBeNotifiedOnIncidentCreated:false}`, and `onCallDutyPolicies:[{_id}]` for Minor. `telemetryQuery` makes OneUptime show the logs, traces and exceptions of the same service and time on the page. A Worker's incident has none: its logs are at Cloudflare. | Upstream SDK `generated/DatabaseModels/Incident.ts` |
| Note | `incident-internal-note` `{incidentId, note}` | Upstream SDK `IncidentInternalNote.ts` |
| Severity | `PUT incident/<id>` `{incidentSeverityId}` | Upstream SDK `Incident.ts` |
| States | `incident-state` and `alert-state` lists with `isResolvedState`, `isAcknowledgedState` and `isArchived`. Exactly one unarchived resolved state is required. | Upstream SDK `IncidentState.ts`, `AlertState.ts` |
| Incident ACK | `incident-state-timeline/get-list` filtered by `incidentId` and current `incidentStateId`, selecting `startsAt` and `endsAt`. Compare with alert `createdAt`. | Upstream SDK `IncidentStateTimeline.ts` and `Alert.ts` (fields only). Ordering, encoding and immutability unverified. |
| Resolve | `incident-state-timeline` `{incidentId, incidentStateId, shouldStatusPageSubscribersBeNotified:false}` | Upstream SDK `IncidentStateTimeline.ts` |
| Page | `alert` `{title, description, telemetryQuery, alertSeverityId, onCallDutyPolicies:[{_id}]}`, then `incident-alert` `{incidentId, alertId}` | Upstream SDK `Alert.ts`, `IncidentAlert.ts`. The many-to-many `[{_id}]` form is unverified. |
| Alert history | `alert-state-timeline/get-list` filtered by `alertId`, selecting `alertStateId`, `startsAt`, `endsAt` and IDs. | Upstream SDK `AlertStateTimeline.ts` (fields only). Completeness, retention and interval semantics unverified. |
| Cancel | `alert-state-timeline` `{alertId, alertStateId}` | Upstream SDK `AlertStateTimeline.ts` |
| Lookup | `query:{description:{_type:"Search", value}}`; `{incidentId, note:{_type:"Search", value}}`; `{_id}`; `{incidentId, alertId}` | Upstream `packages/Common/Types/BaseDatabase/Search.ts`. Semantics unverified. |

| Owners | `miscDataProps: {ownerUsers: [<user id>]}` beside `data`, in the create of an `incident` or `alert` | OneUptime 18.0.0 `BaseAPI.ts`, `IncidentService.ts`, `AlertService.ts` and `OwnerRuleAssignment.ts`. Not live-tested. |

The client refuses every other model or operation before sending, so public notes, status pages and subscribers can't be reached. Owners are only ever named in a create.

## Correlation and reconciliation

- **Markers** are the first 128 bits of SHA-256, in hex:
  - incident: service, incident generation and the `open` effect's time;
  - generation tag: service and generation, used as a consistency check only, never as a lookup key;
  - notes: incident ID and effect ID;
  - alerts: a per-incident tag, a per-page marker, and a plain `page: <effect id>` line so an ACK maps back to the local notification.
- **Generation g+1 is a new incident.** After a closure, the coordinator may queue g+1's `open` and `page` in the same settlement. Their marker differs, so a lookup can't match g's closed incident. If an effect for g+1 arrives with g's incident ID, the adapter writes nothing and holds (`incident_mismatch`). An incident description with no tag at all, because a person edited it, is accepted.
- **Look up before every create**, in `deliver` as well as `reconcile`. One match is confirmed. More than one is held as `uncertain` (`hold_ambiguous`). A lookup is unreliable, and held (`hold_unreliable`), when it returns a row without the marker, when `count` is larger than the rows returned, or when an alert carries a marker that doesn't verify.
- **Absence** of a create is certified (`rejected`) only after 60 s from the last delivery claim that could have written it. `ProviderContext.lastWriteAt` is durable across eviction and lookup retries. Neither an old effect timestamp nor a new read-only claim moves that clock. After a lost receipt, the 30 s lease permits a lookup, not another write. A landed create can be confirmed then. Only an empty lookup **started** at or after the quiet deadline certifies absence. An earlier snapshot that returns after the deadline remains inconclusive, including when recovery has queued a cancel. The next delivery looks up again before creating. A server commit delayed beyond that window or silently incomplete Search can still defeat correlation. T17 must verify visibility and timing on the installed build.
- **Alert ACK.** An unresolved owned alert in `isAcknowledgedState` gives `{severity, notificationId: <page effect id>}`. A `cancel` leaves a person's acknowledged alert alone and resolves every other alert verified as that page's, including duplicates. A missing known alert ID or unknown target state holds the cancel (`hold_unreliable`).
- **Recovery takes priority.** After checking the incident, ownership markers, target ID and current state, `cancel` stops the target **before** reading incident ACK history. A same-key `reconcile` is read-only: it returns `rejected` promptly if a stop is still needed. After a successful stop, both paths reconstruct ACK coverage from history within the remaining budget. Incomplete history contributes no incident ACK; a later sync or effect can reconstruct it. A provider Retry-After still defers settlement.
- **Incident ACK.** Read the current ACK interval (one row with `endsAt: null` for that incident and state). For each owned alert created before its `startsAt`, find the alert state interval strictly containing that instant. Only a non-resolved interval counts. Return the highest such severity as `{severity}`, and stop only ladders still running. An earlier recovery never counts, and a later alert cannot be covered until a new ACK interval starts.
- **Lost cleanup receipt.** A Worker can lose its response after resolving a Major alert but before the coordinator persists the ACK. A cold sync reads the same history, recovers Major coverage and does not repeat cleanup. A same-severity recurrence therefore does not page twice. A Critical alert already resolved at the ACK instant adds no coverage, so a later promotion still pages.
- **History bounds.** Each candidate needs one filtered read (up to 100 intervals per alert, at most 200 owned alerts, within the same request budget). History must be contiguous, have exactly one current interval matching the alert, and reference known states with explicit resolved flags. A missing known alert, manual reopen, tied boundary, gap, overlap, truncation or inconsistent snapshot holds for reconciliation. If the build cannot supply this evidence within budget, keep live delivery off.
- **Evidence requirements.** `startsAt` and `createdAt` are provider times, not Worker or agent times. Require canonical UTC ISO strings with milliseconds. Missing, ambiguous, truncated or tied evidence holds (`hold_unreliable`); do not use a severity edit or the time of the lookup as a proxy. An explicit recovery cancel may still stop its own verified target without inferring an incident ACK. If the installed version cannot establish stable ordering, remain in shadow. No extra coordinator field is required if this evidence is authoritative.
- **Page ordering.** A covered severity is confirmed without a new alert. For an uncovered severity, create the page first; cleanup of older answered alerts is best effort (`ack_cleanup_pending`, retried on a later sync). It cannot turn a created page into an uncertain delivery.
- **Human closure.** When the incident is resolved, or reliably absent because a person deleted it (`incident_deleted`), `note`, `page` and `cancel` write nothing to it. The adapter checks the generation tag if present and the local notification ID if available, resolves owned alerts, then returns `resolved:true`. All closure paths, including a note, explicit resolve and resolution lookup, hold if Search misses a known alert or its notification ID. A foreign `_id` row rejects the delivery attempt (`incident_unknown`); the coordinator retries with backoff. A deleted row has no tag: without a retained notification ID the coordinator's generation fence is essential.
- **`sync({service, generation, mode})`** applies the same ACK and closure handling without a new effect. It refuses non-live targets before any request and holds a mismatched generation (`incident_mismatch`) or a missing known page (`hold_unreliable`). Only a confirmed, linked, still-pending Major or Critical ladder qualifies. A last-minute incident ACK or resolution may race the +15 call unless OneUptime itself stops the alert.

## Failure contract

| Response | Write applied? | `deliver` receipt |
|---|---|---|
| 3xx (never followed, so credentials never cross a redirect) | no | `rejected` |
| 401, 403 (Access or OneUptime) | no | `rejected` |
| 429 | no | `rejected`, with `retryAfterMs` from Retry-After (default 60 s) |
| Other 4xx | no | `rejected` |
| 5xx | unknown | `uncertain`, with `retryAfterMs` of at least the quiet period, or Retry-After if longer |
| 2xx that is HTML, malformed, oversized, or lacks a valid `_id` | unknown | `uncertain` |
| 2xx whose body stream fails mid-read | unknown | `uncertain` |
| Timeout or transport error | unknown | `uncertain` |
| Any failure after an earlier write in the same call | unknown | `uncertain` |
| A read failing before any write | no | `rejected` (with Retry-After if given) |

`reconcile` returns `null` when a read is inconclusive, or `uncertain` with `retryAfterMs` when the server sent Retry-After or a hold applies. It returns `rejected` only for certified absence. For `cancel` and `resolve` it also returns `rejected` when the state change didn't land, because repeating those is harmless.

The client counts a write as possibly applied from the moment it is sent, and only a certain refusal (3xx, 401/403, other 4xx, 429, or never sent) clears that. So any failure after a write can only produce `uncertain`.

**Bounds.** Each request has a 5 s timeout, and each `deliver`, `reconcile` or `sync` has a 20 s total budget, clamped. Both are enforced by racing the request, so a fetch that ignores its abort signal still returns. A write is started only with its full request timeout left; a read needs 250 ms. Response bodies are capped at 512 KiB, and bodies of failed responses are discarded unread. The adapter never retries internally: the coordinator's lease is 30 s. Receipts and `DeliveryEvent`s contain only codes, statuses, validated IDs and local effect IDs, never headers, bodies or secrets.

## Configuration (`OneUptimeEnv`)

Private deploy-time data, never taken from events and never committed to this public repo or declared as `wrangler.jsonc` vars:

- `ONEUPTIME_ORIGIN`: a bare HTTPS origin such as `https://oneuptime.example.test`.
- `ONEUPTIME_PROJECT_ID`
- `ONEUPTIME_VERSION`

Secrets: `ONEUPTIME_API_KEY`, `ONEUPTIME_ACCESS_CLIENT_ID`, `ONEUPTIME_ACCESS_CLIENT_SECRET`. No agent receives them.

**Routing** comes only from the coordinator's `ProviderContext.routing`. T12 resolves the `severityId` (incident), `alertSeverityId` (notification alert) and `policyId` (on-call policy) triple for each of Critical, Major and Minor. T15 accepts the verified triples into the private deployment config only for live mode. The shared `ServiceConfig` contract rejects missing or duplicate IDs. Shadow config carries no routing. The adapter independently checks that each ID is present and URL-safe and that each kind of severity ID is distinct across all three levels.

**Least-privilege API key.** Use a separate key from the CI key, holding only these permissions (upstream permission names):

- `ReadProjectIncident`, `CreateProjectIncident`, `EditProjectIncident`
- `ReadIncidentInternalNote`, `CreateIncidentInternalNote`
- `ReadIncidentState`, `ReadIncidentStateTimeline`, `CreateIncidentStateTimeline`
- `ReadAlert`, `CreateAlert`
- `ReadAlertState`, `ReadAlertStateTimeline`, `CreateAlertStateTimeline`
- `ReadIncidentAlert`, `CreateIncidentAlert`

The live test ran with exactly these permissions. Two more let it name owners; without them every incident still opens and pages, with no owner:

- `CreateIncidentOwnerUser` ("Create Incident User Owner")
- `CreateAlertOwnerUser` ("Create Alert User Owner")

Leave out every public-note, status-page, subscriber, member and policy permission.

## Owners

Read from OneUptime 18.0.0's source, not live-tested. No capability depends on it, because owners never decide whether an incident opens or pages:

- **Refused owners.** OneUptime checks the permission before it saves anything and refuses the whole create (422). The adapter then sends the same create without owners, in the same delivery, and logs `owners_refused`, which `GET /v1/status` shows as the latest hold. Only a 4xx other than 429 counts: a rate limit, a redirect, a lost claim and an unknown outcome keep their meaning in the failure contract.
- **Any other failure.** Only an effect's first claim names owners. After a timeout or a 5xx the usual lookup runs, and the next create goes out without them.
- **People who left or have not accepted** are skipped by OneUptime. If nobody is left, it tells the project owners, as for a record with no owners.
- **Who is told what.** A person's own notification settings decide the channel (email unless they changed it). "Created" is left out for an owner whom a page of the same record already reached: the incident's own policy for Minor, the alert's for the rest. So for Major and Critical an owner gets the page and a "New Incident" notice. State changes are told to every owner, for the incident and for each alert.
- **An open incident** keeps the owners it was created with. New settings take the incident over: what it creates from then on, such as the alert of a worse problem, gets the new owners and on-call policy, while a call already running keeps the old ones.
- **Going back.** An older validator refuses a configuration with `owners`, so do not revert the contract while a slot has them. Stop publishing them (`worker-config.ts`) and deploy that first.

## Links to a Worker's logs

An incident of a Worker, and each of its alerts, links to `https://dash.cloudflare.com/<account>/workers/services/view/<worker>/production/observability`. Cloudflare's own code builds [the same address](https://github.com/cloudflare/cloudflare-os/blob/main/packages/gatekeeper-cloudflare/src/resources.ts).

- **No time and no filter.** Cloudflare documents no parameter for either, so the text asks the reader to choose the time.
- **The account id** is `account` in `MONITORING_CONFIG`, which the Worker checks already use. Without it the text has no link.
- **What the text promises.** Cloudflare keeps these logs for [at most 7 days](https://developers.cloudflare.com/workers/observability/logs/workers-logs/#limits), and only if they are on for that Worker. The path of a crash is in Cloudflare's log line for the request (`invocation_logs`), which a Worker can turn off. Only sites on the web base write `server_failed`, one line for each 5xx they answer.
- **An incident keeps the text it was opened with.** Descriptions are never rewritten or compared as a whole. Only the correlation markers and the `page:` line in them are read back, so a change of wording can't open or page anything again.

## Not notifying twice

- The incident has a policy only when it opens as Minor. Otherwise the alert is the only source the adapter pages through. Owners get notices, not pages.
- infra-actions no longer manages website monitors in OneUptime. A hand-made monitor that pages for the same service would still notify a second time.
- People's own "incident created" or "alert created" notification settings are outside the adapter's control. The onboarding note should say which rules to set.

## Onboarding note for owners

- Set notification rules for the **alert** severities (Critical: call and Telegram at once; Major: Telegram at once, call at +15; Minor: Telegram only), as well as the incident severities.
- **Acknowledge the alert you were paged for.** That stops the call at once. An incident ACK or resolution may not reach the ladder until the next successful sync, normally about a minute later. Don't rely on it to stop an imminent call.

## What was proven

On 2026-12-23, on 18.0.0, with a policy that pages one consenting person:

- An untouched Major alert called at the delay in that person's rule. Alerts resolved before then never called, nor did one acknowledged from Telegram.
- Acknowledging or resolving only the incident left the alert running in OneUptime. The adapter's next sync stopped it.
- After a person acknowledged the incident, a repeat Major sent nothing and a Critical called at once.
- Repeating an open, page, note, cancel or resolve, each time with a freshly created adapter, never made a second record.
- A deleted incident read back as closed. With OneUptime unreachable, every effect was rejected and nothing was written.
- Nothing was emailed, published or grouped.

Not measured: the history read budget on a very long incident, and two people acting in the same second. Both hold rather than guess.

One Telegram message in about 80 failed to send in the two weeks before the test, and OneUptime didn't retry it. The phone call is the fallback, so every owner needs a call rule.

## Repeating the live test

Needed before `verifiedVersion` changes, and separately authorised each time.

Use a policy that pages only people who agreed to it, on the version to be pinned. Prove each timeline and alert entry above, including at least:

1. The create, note, severity and resolve shapes work, nothing is published, and nobody is notified by the incident itself.
2. A Major alert pages at 0 and calls at +15. Resolving it before +15 stops the call. Acknowledging through the Telegram link stops it and reads back as `isAcknowledgedState`.
3. After a Major alert, a Critical alert calls at once.
4. Resolve the incident by hand, and separately (on a fresh Major page) acknowledge the incident by hand, each with no further effects. Assert there is no +15 call in either case, once with the coordinator's `sync` running and once without it, to measure whether OneUptime itself stops the alert.
5. Search finds the marker by substring, `count` is exact, and duplicate or ignored filters are detected.
6. No grouping or alert-to-incident rule acts on these alerts.
7. The live key reads back a just-created incident by `_id`, with its generation tag and current state. Verify it retains visibility through severity and state changes. Otherwise an empty answer could be a permissions failure, not a deletion.
8. Verify ACK interval uniqueness, explicit null `endsAt`, comparable server timestamps and unchanged `startsAt` across severity edits. Recover from Critical, recur at Major, acknowledge the incident, then promote by flapping. Confirm a new Critical alert pages immediately and keeps escalating through the next sync and a Worker restart. A genuinely newer incident ACK must stop it.
9. Lose the response after alert cleanup commits but before the coordinator records the Major ACK. Cold-start and sync with the live key. Verify that the alert history still proves Major coverage, excludes a previously resolved Critical, and prevents a duplicate Major page on recurrence. Check the history read budget on a long incident before verifying `timeline.alertStateHistory`.

Only a reviewed change after that proof may change `verifiedVersion`.

## Wiring and simulation

`Coordinator.provider(context)` creates a gated factory per Durable Object using the optional private `OneUptimeEnv` bindings above. No bindings or credentials are installed by this code. Live activation needs the complete configuration and the proven version. Shadow never sends an effect, performs a lookup or schedules provider sync.

The single durable alarm picks the next reducer deadline, outbox operation or pending-page sync. A confirmed page with both provider IDs and the matching local notification starts the first sync one minute later. `callAt` does not arm a timer. A one-shot Minor, an unconfirmed page and an idle service have no sync schedule. A late alarm polls once, never once per missed minute.

The coordinator commits the next minute and a 30 s lease before calling `sync` outside the transaction. Explicit outbox work wins when due. A provider Retry-After can delay the next sync without postponing an explicit recovery cancel. The result must still own its lease and match the deployment revision and config, incident generation, incident ID, alert ID and pending notification. A confirmed ACK goes through `acknowledge`; a closure uses the same confirmed announcement sequence and dismissal logic as an effect receipt. Sync creates no synthetic note or page. A new symptom the person never saw can still open a new generation. If a sync or explicit cancellation confirms closure while an announcement's receipt is lost, the coordinator fences the generation immediately. It keeps the unresolved marker lookup on its original backoff. Only confirmation advances the sequence the responder saw. Certified absence permits carrying unseen symptoms, not reposting to the closed incident.

Before **every** mutation, including alert cleanup and link repair, the client rechecks the live deployment and durable claim. A sync must still target the same pending ladder, and a page must still be current. A separately claimed cancellation can stop its target after recovery. Losing authority between writes cannot turn an earlier possibly applied write into a definite refusal. A request already sent cannot be retracted; recovery after that final check still needs the normal cancellation path.

Authenticated `GET /v1/status` returns `delivery: null` or the latest hold for this service as `{code, kind, attempts, at}`. A per-claim callback retains only `hold_ambiguous`, `hold_unreliable`, `incident_unknown`, `incident_mismatch`, `states_unusable`, `link_pending`, `ack_cleanup_pending`, `owners_refused` or `incident_deleted`. This is a last diagnostic, not a history or proof of a current failure. No effect ID, identity, status body or credentials are copied into it.

`test/provider-runtime.test.ts` exercises the alarm, recovery, eviction and fencing with a synthetic provider in local Miniflare. `test/delivery.test.ts` simulates OneUptime's HTTP behavior and timing assumptions separately. Neither test makes a real call or establishes that an installed build cancels a ladder.
