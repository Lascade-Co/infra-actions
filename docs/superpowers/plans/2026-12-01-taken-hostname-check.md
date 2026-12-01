# Taken Hostname Check Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Make the PR check (and therefore apply) fail when a PR introduces a droplet name or `web.hostnames` entry that Cloudflare objects the tool didn't create already hold.

**Architecture:**
1. The engine computes the set of hostnames the PR introduces (head minus base) and puts it on the desired state.
2. The Cloudflare planner already sees every Access app, tunnel ingress rule and zone DNS record. It records, for each droplet name and declared site hostname, why that name is held by something the tool didn't create.
3. The Cloudflare module turns each fact whose hostname was introduced into an error, `hostname-taken`. Names already on `main` keep today's warnings (`cloudflare-conflict`, `cloudflare-awaiting-cutover`) and the skip.

**Tech Stack:** TypeScript 5.9, Node ≥ 22, vitest 5, existing fake Cloudflare (`test/cloudflare/fake.ts`) and fake modules (`test/fakes.ts`).

**Spec:** `docs/superpowers/specs/2026-12-01-infra-ui-design.md`, section "Tool change: taken hostname check".

## Global Constraints

- Public repo: fixtures, tests, messages in docs and commit messages use fake names only (`example.com`, `example.net`, `10.0.x.x`, `203.0.113.x`). Never a real hostname, IP or account id.
- New diagnostic code: **`hostname-taken`**, level **`error`**, `file: droplets/<name>.yaml`, `path: "name"` or `"web.hostnames[<i>]"`, `droplet: <name>`.
- Only names the PR **introduces** are errors: present in the head's droplet names ∪ `web.hostnames`, absent from the base's, compared lowercased. With no base (`--base` absent, or the base doesn't load), nothing is introduced, so no `hostname-taken` errors.
- **Taken** means held by:
  - an Access app that isn't the tool's (`!isOwnedApp`), whose `appDomains` include the name;
  - a tunnel ingress rule for the name that the planner treats as foreign;
  - a zone DNS record with that exact name and no `managed-by` comment (`!isOwnedDns`), **unless** the record points at the droplet itself:
    - type `A`/`AAAA` whose `content` is one of the droplet's `publicIps`; or
    - type `CNAME` whose `content` (lowercased, trailing dot stripped) is the droplet's own name or one of its `web.hostnames`.
- A droplet the tool is about to create (`pending`, no public IP) has no "itself": every non-tool record counts.
- Wildcard records (`*.zone`) never make a name taken. Only exact-name records count.
- Implicit hostnames (`source: "implicit"`) and `ssh-`/`vpc-` names are out of scope. Their existing handling is unchanged.
- Existing warnings keep firing alongside the new error. No existing diagnostic changes level.
- `check` and `drift` stay read-only. This change adds no API call.

## Review Focus

1. **Moving a hostname between droplets in one PR** (removed from A's `web.hostnames`, added to B's). It isn't introduced overall (it's in the base), and its objects are the tool's anyway. Expect no error. Test in Task 1.
2. **Case and trailing dots** (`Shop.Example.com`, a CNAME content `shop.example.com.`). Expect the comparison to ignore both. Tests in Task 1 and Task 2.
3. **A DNS-only wildcard in the zone** (`*.example.com A 203.0.113.9`), with a new droplet `new.example.com`. Expect no error. Test in Task 2.
4. **Adopting an existing droplet whose site still has a DNS-only A record to its own public IP** (the awaiting-cutover case). Expect the `cloudflare-awaiting-cutover` warning and no `hostname-taken`. Test in Task 2.
5. **Apply without a base** (dispatch with empty `before`). Expect no `hostname-taken`, and apply behaves as today. Test in Task 3.

---

### Task 1: Introduced hostnames on the desired state

**Files:**
- Modify: `src/core/desired.ts` (the `DesiredState` interface, ~line 148)
- Modify: `src/checks/index.ts` (new export beside `checkChange`)
- Modify: `src/engine.ts` (`plans()` inside `runEngine`, right after `buildDesired(config, obs.value.droplets)`)
- Test: `test/checks/introduced.test.ts` (new)

