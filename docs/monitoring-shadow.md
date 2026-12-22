# Reading the shadow comparison

In `monitoring.mode: shadow`, the coordinator records incidents it *would* have opened without sending
incident updates or pages. Existing monitors still page. The separate OneUptime policy reconciler can
still write policies in `oneuptime.mode: apply`.

Compare those records with incidents from the service's existing monitors over the same period:

- `monitoring-worker/src/shadow.ts` keeps the bounded would-be record store inside the coordinator.
- `src/monitoring/drift-observation.ts` maps managed monitor IDs to reviewed service and environment
  pairs, including brand hostnames and linked health checks. It does not infer identity from a title.
  The caller must supply a complete inventory and incident history, including incidents open at the
  start. Today's owner cannot vouch for an older incident: the history must also confirm which service
  and environment each monitor belonged to throughout the interval, back to the opening of any
  ongoing incident. Missing monitors, ambiguous ownership, pages from different snapshots or an
  incomplete read mean **unavailable**, not zero incidents. This build has no live history source
  or verified operator route connected.
- `src/monitoring/shadow-report.ts` holds `compare(records, legacy, { window, coverage })`, which builds
  the report, and `driftSummary(report, measurements)`, which turns it into summary lines. Take
  `records` from `shadowRecords(store)` and `coverage` from `shadowCoverage(store)`.

## What shadow keeps

- **One record per would-be grouped incident:** service, environment, incident generation, opening
  time, resolution time (or still open), peak severity, whether it would have paged and how many
  notifications that means, the checks that fired, and evidence quality. The quality is `partial` if
  data was unknown during the incident or if recovery was unconfirmed.
- **Unknown-data periods:** each one starts at a minute with unknown data or a failed collection, and
  lasts until usable data comes back. Idle traffic counts as usable data, not as a gap.
- **Bounds:** each coordinator has its own store. A record is kept for 8 days after its last activity.
  An unknown-data period that is still open is never aged out, because it describes the data as it is
  now. A service holds at most 1,000 incidents and, under a separate cap, 1,000 unknown-data periods,
  so data quality that keeps flipping can never push out an incident. When a cap is reached, the oldest
  closed entry goes first. Every eviction is counted as `expired` (age), `overflow` (incident cap) or
  `gapOverflow` (gap cap). Effects that arrive for an incident the store no longer holds are counted as
  `orphaned`.
- **Coverage:** the store records the span it can vouch for. It starts at the activation time (or the
  first sample) and ends at the last interval accounted for by quality samples. Each eviction moves the start past
  the evicted entry. So time the store has forgotten, time before it started, and time after its
  recorder stopped are all *uncovered*, and are never treated as healthy or as a shadow miss.
- **No writes:** shadow never sends incident, page or subscriber writes. For a shadow deployment,
  `route` returns nothing to deliver, even if an effect is mistakenly tagged `live`.

## How incidents are matched

- Only incidents with the same service **and** the same environment are compared. A staging alarm at
  the same minute never matches a production incident.
- A legacy incident joins a grouped incident if it opened within **±3 minutes** of the grouped
  incident's opening, or if the two time intervals overlap. An interval that is still open runs to the
  end of the comparison window.
- Each legacy incident joins at most one grouped incident: the one whose opening is closest. A grouped
  incident can collect several legacy incidents (typically one per brand monitor) and still counts as
  one match. An unresolved legacy alarm therefore cannot vouch for several incidents.
- Legacy incidents that join no grouped incident are grouped into outages by the same rule, so two
  brand alarms for one outage count once.
- **Late events:** a legacy alarm that fires late, while the grouped incident is still open, matches
  because the intervals overlap. Evidence that reaches shadow late is added to its own incident without
  moving that incident's start or end.

## The counts

