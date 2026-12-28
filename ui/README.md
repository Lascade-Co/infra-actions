# Infra UI

A staff site that shows how the servers and Workers are doing and edits the `infra` files.

- **Overview, droplet and Worker pages, and the map** show live traffic, errors, incidents, logs, traces and server load. They ask `/api/*`, this site's own backend, once a minute while the page is in view.
- **Plans** lists the open pull requests of the `infra` repo and shows what each would do: one card and one drawing per change, with the warnings and the exact changes folded. The plan is the tool's own, packed into the comment its check leaves on the pull request (`../src/output/README.md`), which links here. The backend reads only the comment the App itself wrote, with a token that can only read pull requests, and works nothing out again.
- **The editor** reads the `infra` files and the droplet snapshot as they were at build time and runs the tool's loader and checks in the browser. **Create pull request** sends one changed file to `/api/pull-request`, which opens the pull request in the `infra` repo. The site changes nothing else, and an admin still merges.

The page makes no third-party requests (system fonts only).

`src/` is the page, `worker/` the backend, and `src/live/types.ts` what they say to each other.

## Local dev

```sh
npm ci --prefix ..    # ui/ resolves ajv and yaml from the repo-root node_modules
npm ci
npm run dev           # http://localhost:5173
npm test
npm run typecheck
```

Locally there is no `WORKERS_CI_BRANCH`, so the page shows `examples/infra` and a visible "examples" badge. `npm run dev` runs no backend, so the live panels say that live data is not available.

Adding a dependency to `ui/` needs `npm install --before=2026-11-17`: npm 10.9.3 crashes on an unpublished vitest peer. `npm ci` is unaffected.

## How the data gets in

`scripts/fetch-data.ts` runs before `dev`, `build` and `typecheck` and writes `src/generated/data.json`. It uses real data only when all of these hold:

- `WORKERS_CI_BRANCH` is `main`
- `INFRA_APP_CLIENT_ID` and `INFRA_APP_PRIVATE_KEY` are set (the infra GitHub App)
- `INFRA_REPO` is set (`owner/infra`)

Otherwise it reads `examples/infra` and the page shows the "examples" badge. With real data it signs in as the App and mints a one-hour token that can only read the contents of `INFRA_REPO`. With that it fetches the head commit of `main` (sha and date), then the `infra` tarball at that commit, so the files and the commit always match, and `snapshot.json` from the branch named by `github.snapshot_branch` in `account.yaml` (default `snapshot`), through the GitHub contents API. Only a 404 on the snapshot is tolerated (the map then falls back to the files). As in the tool's loader, a link or a file over 256 KiB in `account.yaml`, `droplets/` or `profiles/` fails the build. Any other failure fails the build too, with a message naming the step. The build logs counts only.

## The Worker (owner's setup)

The page and its backend are one Cloudflare Worker named `infra-ui` (`wrangler.jsonc`): static assets, and `worker/index.ts` for `/api/*`. It is built by Workers Builds with `infra-actions` connected:

| Setting | Value |
|---|---|
| Production branch | `main` |
| Root directory | `ui` |
| Build command | `npm ci --ignore-scripts --prefix .. && npm ci --ignore-scripts && npm run build` |
| Deploy command | `npx wrangler@4 deploy` |
| Build variable `NODE_VERSION` | `22` |
| Build variable `SKIP_DEPENDENCY_INSTALL` | `1` |
| Build watch paths | `ui/*`, `src/*`, `schema/*`, `examples/*`, `package.json`, `package-lock.json` (one `*`: it covers subfolders too, and `**` started no build) |
| Preview (non-production branch) builds | off |

Non-production branch builds stay off. Before anyone turns them on, check that they cannot read `INFRA_APP_PRIVATE_KEY`.

The build command installs the root dependencies first because `ui/` resolves `ajv` and `yaml` from the repo-root `node_modules`. `--ignore-scripts`, and skipping Cloudflare's own install step, keep npm packages' install scripts from running where the App's key can be read.

### Build variables

Set `INFRA_REPO` (`owner/infra`), `INFRA_APP_CLIENT_ID` and `INFRA_APP_PRIVATE_KEY` in the production build settings only, and only at step 4 of the go-live gate. Store the private key as an encrypted secret, not a plain variable: it can mint tokens that write to the `infra` repo. It is the App `apply.yml` uses, so a new key must be put in both places. Workers Builds sets `WORKERS_CI_BRANCH` to the branch being built.

### Runtime secrets

The backend reads these from the Worker's own **Settings > Variables and Secrets**, not from the build settings. Don't add them there by hand: they live in the Infisical folder `/infra-ui` (Infra project, `prod`), and the secret sync `infra-ui-worker` copies that folder to the Worker with the type **Secret**. Each source works on its own; without its secret, its panels say that it is not connected yet.