**Interfaces:**
- Produces:
  - `DesiredState.introducedHostnames?: ReadonlySet<string>`: lowercased names, absent when there's no base.
  - `export function introducedHostnames(base: InfraConfig, head: InfraConfig): Set<string>` in `src/checks/index.ts`.
- Consumes: `InfraConfig.droplets[].file` (`name`, `web?.hostnames`).

- [ ] **Step 1: Write the failing tests** in `test/checks/introduced.test.ts`, building configs with `loadInfraFiles(await exampleWith({...}))` from `test/helpers.ts`:
  - `it("returns a new droplet's name and its web.hostnames")`: add `droplets/new.example.com.yaml` with `web.hostnames: [brand.example.net]`. Expect `new Set(["new.example.com", "brand.example.net"])`.
  - `it("returns a hostname added to an existing droplet")`: expect only that hostname.
  - `it("ignores a hostname moved from one droplet to another")`: expect an empty set.
  - `it("compares lowercased")`: base has `shop.example.com`, head writes `Shop.Example.com` where the schema allows (`web.hostnames`). Expect an empty set.
  - `it("is empty for identical checkouts")`.

- [ ] **Step 2: Run them to verify they fail**

  Run: `npx vitest run test/checks/introduced.test.ts`
  Expected: FAIL, `introducedHostnames is not exported`.

- [ ] **Step 3: Implement** `introducedHostnames` (set difference of lowercased names) and the optional `DesiredState.introducedHostnames` field. In `runEngine`'s `plans()`, after `buildDesired`, set `desired.introducedHostnames = introducedHostnames(base, config)` when `base` is defined. `buildDesired` itself stays unchanged.

- [ ] **Step 4: Run the tests and the suite**

  Run: `npx vitest run test/checks && npm run typecheck`
  Expected: PASS, no type errors.

- [ ] **Step 5: Commit**

  ```bash
  git add src/core/desired.ts src/checks/index.ts src/engine.ts test/checks/introduced.test.ts
  git commit -m "feat(checks): compute the hostnames a PR introduces"
  ```

### Task 2: Taken facts in the Cloudflare planner, and the `hostname-taken` error

**Files:**
- Create: `src/cloudflare/taken.ts`
- Modify: `src/cloudflare/plan.ts`:
  - `Plan` interface (~line 270): add `taken`;
  - `buildPlan` (~line 363);
  - the site loop in `planWeb` where `out.conflict(c.name, \`site ${h}: …\`)` (~line 1330) and `cloudflare-awaiting-cutover` (~line 1408) are emitted.
- Modify: `src/cloudflare/index.ts`: `planCloudflare`, after `buildPlan(...)` (~line 96).
- Modify: `test/cloudflare/fake.ts`: `run()` / `planOnly()` accept `introduced?: string[]`, which sets `desired.introducedHostnames`.
- Test: `test/cloudflare/taken.test.ts` (new)

**Interfaces:**
- Produces (in `src/cloudflare/taken.ts`):
  - `export interface TakenHostname { hostname: string; droplet: string; reasons: string[] }`
  - `export function pointsAtDroplet(r: DnsRecord, self: { publicIps: readonly string[]; ownHostnames: readonly string[] }): boolean`
  - `export function takenReasons(hostname: string, foreignApps: ReadonlyMap<string, string>, foreignIngress: ReadonlyMap<string, string>, records: readonly DnsRecord[], self: { publicIps: readonly string[]; ownHostnames: readonly string[] }): string[]`. `foreignApps` maps a hostname to the app's name or id; `foreignIngress` maps a hostname to the tunnel id; `records` are the zone's records whose name equals `hostname`.
  - `Plan.taken: TakenHostname[]`: one entry per droplet name and declared `web.hostnames` entry (`source` `base` or `declared`) with at least one reason, for **every** droplet with a file, site or not.
