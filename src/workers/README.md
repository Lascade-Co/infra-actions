# workers: Cloudflare Workers' hostnames, logins and staging

Each `workers/<name>.yaml` decides one Worker's custom domains, the Access apps in front of them and, with `hostname`, its staging. The Worker is deployed by its own project: this module uploads no code but the placeholder of a new staging Worker. What the file means to the people who write it is in the root [README](../../README.md#the-worker-file); this is how the module works. It runs last, so a Worker change that fails stops no other module.

With no Worker file in the head or the base and `protect_worker_previews` off, it makes no request, plans nothing and reports nothing (`workersInUse`).

| File | Does |
|---|---|
| `desired.ts` | pure: what a file asks for (the matching of host patterns, who a rule lets in); the UI runs it too |
| `names.ts` | pure: the names a file stands for, from either form of the file. Everything reads them here, for the head and the base; the UI too |
| `staging.ts` | pure: a site's staging: its Worker, lock, WARP entries and address |
| `settle.ts` | pure: which implied names monitoring counts |
| `waiting-logins.ts` | pure: the logins that take a new key's token, announced in the plan |
| `keys.ts`, `key-store.ts` | the keys of staging Workers: what to do (pure), and the reads and writes |
| `second-names.ts` | pure: the second names a site gave up, which get a placeholder record or a warning |
| `siblings.ts` | pure: leaves out the implied names something else has |
| `observe.ts`, `client.ts` | reads with `CF_API_TOKEN`; the domain and staging Worker writes |
| `../cloudflare/devices.ts` | the posture checks, and the one careful write of the WARP include list |
| `plan.ts` | pure: hostnames, their problems, the delete guard, and joining them with the logins |
| `logins.ts`, `bodies.ts` | pure: the Access apps |
| `shared-logins.ts` | pure: which paths share a login, which app becomes it, and a safe order of the writes |
| `take-over.ts`, `app-settings.ts`, `login-words.ts` | pure: when a login made by hand becomes the tool's, the settings that are kept, and who gets in, in words |
| `claude-connector.ts` | pure: the settings of a sign-in for Claude |
| `previews.ts` | pure: the Access apps that go before the previews login on a hostname's previews |
| `drift.ts` | pure: what only `drift` reports |
| `hosts.ts` | pure: whether a wildcard host, an Access destination or a route covers a name |
| `deps.ts` | pure: how an op names the ones it waits for |
| `phase.ts`, `apply.ts` | the order of the writes, and performing them |
| `index.ts` | the provider |

## Reads

Zones, Workers, scripts (for routes), custom domains, Access apps, and the DNS records of each hostname with no custom domain that a file wants. Those of a hostname no file lists are read too when it has one of the tool's logins and no custom domain, or one this run may detach, and so are the wildcards over it, up to the first that exists (names in no zone of the account aside); `drift` also lists the Pages projects. Every read is strict: hostnames are detached and logins deleted from what these lists say, so a failed read, an answer with no list in it, one with fewer items than its total, or zero zones fails the module. A complete but empty list of Workers, scripts, domains or apps does mean "none". Only a failed read of the Pages projects is kept, and reported. A Worker without a `subdomain.url` is no failure: with a file it is held (`worker-no-dev-name`), without one it is skipped, and a login on a `workers.dev` name that starts with its name is never deleted.

The device posture checks, and the records under each staging address, are read only when a file in the head or the base (not frozen) has `hostname`, or a staging app of the tool's is left. The WARP include list is read in every run, since entries of the tool's may be left in it. These two device reads are the only ones that may fail: the error is kept, holds only staging (`staging-unread`), and is not mentioned in a repo without staging.

## Ownership

A self-hosted Access app is the tool's when its name starts with `infra-sync: worker `; the previews login is `infra-sync: worker previews`. The `cloudflare` module leaves these alone. One edited by hand to cover something else is never changed or deleted unless a file wants a login at the one place it now covers: it is reported (`worker-login-kept`). When it covers more than one place, a wanted hostname among them, it also counts as someone else's app there (`hostname-taken`). A staging app's name starts with `infra-sync: staging ` and says its place; one edited in any other way is put back, and one renamed to something else is a hand-made app. A WARP entry is the tool's by its description, `infra-sync: staging`. A staging Worker carries no marker: it is never changed or deleted. A custom domain can't carry a marker, so nothing is guessed: a hostname is detached only when the base file (not frozen) listed it, no file lists it now and it is attached to that same Worker.

