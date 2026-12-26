# Infra UI: design

Date: 2026-12-01. Status: draft for review.

## Intent

The `infra` repo's YAML files (droplets, profiles, `account.yaml`) are the source of truth for our
droplets. Writing them by hand means knowing the schema: who-lists, web access paths, ports with
protocols, swarm, monitors and owners. The Infra UI is a staff-only web page that does two things:

1. **Editor.** Builds or changes one infra file through a structured form, then gives the person the
   YAML and a GitHub link to the right file, where they paste it and open the pull request. The page
   never writes to GitHub itself.
2. **Map.** An interactive picture of the current setup, so people can answer questions like "is it
   safe to close this port on this droplet?" and "is any droplet unused?" before they edit.

A clickable prototype of the map, with real data, was reviewed and the Zones layout chosen
(artifact "Lascade Infra Map", private).

## Goals

- **Editor**
  - A form for every kind of infra file: droplets, profiles, `account.yaml`.
  - Each key is a row. Optional keys, list entries and map entries are added with **+** buttons.
  - Each input fits its value: dropdowns for enums and known names, chips for who-lists, checked text for ports, CIDRs and paths.
  - An **ⓘ** on every key and value shows its description from the schema.
  - Errors show inline, as you type, using the same loader and checks the PR check runs.
  - The output is the YAML (keeping the original file's comments), a diff against the current file, a Copy button and a GitHub link.
- **Map** (Zones layout)
  - A pan / zoom / drag canvas.
  - Region zones come from `env`, swarm clusters are drawn as groups, and droplets as cards. Edges are `allow.droplet` rules, with port labels.
  - Search zooms to a droplet. Selecting one shows the inspector: inbound by port, outbound, site, SSH, health and alerts.
  - Tapping a port isolates its callers and gives a keep-open / can-close verdict.
  - A "Nothing reaches it" filter.
  - An "Edit in form" button opens that droplet in the editor.
- **Freshness**: the page shows the files on `main` as of the last apply run, whether that apply
  succeeded or not. It is rebuilt automatically, and it shows which commit it was built from.
- **Usable on a phone** as well as a desktop.

## Non-goals

> Two of these were dropped on 2026-12-25: the site now creates pull requests itself and shows live traffic,
> through a backend in the same Worker. The Zones map gave way to one that follows requests from the
> internet to each service. `ui/README.md` says how it works now.

- Writing to GitHub: no OAuth, no API calls, no branch creation. The person pastes and opens the PR.
- Several files in one change. **One file per PR.** When an edit implies a change in another file (a new
  group, or an `allow.droplet` entry that belongs on the callee), the editor says so and links to
  that file's editor; it doesn't batch them.
- Live traffic. Live account state comes only from the **droplet snapshot** (below), never from API calls
  at build or view time. The editor runs file checks only.
- The graph (force) layout. It was prototyped and dropped in favour of Zones.
- Deleting or resizing droplets themselves. The tool never does that, so the UI doesn't either. Removing a
  droplet's *file* (retiring) is in scope; see **Retire** below.

## Anti-goals (would make it a failure even if it works)

- **Private data reaching anyone outside staff.** The page bundles real hostnames, IPs, account ids
  and emails. Any URL that serves it without the staff Access policy is a leak. This includes the
  `*.pages.dev` production and preview hostnames.
- **Private data in `infra-actions`.** The repo is public (see its CLAUDE.md, decision 7). UI code,
  fixtures, tests, screenshots and CI logs must hold no real names. Real data enters only during
  the Cloudflare Pages build.
- **The editor disagreeing with the PR check.** If the form says "valid" and the plan comment shows
  errors, people stop trusting the form. The editor must run the tool's own code, not a copy of its
  rules.
- **Unreadable output.** Generated YAML that reorders keys, drops comments or reformats untouched
  parts of an existing file makes the PR diff noisy.
- **A cluttered UI.** The user asked for it to be clean: generic auto-generated form looks
  (react-jsonschema-form style) are out.

## Constraints

- Code lives in `Lascade-Co/infra-actions` (public) under `ui/`, beside the schemas and the loader it
  reuses.
- The data comes from `Lascade-Co/infra` (private) at build time. Staff have read access there and change it
  through PRs from forks.
- **No GitHub Actions minutes in private repos.** Nothing new may run in `infra`. Work in
  `infra-actions` is free (public repo). `infra-actions` workflows must follow the sealed-output rules
  in its CLAUDE.md.
- Hosting: Cloudflare Pages, behind the existing Access policy named **staff** (`staff_policy_id` in
  `account.yaml`).
- GitHub link behaviour:
  - **New file**: `https://github.com/<infra repo>/new/main?filename=<path>&value=<url-encoded YAML>`
    opens the editor pre-filled. For read-only users GitHub offers to fork and propose the change.
  - **Existing file**: `https://github.com/<infra repo>/edit/main/<path>` can't be pre-filled. The person
    selects all and pastes.
  - Very long `value` URLs can fail. The fallback is the Copy button plus the plain `/new/main` link.

## Approaches considered

| | Where the UI lives | How data gets in | Trade-off |
|---|---|---|---|
| A | `infra/ui/` | Pages builds straight from the `infra` checkout | No token, but `infra` stops being data-only, and every UI PR and merge fires `dispatch-check` / `dispatch-apply` (paid minutes, a pointless infra check) |
| **B (chosen)** | `infra-actions/ui/` | The Pages build fetches `infra` with a read-only token; `apply.yml` calls the Pages deploy hook after each apply | `infra` stays data-only; schema, loader and UI change together; one token to manage |
| C | A new `infra-ui` repo | Same as B | Same token setup as B, plus a third repo to keep in step with the schema |

The form engine was a separate choice:

- **Generic JSON Schema form library** (react-jsonschema-form or similar). Rejected: it looks
  cluttered, and it handles who-lists, the path → who map and `port/proto` values badly.
- **Chosen: a schema-aware renderer plus a few custom controls.** The schema drives types, enums,
  required and optional keys, descriptions and the first round of validation. Custom controls cover
  the parts with meaning. See below.

## Decided design

### Build and hosting

- **Cloudflare Pages project**, connected to `infra-actions` through Git integration.
  - Production branch: `main`. Root directory: `ui/`.
  - Pushes to `infra-actions` `main` redeploy the UI code.
- **Build step** (runs on Cloudflare, not GitHub):
  - Downloads the `infra` tarball at `main` using a fine-grained GitHub token. The token is read-only on `contents` of `infra` only, and is stored as a Pages environment variable (secret).
  - Writes a data bundle (every file's raw text, keyed by path) into the build.
  - The build log prints counts only, never names.
- **Data refresh** (builder's call, after review): `apply.yml` calls the Pages deploy hook once it has
  fetched the `infra` commit, **whatever the apply's outcome** (`if: always()` after the fetch step).
  The page shows the files on `main`, not the applied state, so a failed or refused apply still
  refreshes it. The hook URL is a repo secret, used in a sealed step. A failed hook call must not
  fail the apply.
- **Previews** (builder's call): preview deployments build with `examples/infra` data, never the
  real-data token. Only the production branch build gets the token.
- **Hostname**: the UI hostname (`infra.<main zone>`, chosen; the real name stays out of this public repo and lives only in the Pages and Access settings), a Pages custom domain.
  - Nothing in the tool reserves it. `ui/README.md` and the README's droplet-file section note that
    no droplet file may use it. The **taken hostname** check below enforces that automatically.
- **Drift refresh**: `drift.yml` (daily) calls the same deploy hook, as a safety net when no apply
  ran.
- **Access**:
  - The custom hostname gets a Cloudflare Access app with the **staff** policy, created by hand and
    documented in `ui/README.md`. The tool manages only droplet apps and never touches apps it didn't
    create.
  - The project's `*.pages.dev` hostnames (production and previews) are also covered by Access, or disabled.
  - Must be verified by opening each URL from a browser with no Access session before the data goes live.

### Tool change: taken hostname check (decided during grilling)

A separate change to the tool's PR check (and therefore apply), not to the UI. It ships in its own
PR, ahead of the UI.

- A **taken hostname** is a droplet's name, or a name in its `web.hostnames`, that is:
  1. covered by a Cloudflare Access app or tunnel ingress rule the tool didn't create; or
  2. held by a DNS record the tool didn't create, **unless** that record points at the droplet itself
     (an A record to its own public IP, or a CNAME to one of its own hostnames: an existing site
     waiting for cutover, in the record shapes `src/cloudflare/plan.ts` already treats as cutover). A new droplet (one with a `profile`, or not found in
     DigitalOcean) has no IP yet, so any such record counts.
- **Scope (decided)**: a taken hostname is an **error** only when the PR **introduces** that name: a new
  droplet file, or a name added to `web.hostnames`. `checkChange` already has the base and the head.
  Names already on `main` keep today's warning-and-skip, so a hand-made change in the Cloudflare
  dashboard can't block every later apply.
- An introduced taken hostname is an **error**: the check fails and apply refuses. Today these cases are the
  `cloudflare-conflict` warning (foreign app or route) and the `cloudflare-awaiting-cutover` warning
  (foreign DNS). Only the "points at its own IP" DNS case stays an `awaiting-cutover` warning.
- The latest plan on `infra` (PR #4) has none of these warnings, so nothing on `main` starts failing.
- Example: a droplet file named after the UI hostname (for example `infra.example.com`) fails, because the Infra UI's Access app and Pages
  CNAME hold that name.
- The `ssh-`/`vpc-` hostname conflicts in `src/cloudflare/plan.ts` stay as they are. This rule is
  about names people choose.
- Tests use fake names only, in the existing `test/cloudflare` style.

### Tool change: droplet snapshot (decided during grilling)

The map must show the whole current setup, including droplets with no file (35 on the latest plan).

- **Writer**: the tool writes `snapshot.json` to a dedicated branch of `infra` (name in `account.yaml`
  `github.snapshot_branch`, optional, default `snapshot`). It uses `INFRA_GH_TOKEN` and the same
  contents-API pattern as `src/sshconfig`. It commits only when the content changed.
  - A push to that branch fires no `infra` workflow: `dispatch-check` and `dispatch-apply` trigger only on
    PRs and on `main`.
- **Content**: every droplet in the DigitalOcean account:
  - name, real region, private and public IPv4, size, tags;
  - `managed` (has a file) or not;
  - the time and `infra` commit it was taken at.

  No secrets. Logs print counts only.
- **Reader**: the Pages build fetches the snapshot branch with the same read-only token as `main`. If
  it's missing (first deploy), the map falls back to files only and says so.
- **Map use**:
  - a **No file** zone for unmanaged droplets, each with **Adopt**: a new droplet file pre-filled with
    `name`, without `profile`;
  - droplets without `env` are placed in their real region, still marked "env not set";
  - public IPs appear in the inspector;
  - the overview shows the snapshot's age.
- **Who writes it, and when** (decided): `apply` (after a successful apply, then the deploy hook) and
  `drift` (daily, then the deploy hook). `check` never writes it.
  - This is a **second narrow exception** to the safety rule "`check` and `drift` can't write". Drift
    gets a client that permits exactly the contents-API read and write of `snapshot.json` on the
    snapshot branch, and refuses everything else before it is sent, like `InviteOnlyClient`.
  - The README's Safety rules section documents the exception, and a test proves that drift's client
    refuses any other write.

### Shared code with the tool

- The UI imports `src/core/loader.ts` (`loadInfraFiles`), `src/core/schema.ts`,
  `src/checks/index.ts` (`checkConfig`) and `src/core/desired.ts` (monitors, health paths).
- Node-only bits get browser stand-ins, so the CLI keeps working unchanged:
  - `schema.ts` reads schema files with `fs`. The UI injects the schema JSON instead, for example through a small seam that takes the schemas as an argument.
  - `naming.ts` uses `node:crypto` `createHash("sha256")` synchronously. The UI needs a synchronous SHA-256 that gives the same output, and a test pins the two to the same results.
- `loader.ts` also imports `node:fs/promises` and `node:path`, for `readInfraDir` / `loadInfraDir`. The UI
  bundle stubs them, and never calls those two functions.
- **Validation in the editor (decided: file checks only)**:
  - Swap the edited file's text into the full file set, run `loadInfraFiles` + `checkConfig`, and
    show that file's diagnostics at their dotted `path`. Errors elsewhere caused by this edit are
    listed under the form.
  - The PR check also runs `checkDesired` / `checkChange` against the live DigitalOcean and
    Cloudflare state (`droplet-not-found`, `duplicate-droplet`, `health-no-probe`, `swarm-region`,
    `cross-region-caller`…). The page has no live state, so it doesn't run them. The status line says
    **"File checks pass. The PR plan adds live checks."**, never just "valid".
  - Local hint for the common case: a new droplet file with no `profile` shows "Without a profile,
    this droplet must already exist in DigitalOcean."
- **Schema descriptions (decided: add them to the schemas)**:
  - Fill in the missing `description`s in `schema/*.json`: about 15 keys in `account`; `monitor.type`,
    `allow.tunnel.who` and `swarm.role` in `droplet`; one key in `profile`.
  - Add enum value meanings where useful, for example in the description text or an `x-enum-descriptions`
    annotation registered with ajv like `x-error`.
  - The CLI quotes descriptions in some error messages, so those messages get longer. Update the tests
    that pin them; that change is accepted.
  - The UI keeps no help text of its own.

### Editor

- **Sections**: Droplets, Profiles, Account. Each has a searchable list of existing files plus **New**.
  Account is a single file.
- **Form model**: the parsed YAML document (`yaml` library `Document`, not a plain object). The form
  edits nodes in place, so comments, key order and untouched formatting survive. New keys are
  added in schema order. A new droplet file starts with the `yaml-language-server` schema line.
- **Rows**: every present key is a row with its label, an ⓘ (schema `description`; for an enum value,
  that value's meaning where the schema gives it) and a remove control. Optional keys that aren't present
  sit under **+ Add field**, which shows their names and one-line descriptions.
- **Custom controls**:
  - **Who-list chips** (`ssh`, `owners`, `web.access` values, `allow.tunnel.who`). Suggestions: `staff`,
    `everyone`, groups from `account.yaml` (with member count), `token:<name>` from
    `cloudflare.service_tokens`, `ip:`, and emails in `email_domain`. Entries the context forbids,
    like `everyone` in `ssh`, are left out of suggestions; the checks still catch them if typed.
  - **Access table** for `web.access`: path → who chips, with `/` always present. A path cell
    checks the path rules.
  - **Port input**: `443/tcp` format, with a protocol toggle.
  - **Droplet picker** for `allow.droplet.from`: droplet names, searchable.
  - **Dropdowns** for `env`, `swarm.role`, `profile` (from `profiles/`), and swarm cluster names (existing
    clusters plus free text).
- **Output panel** (side by side on desktop, a tab on phones):
  - the YAML;
  - a diff against `main`;
  - **Copy**;
  - **Open on GitHub** (pre-filled `/new` link for new files; `/edit` link plus "select all and paste" for existing ones);
  - a short "what happens next" (plan comment, admin merge).
- **Cross-file hints**: when the edit implies another file (a group not in `account.yaml`; a caller
  that should be listed on the callee), show a hint with a link to edit that file next, as a separate PR.
- **Stale-base guard** (builder's call): `/edit` output is a whole-file replacement, so output built
  from an old snapshot would quietly undo a later merge.
  - The page shows the data's `infra` commit and date in the header.
  - The output panel for an existing file says "Built from `main` at <short sha>, <date>". It links
    to that file's GitHub history (`/commits/main/<path>`) with "If it changed since, reload this
    page first."
- **Drafts**: the current unsent edit is kept in `localStorage` per file, with the data commit it was
  based on, so a phone tab reload doesn't lose it.
  - A draft whose base commit differs from the page's data is offered as "Draft from an older version:
    discard, or review it against the current file". It is never applied silently.
  - Wrap every read and write in try/catch.
- **`name` is read-only on existing files** (builder's call). A rename is a delete plus a new file
  and is out of scope.
- **Retire** (decided during grilling): an action on an existing droplet file.
  - It shows the README's two steps. An admin must delete the droplet in DigitalOcean first: the
    check fails while the droplet still exists.
  - It lists the other droplet files that still name it in `allow.droplet` (they fail `unknown-droplet`),
    each linking to its editor, to be merged first, one PR each.
  - Last, it gives GitHub's delete link, `https://github.com/<infra repo>/delete/main/droplets/<name>.yaml`.
  - It also notes that monitors are listed for manual removal after the merge (README).
- **Calls from other droplets** (builder's call): a droplet's form shows a read-only "Called by" list
  from the `allow.droplet` rules in its own file. Adding "this droplet calls X" links to X's editor,
  since the rule belongs in the callee's file.

### Map (Zones)

The behaviour follows the approved prototype:

- **Zones**: one per **real region** in the snapshot. `account.yaml` has tunnels in more regions than
  `digitalocean.regions` maps envs to. Each zone's subtitle names the envs that map to it.
  - Droplets go by their real region. `env` is shown on the card, with "env not set" marked.
  - A **No file** zone holds unmanaged droplets.
  - With no snapshot, fall back to region-from-`env` (a swarm member without `env` goes to its
    manager's zone) plus an "env not set" zone, as in the prototype.
- **Cards**: show the short name (the `email_domain` / main zone suffix stripped; never hard-coded), a
  site marker (public / staff-only / none), an outside-IP count, and an "env not set" dot.
- **Edges**: `allow.droplet` rules, drawn from caller to callee with port labels shown on focus. A
  rule naming a droplet with no file is listed in the inspector as "no file".
- **Inspector**: inbound by port, merging:
  - `allow.droplet`, `allow.ip` and `allow.tunnel`;
  - the site's origin port (from `web.origin`, default 443) via the tunnel;
  - 22/tcp via Cloudflare SSH (the `ssh` list);
  - Docker Swarm ports between cluster members (2377/tcp to managers; 7946/tcp+udp and 4789/udp).

  Below that: outbound callers, the site (hosts, origin, access table), SSH, health and alerts.
  Monitors and health paths come from `desired.ts`, not re-derived. Owners are expanded to people.
- **Port verdict**:
  - a port used by the site, SSH or swarm reads "keep open";
  - otherwise it lists the declared callers to remove first;
  - always with "check live traffic before closing".
- **Nothing reaches it** (decided; earlier called "possibly unused"): no `web`, no `swarm`, no inbound
  `allow` of any kind, and no other droplet lists it as a caller. It's computed only, with no
  "in use" marker field. A droplet that is really in use should declare its traffic (for example
  `allow.ip` `0.0.0.0/0` on `51820/udp` for a VPN). That rule will be needed anyway once firewall rules
  are enforced, so the list doubles as a to-do list for that day. Outbound-only hosts stay listed.
  Labelled "from the files, not live traffic".
- **Overview** (nothing selected): counts, the "Nothing reaches it" list, droplets that are monitored but have no
  owners, droplets without `env`, and the data's commit and date.
- **Interaction**:
  - pan by dragging, zoom with the wheel or a pinch, drag cards to move them (not saved);
  - `/` focuses search, Esc clears the selection;
  - **Edit in form** opens the editor on that droplet.

### Look

- Clean and quiet: one accent colour, semantic colours only for warnings and swarm, a mono face for
  hostnames, ports and YAML.
- Light and dark themes.
- Phone layout: toolbar wraps, the inspector becomes a bottom sheet, and the editor's output becomes a tab.
- The prototype's look is the starting point.

### Routing

Hash routes so links can be shared: `#map`, `#map/<droplet>`, `#droplets/<name>`, `#droplets/new`,
`#profiles/<name>`, `#account`.

## Left to the builder

- **Framework**: Vite + TypeScript is assumed (the repo is TS, and the build has to bundle `src/`). React,
  Preact or Svelte, and whether `ui/` has its own `package.json` or shares the root one: your call.
  Keep the bundle small.
- **The browser seam for `schema.ts` and `naming.ts`**: the exact shape is up to you, as long as the CLI and its
  tests are unchanged in behaviour.
- **Map rendering**: SVG, as in the prototype, is fine for about 100 droplets.
- **Tests**:
  - unit tests for the form model round-trip (comments and key order kept);
  - the who-list and port controls;
  - link building;
  - the hash parity test.

  All fixtures use `examples/infra` style fake names.
- **Repo docs**: the README section and a `ui/README.md` (setup of the Pages project, token, Access app,
  deploy hook).
