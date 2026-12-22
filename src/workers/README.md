# workers: Cloudflare Workers' hostnames and logins

Each `workers/<name>.yaml` decides one Worker's custom domains and the Access apps in front of them. The Worker is deployed by its own project: the tool never uploads code. What the file means to the people who write it is in the root [README](../../README.md#the-worker-file); this is how the module works. It runs after `cloudflare` and before `oneuptime`.

With no Worker file in the head or the base and `protect_worker_previews` off, it makes no request, plans nothing and reports nothing (`workersInUse`).

| File | Does |
|---|---|
| `desired.ts` | pure: what a file asks for (the matching of host patterns, who a rule lets in); the UI runs it too |
| `observe.ts`, `client.ts` | reads with `CF_API_TOKEN`; the domain writes |
| `plan.ts` | pure: hostnames, their problems, the delete guard, and joining them with the logins |
| `logins.ts`, `bodies.ts` | pure: the Access apps |
| `drift.ts` | pure: what only `drift` reports |
| `phase.ts`, `apply.ts` | the order of the writes, and performing them |
| `index.ts` | the provider |

## Reads

Zones, Workers, scripts (for routes), custom domains, Access apps, and the DNS records of each wanted hostname that has no custom domain; `drift` also lists the Pages projects. Every read is strict: hostnames are detached and logins deleted from what these lists say, so a failed, empty or cut-short answer fails the module rather than read as "none". Only a failed read of the Pages projects is kept, and reported.

## Ownership

An Access app is the tool's when its name starts with `infra-sync: worker `; the previews login is `infra-sync: worker previews`. The `cloudflare` module leaves these alone. A custom domain can't carry a marker, so nothing is guessed: a hostname is detached only when the base file (not frozen) listed it, no file lists it now and it is attached to that same Worker.

## Plan

- Every op has `provider: "cloudflare"`, `module: "workers"` and, except for the previews login, `worker`, which is what freezing goes by. `after` is the exact request body; apply builds nothing itself.
- A problem is an error on the pull request that introduces the Worker or hostname, and a warning after, since an error on `main` would block every other change. Either way the Worker is held: it gets no op this run, and neither does an op that waits for one of those.
- A hostname moved between two files is one `update`, never a detach and an attach, and only its body has `override_existing_origin`. A create never has it: Cloudflare's 409 is what stops the tool taking a name attached after the plan.
- A domain with preview URLs on is never touched.
- The delete guard counts detaches and login deletions that the pull request causes. Deletions left over from earlier that would go over `guards.max_worker_deletes` are reported, not performed (`worker-leftover-logins`), so they can't block later pull requests.

## Order

Logins go up before their hostname is attached, and a hostname is detached before its logins are deleted. Each op carries a phase (`phase.ts`) and the ops it waits for (`ids.deps`), all planned in the same run.

Access applies the most specific path, so on each hostname:

1. Logins are created and updated from the longest path to the shortest, the root last.
2. A login waits for every planned one under it that isn't open to everyone: nothing opens over a missing login. It doesn't wait for an open path, which must not stop a login from going up.
3. While a hostname is moving between Workers, logins open to everyone wait for the move and all others go before it.
4. Deletes wait for the hostname's creates and updates, and for its detach or move.

## Apply

In phase order. An op runs only when everything it waits for ran and succeeded in this apply. Domains are written with `CF_WORKERS_TOKEN`, Access apps with `CF_API_TOKEN`; each token the plan needs is asked for before the first write, so a missing one leaves nothing half done.

## Drift

Besides the plan (and `worker-hostname-unlisted`, which `plan.ts` reports), each as one warning:

- `worker-no-file`: live Workers with no file;
- `worker-dev-open`: those of them whose `workers.dev` name is on, with no Access app on it (one for the whole host, by name or wildcard, or for that Worker);
- `pages-project`: Pages projects, which the tool doesn't manage; `pages-unread` when they couldn't be listed.