## Plan

- Every op has `provider: "cloudflare"`, `module: "workers"` and `worker`, which is what freezing goes by. Two have none, so freezing never applies to them: the previews login, and the delete of a login whose Worker isn't known. `after` is the exact request body; apply builds nothing itself.
- A problem with a hostname or a Worker is an error on the pull request that introduces it (unless the Worker is frozen), and a warning after, since an error on `main` would block every other change. A who-list that can't be resolved is always a warning. Either way the Worker is held: it gets no op this run, and neither does an op that waits for one of those.
- A login of a hostname no file lists goes only when nothing it protects answers there after this plan: no Worker (custom domain, route or `workers.dev` name) and no proxied A, AAAA or CNAME record of anything else. The name's own records decide (the Worker's own aside, since they go with the detach) or, when it has none, the closest wildcard's. A DNS-only record never counts, because its traffic doesn't pass Access, but it hides a wildcard like any other. When the hostname is in no zone of the account that can't be checked, so the login is kept.
- An attach, move or detach that a pull request asks for, dropped because its Worker is held by a warning, is the error `worker-change-held`. Without it the pull request would pass and the change not happen; a lost detach or move isn't planned again either. Not when the Worker already has an error, or is frozen.
- `worker-previews-taken` is an error only when the base checkout has `protect_worker_previews` off, that is, on the pull request that turns it on.
- A name that `hostname` only implies (the other of www and bare) is attached when it is free, and moves and goes with its site. It isn't free when anything else has it: an A, AAAA or CNAME record (the closest wildcard's too; a [placeholder](#placeholder-records) of its own doesn't count), another Worker's custom domain, a route, an Access app that isn't a login of the tool's, or a custom domain someone switched off. It is then left out before anything is planned, so it gets no login, no op, no hold and no error, only the note `worker-sibling-elsewhere` in `drift`. The WAF rule goes by the files alone and still counts it; monitoring doesn't (see [Monitoring](#monitoring)).
- A hostname moved between two files is one `update`, never a detach and an attach, and only its body has `override_existing_origin`. A create never has it: Cloudflare's 409 is what stops the tool taking a name attached after the plan.
- `previews_enabled` is only ever written as `false`, on a domain that has it off already or is being attached. A domain with preview URLs on is never touched: it is accepted when it serves production too, belongs to the Worker and is in its file's `previews`, and refused otherwise.
- A hand-made app on an address is taken over (one update, `ids.takeOver` with a hash of what people can edit of the app, as planned) only when `asksForLogins` proves from the base that this change asks for a login there. Apply reads the apps again first. Every update of a login sends back the settings in `app-settings.ts` that someone set, because Cloudflare replaces the whole app; one without any is written as before.
- The delete guard counts detaches and login deletions that the pull request causes; what comes with a site's `hostname` without being listed (the implied name and the staging, with their logins and WARP entries) counts once per site. Deletions left over from earlier that would go over `guards.max_worker_deletes` are reported, not performed (`worker-leftover-logins`), so they can't block later pull requests.

### Placeholder records

A zone's rules, such as a redirect, need a proxied record on their name, often to an address that never answers (`192.0.2.0/24` or `100::`). The tool reads none of these rules, so the plan says to check them for this name. When such a record is the only A, AAAA or CNAME record of a name that `hostname` implies, the name counts as free, and the attach takes the record's place. Any other record, two placeholders, or one that isn't proxied, leaves the name alone.

Apply reads the record again and sends the attach once with `override_existing_dns_record: true`, never with `override_existing_origin`. Wrangler replaces a record that way, on another endpoint; for `PUT /workers/domains` the field isn't in Cloudflare's published schema. If it works, the name is never without a record. If Cloudflare answers with code 100117, that the record is in the way, apply reads the record once more, deletes it, attaches, and puts the record back as it was if that fails; for that moment the name has none. Any other error, another 409 too, changes nothing further. Putting a record back is tried again only after a 5xx, three times at most, and never after any 4xx, nor when the name has another record by then or can't be read. Afterwards apply reads back that the name is attached to this Worker (an error if not) and that the old record is gone (warning `worker-placeholder-left`; `worker-placeholder-unchecked` when it can't be read). No other name is ever sent with the field. If the record can't be put back, the error says which record to add by hand; the next run attaches the name anyway, since nothing has it then. No rule of the zone is ever read or written. Nothing can prove beforehand that the site itself redirects the name, so the plan says to make sure.