- **Add or change one** in `/infra-ui`, under the name in the table. Everything in that folder goes to the Worker, so keep nothing else there.
- **Values that already exist** are references to the originals in `/actions`, such as `${prod.actions.MONITORING_PAGING_API_KEY}`. Rotate the original, then check in Infisical that the sync ran, and start it by hand if it didn't.
- **Remove one** in both places: the sync never deletes a secret from the Worker.
- **The sync signs in to Cloudflare** with the Infisical app connection `cloudflare-workers`, which holds its own copy of `CF_WORKERS_TOKEN`. When that token is rotated, update the connection too.

Only the DigitalOcean token is this site's own. The rest are values that already exist, sent here as well: a Worker can't read another Worker's secrets, or its own build settings, while it runs.

| Secret | Where the value comes from | What it needs |
|---|---|---|
| `ACCESS_AUD` | The Application Audience (AUD) tag of this site's Access application. Not a credential, but without it every `/api/*` request is refused | |
| `INFRA_APP_CLIENT_ID`, `INFRA_APP_PRIVATE_KEY` | The same infra GitHub App as in the build settings | Contents and Pull requests, read and write, which it has |
| `ONEUPTIME_API_KEY` | `MONITORING_PAGING_API_KEY`, the monitoring Worker's OneUptime key | Add read access to telemetry (metrics, logs, traces) and incidents. The value stays the same |
| `ONEUP_ACCESS_CLIENT_ID`, `ONEUP_ACCESS_CLIENT_SECRET` | `MONITORING_PAGING_ACCESS_ID` and `MONITORING_PAGING_ACCESS_SECRET` | |
| `DIGITALOCEAN_TOKEN` | Its own token, `infra-ui-readonly`, stored in `/infra-ui`: DigitalOcean can't add scopes to an existing one, and `DO_TOKEN` can create droplets, which this site never needs | `monitoring:read`, and the read scopes DigitalOcean adds with it |

What the Workers do comes from the monitoring Worker too, for each Worker whose file has `monitoring:`: requests and 5xx answers of its hostnames. To add CPU time, crashes and calls to other services, also add `ANALYTICS_TOKEN` to `/infra-ui`, a Cloudflare token with Account Analytics: Read. The site works without it. Its queries ask for Cloudflare's per-account budget, so the monitoring Worker's own token can serve here without losing any of its own.

To open a pull request, the backend asks GitHub for a token limited to the `infra` repo, contents and pull requests, and only ever creates `ui/...` branches. To show plans, it asks for one that can only read pull requests. The App's key itself can do more, so where the plan allows it, protect `main` of `infra`.

Every `/api/*` request has its Access login checked by the backend itself (signature, audience, expiry), and what it asks for has to be a droplet or Worker that this build knows, or a pull request by its number. Pull requests name the person who asked for them. Answers from the sources are kept for a short time, so many open pages cost no more than one.

### Hostname and login

`wrangler.jsonc` names no hostname, and turns off the `workers.dev` name and the version URLs: every production build holds real `infra` data. The hostname (`infra.<main zone>`) and the staff login are added by a Worker file in the `infra` repo (`workers/infra-ui.yaml`), not by hand and not in this repo.

### The deploy hook

In the Worker's Workers Builds settings, add a deploy hook for `main`. Store its URL in the `UI_DEPLOY_HOOK` secret of this repo. `apply.yml` and `drift.yml` call it in their "Refresh the Infra UI" step, so the page rebuilds with the fresh snapshot. An unset hook is a no-op.

## Go-live gate

Do these in order. Do not skip ahead.

1. Run the first deploy with no `INFRA_APP_PRIVATE_KEY`. The build log must say `data: examples`.
2. Check that neither the `workers.dev` name nor the version URL serves the page.
3. Add the hostname and staff login through `workers/infra-ui.yaml` in the `infra` repo. From a browser with no session, check that the page asks for a login.
4. Only then add `INFRA_REPO`, `INFRA_APP_CLIENT_ID` and `INFRA_APP_PRIVATE_KEY` to the production build settings.
5. Create a deploy hook for `main`, store its URL in the `UI_DEPLOY_HOOK` secret, trigger it, and check that the build log says `data: infra`.
6. Fill the Infisical folder `/infra-ui` and check that its sync succeeded (see Runtime secrets). Then open the Overview, a droplet and a Worker, and check that no panel says "not connected".

## Owner's steps

The go-live gate and the Cloudflare and GitHub setup (the token, the Worker and its Workers Builds connection, the `infra` Worker file, the deploy hook secret) are the owner's to do. The implementation does not create tokens, Workers or Access apps.
