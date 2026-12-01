# Schema Descriptions Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Every property in the three infra schemas has its own `description`, and every multi-value enum documents each value, so the Infra UI's ⓘ help comes from the schema alone.

**Architecture:** Descriptions are added straight into `schema/*.json`. Enum value meanings go in a new annotation keyword, `x-enum-descriptions`, next to `enum`. It's registered with ajv beside `x-error` and is never used for validation. A completeness test walks each schema, so a later key without help fails CI.

**Tech Stack:** JSON Schema draft-07, ajv 8 (strict mode), vitest.

**Spec:** `docs/superpowers/specs/2026-12-01-infra-ui-design.md`, section "Schema descriptions (decided: add them to the schemas)".

## Global Constraints

- Public repo: descriptions name no real hostnames, IPs, account ids, org names or droplets. Domains in examples are `example.com` / `example.org` only.
- The UI keeps no help text of its own. The schema is the only source.
- Changed CLI messages are accepted. The CLI quotes a property's `description` in `pattern` errors and in `oneOf`/`anyOf`/`not` errors (`src/core/schema.ts` `messageOf`). Update any test that pins one.
- A description is one or two plain sentences: what the value is, then its format or default when the key has a `pattern` or `default`.
- No validation behaviour changes: the same documents pass and fail as before.

## Review Focus

1. **A pattern key gains a description, and its error loses "(expected pattern …)".** `messageOf` prints `"<value>" is not valid: <description>` instead, so the description must say the expected format. Test in Task 3: a bad `cloudflare.account_id` gives a message containing `32 lowercase hex`.
2. **`x-enum-descriptions` keys drift from the `enum` values** (a value added to `enum` without a meaning, or a typo). Test in Task 1: the keys must equal the enum values exactly.
3. **A leaf `$ref` inherits a generic definition text** ("A lowercase domain such as example.com.") that tells a person nothing about this key. Test in Task 1: a property that is only a `$ref` to a non-object definition needs its own `description`.
4. **A real name leaks into a description.** Test in Task 1: every domain-like token in any `description` or `x-enum-descriptions` value ends in `example.com` or `example.org`.
5. **A `description` next to `$ref` changes validation under ajv strict.** Covered by the existing test "every example file is valid against its schema" (`test/core/schema.test.ts`). Run the full suite in every task.

---

### Task 1: The `x-enum-descriptions` keyword, the completeness test, and the profile schema

**Files:**
- Modify: `src/core/schema.ts:24` (register the keyword next to `x-error`)
- Modify: `schema/profile.schema.json` (`#/properties/description`)
- Create: `test/core/schema-help.test.ts`

**Interfaces:**
- Produces:
  - the schema keyword `x-enum-descriptions`: an object beside `enum`, mapping each enum value (as a string key) to one sentence. Example: `{ "enum": ["manager","worker"], "x-enum-descriptions": { "manager": "…", "worker": "…" } }`.
  - the test helper `missingHelp(schema: object): string[]`, local to the test file. It returns JSON-pointer-style paths, for example `#/definitions/swarm/properties/role`. Tasks 2 and 3 add their kinds to the same `it.each`.

- [ ] **Step 1: Write the failing tests** in `test/core/schema-help.test.ts`.

  `missingHelp` walks the schema:
  - every entry of every `properties` map, in the root and in every `definitions` entry;
  - recursing into `properties`, `items` and object-valued `additionalProperties`.

  It reports a property when either:
  - (a) it has no `description` of its own, **unless** it is exactly `{ "$ref": X }` and X resolves to a definition with `"type": "object"`; or
  - (b) it has an `enum` with more than one value but no `x-enum-descriptions`, or the keys of its `x-enum-descriptions` (sorted) differ from `enum.map(String)` (sorted).

  ```ts
  it.each(["profile"] as const)("every %s property has help", (kind) => {
    expect(missingHelp(readSchema(kind))).toEqual([]);
  });
  it("help text names no real domains", () => {
    // every description / x-enum-descriptions value in all three schemas:
    // each match of /\b[a-z0-9-]+(\.[a-z0-9-]+)*\.[a-z]{2,}\b/g ends with "example.com" or "example.org"
  });
  it("ajv accepts x-enum-descriptions and ignores it for validation", () => {
    // validate("droplet", { name: "a.example.com", ssh: ["staff"], swarm: { cluster: "c", role: "manager" } }) toEqual []
  });
  ```

  `readSchema` is already exported from `src/core/schema.ts`. The domain test must skip tokens that are file names (`.yaml`, `.json`) and region-like slugs: match only tokens with at least one dot whose last label is alphabetic and isn't `yaml`, `json` or `md`.

- [ ] **Step 2: Run the tests and confirm they fail.**
  Run: `npx vitest run test/core/schema-help.test.ts`
  Expected: FAIL. `profile` reports `["#/properties/description"]`. The other two pass.