- Consumes: `DesiredState.introducedHostnames` (Task 1); `isOwnedApp`, `isOwnedDns`, `appDomains` from `src/cloudflare/bodies.ts`; `Drop.publicIps`, `Drop.dd`.

Approach:
- For site hostnames, reuse the `foreignDest` and `foreignIngress` maps `planWeb` already builds, so "foreign" means exactly what the existing `cloudflare-conflict` means.
- For the name of a droplet **without** `web`, build the same two maps once in `buildPlan`. Hoist the existing loops into small helpers in `taken.ts` rather than copying them.
- `planCloudflare` then adds one diagnostic per `plan.taken` entry whose `hostname` is in `desired.introducedHostnames`:
  - `level: "error"`, `code: "hostname-taken"`, `file: dd.source`, `path: "name"` or `` `web.hostnames[${i}]` ``, `droplet`;
  - message: `` `${hostname} is already used in Cloudflare by something the tool didn't create (${reasons.join("; ")}). Pick another name, or remove or rename that object first.` ``

- [ ] **Step 1: Write the failing tests** in `test/cloudflare/taken.test.ts`, using `exampleFixture()`, `droplet(...)`, `planOnly(f, account, { introduced })` and fake zone records and apps added to the fixture:
  - `it("errors when a new droplet's name has a DNS record the tool didn't create")`: `new.example.com CNAME pages.example.net`, introduced. Expect one `hostname-taken` error at `path: "name"`, with the message containing `CNAME new.example.com -> pages.example.net`.
  - `it("errors when a new web.hostnames entry is covered by an Access app the tool didn't create")`: app `Infra UI` with domain `brand.example.net`. Expect a `path: "web.hostnames[0]"` error naming `"Infra UI"`.
  - `it("errors when a foreign tunnel ingress rule serves the name")`.
  - `it("only warns, as today, for the same taken name when it isn't introduced")`: the same fixture without `introduced`. Expect no `hostname-taken`, and the existing `cloudflare-conflict` or `cloudflare-awaiting-cutover` warning still present.
  - `it("allows a DNS-only A record to the droplet's own public IP (awaiting cutover)")`: existing droplet with public IP `203.0.113.10`, record `shop.example.com A 203.0.113.10`, introduced (an adoption). Expect no `hostname-taken`, and the `cloudflare-awaiting-cutover` warning.
  - `it("allows a CNAME to the droplet's own name, with a trailing dot")`: `www.example.com CNAME shop.example.com.` on `shop`'s `web.hostnames`.
  - `it("counts every foreign record for a droplet about to be created")`: `profile` set, not observed; `A 203.0.113.10`. Expect an error.
  - `it("ignores wildcard records")`: `*.example.com A 203.0.113.9`, new `new.example.com`. Expect no `hostname-taken`.
  - `it("checks the name of a droplet without web")`.
  - Unit tests for `pointsAtDroplet`:
    - `A` and `AAAA` match by `publicIps`;
    - `CNAME` matches case- and trailing-dot-insensitively;
    - `TXT` and `MX` never match. These records still count as taken, since the name is in use.

- [ ] **Step 2: Run them to verify they fail**

  Run: `npx vitest run test/cloudflare/taken.test.ts`
  Expected: FAIL, missing module `src/cloudflare/taken.ts`.

- [ ] **Step 3: Implement** `src/cloudflare/taken.ts`, `Plan.taken` filled in `buildPlan` / `planWeb`, the `run`/`planOnly` option in `fake.ts`, and the diagnostic in `planCloudflare`.

- [ ] **Step 4: Run the Cloudflare suite**

  Run: `npx vitest run test/cloudflare && npm run typecheck`
  Expected: PASS. Existing tests stay unchanged and green; `example.test.ts` and `smoke.test.ts` must show no `hostname-taken`.

