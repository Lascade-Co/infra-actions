# Droplet Caller in web.access (decision 39, number assumed) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A `web.access` who-list takes `droplet:<name>`, as it takes `ip:<cidr>`. The tool resolves the name to that droplet's public addresses and puts them in the path's Access Bypass.

**Architecture:** The parser adds a `droplet` who entry. The checks resolve the name against the droplet files. The Cloudflare planner turns the entry into the droplet's public IPv4 (/32) and IPv6 (/128) inside `resolve()`, next to the `ip:` entries. The Infra UI suggests the entry and draws a separate "web" edge on the map.

**Tech Stack:** TypeScript 5.9, Node ≥ 22, vitest 5, the fake Cloudflare server (`test/cloudflare/fake.ts`), Preact (ui/).

## Decisions (grilled 2026-12-15)

1. **Syntax:** `droplet:<name>`, where `<name>` is a lowercase domain (`DOMAIN_RE` in `src/core/naming.ts`).
2. **Scope:** droplet files only. `unknown-droplet` (error) when no file has that name, and `removed-droplet-referenced` when a PR removes a file a `web.access` still names. Droplets without a file use `ip:`.
3. **Addresses:** the caller's public IPv4 as `/32`, plus its public IPv6 as `/128` when DigitalOcean reports one. Never the private IP: web traffic always comes in through Cloudflare. Merged with the rule's `ip:` entries, deduplicated and sorted.
4. **Unresolved caller:**
   - Status `create`: the address is `KNOWN_AFTER_CREATE`, and the **whole site** is `pending` (apps, route and DNS), so the route never goes up before a gating app. Apply step 3 plans again and fills it in.
   - Status `missing` or `conflict`, or no public IPv4: that entry is left out, with a warning that names the caller. The rest of the rule is built as usual.
   - If the rule then lets nobody in, its app is built with one Block-everyone policy (`infra-sync: web nobody`). Changed during implementation: the unresolved path would have left a live app holding the dead caller's address.
5. **Other lists:** `ssh` refuses it (`ssh-web-only`), `owners` refuses it (`owners-not-person`), and `allow.tunnel` refuses it in `parseWho` with a hint. `everyone-mixed` already covers mixing it with `everyone`. A droplet may name itself.
6. **UI:** a `droplet:` chip suggestion that completes from droplet file names. The map gets a separate **web edge** from the caller to the site (labelled with the paths), kept out of `inboundByPort` and the port verdicts. It counts as outbound for **Nothing reaches it**. The "Who calls it" panel lists web callers.
7. **IP change between applies:** relies on `drift`, which reports it as a planned change. Drift stays read-only.

## Global Constraints

- Public repo: fake names only (`example.com`, `192.0.2.x`, `198.51.100.x`, `203.0.113.x`, `2001:db8::/32`).
- No new API calls. `check` and `drift` stay read-only.
- Never put the caller's address in a diagnostic message that goes to the public log. Diagnostics go only to `--out`, so the existing pattern applies.

---

### Task 1: Parser, model, schema (core)

**Files:** `src/core/model.ts`, `src/core/values.ts` (incl. `canonicalCidr`), `schema/droplet.schema.json`, `test/core/values.test.ts`, `test/core/schema.test.ts`

- [ ] `WhoEntry` gets `| { kind: "droplet"; name: string }`, with its doc comment updated.
- [ ] `parseWhoEntry`: `droplet:<name>` → `{ kind: "droplet", name }`. A name that fails `DOMAIN_RE` gives a `ValueError` ("`droplet:` takes a droplet file name, a lowercase domain"). The catch-all error message lists `droplet:<name>`.
- [ ] `formatWhoEntry`: `droplet:${name}`.
- [ ] `parseWho` (allow.tunnel): `droplet:` → `ValueError` saying a droplet caller is web only, and that a machine uses `service-token:<name>` through the route.
- [ ] Schema: the who-entry pattern and description accept `droplet:<lowercase domain>` (web only), and the `web.access` description explains it. The `owners` description lists `droplet:` among the entries it refuses.
- [ ] Tests: parse and format round-trip, a bad name, the `parseWho` refusal, and that the schema accepts and rejects the right entries.

### Task 2: Checks

**Files:** `src/checks/index.ts`, `src/checks/README.md`, `test/checks/checks.test.ts`

- [ ] In `checkWho`, `where === "web"` and `kind === "droplet"`: no droplet file with that name → error `unknown-droplet` at the entry's path ("`<name>` has no droplet file (...); a droplet caller must be a managed droplet (use ip:<address> for an outside address)").
- [ ] `ssh`: `droplet` gets `ssh-web-only`, with a message like the `ip:` one. `owners`: the generic message mentions `droplet:`.
- [ ] `checkChange` removed file: also collect referrers from every `web.access` path's `droplet:` entries (`"<source> web.access.<path>[<i>]"`).
- [ ] README table: `unknown-droplet` also covers `web.access` entries, and `removed-droplet-referenced` covers them too.
- [ ] Tests: an unknown name, a known name with no diagnostic, refusal in `ssh` and `owners`, and a removed file referenced from `web.access`.