| Field | Meaning | How to read it |
|---|---|---|
| `matched` | Grouped incidents with at least one legacy incident | Both sides saw a failure at about the same time |
| `extra` | Shadow-only grouped incidents | Review each one: either a failure legacy cannot see (5xx, OOM, restarts) or noise to tune |
| `unmatchedLegacy` | Legacy-only outages, opened inside coverage while shadow data was usable | Review each one: either a shadow blind spot or a legacy false alarm |
| `unknown` | Unknown-data periods, merged per service and environment | Neither side can be judged during these |
| `unjudgedLegacy` | Legacy-only outages that opened during an unknown period or outside coverage, or within 3 minutes of either | Not counted as missed; shadow had no data |
| `partial` | Grouped incidents with a data gap or unconfirmed recovery | The incident is real, but its timing is less certain |
| `proposedPages` | Grouped incidents that would page, broken down by peak severity, with the shadow-only share | The extra paging load that going live would add |
| `coverage` | Mean share of the window that the stores cover (`null` without a window or coverage) | Below 1 means part of the window was never recorded, or was forgotten |
| `availability` | Share of *covered* time with usable shadow data (`null` when nothing is covered) | See the limits below |

Without `coverage`, nothing can be called legacy-only: every unmatched legacy outage is unjudged,
and availability is `null`. This keeps a missing or stopped store from reading as 100%.

Each count is an enumerable field. The review detail (`incidents`, `legacyOnly` and `unjudged`, with
service names and legacy incident IDs) sits under `report.detail`, which is non-enumerable.
`JSON.stringify(report)`, or logging the report, therefore prints counts only.

## Drift summary

`driftSummary` returns counts only. It never includes service names, hostnames, environments or
incident IDs, so its lines are safe for sealed output. Example (synthetic):

```text
Shadow comparison: agreement with legacy monitors, which are a reference and not ground truth
Matched grouped incidents: 1
Legacy-only outages: 1
Shadow-only incidents: 1 (memory_high 1)
Unknown-data periods: 1 (60 min); legacy outages not judged: 0
Incidents with partial evidence: 0
Proposed pages: 2 incidents, 1 shadow-only (critical 1, major 1, minor 0)
Shadow store evictions: expired 0, over cap 0, gaps over cap 0, orphaned effects 0
Agent telemetry drops: unavailable
Shadow coverage: 100.00% of the window
Data availability: 95.83%
Agent peak CPU: 3.5%
Agent peak memory: 42 MiB
Agent peak disk: unavailable
Agent ingest: unavailable
```

Evictions, telemetry drops and the agent's peak CPU, memory, disk and ingest come from the
`measurements` argument. Availability comes from the report unless `measurements` supplies its own. A value that is missing or invalid prints
as `unavailable`, never `0`. A measured zero prints as `0`.

## Limits

- **Legacy alarms are not ground truth.** The report measures how often the two sides agree, not how
  accurate either one is. Do not turn it into precision or recall. Review each shadow-only and
  legacy-only item instead.
- **Passive monitoring versus probes:** shadow judges real traffic. When a service gets no traffic
  (idle), shadow cannot see an outage that a legacy probe would catch. Idle time is not unknown data,
  so such an outage shows as legacy-only. That is expected.
- **Matching uses time, not cause.** A grouped incident can hold unrelated symptoms that happen at the
  same time. A legacy incident matching it does not confirm the cause.
- **Derived availability** covers only the time inside coverage. A stopped Worker stops extending
  coverage, so the time after it stopped shows up as lower `coverage`, not as healthy data. Coverage
  advances from quality samples, not incident updates. A host-only service relies on authenticated
  agent heartbeats, not per-minute edge samples, to keep its coverage current. With
  several services, both figures are means over the coverage entries. Compare one service at a time
  for exact figures.
- **Window edges:** an incident that overlaps the window is included even if its legacy partner falls
  outside it.
- **Mapping:** the caller assigns each legacy monitor to a service and environment. A wrong mapping
  shows up as a shadow-only incident paired with a legacy-only outage.

## Handling the data

`compare` and `driftSummary` run entirely in memory and write nothing to disk. The detail arrays
contain service names and legacy incident IDs. Keep them for private review only, and never put them
in public logs, PR comments or CI artifacts. If you export raw records or legacy incidents to compare
by hand, store the files somewhere private with restricted access, and delete them once the
comparison is finished.
