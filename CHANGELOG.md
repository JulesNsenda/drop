# Changelog

All notable changes to DROP will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

<!--
  Release notes are machine-extracted from this file by the release workflow,
  so the section shape below is load-bearing, not just formatting:

  - A version heading MUST look exactly like this — no extra text, no
    trailing punctuation, ISO date:
      `## [X.Y.Z] - YYYY-MM-DD`
  - The extractor opens on that exact heading for the version being released
    and reads until the next line matching `^## ` (another heading), OR
    `^\[.*\]:` (a link-reference footer line), OR `^---$` (a horizontal
    rule) — whichever comes first.

  Changing the heading text, the date format, or introducing an unindented
  line that matches one of those three terminators inside a version's body
  will silently break extraction: a release ships with an empty body, a
  truncated one, or the wrong section entirely. If you need to show an
  example heading or footer line inside this file, indent it or wrap it in
  backticks so it can't be mistaken for a real one.
-->

## [Unreleased]

### Fixed

- The limit on the number of entries in an upload now also counts the folders its paths create.

## [1.10.2] - 2027-01-02

### Changed

- Updated PM2 and the packages it brings in, which had known vulnerabilities.
- Moved to tar 8. An uploaded archive that is cut off, or has more data after its end, is now
  refused. Before, DROP could deploy it with files missing.

### Fixed

- A file or folder whose name starts with `@`, such as `@types`, at the top of an app no longer
  breaks its source download or a deploy through the MCP `deploy_files` tool.

## [1.10.1] - 2027-01-02

### Fixed

- Uploaded archives are checked more strictly before they are unpacked.

## [1.10.0] - 2027-01-01

### Added

- **Custom domains of a worker's apps are managed from the main dashboard** (#452). The
  app's page has a **Domains** tab: set a domain, see the DNS record to create, and verify
  it. The worker checks DNS against its own public address, routes the domain and gets the
  certificate, so the app keeps serving while the main server is down. A worker needs this
  version for it. See [Domains and certificates of a worker](docs/MULTI-NODE.md).
- **The Nodes page shows each worker's public IP address**, the one its DNS records should
  point at. `GET /api/v1/admin/node` reports it as `publicAddresses`.
