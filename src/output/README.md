# output (B7): what people read

Every run produces two outputs:

- **one log line**, which goes to stdout and so to this public repo's Actions logs;
- **a detail file**, written to the CLI's `--out` path. The workflow posts it as the PR comment on the private `infra` repo or keeps it out of the logs.

Telegram gets a summary after every apply (also when it was blocked or failed, since an apply has no PR to comment on) and after every drift run. The engine already calls `renderTelegram` and `sendTelegram` at those points.

## Already written in B0 (keep the rules)

- **`renderLogLine(report)`:** counts and PASS/FAIL, plus, when stages failed, their fixed stage names (`notify telegram`, `apply cloudflare`) and any public code (`StageResult.code`, set only from a `PublicCodeError`, e.g. `telegram HTTP 403 Forbidden: bot was kicked from the supergroup chat`). It holds no droplet names, hostnames, IPs, ids, file paths or free error text. `test/cli.test.ts` enforces this against every fixture value.
- **`renderBasicDetail(report)`:** a plain dump of the stages, diagnostics, ops and unmanaged droplets. It's the fallback.
- **`renderDetail(report)`:** dispatches by mode to the B7 renderers below. It falls back to the basic dump while they throw `NotImplementedError`.

## What B7 must do

- **`renderPrComment(report, { pr, redact })`** (check). A GitHub markdown comment whose first line is `PR_COMMENT_MARKER` (`<!-- infra-actions:plan -->`, so the workflow finds and updates its own comment). It is short on purpose: what stays open is what a reviewer decides on, and the rest is folded.
  - **Open, in this order:** a headline that says what merging does ("Merging this changes 3 things", "Don't merge yet: 2 problems to fix"); pass/fail; errors with `file:line path`, and stages that failed or aren't implemented; the link to the plan page; a table with one row per outcome (what changes, today, after merging); a note when root SSH login goes away; OneUptime's observe mode, invites and pending tracing.
  - **Folded, in this order:** the warnings, the ones about what this pull request changes first; the monitoring preview, with every changed installer grant; the exact changes; the report-only items; OneUptime; droplets with no file; notes; the old firewall rules (the first to give way when the comment is full).
  - **Outcomes** come from `cards.ts` (below), exact changes from the plan's operations. In the exact changes, counts per provider come first, then tunnel routes to delete, then the operations grouped by droplet, the global ones (infra app, ssh config) under their own heading: action, kind, key, reason and a compact `before → after`. A droplet whose change alters who may SSH into it (its `infra-target` op carries `sshAccess`, decision 18) gets an **SSH access** line first. A frozen droplet's SSH access changes are applied and listed with the changes, their reason starting "frozen: only SSH access changes are applied".
  - **Warnings people act on** have their own heading and are never cut for size (`WARNING_GROUPS`): awaiting cutover, held or skipped, tunnel routes the tool doesn't build. Neither are the ones about what the pull request changes.
  - **OneUptime (F1.3):** invites (sent by this check, not sent and why, would be or still to be invited, not accepted yet) and on-call policies. OneUptime ops appear nowhere else in the exact changes. With `oneuptime.mode: observe` its summary says "observe mode: nothing will be written" and each held item reads "would create" / "would update" (`op.heldAction`). Invites (`team-member` ops) are never counted as changes the apply makes: only the check sends them.

  Keep it under GitHub's 65,536-character limit: truncate the detail with a note, never the counts or the errors.

  With `pr` and `report.infraUi` (the hostname in the base checkout's `workers/infra-ui.yaml`) the comment links to `#plan/<pr>` in the Infra UI and its last line is the plan itself, for that page to draw: `<!-- infra-actions:plan-data … -->`, gzipped JSON in base64, which GitHub doesn't show. The comment is the only place the plan is kept, so the page needs no new storage or permission. **Secrets are masked before packing** (`redact`): the CLI's pass over the finished text can't see inside it. The data takes at most `PLAN_DATA_MAX` characters. A larger plan loses its raw values first; when even that doesn't fit, or text that may not be cut needs the room, the comment goes without data and link.
- **The plan as outcomes:**
  - `plan-view.ts` is what the page shows (`PlanView`), its version and the headline. The Infra UI and its backend import it, so it imports nothing.
  - `view.ts` fills it from a report: the cards, the warnings matched to them, what is shown but never applied, notes and counts.
  - `cards.ts` groups operations into outcomes with one drawing each: a site going live, away or elsewhere, who may SSH where, who may open a path, who reaches a port, a new or leaving server, alert settings, who is paged first. **Every change operation is on exactly one card**; one no rule knows gets a plain card. Three or more of the same change become one card that names them all. Card order is what a reviewer must not miss first: what goes away, what opens to everyone, access, network, then the rest.
  - `names.ts` turns addresses, ids and emails into names, from `report.names`. An address or id it doesn't know stays as it is. Service token ids are never shown.
  - `plan-data.ts` packs and unpacks the hidden line. A change an older page can't read needs a new `PLAN_VERSION`.
- **`renderApplySummary(report)`** (apply): what was applied, what failed (with the error), and what was skipped and why. Use the same grouping. A note says when OneUptime was in observe mode (its changes are report-only) and how many invites are left for the next check; the drift report and Telegram say the same, and the log line adds `oneuptime observe` and, after a check's invite step, `invites sent N failed N not sent N`.
- **`renderDriftReport(report)`** (drift, daily):
  - droplets with no file;
  - hand-made changes, which are the plan's ops (each one is a difference between the files and the live accounts);
  - credential expiry from `report.credentials`, warning when the GitHub token expires within 30 days (`EXPIRY_WARN_DAYS`), an error once it has expired.
- **`renderTelegram(report)`:** HTML messages, each under 4096 characters. The first line is a status (❌ errors, failures or a blocked apply; ⚠️ warnings, drift or a token expiring soon; ✅ an apply that changed things or a clean drift run; ℹ️ nothing to do), then the time (from the report, never the clock) and the counts. Port the Worker's `src/format.ts`: grouping, `packMessages`, the HTML escaping and the plain-text fallback.
- **`sendTelegram(ctx, messages)`:** `POST https://api.telegram.org/bot<token>/sendMessage` to `account.telegram.chat_id`, with `TELEGRAM_BOT_TOKEN` taken from `ctx.secrets`.
  - Call `ctx.fetch` directly, not `ApiClient`: a notification isn't an infrastructure write, and drift runs are read-only.
  - The token is part of the URL, so make sure no error message ever includes the URL. It throws with a fixed message (HTTP status, part number) so the engine records a failed stage.

The renderers never show `op.ids` (provider ids, and the ssh config text that `sshconfig` carries to apply there). They live in `markdown.ts` (PR comment, apply summary, drift report), `cards.ts` and `view.ts` (the plan as outcomes), `telegram.ts` and `common.ts`; `index.ts` re-exports them.

## Inputs and outputs

- **Input:** `RunReport` (`src/core/report.ts`).
- **Output:** strings. `sendTelegram` performs the only I/O here.

## Port from

From the infra-sync Worker: `src/format.ts`, `src/telegram.ts` and `src/notify.ts` (the fingerprinting isn't needed, since apply runs only on merges), plus `src/sync.ts` `summarize` for the plain-text layout. Tests go in `test/output/` and use fake data only.