**Giving a second name up.** When a file goes back to the old `hostnames`, or its main address changes, the implied name is detached while its site stays. Cloudflare's record goes with the domain, and the zone's rules with it. So a proxied placeholder (`AAAA 100::`) follows the detach. There is none when the whole site is retired, when another file takes the name, or when a record or wildcard answers there. The old main address of a changed file gets none, which the plan says. If writing it fails, the error names the record to add by hand, and the same commits run again repair it. No later run writes it, since only the base proves that the site gave the name up. While a file without `hostname` has a Worker named `<name>-staging` and its second name answers nowhere, every run warns instead (`worker-second-name-lost`): add the record, or delete that Worker.

### Staging

- A conflict on a staging address is always a warning, also on the pull request that brings it, and drops only the staging ops of that site: the live site must not wait for it. Everything is planned again in the next run, so nothing is lost by that. The errors are `staging-no-posture` and `staging-unread`, and only in the check of the pull request that brings a new staging address. An apply only warns, so that a merge, or its revert, still applies everything else.
- The lock closes every name under the address, so a custom domain of any Worker, a route or an address record there is a conflict too, and a reason to keep the lock when staging is taken down. Cloudflare's own records for the staging domain (the name and its wildcard) don't count.
- The address waits for every other app that could decide who reaches it: a public path that left the file closes first, a second lock goes first, and another site's edited lock is repaired first. One of the tool's apps that can't be fixed in this run holds the address (`hostname-taken`). Right before the attach, apply reads the apps once more and compares them with the plan.
- A wrong or missing lock on an address that is up, which can't be repaired because the live Worker or the staging is held, is `staging-lock-wrong`.
- A held or missing live Worker holds its staging too, and a frozen one's ops are only shown.
- The lock has Service Auth policies only, each with a precedence of its own (Cloudflare refuses two alike): the devices, then the tokens. Any other policy on it is a difference, an Allow policy above all, which would bring the login page back.
- The placeholder has no bindings, no version message and no schedule. The deploy runner takes over only a Worker that looks like that.
- A staging Worker that was made but whose upload failed (`deployed_on` is null) gets the placeholder in the next run. Apply asks Cloudflare again before it uploads.
- Detaching a staging address needs the base, as for any hostname. What is left after a failure goes in later runs, once nothing answers on the address: the WARP entries by their description, the lock by its name.

### Monitoring

Traffic on a name that something else serves must never raise or hold an alert here. The files can't tell whether a site serves the name its hostname only implies, so `resolveMonitoring` keeps it apart (`impliedHost`) and counts only what the file lists. Before any module observes, the engine asks this module to `settle` the desired state: it reads the account and plans once, and adds the name for every module when it is attached to this Worker, or when this very plan attaches it. That reading is then used for the module's own plan, so nothing is read twice. If it fails, the name isn't counted and nothing is applied. Without a monitored site that has such a name, nothing is read.

A pull request that moves a file from `hostnames: [www…, bare]` to `hostname` therefore changes nothing in monitoring while both are attached. The offline preview of monitoring changes says nothing about such a name; when it starts or stops being counted, the plan shows the service's own update, because the committed settings then differ.

## Order

An address where paths share a login is planned as a whole (`planShared`), apart from the rules below: `safeSteps` tries the writes out and takes an order in which every path, after every write, lets in only who it lets in now or will in the end. Each op waits for the one before it, and a key that an app needs twice has ` (step n)`. An op that changes a login made earlier in the same plan names that op in `ids.madeBy` and gets the id from it. An address without shared logins is planned as it always was.

Logins go up before their hostname is attached, and a hostname is detached before its logins are deleted. Each op carries a phase (`phase.ts`) and the ops it waits for (`ids.deps`), all planned in the same run.