- **One command makes an installed DROP a worker** (#453): `install.sh
  --worker=<tunnel address>` on the worker and `install.sh --main-node` on the main server.
  It checks everything first, and puts the old settings back if DROP does not start as a
  worker. See [The short way](docs/MULTI-NODE.md).
- **The deploy pipeline can update the workers after the main server** (#453), one at a
  time and only when the main server is healthy, each with its own health check and
  rollback. It connects through the main server, so a worker needs no SSH from the internet.
  Off until the repository variable `DROP_WORKERS` is set.
- A guide for backing up a worker and restoring it on a new server, without touching the
  main server.

### Changed

- A server without `DROP_PUBLIC_IPS` and without a public URL that resolves now verifies
  custom domains against the public IP addresses on its own interfaces. Before, it could
  not verify any.

### Fixed

- **`drop restore` on a new server left DROP unable to start.** It replaced the new server's
  own database password with the one in the backup, which that database server does not know.
  A restore now keeps the password file when the server has one.
- The command that `drop restore` and the README give for starting PostgreSQL named the wrong
  folder. It is `data/db/pgdata`.

## [1.9.0] - 2027-01-01

### Added

- **A DROP server can run as a worker** (#448). `DROP_ROLE=worker` keeps the whole API on
  `127.0.0.1` and opens a second, private listener on the WireGuard address listed in
  `DROP_API_HOST` (interface `wg0`, or `DROP_NODE_INTERFACE`). That listener answers only
  `/api/v1/health` and `/api/v1/admin/node` by `GET` and `HEAD`, and the app routes of the two entries below, and
  only to the tunnel's subnet. It opens while every worker check passes: docker isolation, authentication on,
  signup off, a tunnel address with its mesh prefix, and no app using a feature a worker
  does not support. A failed check never stops DROP or an app: the listener stays closed,
  the log says why, and DROP keeps trying. Unset, nothing changes.
- **Apps on a worker can be deployed and managed from the main dashboard** (#451). The
  **Deploy** page has a server to choose, for uploads and for git. A worker's app has
  buttons to start, stop, restart, redeploy, roll back and delete it, and a tab for its
  environment variables. The worker applies its own checks, and its reason is shown when it
  refuses. A new app on a worker needs a name that is free on every server. The API repeats the local paths
  under `/api/v1/admin/nodes/<id>`, for admins: `/apps/<app>` and
  `/apps/<app>/{source,start,stop,restart,redeploy,rollback,promote}`, `/git/deploy`,
  `/git/tokens` and `/secrets/<app>`. A worker takes these changes on its private address
  (surface version 3), each by its one method and with a credential; an older worker stays
  read-only. Databases, services, domains and storage buckets are still managed on the worker.
- **One dashboard shows the apps of every server** (#450). For an admin, **Applications**
  lists the apps of each registered worker beside this server's own, with the server's name
  on each and a filter per server. A worker's app opens with its logs, metrics and deploys.
  A worker that cannot be read is shown as **node unreachable** and takes only
  its own apps off the list. The API is `GET /api/v1/admin/nodes/apps`, and
  `/api/v1/admin/nodes/<id>` followed by `/apps/<app>`, `/logs/<app>`, `/logs/<app>/stream`,
  `/logs/<app>/build` or `/deploys?app=<app>`. A worker answers these reads on its private
  address too (surface version 2), by `GET` and `HEAD` only and with a credential.
- **Worker servers can be registered and watched from the dashboard** (#449). The new
  admin page **Nodes** (`/api/v1/admin/nodes`) lists each worker with its health, DROP
  version and app domain, and says what to fix when one cannot be used. The worker's admin
  API key is stored encrypted, is never returned by any route, and is sent only to an
  address on a tunnel of this server; moving a node to another address needs the key again.
  A node is tied to the installation that first answered, so another server at its address
  is reported as the wrong one. Adding, changing and removing a node needs a signed-in
  admin, not an API key. The keys are not part of a backup: enter them again after a
  restore.
- On a node started with `DROP_ROLE=worker`, setting or widening an access rule,
  sharing an app, inviting a guest and granting API scopes are refused with 409
  `NOT_SUPPORTED_ON_WORKER`, and a deploy whose `drop.yaml` asks for
  `mcp.auth: drop`, where none is stored, is refused: an upload or git deploy before
  anything is written to the app's folder, any other before anything is built.
  Narrowing, clearing and revoking still work.
- **A worker answers a request Caddy forwarded with its health and nothing else** (#448).
  On a node started with `DROP_ROLE=worker`, a request that reaches the API's loopback
  listener and is not plainly local gets `GET` and `HEAD` on `/api/v1/health`, and a 404
  for everything else. That is less than a server on the private network gets:
  `/api/v1/admin/node` is not answered through Caddy. A request is local only when all
  three hold: it comes from the server itself, it carries none of `X-Forwarded-For`,
  `X-Forwarded-Host` and `Forwarded` (Caddy adds the first two to everything it proxies,
  whatever the client sent), and its `Host` is `localhost`, `127.0.0.1` or `[::1]`, on any
  port. So a Caddy host file that points at the API, the installer's apex route included,
  no longer publishes a worker's dashboard, login, webhooks, OAuth, MCP or app-access
  endpoints, also when the file strips the forwarding headers: Caddy still passes the
  public host name on. Local callers (the `drop` CLI, a health probe on `localhost`, an
  `ssh -L` tunnel opened as `localhost`) reach the whole API as before. A local caller
  that names the server otherwise, or sends no `Host`, gets the 404 too. A standalone node
  is unchanged. Refusals are counted and reported by the node as `refused.loopback`, and
  logged at a limited rate with the address the request was forwarded for.
- **`GET /api/v1/admin/node`: what this node is (#448).** A read-only, admin-only
  route that reports the node's role (`standalone` or `worker`, and whether
  `DROP_ROLE` was recognised), its DROP version, isolation mode and domain suffix,
  the multi-node API versions it speaks (`apiCompat`), the version of the route set
  its private listener offers (`surfaceVersion`), its clock, and an `instanceId`.
  On a worker, `privateListener` says whether the private listener is open, which
  addresses it was given and which are listening, why it may not open right now
  (`violations`, checked for each read: reading it changes nothing), what its last
  check acted on, and which addresses could not be bound. On a standalone node its
  state is `n/a`. `refused` holds how many requests and connections each
  restricted listener turned away (`private`, `loopback`). The body holds no
  secret. An admin API key can read it, and it is one of the few routes a
  worker answers on its private address.

  The `instanceId` is a UUID minted at the first start and kept in
  `data/drop-svc/node.json` (mode `0600`). It tells one installation from another
  and proves nothing about a caller. It is deliberately not part of a backup, so a
  box restored from another node's backup keeps its own id. If the file cannot be
  read or does not hold an id, the node reports `null`, logs one warning and leaves
  the file as it is: restore it, or remove it and restart to get a new id.
- **A runbook for setting up a worker server** (#448). `docs/MULTI-NODE.md` takes an
  administrator through running a DROP as a worker (`DROP_ROLE=worker`) step by step: the
  WireGuard tunnel, the systemd ordering, the apex host file, `DROP_API_HOST`, the two
  firewall rules, and how to read `GET /api/v1/admin/node`. Each step says how to check it
  and how to undo it. It also covers registering
  the worker on the main server.

### Changed

- **Admins have no per-user limit on databases, Redis or object storage.** This goes
  by who owns the app, so it includes apps deployed with an admin's API key or agent
  token. The dashboard no longer shows a limit for an app an admin owns.
- A redeploy applies changes to `mcp`. A restart, a rollback and a promotion take
  the setting of the version they start. An app whose `drop.yaml` changed `mcp`
  since its first deploy gets that setting at its next restart or redeploy.
- An app that asks for `mcp.auth: drop` is not started until Caddy has taken the
  guard on every route of the app.

### Fixed

- **A redeploy no longer takes away an app's database when its owner is at the limit.**
  With `DROP_MAX_DBS_PER_USER` reached, an app that already had a database was
  started without its `DATABASE_URL`, and could crash. The limit now applies only
  to new databases.
- **A failed write of a state file no longer leaves its temp file behind** (#448). DROP
  writes its JSON stores to a hidden temp file beside the target and renames it. The temp
  file was removed only when the rename failed, so a write that failed earlier, as on a full
  disk, left a `.<name>.<pid>.<random>.tmp` file each time. It is now removed whichever step
  fails, and the target is left as it was.
- **An app's own DROP API key ends with its scopes or its app** (#448). Narrowing an app's API
  scopes, or deleting the app, now revokes its key before anything else can fail, and a
  key left behind by an app that holds no grant is removed at the next start.

### Security

- **An app's database role can no longer connect to databases that are not its own.**
  PostgreSQL lets every role connect to every database by default. DROP already closed
  this on each app database, but not on `postgres`, `template1` or its own
  `drop_internal`. It now revokes public `CONNECT` on every database it creates,
  and on all others each time it starts, so existing installs are fixed on their
  next restart. An app that opens the `postgres` database at boot, or a role you
  added yourself, may have relied on the default: run
  `GRANT CONNECT ON DATABASE postgres TO "<role>"` for it. A grant to `PUBLIC`
  is removed again at the next start.
- **An app whose config file cannot be loaded is no longer served without its rules** (#448).
  A damaged `data/appconf/webapps/<app>.yaml` was set aside at start and the app was then
  onboarded again with a fresh config, so an access rule it had was gone. Such an app is now
  not deployed, started or routed until an operator, with DROP stopped, repairs the file and
  gives it back its name `<app>.yaml`, or removes it (the app then starts with a fresh
  config). Whatever was still running of it is stopped. It reads as `errored`, and deploying,
  starting or restarting it is refused, saying its saved settings could not be loaded
  (`APP_SUSPENDED` in the API); `drop deploy --git` still clones into a free folder, which
  the platform then does not deploy. Removing the file discards the app's access rule, API
  scopes and domains. Access and sharing requests for the app are refused the same way, and
  `drop restore` names any set-aside file it leaves behind.
  Unsuspending does not lift this, and deleting the app removes the set-aside file. Other
  apps keep running, including the rest of its monorepo group, but **while any app's config
  cannot be loaded no app gets a new custom domain**: not from `drop.yaml` `domains`, and
  none is newly verified. Each keeps the domains it already has, and a redeploy after the
  repair picks a new one up. A monorepo owned by a non-admin is also not expanded while a
  held app of another owner is in its group. A file already set aside and left beside a
  newer `<app>.yaml` holds the app too: check it and remove it.

## [1.8.4] - 2026-12-18

### Fixed

- **A failed image pull no longer takes an app down on a restart, rollback or promotion** (#423).
  Under docker isolation a restart removed the running container before pulling the image
  the new one needs, so a registry rate limit (Docker Hub 429) left nothing serving. The
  image is now fetched first, also ahead of a rollback's restore or release switch and a
  promotion's release of its held build; a failed pull refuses the operation and the old
  version keeps serving.
- **A rate-limited image pull is retried, and a failed pull is no longer reported as pulled** (#423).
  The app runtime, the container build runner and the bundled Redis now share one pull
  helper. A pull the registry rate-limits (Docker Hub `toomanyrequests`) is retried twice
  with a jittered backoff, concurrent callers needing the same image share one pull, and a
  pull whose error arrives in the daemon's progress stream (a layer download failure, a full
  disk) now fails instead of counting as a success.
- **`DROP_API_HOST` now takes effect, and accepts a list** (#455). The API always listened
  on every interface (`0.0.0.0`) whatever `DROP_API_HOST` said, so the loopback bind
  documented in `docs/DOCKER-ISOLATION.md` did nothing. The setting is now honoured, and a
  comma-separated list opens one listener per address (`127.0.0.1,10.99.0.2`). A list that
  would not bind exactly what it says (a hostname, `localhost` included, a duplicate, a
  wildcard mixed with other addresses, no `127.0.0.1`, or a set-but-empty value) refuses to
  start, as does an address that cannot be bound. Unset, nothing changes. **If you had set
  `DROP_API_HOST=127.0.0.1`, it now applies:** under docker isolation, an app holding
  control-plane capabilities can no longer reach the API at `drop-host` until you unset it
  or add the `drop-net` gateway address.

## [1.8.3] - 2026-11-27

### Security

- **Docker-isolation builds no longer inherit the platform's environment, and
  Go builds work again** (#419). A build container used to receive every host
  variable outside the reserved `DROP_`/`AWS_`/`CF_` prefixes, so credentials
  in the platform's own environment (a `GITHUB_TOKEN`, SMTP or database
  settings) reached untrusted build commands. The host `PATH` also replaced
  the image's, and the golang image keeps `go` outside it, so every Go build
  under `isolation: docker` failed with `go: not found`. A container build now
  gets only its app's `drop.yaml` env, the platform's own build variables and
  the host's proxy variables (`HTTP_PROXY`, `HTTPS_PROXY`, `NO_PROXY`, either
  case). Proxy URLs are passed as is, credentials included. Host
  `npm_config_*` and CA-bundle variables (`NODE_EXTRA_CA_CERTS`) are no longer
  inherited: set what a build needs in `drop.yaml` `build_env`. Builds under
  `isolation: none` are unchanged.

### Fixed

- **An upgrade of the caddy package no longer takes every site down at the
  next restart** (#417). Upgrading caddy replaces its binary without
  `cap_net_bind_service`, which DROP's non-root Caddy needs to bind 80/443.
  Nothing broke until the next DROP restart, often a reboot days later.
  `install.sh` now installs an apt hook (`/etc/apt/apt.conf.d/99drop-caddy-cap`)
  that re-grants the capability after every package run. **An existing box gets
  it when a trusted `install.sh` is run as root with `--bootstrap`** (copied
  in, as docs/HETZNER-DEPLOY.md describes; never the drop-owned
  `/opt/drop/install.sh`). A CI deploy's `--provision` does not refresh
  provisioning logic. The hook grants the capability only to a root-owned
  regular file that only root can write. If Caddy is refused a
  privileged port anyway, DROP now fails Caddy's start at once with the
  `setcap` command that fixes it, instead of a generic timeout after 10s.


## [1.8.2] - 2026-11-26

### Security

- **Bundled PostgreSQL pinned to 16.16, with a warning when the running server
  is older** (#410). The November 2026 PostgreSQL release fixes 52 CVEs,
  including several "object creator executes arbitrary code" bugs, and every
  DROP app owns its own database. Changing the pin never upgrades binaries a box
  already has, so DROP now reads the server version on every start, logs it, and
  warns with platform-specific upgrade steps when the server is below the
  patched minor for its major or on an end-of-life major. On Linux that is
  `apt-get install --only-upgrade postgresql-<major>`.
- **Moderate npm advisories cleared** (#413): minimatch ReDoS
  (GHSA-g3hv-75wg-m249) and glob (GHSA-3g3m-2fjr-6pw4), both dev-only.
  `npm audit` reports nothing in either package.

### Changed

- **DROP now requires Node 22** (`engines.node` `>=22`). Node 20 is end of
  life, and `install.sh` and CI already required 22.
- **Tenant base images refreshed, and Go moves from 1.22 to 1.27** (#412).
  `node:22-slim` (Node 22.23.5), `python:3.12-slim` and `nginx:alpine` get
  current digests. `golang:1.22-alpine`, end-of-life since February 2025,
  becomes `golang:1.27-alpine`; a module's `go` directive still decides its
  language semantics. **Under `isolation: docker` every app redeploys once on
  the first boot after upgrading.** Pre-pull the new images before restarting
  (see docs/DOCKER-ISOLATION.md) or that boot can hit Docker Hub's anonymous
  rate limit. Apps under `isolation: none` redeploy once on this upgrade too,
  because the restart check's inputs changed shape. After that they never
  redeploy for a base-image change: image pins now count only in docker mode.

### Fixed

- **A failed redeploy no longer takes a serving app offline** (#420). When a
  boot reconcile redeployed an app that was still running, unchanged and
  healthy (for example after a base-image refresh), a failed build or image
  pull left it `errored` and unrouted even though the old instance was still
  up. Those apps now stay routed and are rebuilt through the running-app
  redeploy path, so a failure leaves the old instance serving and the app
  `running` with the error recorded. Under `isolation: docker` any redeploy of
  a running app (boot, upload, git or watcher) now pulls the runtime image
  before it replaces the old container, so a Docker Hub rate limit no longer
  leaves nothing serving.
- **`install.sh --bootstrap --isolation=docker` no longer stops silently after
  the image pre-pull.** `ensure_docker` ended on a `[[ … ]] && …` test that is
  false unless `--userns-remap` is passed, so under `set -e` the installer exited
  1 before writing the provisioning script, the systemd unit or Caddy. The same
  line would have failed every deploy's `--provision` on a docker box once its
  provisioning copy was current (#277). This has been broken since 1.6.0.

## [1.8.1] - 2026-11-15

### Changed

- **A suspended app's hostnames stay claimed (#392).** While an app is
  suspended, no other app can take its hostname through `domains:` (a covering
  wildcard is refused as well). A live monorepo group's `<group>.<suffix>`
  hostname belongs to its container and members. An app that already owns that
  name through `domains:` keeps it, but a new group whose hostname is taken is
  refused. Every suspension check now goes through one resolver: the app's own
  record, then its container's, then a frozen group.
- Suspending a monorepo container now takes all of its services down (and revokes their keys), and lifting it leaves them stopped. It used to be refused with a 409 telling the caller to suspend the services one by one. The admin suspend route now also accepts a folder-dropped container (one with no state entry of its own) that has services.

### Security

- **Nothing serves a suspended app, including after a restart.** No route is
  written for an app (or monorepo group member) a suspension record holds: the
  one route writer, `handleConfigureRoute`, withholds it (this is what controls
  routes across a restart, since the managed Caddyfile is reset to its template
  at every start), and a route reconfigure withdraws the routes instead of
  rewriting them. Boot enforces the records before Caddy starts: a suspended
  app's process is deleted (it would otherwise answer on its direct port and keep
  its env key), as is an orphan instance of a suspended name that DROP has no
  state for and that runs from an app or release tree, each deletion logged at
  warn level; the orphan step also runs on the 15-minute pass. Minted keys of
  every recorded name are revoked after the credentials load and before the API
  listens. Withdrawal and deletion use the exact name attribution, never act
  while the suspension file is unreadable (an error is logged every pass), and
  never reach DROP's own service name, which a folder drop can no longer take.
  A revoke that could not be made because the credentials are not loaded is now
  reported (`api key: revoke deferred`) instead of reported as success.
- **An app can no longer take the bundled Redis container's name.** Under
  `isolation: docker` an app named `redis` ran as `drop-redis` and, on start,
  force-removed the platform's Redis. The name, and the `build-` prefix (the
  `drop-build-*` build container namespace), are now reserved ignoring case for
  every caller including admins and folder-dropped apps. `ContainerManager`
  only acts on containers labelled `drop.managed` that are neither
  `drop.service` nor `drop.build`: it refuses to start over a container it does
  not own, ignores stop/delete on one, acts through the inspected container id,
  and leaves such containers out of the app list and count. The bundled Redis
  start no longer removes a `drop-redis` container that is not its own.
  `drop-platform` (DROP's own service name) is reserved the same way, so a
  folder-dropped app with any of these names is no longer admitted. Rename it
  before upgrading.
- **hono 4.13.18 and `@hono/node-server` 2.1.8 (#405, #406).** These pick up
  the upstream advisories. The one that matters most to DROP is in
  `bodyLimit()`, which DROP's body-size limit uses: it kept every transfer chunk
  of a request body in memory, so a request under the limit could still exhaust
  memory. The others fix `validator()` skipping validation for some
  `Content-Type` spellings, and `serveStatic()` path decoding.

### Dependencies

- jest 30 and eslint 10, both dev-only, in the root and the dashboard. The
  dashboard's `eslint-plugin-react-hooks` moves from 5 to 7, which is the first
  version that accepts eslint 10. Also patch updates: follow-redirects, the
  aws-sdk clients, the MCP SDK, typescript-eslint, and the GitHub Actions in CI
  (#398-#404).

## [1.8.0] - 2026-10-29

### Security

- **An admin's app suspension now sticks, and a suspended app is refused
  everywhere (#386, #387, #388).** A suspension used to stop the app only
  until its owner started it again. Now a suspended app stays down until an
  administrator lifts it, including across a platform restart, and every start
  and deploy path refuses it with `409 APP_SUSPENDED` before anything lands:
  start, restart, redeploy, upload, git push, rollback, attach and promote.
  A refused request is never charged against a deploy quota.
- **A redeploy can no longer bring back a git token grant that was revoked
  while it ran (#376).** If an administrator withdrew an app's use of a stored
  token while that app's repository was being cloned, the redeploy used to put
  the old grant back when it finished. The revocation now holds, and the next
  redeploy pulls without the token.
- **MCP tools that change something now need at least the `user` role
  (#381).** `deploy_files`, `deploy_from_git`, `redeploy_app`, `restart_app`,
  `rollback_app` and `custom_domain` are refused for a `readonly` account,
  matching the REST API; read-only tools stay available. Lowering a user's
  role now signs them out of their sessions and connector grants, which must be
  authorized again; their API keys and agent tokens keep working, limited to
  the new role.
- **An upload and a build can no longer write the same app folder at once
  (#383).** An upload in progress now counts as the app being busy, so a
  build, restart or rollback waits for it. A redeploy upload that arrives while
  the app is building is refused with 409.
- **A monorepo service counts as busy while its files are being copied
  (#384).** A file change seen mid-copy could start a build on a half-written
  service. That build is now refused until the copy finishes, and a service
  whose build is still running is skipped with a warning rather than
  overwritten.
- Hardened how git-deployed apps are updated: a redeploy now downloads a fresh shallow copy into a private platform folder and copies the repository's files into the app, instead of running git inside the app's own folder. The copy is size- and entry-limited like an upload, refuses to write through links, and records which files it wrote so it only ever deletes those.
- Hostnames under the platform's own public host can no longer be claimed as an app's custom domain.
- **Stored git tokens are now scoped to the user who added them.** Listing,
  deleting, and choosing a token for a git deploy or redeploy are limited to its
  owner, and an administrator can manage any token. A token that is not yours
  answers exactly like one that does not exist. Storing, deleting and
  reassigning tokens needs a signed-in session, not an API key. Tokens added
  before this change have no recorded owner, so they are administrator-only to
  list, delete, or newly attach until an administrator assigns one with
  `PUT /api/v1/git/tokens/:id/owner`; apps already attached to one keep using
  it for redeploys, including webhook redeploys. Assigning an owner grants
  nothing by itself: if apps with a different owner are attached to the token,
  the request is refused (409) with their names, and `keepAttached` lists the
  ones that should keep pulling with it. Those are marked as granted by the
  administrator who assigned the owner; the others stop, and the response and
  server log say which. A token an app already has follows its
  owner: if the app changes hands, a token owned by someone else stops being
  used for it, unless an administrator attached it on purpose; that grant is
  recorded on the app and counts only for the owner it was made for. Choosing
  another user's token needs an administrator in a signed-in session, not an
  API key.
- **Deleting an account now also deletes the git tokens it added.** Any app
  that had one attached fails its next pull with the ordinary
  "GitHub token ... not found" error until a new token is attached.

### Upgrading

- Git-deployed apps no longer have a `.git` folder in their app directory (an existing one is removed on the first redeploy). Builds that read git metadata, such as `git describe`, can use the `DROP_GIT_COMMIT` environment variable, which holds the deployed commit.
- A redeploy removes files that were deleted upstream, but only ones DROP itself copied from the repository. Files an app wrote into its own folder are left alone; use `DROP_DATA_DIR` for state. The first redeploy after upgrading removes nothing.
- Every redeploy re-downloads a shallow clone of the branch. A repository checkout is limited to 200,000 entries and `DROP_MAX_GIT_CHECKOUT_MB` megabytes (default: twice `DROP_MAX_UPLOAD_UNPACKED_MB`); larger repositories are refused.
- A Dockerfile build receives the deployed commit as the `DROP_GIT_COMMIT` build argument (declare `ARG DROP_GIT_COMMIT`); monorepo services get the group's commit.
- A redeploy that arrives while the app is building or deploying (a push webhook, for instance) is queued and run when the app is free, instead of being dropped. The queue survives a restart, and a queued redeploy that fails is recorded as a failed deploy and in the activity log.
- A git checkout is sized from the repository before any file is written and refused if it is over the limits; a new app's files appear in the apps folder in a single step.
- Files a redeploy has not changed are no longer rewritten, and changed files are replaced in place without a gap.
- A rollback also restores the commit shown for the app and the list of files the next git redeploy may delete.
- Build containers are now labelled `drop.build=<app>`; the platform finds and clears them by that label.
- Symbolic links tracked in a repository are not recreated in the app folder (a warning names them).
- A git redeploy is refused (409) while the app is building or deploying.
- **`isolation: none` only: apps no longer inherit the platform's `DROP_`,
  `AWS_` and `CF_` environment.** A PM2 app used to receive every variable the
  platform process was started with, which put the platform's secrets (the
  operator's AWS keys, Cloudflare tokens, `DROP_*` settings) in reach of tenant
  code. Variables with those three prefixes are now removed (and passed as
  empty on a hot reload, where PM2 re-seeds from the platform), the same list
  the build step already used, unless the app is given them explicitly (as a
  secret, in `drop.yaml` `env:`, by DROP itself such as `DROP_DATA_DIR`, or by
  attaching object storage). That includes `AWS_REGION` and `AWS_PROFILE`: an
  app that relied on picking AWS settings up from the host's environment must
  set them as secrets. Container isolation was never affected.
- On servers with several accounts, review which apps have a stored token
  attached (admins: see the boot log and the token list) and rotate any personal
  access token you did not expect to be in use. Tokens stored before this
  release are admin-managed until an admin assigns an owner. At boot, one
  warning line names each app (and token id, never the value) whose attached
  token has no owner and whose owner is not an admin.

### Added

- **Redeploy an existing app (#359).** `POST /api/v1/apps/:name/redeploy`
  rebuilds an app and swaps it in, without uploading anything. A git-backed app
  first pulls its repository's newest commit, a monorepo container is
  re-expanded in the background, and any other app is rebuilt from the source
  already on disk. It answers 202 with a `deployId` once a builder slot is free,
  or `accepted` if the redeploy carries on in the background, plus a `follow`
  link to the deploy stream. A service of a git-deployed group is redeployed
  through its container. The new MCP `redeploy_app` tool does the same for
  agents, waits for the build like `deploy_files`, and needs the `deploy` scope
  for the app. A refused redeploy says why, with a retry hint where waiting
  helps: `APP_BUSY`, `APP_STOPPED`, `APP_SOURCE_MISSING`, `INVALID_GIT_SOURCE`,
  `REDEPLOY_VIA_CONTAINER`, `RATE_LIMITED` or `INSUFFICIENT_DISK`.
- **Lift an app suspension, and see which apps are suspended (#386, #387,
  #388).** `POST /api/v1/admin/apps/:name/unsuspend` lifts a suspension; it
  needs an administrator signed in through the dashboard, not an API key or
  agent token, and leaves the app stopped for its owner to start. `GET /apps`
  reports a `suspended` field for each app, and only administrators see who
  suspended it and why. Suspensions are included in backup and restore, so
  restoring an older backup lifts any suspension made after it. A deploy cut
  short because its app was stopped or suspended mid-deploy is recorded with
  the new error code `DEPLOY_STOPPED`; it does not count as the app failing.
- **Attach object storage to an app (#301).** Once an operator has set object
  storage up, an app owner can attach a private S3 bucket from the app's
  Database tab or `POST /api/v1/apps/:name/services/object-storage`. The app
  is restarted with `AWS_REGION`, `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`
  and `S3_BUCKET`, which every AWS SDK reads with no code; its key reaches
  that one bucket and nothing else. Attach-only: there is no `drop.yaml` key,
  because the bucket bills the operator. It is refused for ephemeral apps,
  monorepo group apps, apps that already set any of those variables or any
  other AWS credential, region or endpoint variable (`AWS_SESSION_TOKEN`,
  `AWS_PROFILE`, `AWS_ENDPOINT_URL`, `AWS_ENDPOINT_URL_S3`), and past
  `DROP_MAX_OBJECT_STORAGE_PER_USER` (default 3). **Detaching
  (`DELETE .../services/object-storage`) or deleting the app deletes the
  bucket and every object in it, with no backup**, and the dashboard's
  confirm dialog says so. A delete with `keepData=true` keeps the bucket but
  unties it from the app's name. A teardown AWS refuses is retried every 15
  minutes. In both cases a new app with the same name gets a new bucket,
  never the old one. Apps with object storage attached are exempt from idle
  reaping. The extension catalog lists object storage, marked unavailable
  until an operator sets it up.

  Hardening that ships with it (the review of the first draft):
  - **Only under container isolation, and only with API auth on.** Object
    storage holds the AWS admin key, so it reports unavailable (`isolation` /
    `auth-disabled`) under `isolation: none`, where a PM2 app inherits the
    platform's environment. A PM2 app also no longer inherits the platform's
    `DROP_`/`AWS_`/`CF_` environment at all (see Upgrading).
  - **Destroying a bucket is dashboard-only.** Detaching, or deleting an app
    (or group) that holds a bucket, requires an interactive dashboard session
    and `?confirm=<name>`, checked server-side before anything is stopped. Every
    API key (the CLI's included), OAuth token and agent token is refused, so
    `drop remove <app>` on such an app prints that it holds a bucket: use
    `--keep-data` to delete the app and keep the bucket, or delete it from the
    dashboard to destroy the bucket. An unreadable allocation store answers 503
    rather than asking. The dashboard dialogs say so and send the confirmation.
  - **A delete retires the record before touching AWS.** The allocation is
    moved off the app's name first, the IAM key is revoked, and the bucket is
    drained in the background rather than while the DELETE waits. Records carry
    the owner and the app's creation time, and are never reused by another app
    of the same name. The delete route holds the app against concurrent
    attach/detach.
  - **`keepData` keeps only the bucket.** Its IAM key and user are deleted, and
    kept buckets still count against the owner's cap. Admins can list and
    destroy them: `GET /admin/object-storage/retired`, `DELETE
    /admin/object-storage/retired/:id`.
  - **A half-finished detach is recorded and finished.** The key is revoked and
    that is persisted; attach is refused until the detach completes; a
    single-flight background sweep drains the bucket only while the owner's
    intent is still `detached`; shutdown waits for it.
  - **Backup and restore include the allocation store** (`object-storage.json`).
    The AWS admin credential is deliberately left out, since it would sit in
    the archive next to `encryption.key`; `drop restore` tells you to re-enter
    it. A boot warning flags apps that are attached with no allocation.
  - The allocation store is safe against app names like `constructor`; teardown
    refuses any bucket or IAM user whose name DROP did not generate (an empty
    user name would make IAM act on the caller's own keys); attach waits for the
    new IAM key to be accepted before restarting the app; the AWS-credentials
    guard also covers `AWS_REGION`, `AWS_SESSION_TOKEN`, `AWS_PROFILE`,
    `AWS_ENDPOINT_URL` and `AWS_ENDPOINT_URL_S3`.

### Changed

- **An in-place redeploy under PM2 no longer emits `app:stopping` / `app:stopped`.**
  It now replaces the old process the way a restart and the Docker runtime
  already do, so a tenant webhook subscribed to `app:stopped` no longer fires
  on a redeploy. A restart or in-place redeploy now also fails visibly if the
  old process is still present after it was removed, instead of recording a
  success over the survivor. Detaching a service counts any runtime state
  other than stopped or errored as live, so a crash-looping app is stopped
  before its data is removed and restarted afterwards.

### Fixed

- **Object storage now uses the platform's own root (#301).** Its credential
  and allocation stores were located from the `DROP_ROOT` environment
  variable, so a platform started with `--root` (and every test platform)
  read and wrote a different store from the one the admin routes used. They
  are now bound to the platform's root at boot. The IAM user DROP creates per
  app now carries the same random suffix as its bucket
  (`drop-<prefix>-<app>-<suffix>`), so a recreated app can never collide with
  a user still waiting to be removed.
- **Two apps' domain routes can no longer overwrite each other (#377).** An
  app's route was identified by a name built from the app and the hostname,
  and because app names may contain dashes, two different apps (`shop` serving
  `www.example.com` and `shop-www` serving `example.com`, for example) could
  end up with the same name, so one app's route silently replaced the
  other's. Each route now keeps its own name, and DROP refuses, with a
  warning, to replace a route that belongs to another app.
- **GitHub push webhooks no longer show as failed (#382).** GitHub waits only
  10 seconds for a webhook to answer, and a redeploy's fresh clone can take
  longer, so deliveries were marked failed even though the redeploy ran. The
  webhook still checks the signature and finds the matching apps before it
  answers, then answers at once with `redeploying` for each app and runs the
  redeploys in the background. A redeploy refused after that point (a quota or
  disk limit, for example) is now reported in the server log, not in GitHub's
  delivery view.

## [1.7.1] - 2026-10-26

A security release. Ownership of apps and monorepo groups is enforced more strictly; read the Upgrading notes before taking it if other accounts deploy to your server.

### Security

- **A container could adopt another account's monorepo apps.** Each monorepo
  child now records the container that created it, and a different container
  naming the same `group:` is refused. Group and child names are compared
  ignoring case for a container owned by a non-admin, so `EZS` no longer slips
  past `ezs`. Children from before this change are recorded on the first
  expansion after upgrading; a non-admin container registered after the apps it
  names is refused rather than recorded.
- **Creating an app could land over an existing folder.** For non-admin
  creates, an upload or git deploy to a name whose folder already exists is now
  refused. A new app name can no longer equal an existing group or a recorded
  container name, or differ from an existing app only in case, and the children
  a non-admin's monorepo container creates are held to the same rule.
- Inside the running server, a git deploy and an upload to the same new name
  can no longer run at once, an upload to a git-deployed app is refused
  even when it skips the route, and a failed upload no longer leaves a
  registered app behind.

### Changed

- **`POST /api/v1/apps` (registering a server folder) now requires an admin.**
- **Git deploy refuses repo-derived names that are not valid app names**, such
  as one containing a dot. Pass `name` to choose a different app name.
- A `group:` or `name:` in `drop.yaml` that is blank (spaces only) is now
  rejected.

### Upgrading

- **Watch the first boot log for `possible takeover` and group-ownership
  warnings** (the `MONOREPO` source). Each names a group child, its container
  and both owners. If the owners differ and that is not intended, an admin
  should review the named container, then reassign or remove it. Nothing is
  changed automatically.
- A container is trusted only while it has no owner (folder-dropped) or its
  owner is an enabled admin user or a live admin API key. A container refused
  with "already has apps this container did not create" needs an admin to
  re-own it, or its group to be redeployed under an admin.

## [1.7.0] - 2026-10-26

The agent-surface release, plus Node 22 and steadier deploys.

Agents get a machine-readable OpenAPI description, a limits endpoint, deploy
status over SSE, and MCP tools to verify a deployment, roll back, and read live
resource use. Rollback and zero-downtime redeploys arrive for apps that declare
a `healthCheck`. Under `isolation: docker`, Node apps move to Node 22. And a
DROP restart no longer takes monorepo apps down: unchanged children stay
running, and a redeploy that finds every build slot busy now waits its turn
instead of failing.

**Read the Upgrading section if you run `isolation: docker`, or have an app
that declares a `healthCheck`.**

### Upgrading

- **`isolation: docker` only: Node apps move to Node 22.** Every running app
  under docker isolation is recreated once on the first boot, and Node apps
  reinstall their dependencies for Node 22. A stopped Node app whose
  dependencies were built for Node 20 is refused a start (409) until it is
  redeployed. Check that each Node app installs on `node:22-slim` first; the
  Changed entry below shows how.
- **Apps that declare a `healthCheck` switch to zero-downtime deploys** on
  their next deploy, which runs the old and new versions side by side for a
  moment. An app that holds a single-writer lock (a SQLite file, a job runner
  that must not run twice) should opt out with
  `deploy: { strategy: in-place }`.
- **`DROP_MAX_CONCURRENT_BUILDS` now takes effect.** The builder used to ignore
  it and always allow 3. If you set it, your value now applies, and `0` means
  no limit.
- **Monorepos: the first restart after upgrading still rebuilds each child
  once** (with boot reconcile `on`), to record what it was built from. Later
  restarts leave unchanged children running.

### Added

- **Object storage, operator side (#301).** An admin can now configure S3
  object storage in their own AWS account: `PUT
  /api/v1/admin/settings/object-storage` (enabled, region, bucket prefix),
  `PUT`/`DELETE /api/v1/admin/settings/object-storage/credential` (the AWS admin
  key pair, write-only and encrypted at rest; `DROP_S3_ADMIN_ACCESS_KEY_ID` /
  `DROP_S3_ADMIN_SECRET_ACCESS_KEY` override it and are never persisted),
  `POST /api/v1/admin/object-storage/test`, and an `objectStorage` block in `GET
  /api/v1/admin/settings`. Behind it, a provisioner creates one private bucket
  per app plus an IAM user whose only permissions are that bucket, and tears
  both down (every object included). Off by default: turning it on lets DROP
  create resources that bill to the operator's account. AWS only, with no
  endpoint setting, so the admin key cannot be redirected to another host.
  Attaching storage to an app is the next change. See `docs/OBJECT-STORAGE.md`
  for the admin credential's IAM policy.

- **Custom domains you can verify, from the dashboard, API or an agent (#302).**
  Setting a custom domain (`PUT /api/v1/apps/:name/domain`, the dashboard's
  Domains tab, or the new `custom_domain` MCP tool) now returns the exact DNS
  record to create — a CNAME to the app's own hostname, or A/AAAA records to
  the platform's addresses for an apex. `GET /api/v1/apps/:name/domain` reports
  the domain, those records, whether DNS points here yet and the certificate;
  `POST /api/v1/apps/:name/domain/verify` (poll it — it is idempotent) checks
  DNS and, once the domain resolves to this platform, routes it so Caddy
  obtains its certificate. The platform finds its own addresses by resolving
  its public host; set `DROP_PUBLIC_IPS` (comma-separated) on a box behind NAT.
  DNS results are reduced to booleans against the platform's own addresses and
  never echoed. Names under the platform's domain suffix are refused by every
  writer: the wildcard record makes them resolve here regardless, so DNS would
  prove nothing, and claiming one would squat a future app's hostname.

- **Rollback and promotion without downtime (#298, opt-in).** For an app on
  `deploy: { strategy: zero-downtime }`, `POST /apps/:name/rollback` (and the
  `rollback_app` MCP tool) now goes back to the app's previous release, and
  promoting a held build goes to that build's release — both through the same
  cutover as a redeploy, so the current version serves until the other one
  answers, and stays if it never does. A rollback copies nothing (the previous
  release is already on disk), leaves the source folder as it is, and swaps the
  two releases, so a second rollback goes forward again. Such apps no longer get
  a rollback snapshot; apps that serve from their source folder keep the
  snapshot store unchanged. An app that opts out keeps its last release as its
  rollback target until its next snapshot replaces it. The rollback responses
  say which one they used (`source` / `rollback_source`: `release` or
  `snapshot`), and the disk-ceiling sweep drops a previous release, as it does
  a snapshot, before it would park the app.

- **Zero-downtime redeploys (#298, opt-in).** A running app on
  `deploy: { strategy: zero-downtime }` is now redeployed without dropping
  requests: the new release starts beside the old one on a second port, must
  answer HTTP below 500 (on its `healthCheck` path when it declares one), and
  only then does Caddy switch to it; the old instance is removed after a drain
  window (`DROP_CUTOVER_DRAIN_MS`, default 10 s). A new version that never
  becomes ready is discarded while the old one keeps serving, untouched, and the
  deploy fails with the new `READINESS_FAILED` error code. Apps that do not
  listen on a port, declare a fixed `port:`, or (on a `localhost` domain) are
  depended on by other apps fall back to stop/start. Caveat: an app with granted
  control-plane capabilities gets a fresh `DROP_API_KEY` per start, so the old
  instance's key stops working during the drain.

- **Release directories for zero-downtime deploys (#298, opt-in).** An app
  whose `drop.yaml` sets `deploy: { strategy: zero-downtime }` is now built into
  its own directory per deploy, `data/releases/<app>/<deployId>/`, and run from
  there — so a build no longer rewrites `node_modules` and the build output
  underneath the process that is serving. The source folder keeps its role
  (uploads, `git pull`, the watcher and `drop.yaml` all stay in
  `webapps/<app>`). The previous release is kept and older ones pruned; a
  failed build or start discards the new release and leaves the serving one
  alone; restarts and rollbacks work on the current release; removing the
  opt-in goes back to in-place and deletes the releases. Apps that do not opt
  in are unchanged. A redeploy still stops before it starts — the traffic
  cutover that removes that gap is the next step.

- **MCP `rollback_app` tool.** The agent-side of per-app rollback: undoes the
  last `deploy_files` or git redeploy of an app the caller may deploy to (a
  read-only grant cannot), with no rebuild. Both the text and the structured
  result state what was not restored — the database above all — and point at
  `verify_deployment` next.

- **Per-app rollback (#296).** Before an upload or git redeploy overwrites a
  running app, DROP keeps a copy of the tree that was serving — build output
  and dependencies included — under `data/rollback/<app>/`.
  `POST /api/v1/apps/:name/rollback` puts it back and restarts the app on its
  port without rebuilding; `GET` on the same path says whether one exists. It
  behaves identically under PM2 and Docker, because both run an app straight
  from its directory. It restores **code only**: the response lists what it
  does not restore (database, Redis, app data, secrets, environment) rather
  than implying a time machine. One snapshot per app (the last good), taken
  only when it fits under the per-app disk ceiling with room for the app's
  data; the ceiling sweep charges it to the app and drops it before it would
  park one. Manual only — there is no automatic rollback on a failed health
  check. Folders dropped straight into `webapps/` are not captured.

- **`GET /api/v1/openapi.json` — a generated OpenAPI 3.1 description (#297).**
  Built from the mounted route table rather than written beside it, so it
  cannot list a route that is not served or miss one that is. Each operation
  carries its security requirements and an `x-drop-min-role`, read off a tag
  every auth middleware now carries and matched to routes by Hono itself, so
  method-scoped and route-level floors are included. Operations with no
  middleware floor are marked `x-drop-auth: handler` rather than declared
  public. Request and response bodies are not described yet. A new test fails
  when a route is mounted with no role floor and is not on a reviewed list —
  `setupRoutes` has no default-deny, and nothing noticed that before.

- **A test fails when the published agent surface drifts from the code (#303).**
  `src/api/mcp/published-surface.test.ts` holds the MCP tool list, the REST
  `ErrorCodes` and the deploy `error_code` values that drop-site's `llms.txt`
  publishes, and checks each against the code in both directions — the
  registered tools are captured from `buildMcpServer` itself. A failure names
  what drifted and the drop-site file to update alongside this one.

- **Deploy status streams over SSE (#299).** `GET /api/v1/deploys/:deployId/stream`
  emits an `episode` event each time a deploy's stages or status change and one
  `end` event at a terminal status (or a park/hold, which never reaches one),
  then closes itself and releases its subscription. Because a `202` from
  `POST /apps/:name/source` carries `acceptedAt` but no deploy id,
  `GET /api/v1/deploys/stream?app=<name>&since=<acceptedAt>` follows the same
  deploy from acceptance, with the correlation the MCP deploy tools use. Same
  owner-snapshot ownership rule as `GET /deploys`; a foreign and a missing
  deploy are indistinguishable on both routes.

- **MCP: a refused deploy is now machine-readable (#292).** `deploy_files` and
  `deploy_from_git` refused by the deploy quota or the failure breaker used to
  return only a sentence. They now also return `structuredContent` with
  `error_code` (`QUOTA_EXCEEDED` / `GUARDRAIL_TRIPPED`), the static `hint`, and
  `retry_after_seconds`, so an agent can wait and retry without parsing prose.
  The text content is unchanged for clients that render only text.

- **`GET /api/v1/limits` — read your headroom before spending it (#293).** One
  `readonly` call returns every guardrail that can refuse the caller's next
  deploy, with current usage: the hourly deploy quota (per principal and per
  owning user, with when each window frees a slot), the failure breaker (the
  new-app window, the owner backstop, and any of the caller's own apps with
  failures on the board), live ephemerals against their cap, the app count, and
  the per-app disk ceiling. Strictly per-caller — an admin sees their own
  figures, never the fleet's — and it reports no host facts. It reads through
  new side-effect-free `peek` methods, so observing a limit never prunes or
  expires it.

- **MCP `verify_deployment` tool (#295).** Probes one of the caller's running
  apps with a single bounded HTTP GET and returns `ok`, `status_code`,
  `latency_ms` and `probed_url` — the follow-up a `succeeded_unverified` deploy
  was missing, and now its first `next_actions` entry. The target is always
  127.0.0.1 plus the app's own assigned port (both isolation modes); only the
  path is caller-chosen, held to the same allowlist as drop.yaml's `mcp.path`,
  defaulting to the app's `healthCheck`. The body is never returned and
  redirects are not followed. Foreign and missing apps get the same not-found.

- **MCP `app_status` reports live memory, CPU, uptime and restarts (#294)** for
  a running app the caller owns, from one runtime stats call (never the
  fleet-wide one). When the runtime cannot measure them — including the docker
  adapter's `{cpu: 0, memory: 0}` fallback — the fields are omitted rather than
  reported as zero, so an agent is never told a crashed stats call means "idle".

- **Settings → Platform, for the toggles that had no dashboard control.** App
  sharing, guest invitations, the SQL console and the outbound-mail relay all
  shipped with an API endpoint and no way to reach them, so turning any of them
  on meant `curl` with a hand-extracted token — most of the sharing program was
  effectively unreachable that way. Each switch carries its consequence beside
  it rather than in a doc: enabling app sharing warns if the access gate is off,
  guest invitations say they need a mail relay, and the SQL console states the
  catalog exposure that makes it admin-only. The mail card covers host, port,
  TLS, username and from-address, a write-only relay password, and a test send.

- **Guest invitations, and revoking them, on the admin Access tab.** An admin
  viewing an app gets the governance tab, never the owner's share panel, and the
  invite-by-email control lived only on the latter — so switching guest invites
  on left the operator who did it unable to invite anyone except with `curl`.
  The tab now invites, lists the guests you invited with Resend and Revoke, and
  counts the ones it cannot list (someone else's invitees, or all of them while
  the share read is refused) so an unreadable answer is never rendered as
  "nobody". The list and its Revoke controls stay reachable when app sharing is
  switched off, matching the API's own rule that disabling a feature must not
  remove the lever for taking access away.

- **Sharing an app with a DROP account, on the admin Access tab.** The same gap
  as the invitations above, one control over: an admin could already grant
  access from the allow-list, but the share control — the one that records who
  granted it and can be taken back one entry at a time — lived only on the
  owner's panel, which an admin never sees. The tab now shares by username
  beside the invite field, lists the shares you made with Revoke, and reads both
  lists from a request it was already making. A share also ticks that person in
  the allow-list above, so the next “Update gate” cannot silently revoke the
  person you just shared with. The pieces both panels genuinely had in common —
  the platform-toggle refusal codes, the once-only invitation link and the grant
  rows — now live in one place instead of two copies that were already one
  refusal code apart.

### Fixed

- **A DROP restart no longer rebuilds unchanged monorepo children.** On every
  restart the watcher's first scan re-expanded each monorepo container, which
  re-copied every child (deleting a static child's build output) and rebuilt
  it. A static frontend served errors for as long as its build took, on every
  DROP deploy. With boot reconcile `on`, a child is now decided like any other
  app. If it is running and current (its runtime spec, dependencies, secrets
  and scopes are unchanged), and its service source and generated `drop.yaml`
  match what it was last built from, the restart leaves it alone: its route
  and health checks are restored, and nothing is copied or rebuilt. Any change
  still rebuilds it, as does an explicit redeploy. The first restart after
  upgrading rebuilds each child once and records its fingerprint; `off` and
  `observe` modes behave as before.
- **The monorepo symlink guard could be bypassed by the service's path.** The
  check that refuses a service source containing symlinks matched its exclude
  list against the absolute path, so a service (or `DROP_ROOT`) under a folder
  named `build` or `dist` skipped the scan entirely. It now matches relative
  paths, like the copy does. A child folder that is itself a link is also
  refused.
- **A redeploy refused by the build limit was never retried.** When more apps
  rebuilt at once than `DROP_MAX_CONCURRENT_BUILDS` allows (for example the
  boot reconcile after an image change), a redeploy that found no free build
  slot was recorded as a failed build and nothing tried it again. A monorepo
  child whose source had just been re-synced was left without its build output
  and served errors until someone redeployed it by hand. A redeploy now waits
  for a free slot, in arrival order, without changing anything first: the old
  version keeps serving and the status is untouched until the build starts. It
  is dropped only if, while it waited, the app was stopped or removed, a
  backup began, or a git pull or upload started. The builder also now honours
  `DROP_MAX_CONCURRENT_BUILDS`; it always used 3 before.
- **The dashboard/API custom domain was never routed (#302).** `customDomain`
  was stored and shown as the app's URL, but only `drop.yaml` `domains` ever
  reached Caddy, so that link served nothing and no certificate was issued. It
  is now routed once verified (above), under the same cross-tenant ownership
  and reserved-host guards as `drop.yaml` domains. Changing or clearing a
  verified domain removes its route. Values already stored stay unrouted until
  they are verified, so nothing starts requesting certificates for domains
  whose DNS never pointed here.

- **Download an app's source (#315).** `GET /api/v1/apps/:name/source`, and a
  **Source** button on the app page, return the app's source folder as a
  `.tar.gz` — so an app that only ever existed on DROP (deployed by an agent
  with `deploy_files`, or uploaded from a machine that is gone) can be saved to
  a git repository or anywhere else. Files sit at the archive root, the shape
  `POST /apps/:name/source` accepts, so a download can be edited and uploaded
  back. `node_modules`, `.venv` and `.git` are left out (a git-deployed app's
  `.git/config` can hold the clone credential). Symlinks are archived as links
  and never followed, so a link in a git-deployed tree cannot turn a download
  into a read of the host; an archive containing one will not upload back
  as-is, since uploads refuse symlinks. For the app's owner or an admin, with a
  session or API key; refused for agent credentials, for readonly tokens, when
  authentication is disabled, and — for a non-admin — when the app's recorded
  path is outside the webapps directory. Shares the upload rate-limit bucket.

- **Concurrent route changes can no longer drop a route from the Caddyfile.**
  Every route change rewrites the whole file from a snapshot of the routes, and
  two overlapping rewrites could land in the wrong order, the older snapshot
  winning and the newer route vanishing from disk until the next change. The
  router now serializes its writes, each computed from the routes as they are
  when its turn comes. It also gains `setUpstream`, which repoints an app's
  routes and reloads Caddy immediately, reporting whether Caddy accepted it —
  the first step of zero-downtime redeploys (#298).
  The Caddyfile is now also written atomically, so Caddy's reload path or a
  Caddy restart can never read a half-written (or truncated-to-empty) file.

- **The SQL console's refusal pointed at a Settings page that did not exist.**
  It told an admin to "enable it in Settings" while no such control had been
  built. It now names the tab that exists.

- **A first guest invitation on a platform with no mail relay destroyed its own
  link.** The invitation secret exists in plaintext exactly once, in the
  response to the request that mints it, and is returned only when no mail was
  sent. The share panel checked the gate-application error before that field, so
  a response carrying both — the ordinary shape of a first invite on a
  relay-less box — reported "invited" and dropped the only credential that would
  have admitted the person. Nothing stores it, so it could not be recovered.

- **The share panel claimed it had copied an invitation link when it had not.**
  A dashboard served over plain HTTP has no clipboard API, which is exactly the
  kind of box that sees these links; the copy silently did nothing and said it
  had worked. It now reports the failure and tells you to copy by hand.

- **An invitation link stayed on screen after switching to another app.** The
  app detail page does not remount on a name change, so a live single-use
  credential minted for one app was rendered under another app's heading.

### Changed

- **Node apps now run on Node 22 under `isolation: docker`.** The tenant image
  moves from `node:20-slim` (end of life) to `node:22-slim`, digest-pinned;
  static and SPA apps build in it too. On the first boot of this release every
  running app under docker isolation is recreated once, and Node apps
  reinstall their dependencies on Node 22: `node_modules` now record the Node
  they were built for, and a tree built for Node 20 is reinstalled rather than
  reused, so native addons are recompiled. Starting a stopped Node app whose
  dependencies were built for Node 20 is refused with a 409 until it is
  redeployed (a redeploy of a stopped app now rebuilds it), and rolling back
  to a snapshot or release from before the upgrade is refused the same way
  until the app's next deploy creates a new one. `node:22-slim` has no
  compiler toolchain, so a native addon without a Node 22 prebuild fails to
  install.

  **Upgrading:** check each Node app installs and starts on
  `node:22-slim` first, e.g.
  `docker run --rm -v "$PWD":/app -w /app node:22-slim sh -c 'npm ci && npm start'`
  on a copy of the app. Under `isolation: none` nothing changes until the host
  Node is upgraded.

- **Zero-downtime is the default for apps that declare a `healthCheck` (#298).**
  An app whose `drop.yaml` sets `healthCheck` and no `deploy.strategy` is now
  built into release directories and redeployed, rolled back and promoted
  through the zero-downtime cutover — its declared path is what the cutover's
  readiness gate probes. Every other app is unchanged. Opt a single app out
  with `deploy: { strategy: in-place }`, or turn the default off for the whole
  platform with `DROP_ZERO_DOWNTIME_DEFAULT=false` (explicit opt-ins still
  apply). Monorepo children stay in place: their generated `drop.yaml` now
  says so explicitly. An existing app moves over on its next deploy; its first
  zero-downtime redeploy still has to prove the new version answers
  `healthCheck` below HTTP 500, or the deploy fails as `READINESS_FAILED` and
  the old version keeps serving.

## [1.6.0] - 2026-08-30

A hardening release, plus two things you can see.

Most of this closes work that earlier releases deliberately deferred with a
written reason rather than a TODO: container isolation's second tier, the
control plane's reachability from tenant containers, a backup that holds the
deploy pipeline still, and a production deploy that can put the previous release
back when the new one fails its health check. The two visible additions are a
read-only SQL console in the database panel and, for apps behind the access
gate, a page that retries itself instead of a blank tab while the platform
restarts.

**Read the Upgrading section before you take this if you run
`isolation: docker`.** Two of the container changes will stop an app that was
relying on behaviour that was never promised. On the default `isolation: none`
nothing breaks — you get one forced redeploy and the rest is additions.

### Upgrading

- **Every app is redeployed once on the first boot after this**, under both
  isolation modes. Four container-policy values (pinned image digests, the
  read-only root filesystem, the tmpfs set, and the data-dir mount point) join
  the fingerprint boot reconciliation compares, and that fingerprint is hashed
  for every app rather than only containerised ones. Folding them in is the only
  way any of them reaches an app that is already running — without it the
  hardening would apply to new apps only, which looks like success on a fresh
  box and like nothing at all on a real fleet. Expect one more redeploy each
  time a base-image digest is refreshed.
- **`isolation: docker` only — an app that hardcoded its data directory's host
  path breaks.** The persistent data directory now mounts inside the container
  at `/data` instead of at its own host path, so the host's directory layout is
  no longer published to every tenant. `DROP_DATA_DIR` is rewritten to match, so
  an app that reads the variable — the documented contract, and what the deploy
  log tells every author to do — is unaffected.
- **`isolation: docker` only — an app that writes outside `/tmp` and its data
  directory breaks.** The container root filesystem is read-only now. `/tmp`,
  `/run`, `/var/run` and `/var/cache/nginx` come back as size-capped `noexec`
  tmpfs, which covers what language runtimes and nginx actually write.

### Added

- **A read-only SQL console in the database panel.** Run a query against an
  app's own database from the dashboard. **Admin-only, and off until an admin
  turns it on** — not caution about a new feature: PostgreSQL's shared catalogs
  are world-readable and no privilege setting closes them, so anyone who can run
  arbitrary SQL can list every database and role on the server. Writes are
  refused by the server rather than by inspecting the query text — every
  statement runs in a read-only transaction, which is the only thing that stops
  a `SECURITY DEFINER` function an app created from writing as its owner — and
  the row cap is a server-side cursor. Each query is recorded in the activity
  log: who and which app, never the SQL itself, since a query can contain the
  very secret an audit trail exists to investigate. Newly provisioned databases
  also get a `temp_file_limit` so one query cannot fill the shared disk; older
  ones keep the timeout and memory bounds until reprovisioned.
- **Read-only container root filesystems, pinned base images, and a fixed data
  mount.** The Tier B isolation work that was deferred in June, for boxes that
  will host untrusted tenants. Base images are pinned by index digest, so two
  DROP installs pulling "the same" image on different days now run the same
  bytes; `DROP_DISABLE_IMAGE_PINNING=true` falls back to tags for an operator on
  a private mirror. See `docs/DOCKER-ISOLATION.md`.
- **The control plane is closed to tenant containers.** DROP's API is reachable
  from the container bridge, because an app granted control-plane capabilities
  calls it there. Every OTHER container could reach it too. `DROP_API_HOST`
  makes the bind an operator decision (`127.0.0.1` is right for anyone with no
  capability-holding apps), and a request arriving from the bridge is now
  refused the credential-guessing endpoints, the credential-minting ones, the
  browser-facing authorization flows and the dashboard.
- **`userns-remap` is offered and reported.** `install.sh --userns-remap`
  enables it; opt-in, because on a running box it stops every container,
  invalidates image storage, and changes which host UID a bind-mounted data
  directory must be owned by. DROP now says at startup whether the daemon
  actually provides it — without that, "Tier B shipped" reads as a guarantee the
  platform cannot make on its own.
- **`drop backup` holds the deploy pipeline still while it runs.** Each write
  was already atomic, but the file stores and the databases were not guaranteed
  to describe the same moment — a deploy landing mid-backup could leave the app
  state file from before it and the per-app config from after. `--no-quiesce`
  opts out. The pause is a lease with a ceiling, so a backup killed mid-run
  cannot leave the box refusing deploys.
- **The isolation mode is visible in Settings.** The single biggest behavioural
  switch on the platform was inferable only from the process environment or from
  an app's symptoms. Reported read-only, with what to change and that a restart
  is required — the app runtime is selected once at startup and cannot be
  swapped while running.
- **Deploys can roll themselves back.** The production deploy script is a file
  in the repository now, shellchecked and smoke-tested in a container before it
  ever runs for real, instead of a script embedded in a CI workflow where a
  single apostrophe once truncated it mid-deploy and left the service stopped.
  It snapshots the previous release first and restores it — code *and*
  dependencies — if the new one fails its health check. `scripts/deploy/rollback.sh`
  covers the case a health check cannot catch: a deploy that comes up fine and
  is found bad afterwards. See `docs/DEPLOY-ROLLBACK.md`, which is explicit
  about what a rollback does **not** undo.

### Fixed

- **Secret changes were never written to the audit log.** The audit rules
  described secrets at a URL this API has never served, so in practice no
  request had ever matched them. Webhook, certificate-renewal and
  database-panel activity is now recorded too — the surfaces where "which
  credential did this?" is the first question after a leak.
- **An audit entry recorded whatever address the caller claimed.** The audit log
  kept its own copy of the client-address logic and read the first
  `X-Forwarded-For` entry, which is the value the client sent rather than the
  one the reverse proxy appended. The same defect was fixed in the rate limiter
  in 1.5.0 and missed here, so the one field a forensic record cannot afford to
  take on trust was attacker-controlled.

### Changed

- **A `drop.yaml` that does not parse can now refuse the deploy.** A malformed
  manifest was discarded whole and silently: a typo in a secret name meant the
  app declared no secrets, the preflight found nothing missing, and it started
  unconfigured — which is what that preflight exists to prevent. Off by default
  (`DROP_STRICT_MANIFEST=true`), because turning it on refuses to start any app
  already carrying a malformed manifest, and the deploy log names them first.
- **A gated app now shows a retrying page, not a blank tab, while DROP
  restarts.** The access gate asks DROP's own API on every request, so a
  platform deploy takes every gated app down for that window while ungated apps
  keep serving. Measured, the visitor used to get an HTTP 502 with an empty body
  and no content type; they now get a page saying the app is temporarily
  unavailable, with `Retry-After`, that reloads itself and lands them back in
  the app once DROP returns. It still fails closed — the page fires only on the
  status codes an unreachable upstream produces, so a real refusal is untouched,
  and it serves no tenant content. The underlying coupling is unchanged: plan
  gated apps' maintenance windows around platform deploys.

## [1.5.2] - 2026-08-30

A patch about what a deploy log tells you, and about output that was being
thrown away. Two reports drove it, and both diagnosed the platform from a log
that had omitted the one fact that would have corrected them: an app author
concluded DROP had no durable storage at all (it has always injected
`DROP_DATA_DIR`), and read a refused connection to port 5432 as a startup-order
bug (the bundled server has never listened there). The log now opens by naming
both. The rest is captured output that existed and could not be read back —
first-boot lines printed before the log follower attached, and a previous
deploy's output that vanished with its container. Nothing here changes
configuration; upgrading needs no action.

### Changed

- **A deploy log now opens by saying where the app can write.** Persistent
  per-app storage has always existed — `DROP_DATA_DIR` is injected into every
  app and bind-mounted read-write — but it was discoverable only by reading the
  environment, and a failed write to the read-only source directory pointed at
  the path rather than the mount. One app author concluded the platform had no
  durable storage at all, shipped uploads to `/tmp`, and planned to take on S3.
  Every deploy log now names the directory, its `DROP_DATA_DIR` env var, and the
  fact that it survives redeploys; under Docker isolation it also says the source
  directory is read-only. (#238)

- **A deploy log now also names the database variables.** The same report that
  could not find `DROP_DATA_DIR` also read `ECONNREFUSED 127.0.0.1:5432` as
  "DROP starts apps before Postgres is ready". Postgres was ready — DROP has
  never listened on 5432 (the bundled server defaults to 5433 to avoid colliding
  with a host install, and under Docker isolation apps reach it over a unix
  socket rather than TCP at all), so an app building its own connection from
  defaults was refused correctly and told nothing useful. The deploy log now
  names `DATABASE_URL` and the `PG*` variables up front. (#238)

### Fixed

- **First-boot output is no longer lost under Docker isolation.** The follower
  that copies container output into DROP's own log files attached with
  `tail: 0`, and it attaches after the container has already started — so
  anything printed in that gap was never captured at all. A one-time admin
  password printed on first boot is exactly what lands there. Measured against
  Docker 28.3: a container printing a secret at startup, followed 700ms later,
  missed it at `tail: 0` and captured it at `tail: 'all'`. It now follows from
  container start. (#264)

- **A deploy that outlives the MCP wait budget now returns its `deploy_id`.**
  After ~120s the reply said only "still building, call app_status" — and since
  `get_deploy_logs` looks a deploy up by that id and cannot disclose which ids
  exist, while `app_logs` never reads build output, a slow monorepo or cold
  container build had no supported way to read its own output. The id was never
  missing: the poll loop already read the correlated episode and discarded it at
  the deadline. When no episode has correlated yet the message stays id-less
  rather than naming a previous deploy's. (#265)
- **A deploy's log output no longer dies with its container.** Under Docker
  isolation the logs API, the CLI, the dashboard and the MCP `app_logs` tool all
  read the running container, so once a redeploy destroyed it the previous
  deploy's output came back as an empty string — indistinguishable from an app
  that had simply been quiet. When the container is gone the DROP-owned log
  files are now read instead, with the same `[out] `/`[err] ` prefixes the
  dashboard's stream filter splits on. The container is still preferred while it
  exists: it retains the opening window of the first run, which the file capture
  can miss, and preserves the stdout/stderr interleaving two separate files
  cannot. (#264)

## [1.5.1] - 2026-08-29

A dashboard-only patch. One malformed API response could replace an entire page
with the error boundary at mount — not the panel that made the call, the whole
page, header and tabs and every action button with it. Nothing on the server
changed, and upgrading needs no configuration.

### Fixed

- **The app page white-screened on a degraded API response.** When the secrets
  endpoint returned an array instead of `{ keys: [...] }`, `data.keys` resolved
  to `Array.prototype.keys` — a function, so the `?? []` default never fired —
  and React called it as a state updater, throwing out of `basicStateReducer`.
  (#237)
- **The same array-versus-object assumption crashed six more pages.** A `{}`
  payload passes every `?? []` and `|| []` default, and a `length === 0` guard
  does not stop it either: `{}.length` is `undefined`, so the guard falls
  through to `.map()` on an object. The apps list, the deploy timeline, the git
  token list, the API keys tab, the activity log and the users page each went
  down that way; the access tab and two filtered lists are hardened alongside
  them. Verified against the real bundle: eight pages that failed on degraded
  shapes before the fix all render after it. (#237)

## [1.5.0] - 2026-08-28

Apps can now require a sign-in before anyone reaches them, owners can share an
app with a colleague, and a person with no DROP account can be invited to one
app by email. The dashboard was rebuilt on a real design-token system and is
usable from the keyboard throughout.

**Everything in the sharing program is opt-in.** `appSharingEnabled` defaults to
false, and an app with no policy behaves exactly as it did in 1.4.0 — upgrading
changes nothing until an admin turns something on.

### Added

- **App access gate.** An app can be put behind DROP sign-in, enforced at the
  proxy rather than by the app itself. The policy is `mode: 'drop-users'` with
  an explicit allow-list; the `mode` field is the seam a future identity source
  plugs into.
- **App sharing.** An owner can grant a colleague access to one of their apps
  without an admin round-trip, gated behind an admin-level toggle that is off by
  default.
- **Outbound mail.** An SMTP relay can be configured from Settings, with the
  password encrypted at rest and write-only over the API. Share notifications
  ride on it and ship default-off.
- **Guest access.** Someone with no DROP account can be invited to exactly one
  app by email and redeem a single-use invitation. Invitations expire, are rate
  limited per principal, and the mail body only ever contains the operator's own
  domain.
- **Dashboard: Overview and Activity tabs** on the app page. The deploy history
  was previously buried mid-scroll above the tab bar; it is now a destination of
  its own, and the tab bar sits directly under the header rather than reading as
  a footer.
- **Dashboard: per-row actions** on the apps list. Restart, stop, start and
  delete without opening the app first.
- **Dashboard: command palette.** Cmd-K (Ctrl-K off macOS) jumps to any page or
  any app.
- **Dashboard: a design-token bridge.** Every `.drop-ui` token is a Tailwind
  utility, with a lint guard so the hand-piped inline styles it replaces cannot
  come back.

### Changed

- The dashboard is keyboard-usable in places it previously was not: the confirm
  dialog traps focus and restores it, the tab bar is one tab stop with arrow-key
  navigation instead of one stop per tab, table headers are associated with
  their columns, loading states announce themselves, and hints that were
  mouse-only `title` attributes now appear on focus.
- Motion respects `prefers-reduced-motion`, which the dashboard previously
  ignored entirely.

### Fixed

- Two high-severity advisories in transitive dependencies (`js-yaml` quadratic
  CPU consumption, reached via pm2 and ts-jest) and one moderate
  (`protobufjs`, via dockerode). `npm audit` reports zero.
- A credential-invalidation test that could fail on a fast CI runner when a key
  was minted in the same millisecond as the suspension that should revoke it.

## [1.4.0] - 2026-08-22

Backing services can now be attached to and detached from a running app, from
the dashboard or the API, and everything the platform can attach is listed in a
searchable catalog.

**Detach destroys data, and the two services differ.** Postgres is dumped on the
platform host before the database and its role are dropped; that dump is an
operator-side artifact with its own retention window, not a restore button in
the dashboard. Redis is flushed immediately with no backup at all. The
confirmation dialog states which of the two you are about to do.

### Added

- **Extension catalog.** `GET /api/v1/extensions` lists every backing service
  and app type this build ships, with its availability on this instance
  (installed, disabled by configuration, or unsupported under the current
  isolation mode). A Catalog page in the dashboard makes the same list
  searchable and filterable. Availability is platform-scoped: per-app facts,
  such as whether a service is already attached or the owner's quota is full,
  come from `GET /api/v1/db/<app>`.
- **Attach a backing service.** `POST /api/v1/apps/<app>/services/<id>` (`<id>`
  is `postgres` or `redis`) provisions the service, records the choice, and
  restarts the app with its URL injected. The response names the injected
  variables but never their values. Available from an app's Database tab.
- **Detach a backing service.** `DELETE /api/v1/apps/<app>/services/<id>`
  deprovisions it and restarts the app without the variable, so it is genuinely
  gone rather than merely unused.
- **Attach and detach outrank `drop.yaml`.** The choice is recorded durably, so
  a redeploy cannot quietly undo it: without that, the next deploy would re-read
  `database: postgres`, or re-detect a Postgres client in `package.json`, and
  provision a fresh database straight back. Resolution order is
  `attach/detach > drop.yaml > auto-detection`. Once a service has been attached
  or detached for an app, that manifest key stops deciding the question for it,
  and re-attaching hands authority back. On an app deployed from a repository
  you do not own, this is what stops a stale upstream manifest re-provisioning
  against your quota.
- `GET /api/v1/db/<app>` also reports whether Redis is provisioned, the recorded
  intent per service, per-service quota state, and whether the app is ephemeral.
  A database recorded but missing on the server is now reported as a renderable
  state rather than an error, so the tab still offers its repair controls.

### Fixed

- **An app with a DROP-managed database can now be repointed at an external
  one.** Setting a `DATABASE_URL` secret was refused whenever a database was
  provisioned, on the grounds that the injected URL would override the secret
  anyway. With detach available that refusal became a lock-out: the data could
  be gone and the owner still could not supply their own URL. The gate now
  consults the recorded intent, so once a database is detached the secret is
  accepted. The published documentation claimed a provisioned database "cannot
  be handed back short of deleting the app", which detach makes untrue; it has
  been corrected.
- `pg_dump` is now bounded by a timeout and killed on expiry. A tenant holding
  an `ACCESS EXCLUSIVE` lock on its own database could otherwise make a dump
  wait forever, holding the platform's per-app lock until a restart.
- `DROP_PREDELETE_RETENTION_DAYS` no longer fails open. Any unparseable value
  disabled pruning entirely and kept full database dumps, plus their plaintext
  role-recreation files, forever.
- A failed Redis `FLUSHDB` no longer releases the logical database number. Two
  tolerated Redis blips could previously hand one app's keys to the next
  allocation.
- Pre-delete database dumps are attributed to their owner by location rather
  than by matching app names, so attribution survives the app's deletion and one
  owner's cleanup can no longer evict another's only surviving dump.

### Changed

- Platform-owned fields on an app's config (its recorded service intent, granted
  API scopes, ephemeral flags) are now written through a separate path from
  caller-supplied fields, and stripped from the general one.
- CI actions are pinned to commit SHAs with Dependabot configured to propose
  updates, build and test are defined once and shared by the CI and Deploy
  workflows, and the deploy artifact's digest is verified before it is shipped.


## [1.3.0] - 2026-08-14

A security fix in how `depends_on` reaches an app's environment, and support
for external databases through the encrypted secret store.

**Prioritise this upgrade if you deploy a `drop.yaml` you did not write** — a
third-party repository via `deploy_from_git`, or an agent-authored manifest. On
those paths the manifest author and the app owner are different people, and a
`depends_on` entry could overwrite any variable in the app's start environment,
the owner's own secrets included. A box that only ever deploys its operator's
own code was never exposed to the sharp half of this.

### Security

- **`depends_on` in `drop.yaml` could overwrite anything in an app's start
  environment.** Resolved dependency URLs were applied last, so a `depends_on`
  entry could name any variable and silently win — a platform value such as
  `DROP_API_URL` (redirecting where the app sends the scoped control-plane key
  DROP mints for it), a provisioned `DATABASE_URL` or `REDIS_URL`, **or any
  secret the app's owner had set**. The last of those is the sharpest: an
  overwritten secret also satisfied the required-secret preflight, because that
  check reads the merged environment — so instead of parking in `needs-config`,
  the app started with a session or signing key the manifest author chose.
  This matters most when deploying a third-party repository, where the manifest
  author and the app owner are not the same person.

  A `depends_on` entry may now only fill a gap in the environment, never
  overwrite an entry already in it. The collision is logged and that one
  injection is skipped, so an unrelated attempt cannot fail an otherwise valid
  deploy. The check compares against the environment actually assembled rather
  than a list of protected names, so a variable added in future is covered
  without anything to keep in sync. `depends_on[].env` values that are not
  usable environment variable names are skipped the same way — skipped rather
  than rejected during parsing, because a failed `drop.yaml` validation
  discards the entire manifest, which would both break already-deployed entries
  and disable the required-secret preflight that depends on the discarded
  `secrets:` block.

### Added

- **External databases can now be configured through the encrypted secret
  store.** Storing a `DATABASE_URL` secret (Supabase, Neon, RDS, an external
  MySQL) was refused outright, which left a plaintext `env:` entry in the
  tenant's own `drop.yaml` as the only way to point an app at one. It is now
  refused only when the app already has a DROP-managed database, whose
  injected URL takes precedence over any secret and would override it anyway.
  `PGHOST`, `PGPORT`, `PGUSER`, `PGPASSWORD` and `PGDATABASE` stay reserved,
  alongside `PORT`, `NODE_ENV` and `DROP_DATA_DIR`.

### Fixed

- **`database: true` silently discarded an app's `env:`, `secrets:` and
  `services:`.** The validator required `database` to be a string, so
  `database: true` failed validation and the whole manifest was dropped —
  while a second, unvalidated reader went on provisioning the database, making
  the loss easy to miss. `database` now accepts a boolean at the top level and
  per service, matching what the platform actually acts on.
- **A monorepo service's `database` declaration survives materialisation.** The
  generated child config was written with a truthy test, so `database: false`
  was dropped entirely rather than passed down. Note that `database: false`
  still does not decline a database — it falls through to auto-detection, as it
  always has. Making it a real opt-out needs a deprovision story first, since an
  app that already has a DROP-managed database cannot hand it back.

## [1.2.2] - 2026-08-13

One data-loss fix on the upload deploy path, and a dashboard fix.

**If you have ever deployed by upload, re-upload those apps after upgrading.**
Every release that has the upload path — 1.0.0, 1.1.0, 1.2.0 and 1.2.1 — can
write an uploaded file to disk with its opening bytes missing and still report
the deploy as successful. Upgrading stops it happening again; it does not
repair a tree that already landed short. Only a re-upload does, and a rebuild
does not: rebuilding from truncated source reproduces the truncated output.

**Checking is not a substitute for re-uploading, and a clean scan is not an
all-clear.** Which files are hit depends on chunk scheduling, so it varies per
deploy and a clean tree today says nothing about the deploy before it. The one
signal available finds only the extreme case — a small file losing its only
chunk and landing at zero bytes — and it will happily report clean on a tree
that lost 512 bytes off the front of a file, which is the ordinary outcome.
Measured that way on one fleet: the scan came back clean while an app on it had
been uploaded on the affected code. Use it to find damage, never to rule it
out:

```bash
sudo find /var/drop/data/webapps -type f -empty -not -path '*/node_modules/*'
```

**A running app is not evidence of a clean tree.** Extraction lands files over
the live app directory *before* the build is published, so when the truncation
breaks the build the corrupted tree is already on disk while the previously
built process keeps serving. A prebuilt static app is served as-is with no
install or build at all, so nothing there ever fails — a truncated asset is
simply served.

### Fixed

- **Uploaded files could land truncated, with the deploy reported as
  successful.** `extractTarball` attached a byte-counting `entry.on('data')`
  listener and then called `entry.pipe(ws)`. Attaching a `'data'` handler is
  what puts the stream into flowing mode, so the entry began emitting before
  `pipe()` had wired up the write stream, and every chunk in that window was
  counted and then dropped. The file landed missing a whole number of leading
  512-byte tar blocks. Nothing detected it: no warning, no error, and both
  `fileCount` and `bytesWritten` looked correct, because the byte count had
  counted precisely the bytes that never reached disk.

  Observed on a real 164-file upload: **12 files truncated by 512-10240 bytes,
  including a 2044-byte file written as 0 bytes.** The damage surfaces much
  later and points the wrong way — the build fails inside the uploaded
  application's own source with a parse error like `Unexpected "}"` on a file
  that now starts mid-token, naming a different file on each deploy. It reads
  as a bug in the customer's code.

  Byte accounting now sits inside the pipeline as a `Transform`
  (`entry.pipe(counter).pipe(ws)`) rather than on a side listener. Swapping the
  two statements is not sufficient and was rejected: it fixes content integrity
  but then under-counts, because the chunks `pipe()` consumes never reach a
  listener attached afterwards (measured ~7% low on the test archive), and
  `maxUncompressedBytes` is the decompression-bomb control — under-counting
  silently raises the real ceiling.

  Affects both upload entry points: `POST /api/v1/apps/:name/source` and the
  MCP `deploy_files` tool. Present since the upload deploy path first shipped
  (PRD-039), so every release before this one carries it.

  This is **not** the truncation 1.2.0 addressed, despite both being described
  as truncation. That one was about entries the tar parser *rejects*, which
  were silently dropped whole and are now fatal; its closing note about a
  stream cut off mid-way describes a case 1.2.0 explicitly left open. Here the
  entry arrives intact and the parser is perfectly happy — the bytes are lost
  between the parser and the file. Upgrading to 1.2.0 did nothing for it.

- **The dashboard's app list no longer blanks itself on every poll.** The
  polling hooks re-raised `loading` on each interval and the apps page gates
  its empty state on `!loading`, so a refresh cleared the list before repainting
  it — which read as "slow to load" at first paint and "refresh deletes
  everything" five seconds later. Both were the same bug.

## [1.2.1] - 2026-08-11

One security fix, and a correction to the note published with 1.2.0.

**Upgrading is not enough on its own — restart your static apps.** The nginx
config is regenerated from `buildStartSpec`, which runs on start *and* on
restart, so `drop restart <app>` (or the dashboard's Restart button, or the
MCP `restart_app` tool) applies the fix. A full redeploy is not required.

**Before restarting**, this tells you whether an app is exposed:

```bash
curl -o /dev/null -w '%{http_code}\n' https://<app>/.git/config   # 200 = exposed
```

**After restarting it reads 404 either way**, so it can no longer answer "was
I exposed, do I need to rotate a token?". That question is settled on the box,
and upgrading does not erase the evidence:

```bash
sudo grep -hE '^\s*url\s*=' /var/drop/data/webapps/*/.git/config | grep '@'
```

Any app listed there was cloned with a personal access token in its remote
URL. If it is also a **plain-root** static app (`outputDirectory` is the app
root, not `dist`/`build`), that token was publicly fetchable — **rotate it**.
The 404 stops the bleeding but does not un-publish what was already fetched.

### Security

- **A static app no longer serves its own dotfiles.** The generated nginx
  config now returns 404 for any path with a `.`-prefixed segment, at any
  depth, with `.well-known/` carved out. For a **plain-root** static app the
  document root *is* the app directory, so `try_files $uri` happily served
  `/.git/config` — the full repository history, and for an app cloned before
  1.2.0 the personal access token baked into it — and `/.env`. Measured
  against `nginx:alpine` before and after: `GET /.git/config` returned **200
  with the token in the body**, and now returns 404.

  This corrects the note published with 1.2.0, which named Caddy's
  `file_server` as the culprit. It is not: `staticPath` is never set, so that
  branch is dead code. Static apps are served by nginx in their own container
  and Caddy only reverse-proxies to it. The exposure was real, the component
  named was wrong.

  An **SPA is unaffected** — its root is `/app/<outputDirectory>`, so `.git`
  sits outside the document root. That asymmetry is why this went unnoticed:
  the SPA case, which is most apps, was always safe.

  Takes effect when the app's nginx config is next regenerated — a restart is
  enough, see the upgrade note above.

## [1.2.0] - 2026-08-09

Two security fixes that change behaviour, and the recovery path for a repo
that goes private after it was deployed.

**Read before upgrading — two compatibility breaks, both security-driven:**

1. **An upload carrying `.git` is now refused.** `tar -czf app.tgz .` from a
   working tree fails instead of silently deploying the repository's git
   metadata. Exclude it (`--exclude .git`), or deploy via `POST /git/deploy`.
2. **`gitSource.tokenId` is no longer returned below the admin tier**, and
   `gitSource.repoUrl` is normalized. Breaking for any script or agent that
   read `tokenId` from `GET /api/v1/apps/:name`.

### Security

- **Uploaded archives containing `.git` metadata are now rejected.** An
  archive with a `.git` path component — at any depth, case-insensitively —
  is refused with `reason: vcs_metadata` and nothing is extracted. Previously
  a tenant with the `user` role could upload a crafted `.git/` to
  `POST /apps/<app>/source`, where it overwrote the app's real one, and a
  subsequent `POST /git/redeploy/<app>` ran `git pull` in that directory **on
  the host** — never containerized in either isolation mode — so a poisoned
  `.git/config` (an `ext::sh -c …` remote URL, `core.fsmonitor`) executed
  arbitrary commands as the `drop` user, which is in the `docker` group and
  therefore root-equivalent.

  The guard reads the parser's resolved entry path rather than the raw tar
  header name, because a PAX extended header can override the path of the
  entry that follows it — a check against the header name would have closed
  nothing.

  **Behaviour change for hand-rolled clients:** `tar -czf app.tgz .` from a
  working tree now fails instead of silently deploying the repository's git
  metadata. Exclude it (`--exclude .git`), or use `POST /git/deploy` to
  deploy a repository. The MCP `deploy_files` tool rejects such paths before
  staging.

- **Dotenv files are excluded from a dashboard folder upload.** `.env`,
  `.env.local`, `.env.production` and the like are skipped (templates —
  `.env.example`, `.env.sample`, `.env.template`, `.env.dist` — still ship),
  and the upload panel lists exactly what it left out. For a static app the
  uploaded tree root is the web server's document root, so a shipped `.env`
  was fetchable at `/.env` on the public URL. Use the secrets API
  (`PUT /api/v1/secrets/<app>`) for values the app needs at runtime.

- **Personal access tokens no longer reach disk on either git path**
  (DROP-142). `git clone https://TOKEN@github.com/…` recorded the URL
  verbatim as `remote.origin.url`, so every app deployed from a private repo
  carried its PAT in cleartext inside its own directory — which is the served
  document root for a static app and is bind-mounted into the tenant's
  container under docker isolation. `gitPull` wrote the same value for the
  duration of a pull. Both now pass the token through a one-shot credential
  helper that reads it from the git child's own environment (never argv,
  which is world-readable via `ps`), scoped to `https://github.com` so a
  tampered remote URL cannot redirect the credential to another host.

- **Existing repositories are cleaned up on their next redeploy** (DROP-142).
  Closing the leak above does nothing for apps already on disk, and git
  *prefers* a credential embedded in the remote URL — so on exactly those
  apps the new helper would never fire. A redeploy now strips the userinfo
  from `remote.origin.url` before pulling. **Operator note:** an app that is
  never redeployed keeps the old value; grep for it with
  `sudo grep -hE '^\s*url\s*=' /var/drop/data/webapps/*/.git/config | grep '@'`.

  Not fully closed by this change: a plain-root static app still serves
  `/.git/config` — and its history — to the internet.

  **Correction, added in 1.2.1:** as published, this paragraph named Caddy's
  `file_server` as the component at fault. It is not — that branch is dead
  code, and static apps are served by nginx in their own container. The
  exposure was real and is fixed in 1.2.1; only the attribution was wrong.

### Added

- **A git credential can be attached to an app that already exists**
  (DROP-142). `POST /api/v1/git/redeploy/:name` takes an optional
  `{ "tokenId": … }`: absent leaves the app's stored credential unchanged,
  `null` clears it, a `git_…` id attaches or replaces one. Answers "a repo
  that was public and went private can no longer be updated" — the token was
  always stored by reference and re-read at redeploy, but nothing could write
  that reference after creation. The dashboard exposes it as a credential
  picker next to the existing Redeploy button on an app's detail page.

### Changed

- **`gitSource` is narrower for non-admin API consumers** (DROP-142).
  `GET /api/v1/apps/:name` no longer returns `gitSource.tokenId` below the
  admin tier, and `gitSource.repoUrl` has any userinfo stripped. The
  `gitSource` field itself stays present at every tier. Potentially breaking
  for a script or agent that read `tokenId` from an app record.

### Fixed

- **An archive whose entries the tar parser rejects no longer deploys as a
  partial tree.** node-tar runs non-strict here, so an entry with a bad
  checksum was silently dropped while extraction still reported success — and
  the destination was then pruned to match, deleting files that had gone
  missing. Any parser warning is now fatal (`reason: invalid_archive`), except
  the one node-tar emits for an archive with no entries at all, which still
  reports `empty_archive`.

  This closes the cases the parser *reports*. A tar stream truncated mid-way
  inside an otherwise-valid gzip wrapper is still extracted up to the
  truncation point, because node-tar signals nothing at all in that case —
  measured, and not something a warning-based check can reach.

- **Clearing a git credential actually clears it** (DROP-142). A clear is
  persisted before the pull rather than after it — otherwise the now
  unauthenticated pull fails against a private repo and the clear is
  discarded, leaving no way to detach a compromised token.

- **Git operations are pinned to the app's own repository** (DROP-142).
  They ran with only a working directory, so an app whose `.git` had been
  removed — by an upload deploy's prune, or a monorepo re-materialization —
  resolved to whatever repository existed *above* it and reported that
  repo's commit as the app's own.

- **Container CPU is no longer under-reported by the host core count**
  (DROP-143). The core count was derived from `percpu_usage`, a cgroup
  v1-only field. Under cgroup v2 — the default on current Debian and Ubuntu —
  Docker omits it and reports `online_cpus` instead, so the divisor fell back
  to 1 and every reading on the dashboard was the true figure divided by the
  number of host cores.

- **"Back to home" on the login and signup pages works again** (DROP-145).
  It linked to `/`, which since the site split resolves to the dashboard's
  own host, redirects to `/dashboard`, and sends a logged-out visitor
  straight back to `/login` — a closed loop. It now points at the marketing
  host, and renders nothing at all on a single-host install, which has no
  landing page to return to.

## [1.1.0] - 2026-08-09

The marketing site moves out of the platform, a `drop.yaml` field that was
accepted but never read starts working, and four fixes land — every one of
them found by running the site split, not by reviewing it.

### Added

- **`port:` in `drop.yaml` is now honoured.** It has always been an
  accepted, typed, validated field that nothing ever read, so an app that
  declared a port still got an arbitrary one and had no way to find out. It
  applies as a *preference*, never a claim: a port already held by another
  app, one outside the configured range, or the DROP API port itself falls
  through to normal allocation with a warning rather than failing the
  deploy. Useful wherever something outside DROP hardcodes the upstream
  port — a hand-written reverse-proxy host file, say. Check the app's
  actual port after declaring one.

### Changed

- The marketing site, docs and API reference now live in their own repo,
  deployed as a separate app at dropkit.sh — the platform no longer builds
  or serves `/`, `/docs` or `/reference`. `/` now 301-redirects to
  `/dashboard`; self-hosted installs that relied on the API-info JSON
  previously returned at `/` will see a redirect instead. Release bundles
  no longer contain a `dist/site` directory.

### Fixed

- **`/api/v1/health` no longer flaps between healthy and degraded.** Under
  Docker isolation the liveness probe was collecting live CPU and memory
  for every container — roughly a second each — against its own 2000ms
  budget. It emitted intermittent 503s on jitter while the runtime was
  perfectly healthy, and degraded monotonically with every app added. The
  probe now asks the runtime only whether it is reachable and how many apps
  it manages; per-app stats are unchanged for the dashboard's own views.
- **Single-page apps deployed from source can be built under Docker
  isolation at all.** The build and the runtime shared one image choice, so
  a static/SPA app was built in `nginx:alpine` — which has no npm, so the
  build could not succeed. Builds now select their own image and the app is
  still served from nginx.
- A tenant can no longer claim a hostname another app derives from its own
  name: the reserved-host check saw only hostnames declared under
  `domains:`, missing every implicit `<name>.<suffix>`.
- `install.sh --provision` no longer overwrites a hand-edited apex Caddy
  host file on each run. It creates the route only when absent, and refuses
  to write through a symlink.

## [1.0.0] - 2026-08-07

First public release. DROP now runs tenant apps under either PM2 or Docker
container isolation behind one runtime interface, exposes itself to coding
agents through a hosted MCP server with OAuth 2.1, and adds the guardrails,
monorepo support, and managed services needed to let an agent deploy safely
and unattended. This section also carries everything shipped but never
previously published since 0.1.0.

### Security

- **Access control:** ownership enforcement on app mutation and log
  endpoints (`PUT /apps/:name` accepts only a safe field allowlist — no more
  `userId`/`path` overwrites); every deploy path (upload, git, agent
  tooling) contains itself inside the webapps directory via a realpath
  check that defeats symlink/junction/`..` escapes.
- **Multi-tenant isolation:** a tenant-authored group or domain name can no
  longer collide with, delete, or route-hijack another owner's app; a
  colliding database name is refused instead of silently reused; deleting
  an app now purges its logs and retained deploy artifacts instead of
  leaving them readable by the next owner of that name; monorepo
  materialization no longer lets one service's build escape into a
  sibling's directory, and a dangling symlink can no longer squat a child
  app's name.
- **Auth & API keys:** authentication is on by default (`DROP_DISABLE_AUTH=true`
  to disable); JWT verification pinned to HS256; legacy password hashes are
  compared in constant time and upgraded to scrypt on login; `/auth/signup`
  is rate-limited; an API key's standing now derives from its owner instead
  of the key being its own principal (which had let a suspended owner's
  keys keep working, and orphaned apps/quotas); suspension and password
  resets are reversible and contained rather than destructive; the
  `users:create` capability can no longer be escalated into arbitrary code
  execution.
- **Agent & MCP surfaces:** the untrusted-output fence around tenant-
  controlled text — which stops a deployed app's text from acting as a
  prompt injection against a model reading it — can no longer be forged or
  bypassed; the MCP `forward_auth` guard in front of a tenant's own MCP
  endpoint now actually rejects every credential class except an
  app-audienced bearer, instead of admitting others; per-app OAuth
  audiences stop one app's token from reaching another app's MCP endpoint;
  agent tokens carry an explicit scope grammar and are admitted narrowly at
  the deploy gate.
- **Guardrails:** closed several bypasses a dedicated security review found
  in the agent-deploy guardrails — the circuit breaker and per-principal
  quotas were inert on the exact code path an autonomous deploy loop rides,
  and the idle reaper's dry-run budget was being spent by no-op sweeps
  instead of real ones.
- **Build isolation:** tenant build commands no longer inherit platform
  secrets, on both the host and containerized build paths; `install.sh` no
  longer lets root execute drop-authored code, and the bundled Postgres
  gets its own hardened, dedicated socket directory.
- **Webhooks:** GitHub webhook signature verification no longer skips when
  the header is omitted, guards `JSON.parse`, and length-checks before
  `timingSafeEqual`; outbound webhook URLs reject localhost/private/
  link-local targets (SSRF).
- **Secrets:** app secrets are encrypted with a standalone `encryption.key`
  (or `DROP_MASTER_KEY`) instead of a key derived from the store itself;
  existing stores migrate transparently.
- **Misc:** CORS defaults to same-origin (`DROP_CORS_ORIGINS` to allowlist);
  a Content-Security-Policy is set; git branch names are validated;
  `webhooks.json` is `0600`; 500 responses no longer leak internal error
  text.

### Added

- **Install from a published release.** `install.sh --from-release` downloads
  the prebuilt bundle attached to a GitHub release, verifies its SHA-256 before
  extracting anything, and installs without a `git clone` or any TypeScript or
  Vite build on the target machine. It requires an explicit `--isolation=docker`
  or `--isolation=none` on a first install, because that choice decides whether
  tenant apps run in containers or as the system user that owns the platform's
  encryption key — a one-line install command should not pick that silently.
  Node.js, PostgreSQL and Caddy are provisioned for you; no C toolchain is
  needed, since the last native dependency was removed. Every release also
  attaches `install.sh` and both checksums as individual assets, and the
  landing page, documentation and README link them directly, so the bundle can
  be fetched and inspected by hand before anything runs as root.
- **Docker isolation mode.** `AppRuntime` is a formal seam with two
  implementations — PM2 (`isolation: none`, the default) and Docker
  containers (`isolation: docker`) — chosen once at boot from
  `config.isolation`/`DROP_ISOLATION`. Container builds run in ephemeral,
  non-root containers; static/SPA apps are served by an unprivileged nginx
  with zero capabilities; Postgres has its own container-mode topology; live
  stats and log streaming work the same way under both runtimes. `drop
  migrate-runtime` moves an existing app between the two.
- **Hosted MCP server + OAuth 2.1.** `POST /api/v1/mcp` (PRD-040) exposes
  DROP's own deploy/status/logs tools to Claude and other MCP clients.
  OAuth 2.1 with PKCE (PRD-041) authorizes claude.ai's web connector,
  including per-app MCP audiences and a `revocation_endpoint`.
- **Agent-deploy guardrails.** A circuit breaker trips on a failing deploy
  loop and resets on the first success; per-principal *and* per-owning-user
  deploy quotas cap throughput regardless of outcome; ephemeral, TTL'd apps
  (default 60 minutes, promotable to permanent) give agents a safe scratch
  space; an idle reaper tears down abandoned agent-created apps; a per-app
  disk ceiling blocks a deploy before it exhausts the box. Every limit
  returns a structured refusal instead of a silent kill.
- **Monorepo / multi-service deploys.** A `services:` block in `drop.yaml`
  expands one repository into N apps sharing a hostname, with
  browser-reachable `depends_on` URLs, same-origin `/api` routing, and
  group-aware start/stop/teardown/redeploy.
- **Managed Redis (PRD-050).** A bundled Redis server provisions a per-app
  logical database and injects `REDIS_URL` for apps that opt in via
  `drop.yaml`.
- **Public site, docs, and reference — split from the dashboard (DROP-070).**
  `/`, `/docs` (PRD-043) and `/reference` (PRD-044) build as a separate
  bundle from the authenticated `/dashboard` SPA, so a marketing visitor's
  download never carries admin-only code.
- **Database panel.** The dashboard's App Details page can browse an app's
  provisioned database, reading it as the app's own database role rather
  than an admin credential.
- **Multi-user MCP connectors.** Non-admin users can set up their own
  claude.ai connector; an admin-controlled `userConnectorsEnabled` platform
  setting gates whether the capability is offered at all.
- **Agent-native deploy tooling:** tarball upload deploys
  (`POST /apps/:name/source`, PRD-039); scoped agent tokens
  (`POST /auth/agent-tokens`) with a stable principal identity per caller;
  a structured result for every deploy — a real error code, build-failure
  classification from the log tail, and `GET /deploys/:deployId` /
  `get_deploy_logs` to see why a specific deploy failed, with logs retained
  past teardown.
- **Required secrets preflight (PRD-051).** A deploy with `drop.yaml`
  `secrets:` missing is parked in a `needs-config` status instead of
  crash-looping, surfaced in both the API and dashboard.
- **Boot reconciliation.** A platform restart no longer rebuilds every app
  on the box; already-running apps are reconciled against their config
  instead of redeployed.
- **`DROP_API_URL` + scoped `DROP_API_KEY`.** Apps an admin grants
  control-plane capabilities can call DROP's own REST API from inside their
  own container/process with a least-privilege key, instead of needing the
  admin key.
- **Auth:** opt-in TOTP two-factor authentication; forced password change on
  first login; admin-manageable GitHub webhook secret with a reveal-once
  flow in the dashboard's Git settings tab.
- **CLI:** `drop restore` reverses `drop backup`; `drop backup` now also
  captures every per-app database, not just platform state.
- **Dashboard:** a log viewer (Runtime/Build tabs, stdout/stderr filter,
  search with highlighting, pause/resume, copy/download, severity
  color-coding, ANSI sanitization); settings reorganized into tabs (System /
  Account / Activity / About) with the active tab kept in the URL; a
  deploy-timeline panel and app-level Metrics tab (CPU/mem/uptime); a
  redesigned auth flow, app shell, and design system; session-expiry
  handling, a 404 page, logout redirect, an app-limit indicator
  (`GET /api/v1/usage`), and a signup-success notice.
- Continuous integration (GitHub Actions): lint, server build, tests, and
  both dashboard builds on every PR to `main`/`develop`.
- Atomic, crash-safe writes (temp + fsync + rename) for every JSON/YAML
  state store; a corrupt store is quarantined instead of silently wiped.
- `.env.example`, a LICENSE file, and a `files`/`prepublishOnly` package
  config.

### Changed

- `drop serve -d` now applies the `--root/--domain/--https/...` flags it
  forwards (previously ignored).
- Boot recovery: apps whose process died while marked `running` are set to
  `pending` (and restarted by the startup scan) instead of `stopped`.
- Version — `/health`, the CLI, `drop version`, and the dashboard — is read
  from `package.json` everywhere, replacing several hardcoded, stale
  version strings.
- Dashboard assets are served with immutable cache headers; `index.html` is
  `no-cache`.
- Git redeploy (API + webhook) always triggers a rebuild+restart after a
  successful pull, including no-change pulls, and onboards a freshly cloned
  app deterministically instead of waiting on the file watcher.
- `getAppRuntime()` returns whichever runtime is already active instead of
  defaulting to PM2, so a caller can no longer accidentally target the
  wrong adapter.

### Fixed

- Deploy pipeline: `build:completed` carries a `success` flag and the
  platform no longer starts an app after a failed build; the
  `appsInProgress` guard no longer leaks (which had permanently dead-ended
  hot reload).
- Process safety: `unhandledRejection`/`uncaughtException` handlers and a
  bounded, guarded shutdown; `waitForStatus` throws on timeout; build
  commands hard-timeout and kill the process tree; app logs are tail-read
  (no OOM on multi-GB files).
- Caddy stderr/unexpected exit is logged at warn and surfaced via
  `platform:error` instead of being swallowed at debug; a Caddy-rejected
  config is no longer misreported as "Caddy not running".
- The readiness gate no longer marks a healthy, slow-starting app as
  errored.
- Static apps now serve their built output directory instead of their
  source root.
- Resolved all ESLint errors; activity logging consolidated behind a
  best-effort `tryLogActivity` helper.

## [0.1.0] - 2026-01-18

First stable release of DROP with full deployment pipeline, hot-reload, and database auto-provisioning.

### Added

- **Hot Reload** - Automatic rebuild/restart when app files change
  - Detects changes to .ts, .js, .tsx, .jsx, .py, .go, .rs files
  - Detects changes to package.json, requirements.txt, Dockerfile, etc.
  - 2-second debounce to batch rapid changes
  - 5-second cooldown after deploys to prevent loops

- **PostgreSQL Auto-Provisioning**
  - Bundled PostgreSQL server with auto-start
  - Per-app database creation
  - Automatic `DATABASE_URL` injection
  - Secure credential generation

- **Port Persistence**
  - Per-app YAML config files in `appconf/webapps/`
  - Apps keep the same port across restarts
  - Port ownership tracking to prevent conflicts

- **REST API** (PRD-009)
  - JWT authentication
  - API key authentication
  - Endpoints: GET/POST /api/apps, GET /api/apps/:name
  - App management via API

- **Daemon Mode**
  - `drop serve -d` runs platform in background
  - Proper process detachment

- **App Config Service**
  - Per-app YAML configuration files
  - Stores: type, port, hostname, path, timestamps
  - Source of truth for port assignments

### Changed

- Router now updates existing routes instead of throwing errors (upsert behavior)
- File watcher uses polling by default on Windows for reliability
- State manager preserves port on app re-registration

### Fixed

- Port allocation now tracks ownership (Map instead of Set)
- Apps reuse their assigned port from config on restart
- No more "Route already exists" errors on hot-reload

### Technical

- 390 passing tests
- ESLint v9 flat config
- TypeScript strict mode

---

## [0.1.0-alpha.1] - 2026-01-03

### Added

#### Core Platform
- **Event Bus** (PRD-006): Typed pub/sub system for loose coupling between services
  - Event history tracking
  - Subscription management with unsubscribe support
  - Debug logging for event flow

- **Watcher Service** (PRD-001): File system monitoring for automatic app detection
  - Monitors `webapps` directory for new folders
  - Debounced change detection to prevent rapid rebuilds
  - Emits `watcher:change` events for detected apps

- **Detector Service** (PRD-002): Automatic application type detection
  - Node.js detection (package.json, npm/yarn/pnpm)
  - Python detection (requirements.txt, pyproject.toml, Pipfile)
  - Docker detection (Dockerfile, docker-compose.yml)
  - Static site detection (index.html, HTML files)
  - Framework detection (Express, NestJS, Next.js, Hono, Flask, FastAPI, Django)

- **Builder Service** (PRD-003): Application build pipeline
  - Strategy pattern for different app types
  - Node.js builder (npm/yarn/pnpm install + build)
  - Python builder (pip/poetry/pipenv install)
  - Docker builder (docker build)
  - Static site builder (copy files)
  - Build event emission for pipeline coordination

- **Process Manager** (PRD-004): PM2-based process lifecycle management
  - Start/stop/restart applications
  - Log streaming with follow mode
  - Process status monitoring
  - Automatic restart on crash

- **Router Service** (PRD-008): Caddy reverse proxy integration
  - Dynamic Caddyfile generation
  - Route management (add/remove/update)
  - TLS/SSL configuration support

#### CLI Commands
- `drop serve` - Start the DROP platform
- `drop list` - List all deployed applications
- `drop status <app>` - Show detailed app status
- `drop logs <app>` - View application logs
- `drop start <app>` - Start an application
- `drop stop <app>` - Stop an application
- `drop restart <app>` - Restart an application
- `drop deploy <path>` - Deploy app from path
- `drop remove <app>` - Remove an application

#### Infrastructure
- Cross-platform support (Windows and Linux/macOS)
- Configurable via environment variables
- Structured logging system
- Directory auto-creation on startup

---

[Unreleased]: https://github.com/JulesNsenda/drop/compare/v1.2.1...HEAD
[1.2.1]: https://github.com/JulesNsenda/drop/compare/v1.2.0...v1.2.1
[1.2.0]: https://github.com/JulesNsenda/drop/compare/v1.1.0...v1.2.0
[1.1.0]: https://github.com/JulesNsenda/drop/compare/v1.0.0...v1.1.0
[1.0.0]: https://github.com/JulesNsenda/drop/compare/v0.1.0...v1.0.0
[0.1.0]: https://github.com/JulesNsenda/drop/releases/tag/v0.1.0