- [ ] **Step 5: Commit**

  ```bash
  git add src/cloudflare/taken.ts src/cloudflare/plan.ts src/cloudflare/index.ts test/cloudflare/fake.ts test/cloudflare/taken.test.ts
  git commit -m "feat(cloudflare): hostname-taken error for names a PR introduces"
  ```

### Task 3: Engine end-to-end: the check fails and apply refuses

**Files:**
- Test: `test/checks/engine-wiring.test.ts` (add a `describe("engine wiring of hostname-taken")` block)

**Interfaces:**
- Consumes: `runEngine` with `baseDir`, `fakeModules` from `test/fakes.ts`, and `introducedHostnames` from Task 1.

- [ ] **Step 1: Write the tests.** Replace the cloudflare provider in `fakeModules` with a stub whose `diff(desired)` records `desired.introducedHostnames` and returns one `hostname-taken` error when the set has `new.example.com`:
  - `it("passes the introduced hostnames to every provider")`: head adds `droplets/new.example.com.yaml`, base is `EXAMPLE_DIR`. Expect the stub to see `Set {"new.example.com"}`.
  - `it("fails check on a hostname-taken error")`: `reportPassed(report) === false`.
  - `it("stops apply --base: nothing is written")`: mode `apply`. Expect no `apply …` stage to run and `report.applied` to be empty. Same shape as the existing "stops apply --base too" test.
  - `it("introduces nothing without a base")`: no `baseDir`. Expect the stub to see `undefined`, and the run passes.

- [ ] **Step 2: Run them**

  Run: `npx vitest run test/checks/engine-wiring.test.ts`
  Expected: the new tests PASS. Task 1's wiring makes them pass; if one fails, fix the wiring in `src/engine.ts`, not the test.

- [ ] **Step 3: Full suite**

  Run: `npm run typecheck && npm test`
  Expected: PASS.

- [ ] **Step 4: Commit**

  ```bash
  git add test/checks/engine-wiring.test.ts
  git commit -m "test(engine): hostname-taken fails check and blocks apply"
  ```

### Task 4: Documentation

**Files:**
- Modify: `src/cloudflare/README.md`: in the "Diagnostics" severity mapping (~line 20–22), add the exception: a conflict or awaiting-cutover on a name the PR introduces becomes the error `hostname-taken`.
- Modify: `src/output/README.md`: under the warnings people act on (~line 24), note that `hostname-taken` is an error and is listed with the errors.
- Modify: `README.md`:
  - In "The droplet file", one short paragraph: a new droplet name or site hostname must not already be in use in Cloudflare by something the tool didn't create (an Access app, a tunnel route, or a DNS record other than one pointing at the droplet itself). Otherwise the check fails with `hostname-taken`. Names already on `main` only warn, so a change made in the dashboard can't block applies.
  - Under "Safety rules", one bullet saying the same in rule form.
- Modify: `CONTEXT.md`: none (the **Taken hostname** term already matches). Check the wording against the final message, and edit only if it drifted.

- [ ] **Step 1: Write the doc changes** above, with fake names only.
- [ ] **Step 2: Check no real data:** `git diff --cached -U0 | grep -E "lascade|[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+" || echo clean` (the only IPs allowed are `10.`, `192.0.2.`, `198.51.100.` and `203.0.113.`).
- [ ] **Step 3: Commit**

  ```bash
  git add README.md src/cloudflare/README.md src/output/README.md
  git commit -m "docs: hostname-taken check"
  ```

## Self-review notes

- **Spec coverage:**
  - introduced-only scope → Task 1, Task 3;
  - app, ingress and DNS reasons, and the "points at itself" exception → Task 2;
  - a new droplet counts every record → Task 2;
  - names on `main` keep warning and skip → the Task 2 test "only warns";
  - the UI-hostname example → Task 2, first test;
  - `ssh-`/`vpc-` unchanged → Global Constraints;
  - fake names → Task 4, Step 2.
- **Type names used across tasks:** `introducedHostnames` (function and field), `TakenHostname`, `Plan.taken`, `pointsAtDroplet`, `takenReasons`, `hostname-taken`.