- [ ] **Step 3: Implement.**
  - In `getValidators()` in `src/core/schema.ts`, add `ajv.addKeyword({ keyword: "x-enum-descriptions", schemaType: "object" });` right after the `x-error` line.
  - In `schema/profile.schema.json`, give `#/properties/description` the text: `"Free text shown when choosing a profile: what the droplet gets (vCPU, memory, disk, monthly price) and anything special about it."`

- [ ] **Step 4: Run the full suite and confirm it passes.**
  Run: `npm run typecheck && npx vitest run`
  Expected: PASS.

- [ ] **Step 5: Commit**
  ```bash
  git add src/core/schema.ts schema/profile.schema.json test/core/schema-help.test.ts
  git commit -m "schema: x-enum-descriptions keyword and a test that every property has help"
  ```

### Task 2: Droplet schema help

**Files:**
- Modify: `schema/droplet.schema.json`
- Modify: `test/core/schema-help.test.ts` (add `"droplet"` to the `it.each` list)

**Interfaces:**
- Consumes: `x-enum-descriptions` and `missingHelp` from Task 1.

- [ ] **Step 1: Add `"droplet"` to `it.each`, then run the test and confirm it fails.**
  Run: `npx vitest run test/core/schema-help.test.ts`
  Expected: FAIL, listing exactly these paths (the order may differ):
  - `#/properties/env` (enum needs `x-enum-descriptions`)
  - `#/definitions/monitor/properties/type`
  - `#/definitions/allow/properties/droplet/items/properties/from`
  - `#/definitions/allow/properties/droplet/items/properties/ports`
  - `#/definitions/allow/properties/droplet/items/properties/note`
  - `#/definitions/allow/properties/tunnel/items/properties/route`
  - `#/definitions/allow/properties/tunnel/items/properties/port`
  - `#/definitions/allow/properties/tunnel/items/properties/who`
  - `#/definitions/allow/properties/tunnel/items/properties/note`
  - `#/definitions/allow/properties/ip/items/properties/from`
  - `#/definitions/allow/properties/ip/items/properties/ports`
  - `#/definitions/allow/properties/ip/items/properties/note`
  - `#/definitions/swarm/properties/cluster`
  - `#/definitions/swarm/properties/role`

  If the list differs, trust the test and cover what it lists.

- [ ] **Step 2: Add the help.** Each `description` goes beside the existing `$ref`/`enum`; nothing else in a node changes. Texts:

  | Path | Text |
  |---|---|
  | `env` `x-enum-descriptions` | `prod`: "Production. A droplet the tool creates goes to account.yaml digitalocean.regions.prod." · `staging`: "Staging, in digitalocean.regions.staging." · `internal`: "Internal tools for staff, in digitalocean.regions.internal." |
  | `monitor.type` | "Monitor kind. Only http exists: an HTTPS request to hostname + path." |
  | `allow.droplet[].from` | "The calling droplet: the name of another droplet file." |
  | `allow.droplet[].ports` | "Ports on this droplet the caller may reach, each with its protocol, e.g. 5432/tcp." |
  | `allow.droplet[].note`, `allow.tunnel[].note`, `allow.ip[].note` | "Why this access exists (shown in the plan)." |
  | `allow.tunnel[].route` | "The public hostname outside callers use; the tool routes it through the tunnel to this droplet's port." |
  | `allow.tunnel[].port` | "The port on this droplet the route reaches, with its protocol, e.g. 8443/tcp." |
  | `allow.tunnel[].who` | "Who may use the route: staff (a staff login) and/or service-token:<name> (a key of account.yaml cloudflare.service_tokens)." |
  | `allow.ip[].from` | "A fixed outside address or CIDR, e.g. 203.0.113.7 or 203.0.113.0/24. A bare address means /32 (IPv4) or /128 (IPv6)." |
  | `allow.ip[].ports` | "Ports on this droplet that address may reach, each with its protocol." |
  | `swarm.cluster` | "Cluster name, shared by every member: lowercase letters, digits and dashes." |
  | `swarm.role` | "This member's Docker Swarm role. Every cluster needs at least one manager." plus `x-enum-descriptions`: `manager`: "Runs the swarm control plane; members reach it on 2377/tcp." · `worker`: "Runs tasks only (the default)." |

  `monitor.type` has a single value, so it needs only the description. Use the IP ranges `203.0.113.0/24` and `198.51.100.0/24` (documentation ranges) in any example.

- [ ] **Step 3: Run the full suite and confirm it passes.**
  Run: `npm run typecheck && npx vitest run`
  Expected: PASS. No existing test pins a droplet message that changes. Every key in this task is either a `$ref` leaf, whose pattern errors still come from the definition, or an enum.

- [ ] **Step 4: Commit**
  ```bash
  git add schema/droplet.schema.json test/core/schema-help.test.ts
  git commit -m "schema: help for every droplet key and enum value"
  ```

### Task 3: Account schema help