### Task 3: Desired state + Cloudflare planner

**Files:** `src/cloudflare/plan.ts`, `src/cloudflare/bodies.ts`, `src/cloudflare/ops.ts`, `src/cloudflare/README.md`, `test/cloudflare/web-access.test.ts`

- [ ] No new desired field: resolve callers against `desired.droplets` (every droplet file, whatever its region or zone), using `dd.status`, `dd.observed?.publicIpv4` and `dd.observed?.publicIpv6`. Never use the candidate list, which drops droplets without a tunnel.
- [ ] Canonical CIDRs: `canonicalCidr()` in `src/core/values.ts` (v4 `/32` added; v6 lowercased, RFC 5952 compressed, `/128` added). Use it for caller addresses, and in `normRule` (`bodies.ts`) for `ip` rules on both sides, so a Cloudflare- or DigitalOcean-formatted address never plans an update on every run.
- [ ] In the web-site planning, `resolve(a)`:
  - for each `droplet` entry, look up the desired droplet by name. Status `create` → push `KNOWN_AFTER_CREATE` and mark the site pending. Status `exists` with `publicIpv4` → `parseCidr(v4)`, plus `parseCidr(v6)` when present. Otherwise → collect a warning `"<host><path>: droplet caller <name> has no public address (<status>); left out of the bypass"` and skip it.
  - `ips` = the `ip:` CIDRs ∪ the caller addresses, deduplicated and sorted.
  - The rule lets nobody in (no everyone, no staff, no emails, no ips, no tokens) → return the unresolved string `"droplet caller(s) <names> have no public address"`.
- [ ] Site pending: `WebSitePlan.pending = own status create || any resolved app used a create-status caller`. Keep this separate from the candidate's `c.pending`, which `plan.ts:553/568` read as "no private IP yet". Every app, route and DNS op of the site carries it (`ops.ts` already passes `s.pending`).
- [ ] An unknown name: the checks already raised an error. The planner skips it silently, so the error isn't reported twice.
- [ ] README: the web.access table row for `droplet:`.
- [ ] Tests (fake Cloudflare):
  - (a) An existing caller with v4 only gives `ip: <v4>/32` in the bypass, merged and sorted with an `ip:` entry.
  - (b) A caller with v4 and v6 gives both.
  - (c) A caller with status create gives a pending app op showing `known after create`, and the site's route and DNS are pending too.
  - (d) A missing caller gives the entry left out and a warning, and the rest of the rule is still built.
  - (e) A rule that is only a missing caller, on a gating path, gives no new route for that host.
  - (f) An existing app whose bypass still holds a dead caller's IP gets an update that removes it.
  - (g) A live site gets a new `droplet:` entry whose caller has status create: the app update is pending, and the live route and DNS have no op (ingress unchanged).
  - (h) A caller whose v6 is reported expanded and uppercase, against an app holding the compressed form: noop.
- [ ] `ops.ts` reason text for exception apps mentions droplet callers.

### Task 4: Infra UI (parallel with Tasks 2–3 once Task 1 lands)

**Files:** `ui/src/editor/suggest.ts`, `ui/src/editor/controls/WhoChips.tsx`, `ui/src/model/graph.ts`, `ui/src/map/MapView.tsx`, `ui/src/map/Inspector.tsx`, `ui/src/editor/Form.tsx`, `ui/src/editor/hints.ts`, the tests under `ui/test/`

- [ ] Suggest: in the `web` context, add `droplet:` ("another droplet, by its public address"). After the prefix, complete from the droplet file names, as `DropletPicker` does.
- [ ] Graph: `MapModel.webEdges: Array<{ from, to, paths: string[], known: boolean }>`, built from each file's `web.access` `droplet:` entries (paths grouped per caller). Not added to `edges`, `inboundByPort` or `portVerdict`.
- [ ] `nothingReachesIt(x)`: false when `x` is the caller in a web edge.
- [ ] Map: draw web edges in a different style (dashed, "via Cloudflare"). The Inspector and the Form's "Who calls it" list them under the site. The `hints.ts` "this droplet calls X" logic also covers web callers.
- [ ] Tests: the graph builds web edges, `nothingReachesIt` with a web edge, the suggestions, and port verdicts unchanged.

### Task 5: Docs and examples

**Files:** `README.md`, `CONTEXT.md` (already updated), `examples/infra/droplets/*.yaml`

- [ ] README: the web.access paragraph explains `droplet:<name>` (decision 39), and where IPs come from.
- [ ] One example droplet file uses `droplet:` on a path.

### Verification

- [ ] `npm run typecheck && npm test` at the root. `npx tsc --noEmit && npx vitest run` in `ui/` (data.json from examples only). Nothing is uploaded or deployed.
