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

Locally there is no `CF_PAGES_BRANCH`, so the page shows `examples/infra` and a visible "examples" badge.

Adding a dependency to `ui/` needs `npm install --before=2026-11-17`: npm 10.9.3 crashes on an unpublished vitest peer. `npm ci` is unaffected.

## How the data gets in

`scripts/fetch-data.ts` runs before `dev`, `build` and `typecheck` and writes `src/generated/data.json`. It uses real data only when all of these hold:

- `CF_PAGES_BRANCH` is `main`
- `INFRA_DATA_TOKEN` is set
- `INFRA_REPO` is set (`owner/infra`)

Otherwise it reads `examples/infra` and the page shows the "examples" badge. With real data it fetches the head commit of `main` (sha and date), then the `infra` tarball at that commit, so the files and the commit always match, and `snapshot.json` from the branch named by `github.snapshot_branch` in `account.yaml` (default `snapshot`), through the GitHub contents API. Only a 404 on the snapshot is tolerated (the map then falls back to the files). As in the tool's loader, a link or a file over 256 KiB in `account.yaml`, `droplets/` or `profiles/` fails the build. Any other failure fails the build too, with a message naming the step. The build logs counts only.

## The Pages project (owner's setup)

Cloudflare Pages, Git integration on `infra-actions`:

| Setting | Value |
|---|---|
| Production branch | `main` |
| Root directory | `ui` |
| Build command | `npm ci --prefix .. && npm ci && npm run build` |
| Build output directory | `dist` |
| Build watch paths | `ui/**`, `src/**`, `schema/**`, `examples/**`, `package.json`, `package-lock.json` |
| `NODE_VERSION` | `22` |

The build command installs the root dependencies first because `ui/` resolves `ajv` and `yaml` from the repo-root `node_modules`.

### Environment variables

- Production only: `INFRA_REPO` (`owner/infra`) and `INFRA_DATA_TOKEN`, a fine-grained token with read-only `contents` on the `infra` repo only.
- Previews: none. A preview build always shows examples.

### Access apps

Put the custom hostname (`infra.<main zone>`) and the `*.pages.dev` hostnames (production and previews) under the staff Access policy. Pages previews are public by default, so each of these needs its own app.

### The deploy hook

In the Pages project, Settings, Builds, add a deploy hook for the production branch. Store its URL in the `UI_DEPLOY_HOOK` secret of this repo. `apply.yml` and `drift.yml` call it in their "Refresh the Infra UI" step, so the page rebuilds with the fresh snapshot. An unset hook is a no-op.

## Go-live gate

Do these in order. Do not skip ahead.

1. Deploy with no `INFRA_DATA_TOKEN`, so the page shows examples.
2. From a browser with no Access session, open the custom domain, the production `*.pages.dev` URL and one preview URL. Each must demand a login.
3. Only then add `INFRA_DATA_TOKEN` to Production and redeploy.

## Owner's steps

Steps 1 to 3 above and the Cloudflare and GitHub setup (the token, the Pages project, the Access apps, the deploy hook secret) are the owner's to do. The implementation does not create tokens, Pages projects or Access apps.