**Files:**
- Modify: `schema/account.schema.json`
- Modify: `test/core/schema-help.test.ts` (add `"account"` to `it.each`; add the message test)
- Modify: `README.md` ("Profiles and account config" section: one line saying `x-enum-descriptions` holds per-value help and the UI shows it)

**Interfaces:**
- Consumes: Task 1's keyword and test helper.

- [ ] **Step 1: Write the failing tests.** Add `"account"` to `it.each`, and add:
  ```ts
  it("a bad account_id error says the expected format", () => {
    const issues = validate("account", { ...validAccountFixture, cloudflare: { ...validAccountFixture.cloudflare, account_id: "nope" } });
    const msg = issues.find((i) => i.path === "cloudflare.account_id")?.message;
    expect(msg).toContain("Cloudflare account id");
    expect(msg).toContain("32 lowercase hex");
  });
  ```
  Build `validAccountFixture` by parsing `examples/infra/account.yaml` with `yaml`'s `parse`, the same way `test/core/schema.test.ts` reads the example files.

- [ ] **Step 2: Run and confirm both fail.**
  Run: `npx vitest run test/core/schema-help.test.ts`
  Expected: FAIL. The help test lists `cloudflare`, `cloudflare.account_id`, `cloudflare.guards.max_deletes`, `cloudflare.guards.max_delete_fraction`, `digitalocean`, `digitalocean.regions.{prod,staging,internal}`, `oneuptime.url`, `oneuptime.project_id`, `oneuptime.mode` (enum), `github`, `github.{infra_repo,ssh_config_branch,ssh_config_file}`, `telegram`, `telegram.chat_id`, `ssh_config`, `ssh_config.{title,user}`, as JSON paths. The message test fails because today's message is `"nope" is not valid (expected pattern ^[0-9a-f]{32}$)`.

- [ ] **Step 3: Add the help.**
  - **Pattern keys must say their format**, because their error message becomes the description: `account_id`, `oneuptime.url`, `github.infra_repo`, `github.ssh_config_branch`, `github.ssh_config_file`, `telegram.chat_id`, `ssh_config.user`. Keys with a `default` say it.

  | Path | Text |
  |---|---|
  | `cloudflare` | "The Cloudflare account: zones, tunnels, the staff policy, service tokens and delete guard rails." |
  | `cloudflare.account_id` | "Cloudflare account id: 32 lowercase hex characters (dashboard → account home → Account ID)." |
  | `cloudflare.guards.max_deletes` | "Most Cloudflare objects or OneUptime monitors one run may delete; more refuses all deletions that run. Default 20." |
  | `cloudflare.guards.max_delete_fraction` | "Largest share (0 to 1) of the tool's Cloudflare objects one run may delete when the deletions span several droplets and number more than 6. Default 0.3." |
  | `digitalocean` | "The DigitalOcean account: which region each environment's new droplets go to." |
  | `digitalocean.regions.prod` / `.staging` / `.internal` | "Region slug for new <env> droplets, e.g. nyc1." (one per env) |
  | `oneuptime.url` | "OneUptime base URL: https://, host and optional port, no path, e.g. https://status.example.com." |
  | `oneuptime.project_id` | "The OneUptime project the monitors live in (a lowercase UUID)." |
  | `oneuptime.mode` `x-enum-descriptions` | `observe`: "Read OneUptime and show the plan; write nothing, invite no one." · `apply`: "The apply writes monitors; a passing check invites missing owners." |
  | `github` | "Where the tool publishes the ssh config: the infra repo and its branch." |
  | `github.infra_repo` | "The infra data repo as owner/name, e.g. example-org/infra." |
  | `github.ssh_config_branch` | "Branch of infra_repo the apply writes the ssh config to: letters, digits, . _ / -. Default ssh-config." |
  | `github.ssh_config_file` | "File name of the ssh config on that branch: letters, digits, . _ -. Default ssh_config." |
  | `telegram` | "Where apply and drift summaries are sent." |
  | `telegram.chat_id` | "Telegram chat id: digits, negative for groups and channels, e.g. -1000000000000. Quote it in YAML." |
  | `ssh_config` | "How the generated ssh config looks." |
  | `ssh_config.title` | "First line of the ssh config's header comment." |
  | `ssh_config.user` | "Login user for every Host: a Linux user name (lowercase letters, digits, _ and -). Default ubuntu." |

  Keep `oneuptime.mode`'s existing `description`, and only add the map.

- [ ] **Step 4: Run the full suite and confirm it passes.**
  Run: `npm run typecheck && npx vitest run`
  Expected: PASS. If a test outside `schema-help.test.ts` fails on a changed message, update its expected string to the new `is not valid: <description>` form. `grep -rn "expected pattern" test` found none when this plan was written.

- [ ] **Step 5: Commit**
  ```bash
  git add schema/account.schema.json test/core/schema-help.test.ts README.md
  git commit -m "schema: help for every account key; document x-enum-descriptions"
  ```
