# Infra UI

A staff web page that reads the `infra` files and the droplet snapshot, runs the tool's loader and checks in the browser, and shows the map, droplets, profiles and account. It edits nothing: changes go out as GitHub links, one file per pull request. The page makes no third-party requests (system fonts only).

## Local dev

```sh
npm ci --prefix ..    # ui/ resolves ajv and yaml from the repo-root node_modules
npm ci
npm run dev           # http://localhost:5173
npm test
npm run typecheck
```

Locally there is no `WORKERS_CI_BRANCH`, so the page shows `examples/infra` and a visible "examples" badge.

Adding a dependency to `ui/` needs `npm install --before=2026-11-17`: npm 10.9.3 crashes on an unpublished vitest peer. `npm ci` is unaffected.

## How the data gets in

`scripts/fetch-data.ts` runs before `dev`, `build` and `typecheck` and writes `src/generated/data.json`. It uses real data only when all of these hold:

- `WORKERS_CI_BRANCH` is `main`
- `INFRA_APP_CLIENT_ID` and `INFRA_APP_PRIVATE_KEY` are set (the infra GitHub App)
- `INFRA_REPO` is set (`owner/infra`)

Otherwise it reads `examples/infra` and the page shows the "examples" badge. With real data it signs in as the App and mints a one-hour token that can only read the contents of `INFRA_REPO`. With that it fetches the head commit of `main` (sha and date), then the `infra` tarball at that commit, so the files and the commit always match, and `snapshot.json` from the branch named by `github.snapshot_branch` in `account.yaml` (default `snapshot`), through the GitHub contents API. Only a 404 on the snapshot is tolerated (the map then falls back to the files). As in the tool's loader, a link or a file over 256 KiB in `account.yaml`, `droplets/` or `profiles/` fails the build. Any other failure fails the build too, with a message naming the step. The build logs counts only.

## The Worker (owner's setup)

The page is served by a Cloudflare Worker named `infra-ui` that has static assets only (`wrangler.jsonc`), built by Workers Builds with `infra-actions` connected:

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

## Owner's steps

The go-live gate and the Cloudflare and GitHub setup (the token, the Worker and its Workers Builds connection, the `infra` Worker file, the deploy hook secret) are the owner's to do. The implementation does not create tokens, Workers or Access apps.