Access applies the most specific path, so on each hostname:

1. Logins are created and updated from the longest path to the shortest, the root last.
2. A login waits for every planned one under it that isn't open to everyone: nothing opens over a missing login. It doesn't wait for an open path, which must not stop a login from going up.
3. While a hostname is moving between Workers, logins open to everyone wait for the move and all others go before it.
4. Deletes wait for the hostname's creates and updates, and for its detach or move. On a hostname still in a file they go from the shortest path to the longest, each waiting for the deletes above it.
5. A placeholder record waits for the detach of its name.
6. A second login for the same place is deleted only once the first one is right, so in a later run when the first is still to be changed.

A staging address goes up as Worker, lock, public paths, WARP entries, custom domain, and comes down as custom domain, WARP entries, lock. Each step waits for all the ones before it.

## Apply

In phase order. An op runs only when everything it waits for ran and succeeded in this apply. Domains and staging Workers are written with `CF_WORKERS_TOKEN`, Access apps, service tokens and the WARP include list with `CF_API_TOKEN`; each token the plan needs is asked for before this module's first write, so a missing one leaves none of its changes half done (the modules before it have already written).

A detach and a move are planned only from the base, so one that failed is not tried again by the next merge, whose base no longer lists the hostname under the old Worker. The hostname and its login stay, and are reported: `worker-hostname-unlisted` (`drift`) and `worker-login-kept` after a detach, `worker-hostname-elsewhere` after a move. How to finish one is in the root [README](../../README.md#the-worker-file). Failed attaches and logins are planned again.

Two ops are not the exact request of the plan. The WARP include list has one write, which replaces all of it, so apply reads the list right before, changes only entries with the tool's description, writes, reads again and compares. It refuses a list that reads as empty. It never writes an empty list; the entries that would leave it empty are reported (`staging-warp-last`). An answer that comes in pages is refused, since it would be written back cut short. An entry someone adds by hand between that read and the write is lost, and nothing notices: nobody should edit the list while an apply runs. And a new staging Worker is two requests, a create and then the placeholder, sent only when no Worker has the name right before.

## Keys of staging Workers

`keys.ts` plans one op of kind `worker-key` per staging Worker that a who-list names; `key-store.ts` performs it. The module's `settle` reads the tokens and the names of the secrets before anything is planned and puts them into `DesiredState.workerKeys`, from which both login planners take a token id (`core/who.ts`). They get one only for a complete key, so no plan ever holds a token that isn't there yet.

- **Complete** means: exactly one token named `infra-sync: worker <name>-staging (hosts <hash>)`, and all three secrets in both places. The values can't be read back, so the hash in the name says which host list was written, and that everything was. It is written last, once the names can be read back; Cloudflare may need a moment to list them, so apply looks up to five times over about eight seconds. A token named `(unfinished)` is deleted and replaced.
- **The same apply.** `settle` marks a key this plan makes as `coming`, and both login planners add an op that waits (`waiting-logins.ts`, `ids.newKeys`) for each login that will take its token. An apply that made a key returns `newKeys`; the engine then observes and plans once more, under the same rules, and applies only updates that were announced this way and change nothing but the token. The report keeps the first plan. That second look reads only the droplets and these two modules. It comes after monitoring, which uses what the first `cloudflare` apply published, but a failed `oneuptime`, `sshconfig` or `monitoring` doesn't stop it; a failed `cloudflare` or `workers` does. What isn't applied stays listed as skipped with the reason, and the next run does it.
- **Replacing** a broken key looks at the Access apps before it takes anything away. A token no login names is deleted before the new one is made; one that is still named is renamed to `(replaced)`, and a later plan deletes it. Only then may a Worker have two tokens.
- **Deleting** looks at the Access apps right before, and keeps the key while one still has the token (a frozen server's, or one whose update failed). The delete guard doesn't count it.
- **Errors** of these writes name the step, the HTTP status and the API's codes, never its text, and the request trace does the same for them. The new secret is masked in the run's output before its first use.
- **Reads.** Every run with Worker files lists the service tokens, so a removal that failed is tried again. The secrets' names are read only for a Worker that is named or has a token.

Not tried live: that a rename keeps a token's secret and end date, that `refresh` keeps the secret, how long a token's name may be, and how `previews_base_config` looks when it is read.

## Drift

Besides the plan (and `worker-hostname-unlisted`, which `plan.ts` reports), each as one warning:

- `worker-no-file`: live Workers with no file, except the monitoring Worker, which may not have one (`worker-reserved`), and the staging Workers of sites with a file;
- `worker-dev-on`: live Workers whose staging Worker exists while their own `workers.dev` name or preview URLs are on;
- `worker-dev-open`: live Workers with no file, the monitoring Worker included, whose `workers.dev` name is on, with no login that keeps people out. The most specific app that covers the whole name decides (the name itself, then the longest wildcard, then an app for that Worker), and a bypass for everyone is no login;
- `worker-login-settings` (a note, no warning): logins of the tool's with settings someone made by hand, which it keeps (`app-settings.ts`);
- `worker-key-foreign`: service tokens whose names look like a staging Worker's key but aren't the tool's;
- `pages-project`: Pages projects, which the tool doesn't manage; `pages-unread` when they couldn't be listed.

## Diagnostic codes

"New" is the pull request that introduces the hostname or the Worker (see Plan); without a base nothing is new.

| Code | Level | Holds the Worker |
|---|---|---|
| `worker-not-found`, `worker-no-dev-name`, `worker-preview-domain`, `worker-hostname-route`, `worker-hostname-elsewhere`, `hostname-taken` | error when new, else warning | yes |
| `worker-previews-open` | as above; adding a hostname to `previews`, or taking it out, also makes it new (for `worker-preview-domain` too) | yes |
| `worker-previews-off` | warning | no |
| `worker-sibling-elsewhere` | info, `drift` only | no |
| `worker-hostname-unlisted` | error when the Worker is new; else a warning in `drift` only | only as an error |
| `worker-access-unresolved` | warning | yes |
| `worker-login-taken-over`, `claude-connector-off` | warning | no |
| `worker-login-order` | error in the check of a pull request that changes the Worker's logins, else warning, in every run | yes, but for a login that shuts an open path (`ids.protects`) |
| `worker-login-second-audience` | warning, in the plan of such a change and in every plan that makes the second login | no |
| `worker-login-second-later` | info, in the plan of such a change | no |
| `worker-login-edited` | warning | no |
| `claude-connector-provider` | error in the check of a pull request that changes the Worker's logins, else warning | yes |
| `worker-login-audience` | info, in the plan of such a change and from apply | no |
| `worker-login-audience-changed` | warning, from apply | no |
| `web-login-enrolment` | error on the pull request that takes a page away, else warning | only while the enrolment can't be read |
| `web-login-held` | warning | yes |
| `web-login-page-gone` | warning | no |
| `removed-worker-exists` | error; warning when the base file is frozen | yes |
| `worker-change-held` | error; in apply a warning when only `claude-connector-provider` holds the Worker, and nothing for an attach, which is planned again | it is held already |
| `worker-login-kept`, `worker-leftover-logins` | warning | no |
| `worker-key-unread`, `worker-key-waits`, `worker-key-off` | warning | no; a login that names an unread key holds its Worker (`worker-access-unresolved`) |
| `worker-previews-taken` | error when the pull request turns the flag on, else warning | no (no previews op) |
| `staging-no-posture`, `staging-unread` | error in the check of the pull request that brings a staging address, else warning | only every staging |
| `staging-lock-wrong`, `staging-warp-last` | warning | no |
| `worker-second-name-lost` | warning | no |
| `worker-placeholder-left`, `worker-placeholder-unchecked` | warning, from apply | no |
| `hostname-taken`, `worker-hostname-route`, `worker-hostname-elsewhere` on a staging address | warning | only that staging |
| `worker-staging-left` | warning | no |
| `worker-delete-guard` | error | no |
| `worker-no-file`, `worker-dev-on`, `worker-dev-open`, `pages-project`, `pages-unread` | warning, `drift` only | no |

The offline codes (`worker-reserved`, `worker-hostname-no-access`, `worker-pattern-unused`, `worker-hostnames-many`, `worker-proxy-…`, `worker-staging-claimed`, `worker-previews-…` and the shared ones) are in [`src/checks/README.md`](../checks/README.md#diagnostic-codes).
