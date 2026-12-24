# Multi-node: setting up a worker server

A worker is a second DROP server that runs apps of its own, next to your main
server. This page shows how to turn an installed DROP into a worker. Each step
says what the command does, how to check the result, and how to undo it.

Read this before you start:

- **This release only makes a server run as a worker.** Your main server does
  not know the worker exists. You cannot list, deploy or restart a worker's
  apps from the main server's dashboard yet. That comes in later milestones.
- Until then you manage a worker on the worker itself: with the `drop` CLI,
  with the API on `127.0.0.1`, or with its dashboard through an SSH tunnel
  (see "Reaching the dashboard of a worker" below).
- Every step here is done by hand. The installer has no worker mode yet.

---

## What a worker is

A worker is an ordinary `drop serve` with `DROP_ROLE=worker` in its
environment. It builds and runs its own apps. It keeps its own Caddy,
PostgreSQL, Redis and logs. None of that changes.

What changes is who can reach its API (port 3000 unless you set
`DROP_API_PORT`). A worker has two kinds of API listener:

| Listener | Address | What it answers |
|---|---|---|
| Loopback | `127.0.0.1` | The whole API and the dashboard, for callers on the server itself. A request that Caddy forwarded gets only what the private listener allows. |
| Private | the server's WireGuard address | `GET` and `HEAD` on `/api/v1/health` and `/api/v1/admin/node`. Everything else gets a 404. |

The private listener also drops any connection that does not come from the
WireGuard subnet, before reading a byte from it.

`/api/v1/admin/node` needs an admin credential of the worker. `/api/v1/health`
is public, as on any DROP.

### A failed check closes the private listener, nothing else

A worker never refuses to start because of a worker check. If a check fails:

- the private listener stays closed;
- Caddy, PostgreSQL, Redis and every app keep running;
- DROP logs the reason and reports it on `/api/v1/admin/node`;
- DROP checks again by itself. It retries after 2 seconds, then waits twice as
  long each time, up to once a minute. While the listener is open it checks
  once a minute.

When the cause goes away (the tunnel comes up, an app's access rule is
removed), the listener opens without a restart. A check that depends on a
setting in `drop.env` needs a restart, because DROP reads that file only when
it starts.

The loopback listener is different. If DROP cannot listen on `127.0.0.1`, it
does not start. That rule is the same on every DROP.

### The checks

The server itself:

- `DROP_ROLE` is `worker` (any letter case). With any other value that is not
  `standalone`, DROP runs as a worker with the private listener closed, and
  logs an error.
- Isolation is `docker` (`DROP_ISOLATION=docker`).
- API authentication is on, and self-service signup is off. Both are the
  defaults.
- `DROP_API_HOST` lists at least one address that is not loopback, and no
  wildcard (`0.0.0.0`, `::`). Each entry is a plain IP address, listed once.
- Each of those addresses is assigned to the tunnel interface. That is `wg0`,
  or the name in `DROP_NODE_INTERFACE`.
- The tunnel interface is a tunnel: it has no hardware address.
- The tunnel address has the prefix of the mesh, for example `10.99.0.2/24`.
  A `/32` is refused, because that subnet holds no other server. A prefix
  wider than `/16` is refused too (IPv6: `/128` and wider than `/48`).
- The tunnel subnet does not overlap the subnet of any other interface, and
  does not overlap the ranges Docker hands to containers: `DROP_NET_SUBNET`
  (default `10.83.0.0/24`), `172.16.0.0/12` and `192.168.0.0/16`.

The apps on it:

- No app uses a feature that a worker does not support (next section).
- Every app config file under `data/appconf/webapps` can be loaded.

### What a worker does not support

| Feature | How to remove it from an app |
|---|---|
| Access rules and shares (guest invitations need them too) | `DELETE /api/v1/apps/<app>/access`. Anyone who can reach the app can then open it. |
| DROP API scopes (an app that calls DROP's own API) | `PUT /api/v1/apps/<app>/capabilities` with `{"scopes":[]}`. This restarts the app. |
| `mcp.auth: drop` in `drop.yaml` | Follow the remedy in the violation text. With `auth: none` the endpoint is open unless the app checks its callers. |

An app that already uses one of these keeps running, and it keeps the private
listener closed until you remove the feature. Visitors are affected too:

- An app with an access rule or a share answers every visitor with a 404. The
  sign-in for such an app goes through the public API, which a worker does not
  offer. The app is closed, not open to everyone.
- With `mcp.auth: drop`, the app's MCP endpoint answers 404. The rest of the app
  is served as before.

So find these apps before you turn the role on (step 5 has the command).

A worker also refuses to *add* one of these features:

- Setting an access rule, granting API scopes, sharing an app or inviting a
  guest returns HTTP 409 with the error code `NOT_SUPPORTED_ON_WORKER`.
  Nothing is saved.
- A deploy whose `drop.yaml` says `mcp.auth: drop` is refused, and nothing
  about it is saved. A version that is already running keeps serving.
- Removing is always allowed: deleting an access rule, revoking a share, and
  setting the scopes to `[]`.

Because a request forwarded by Caddy gets only the two private routes, these
do not work on a worker either:

- the dashboard and the API through a public host name;
- anything else that reaches DROP's API through Caddy, such as an inbound git
  webhook or an outside check of `/api/v1/health/live` (use `/api/v1/health`).

This relies on the headers Caddy adds to every request it forwards. Never remove
`X-Forwarded-For` or `X-Forwarded-Host` in a Caddy host file that points at the
API, and do not relay another port to it: DROP would take such a request for a
local one.

A deploy job that calls the worker's API through a public host name stops
working. It must call `http://127.0.0.1:3000` on the worker itself, for
example over SSH.

---

## Before you start

You need all of these. They are not part of this page.

- **Two servers with DROP installed.** The worker runs under docker isolation
  (`sudo bash install.sh --isolation=docker`, see
  [DOCKER-ISOLATION.md](DOCKER-ISOLATION.md)). Check on the worker:

  ```bash
  sudo grep '^DROP_ISOLATION=' /etc/drop/drop.env
  ```

  It must print `DROP_ISOLATION=docker`.
- **A WireGuard tunnel between the two servers**, named `wg0` and started by
  `wg-quick@wg0`. A private network from a cloud provider is not a
  replacement: it is usually not encrypted, and the worker checks do not
  accept an interface that has a hardware address.
- **A domain for the worker**, with DNS pointing at the worker's public
  address. The worker's Caddy serves its apps and gets its own certificates.
- **A firewall in front of the worker.** From the internet, open only SSH
  (22), HTTP (80), HTTPS (443) and the WireGuard UDP port. The API port (3000)
  and the Redis port (6380) must not be open to the internet. Under docker
  isolation the bundled Redis listens on every interface, protected by a
  password only.
- **An admin API key of the worker**, for the checks below. Keep it out of
  your shell history:

  ```bash
  read -rs DROP_ADMIN_KEY    # paste the key, press Enter; nothing is shown
  ```

### Addresses used on this page

| What | Example |
|---|---|
| Mesh (WireGuard) subnet | `10.99.0.0/24` |
| Main server, WireGuard address | `10.99.0.1` |
| Worker, WireGuard address | `10.99.0.2` |
| Main server, public address | `203.0.113.10` |
| Worker, public address | `203.0.113.20` |
| Worker's domain (`DROP_DOMAIN_SUFFIX`) | `example.com` |

Replace them with your own. Paths assume the default install: code in
`/opt/drop`, data in `/var/drop`, settings in `/etc/drop/drop.env`, service
`drop-platform`, service user `drop`.

Run every command on the **worker** unless the step says otherwise.

---

## Step 1: upgrade, and change nothing else

Upgrade the worker to a release that has the worker role, the way you normally
upgrade. It is newer than 1.8.4, and `CHANGELOG.md` names it. Do not touch
`drop.env` yet.

Check:

```bash
sudo journalctl -u drop-platform -b | grep "Node role" | tail -n 1
```

This prints the newest such line since the server booted. It must end in
`Node role: standalone`. If it prints nothing, the release is too old. Stop
here.

Also check that every app is still running:

```bash
drop list --all
```

Run `drop` as the `drop` user. If `drop` is not on your `PATH`, use
`node /opt/drop/dist/index.js` in its place.

Undo: none needed. The worker role is off until you set `DROP_ROLE`.

## Step 2: check the tunnel

Three things about the tunnel matter to DROP.

**The address carries the mesh prefix.** In `/etc/wireguard/wg0.conf` on the
worker:

```ini
[Interface]
Address = 10.99.0.2/24
```

Not `10.99.0.2/32`. DROP admits callers from the subnet of this address, and a
`/32` holds nobody else.

**The peer's endpoint is an IP address, not a host name.**

```ini
[Peer]
Endpoint = 203.0.113.10:51820
```

With a host name, `wg-quick` has to look the name up when it starts. If DNS is
not ready yet, the tunnel starts late or fails, and DROP is ordered after it
(step 3).

**The mesh subnet is used by nothing else.** It must not overlap the subnet of
another interface, `drop-net`, or any other Docker network on either server.

Check:

```bash
ip -br addr show dev wg0          # shows 10.99.0.2/24
systemctl is-enabled wg-quick@wg0 # prints: enabled
sudo wg show wg0                  # the peer has a recent "latest handshake"
ping -c 3 10.99.0.1               # the main server answers
ip -br addr                       # no other interface is inside 10.99.0.0/24
```

If you change `wg0.conf`, apply it with `sudo systemctl restart wg-quick@wg0`.
This cuts the tunnel for a moment.

Undo: put the old `wg0.conf` back and restart `wg-quick@wg0`.

## Step 3: start DROP after the tunnel

This makes systemd start the tunnel before DROP when the server boots. It goes
in a drop-in file, because the installer rewrites
`/etc/systemd/system/drop-platform.service` on every deploy. It does not touch
the drop-in directory.

```bash
sudo mkdir -p /etc/systemd/system/drop-platform.service.d
sudo tee /etc/systemd/system/drop-platform.service.d/10-wireguard.conf >/dev/null <<'EOF'
[Unit]
Wants=wg-quick@wg0.service
After=wg-quick@wg0.service
EOF
sudo systemctl daemon-reload
```

- `Wants=` starts the tunnel together with DROP.
- `After=` makes DROP wait until the tunnel has started, or has failed.
- `daemon-reload` makes systemd read the new file. It restarts nothing.

**Use only `Wants=` and `After=`. Never `Requires=`, `BindsTo=` or `PartOf=`.**
With those, a tunnel that fails to start, stops or restarts takes DROP down
with it, and every site on the server. With `Wants=`, DROP starts even when
the tunnel does not. The private listener stays closed and DROP keeps trying.

Check:

```bash
systemctl cat drop-platform                        # ends with the drop-in file
systemctl show drop-platform -p Wants -p After     # both lists name wg-quick@wg0.service
```

Undo:

```bash
sudo rm /etc/systemd/system/drop-platform.service.d/10-wireguard.conf
sudo systemctl daemon-reload
```

If your tunnel has another name, use that name here and set
`DROP_NODE_INTERFACE` in step 7.

## Step 4: replace the apex host file with a stub

The installer writes one Caddy file for the bare domain:
`/var/drop/data/appconf/caddy/hosts/example.com.caddy`. It sends that host
name to the API on port 3000. A worker must not publish its API, so replace
the content. If your file already sends the bare domain somewhere else, for
example to a deployed app, leave it as it is and go to step 5.

**Overwrite the file. Never delete it.** `install.sh --provision` runs on
every deploy, and it writes the default file again when the file is missing.
It leaves an existing file alone.

Keep a copy of the current file outside the `hosts` directory (Caddy loads
every `*.caddy` file in it), then write the stub:

```bash
sudo cp -p /var/drop/data/appconf/caddy/hosts/example.com.caddy /root/example.com.caddy.before-worker
sudo -u drop tee /var/drop/data/appconf/caddy/hosts/example.com.caddy >/dev/null <<'EOF'
# Worker node: the bare domain does not serve the DROP dashboard or API.
# Keep this file. If it is missing, install.sh --provision writes the default
# again, and the default sends this host name to the API.
http://example.com {
    respond 404
}
EOF
sudo systemctl restart drop-platform
```

The restart makes Caddy read the file. It also restarts Caddy, so the sites on
this server do not answer for a short time. Pick a quiet moment.

If the file does not exist yet, skip the `cp` and write the stub anyway. The
installer only writes its default when the file is missing.

Any content is fine as long as nothing in it uses `reverse_proxy` to port 3000.

Check:

```bash
curl -s -o /dev/null -w '%{http_code}\n' -H 'Host: example.com' http://127.0.0.1/api/v1/health
```

It must print `404`. A `200` means the bare domain still reaches the API. A
`308` means the old file is still in use and redirects to HTTPS.

On a worker, a file that was written again by mistake is harmless: a request
forwarded by Caddy gets only the two private routes. Keep the stub anyway.
While the server still runs as `standalone`, the stub is what keeps the API
off the bare domain.

Undo: copy `/root/example.com.caddy.before-worker` back over the file and
restart `drop-platform`.

## Step 5: narrow the API to loopback

Unless you set `DROP_API_HOST` before, the API listens on every interface
(`0.0.0.0`). This step limits it to `127.0.0.1`, while the server is still
`standalone`. That way you find out what depended on the wide bind before the
worker role is involved.

First find the apps that need attention:

```bash
sudo sh -c "grep -lE '^(access|grantedApiScopes|mcp):' /var/drop/data/appconf/webapps/*.yaml"
```

Each file it prints belongs to an app worth a look. An empty
`grantedApiScopes` list and an `mcp` block with `auth: none` are fine.
Anything else must be removed before step 7 (see "What a worker does not
support").

One thing breaks in this step already. An app with DROP API scopes calls the
API at `http://drop-host:3000` (its `DROP_API_URL`). **That address stops
answering as soon as the API listens on `127.0.0.1` only.**

Now change the setting. `drop.env` belongs to root, so keep a copy and edit it
as root:

```bash
sudo cp -p /etc/drop/drop.env /etc/drop/drop.env.before-worker
sudoedit /etc/drop/drop.env
```

Add this line, or change the existing one:

```
DROP_API_HOST=127.0.0.1
```

Then restart (a short interruption, as in step 4):

```bash
sudo systemctl restart drop-platform
```

Check, in this order:

```bash
sudo ss -ltn | grep ':3000 '                           # one line, on 127.0.0.1:3000
curl -fsS http://localhost:3000/api/v1/health/live     # what the deploy script's health gate asks
drop list --all                                        # the CLI still works
```

Then run every job that calls this server's API, for example a CI deploy, and
see that it still works. Run it now, not after step 7.

Undo: put `/etc/drop/drop.env.before-worker` back and restart `drop-platform`.

## Step 6: add the firewall rules

DROP's own checks are not enough in two cases. These two rules close them.

**Rule 1, on the worker.** Linux accepts a packet for the WireGuard address on
any interface, not only on `wg0`. This rule drops traffic to the worker's API
port unless it really arrived through the tunnel:

```bash
sudo iptables -I INPUT ! -i wg0 -d 10.99.0.2 -p tcp --dport 3000 -j DROP
```

If the worker also has an IPv6 WireGuard address in `DROP_API_HOST`, add the
same rule with `ip6tables` and that address.

**Rule 2, on every server in the mesh that runs containers.** Docker rewrites
the source address of container traffic. A container that calls another
server's WireGuard address would arrive there with its host's WireGuard
address, and look like a trusted server. This rule stops containers from
sending anything into the tunnel:

```bash
sudo iptables -I DOCKER-USER -i <drop-net bridge> -o wg0 -j DROP
```

The rule on the **main server** is the one that protects this worker. The rule
on the worker protects the main server. Add it on both.

Two things follow from this rule. An app in a container cannot use the tunnel
to reach anything on another server. And the rule covers `drop-net` only: a
container you start yourself on another Docker network is not covered.

`<drop-net bridge>` is the host interface of the Docker network `drop-net`.
Its name is `br-` followed by the first 12 characters of the network id:

```bash
echo "br-$(sudo docker network inspect drop-net --format '{{.Id}}' | cut -c1-12)"
ip -br link show type bridge        # the name printed above must be in this list
```

If `drop-net` is ever removed and created again, the bridge gets a new name.
Repeat this step then.

### Keep the rules across reboots

Rules added with `iptables -I` are gone after a reboot. Put them in a small
script and let systemd run it at boot, after Docker has created its chains.

```bash
sudo tee /usr/local/sbin/drop-node-firewall >/dev/null <<'EOF'
#!/bin/sh
# Firewall rules for a DROP node in a WireGuard mesh. Safe to run again.
set -eu
WG_IF=wg0
WG_IP=10.99.0.2
API_PORT=3000
DROP_NET_BRIDGE=br-0123456789ab

# Put a rule at the top of its chain unless it is already there.
add() {
  chain=$1
  shift
  iptables -C "$chain" "$@" 2>/dev/null || iptables -I "$chain" "$@"
}

add INPUT ! -i "$WG_IF" -d "$WG_IP" -p tcp --dport "$API_PORT" -j DROP
add DOCKER-USER -i "$DROP_NET_BRIDGE" -o "$WG_IF" -j DROP
EOF
sudo chmod 755 /usr/local/sbin/drop-node-firewall

sudo tee /etc/systemd/system/drop-node-firewall.service >/dev/null <<'EOF'
[Unit]
Description=Firewall rules for a DROP node in a WireGuard mesh
Wants=docker.service
After=docker.service

[Service]
Type=oneshot
RemainAfterExit=yes
ExecStart=/usr/local/sbin/drop-node-firewall

[Install]
WantedBy=multi-user.target
EOF
sudo systemctl daemon-reload
sudo systemctl enable --now drop-node-firewall.service
```

Set the four values at the top of the script to your own first. On the main
server, use its own bridge name and leave out the `add INPUT` line: rule 1 is
for the worker.

The script only adds a rule that is not there yet, so it does not matter that
you already added the rules by hand above.

Check:

```bash
systemctl is-active drop-node-firewall.service   # prints: active
sudo iptables -S INPUT | grep -- '--dport 3000'  # one DROP rule naming wg0 and 10.99.0.2
sudo iptables -S DOCKER-USER                     # one DROP rule naming the bridge and wg0
```

After the next reboot, run the same three commands again.

Undo:

```bash
sudo systemctl disable drop-node-firewall.service
sudo iptables -D INPUT ! -i wg0 -d 10.99.0.2 -p tcp --dport 3000 -j DROP
sudo iptables -D DOCKER-USER -i <drop-net bridge> -o wg0 -j DROP
sudo rm /etc/systemd/system/drop-node-firewall.service /usr/local/sbin/drop-node-firewall
sudo systemctl daemon-reload
```

`disable` stops the script from running at the next boot. The two
`iptables -D` lines remove the rules that are active now.

## Step 7: turn the worker role on

Edit `drop.env` again (`sudoedit /etc/drop/drop.env`). Change the address list
and add the role:

```
DROP_API_HOST=127.0.0.1,10.99.0.2
DROP_ROLE=worker
```

- Keep `127.0.0.1` in the list. A worker listens on it even when you leave it
  out, because the CLI and Caddy call the API there.
- Add `DROP_NODE_INTERFACE=<name>` only if your tunnel is not called `wg0`.
- Check the spelling of `worker`. With a value DROP does not know, it runs as a
  worker with the private listener closed. The dashboard and the API are then not
  reachable through a public host name, and the log says so.

Restart:

```bash
sudo systemctl restart drop-platform
```

Check the log:

```bash
sudo journalctl -u drop-platform --since "5 minutes ago" | grep -E "Node role|Private API"
```

You want these two messages (each line also has a time and a level):

```
Node role: worker
Private API listener is open on 10.99.0.2 (peers: 10.99.0.2/24)
```

`peers` is the tunnel address with its prefix. It means every address in
`10.99.0.0/24` may connect.

Check the listeners:

```bash
sudo ss -ltn | grep ':3000 '
```

Two lines: `127.0.0.1:3000` and `10.99.0.2:3000`. Nothing on `0.0.0.0`.

If the second message is missing, the listener is closed. Go to "When the
private listener is not open". The apps are not affected.

Undo: see "Back out".

## Step 8: read the node status

On the worker, on loopback:

```bash
curl -s -H "X-API-Key: $DROP_ADMIN_KEY" http://127.0.0.1:3000/api/v1/admin/node
```

You want `"role":"worker"`, `"state":"open"` and an empty `"violations"` list.

Then from the **main server**, through the tunnel (set `DROP_ADMIN_KEY` there
the same way first; it is the worker's key):

```bash
curl -s http://10.99.0.2:3000/api/v1/health
curl -s -H "X-API-Key: $DROP_ADMIN_KEY" http://10.99.0.2:3000/api/v1/admin/node
curl -s -o /dev/null -w '%{http_code}\n' http://10.99.0.2:3000/dashboard
curl -s -o /dev/null -w '%{http_code}\n' http://10.99.0.2:3000/api/v1/apps
```

The first two answer. The last two print `404`: the private listener answers
those two routes and nothing else.

Do not test this from the worker itself. With rule 1 of step 6 in place, a
call from the worker to its own `10.99.0.2:3000` gets no answer, because it
does not arrive on `wg0`.

That is all this release does. The main server cannot manage the worker yet.

---

## Reading `/api/v1/admin/node`

The answer uses the API's usual envelope. The fields below are inside `data`.

| Field | Meaning |
|---|---|
| `role` | `standalone` or `worker`. |
| `roleKnown` | `false` when `DROP_ROLE` has a value DROP does not know. The server then runs as a worker with the private listener closed. |
| `version`, `isolation`, `domainSuffix` | What this DROP runs. |
| `apiCompat`, `surfaceVersion` | For the main server, later: whether it can talk to this worker. Nothing to do with them now. |
| `instanceId` | A random id for this installation, made when DROP starts and kept in `/var/drop/data/drop-svc/node.json`. It is not in backups, so a restored server keeps its own id. `null` means the file could not be read or written; the log has a warning. It is a label, not a password. |
| `time` | The server's clock. |
| `privateListener.state` | See below. |
| `privateListener.configured` | The private addresses from `DROP_API_HOST`. |
| `privateListener.addresses` | The private addresses that are listening now. |
| `privateListener.violations` | Why the listener may not open, checked at the moment you ask. Empty when it may. Each entry says how to fix it. |
| `privateListener.lastCheck` | What the listener last acted on: `{ "violations": [...] }`. `null` on a standalone server and before the first check. |
| `privateListener.bindErrors` | The addresses that could not be opened, each with the error. |
| `privateListener.refused` | What each restricted listener has turned away since DROP started: `requests` (answered with a 404) and `connections` (dropped). `private` is the private listener. `loopback` counts requests Caddy forwarded. |

`privateListener.state` is one of:

| State | Meaning |
|---|---|
| `n/a` | A standalone server. It has no private listener. |
| `closed` | Not listening. `violations` says why. |
| `binding` | The checks pass, but no address is open yet. See `bindErrors`. |
| `partial` | Some addresses are open and some are not. See `bindErrors`. |
| `open` | Every configured address is listening. |

A healthy worker shows `state: open` **and** an empty `violations`.

`violations` is now; `lastCheck.violations` is what the listener last acted
on. They can differ for up to a minute. `closed` with an empty `violations`
means the next check will try to open the listener.

A `refused` count that keeps growing means something keeps asking for routes
the listener does not offer, or keeps connecting from outside the mesh. The
log names the caller.

---

## When the private listener is not open

Nothing is down. The apps, Caddy and the loopback API keep working. Find the
reason:

```bash
sudo journalctl -u drop-platform --since "1 hour ago" | grep "Private API"
```

or read `violations` on `/api/v1/admin/node`. The log shows a reason once,
when it changes, not on every retry. It is a warning at first and an error
once the retries have slowed to one a minute.

| Log message starts with | Meaning |
|---|---|
| `Private API listener is closed: ` | A check failed. The reasons follow, separated by ` \| `. |
| `Private API listener is waiting to bind (will keep retrying): ` | The checks pass, but an address could not be opened. Each address and its error follow. |
| `Private API listener has no address to open` | No private address is configured. |
| `Private API listener on 10.99.0.2 failed and was closed (will retry): ` | A listener that was open reported an error. |
| `Private API listener now admits peers from: ` | The tunnel subnet changed while the listener was open. |
| `Private API door refused GET "/dashboard" from "10.99.0.1"` | A caller asked for a route the listener does not offer. It got a 404. |
| `Private API door dropped a connection from "203.0.113.7": not a peer on the node interface` | A caller outside the WireGuard subnet connected. |

The last two are logged at most once a minute for the same route or caller.
The counts under `refused` are always complete.

Common reasons, as DROP prints them:

- `DROP_API_HOST address '10.99.0.2' is not assigned to interface 'wg0'. Check that the tunnel is up and that this is the node's WireGuard address. DROP_NODE_INTERFACE only needs setting if the tunnel is not named 'wg0'.`
  The tunnel is down, or the address is wrong. Run `ip -br addr show dev wg0`.
  If the tunnel is only late, the listener opens by itself.
- `DROP_API_HOST address '10.99.0.2' is configured on 'wg0' as 10.99.0.2/32, a single-host subnet, so no peer could reach it. Give the tunnel address the mesh prefix (e.g. 10.99.0.2/24).`
  Fix `Address` in `wg0.conf` (step 2).
- `No private address in DROP_API_HOST, so there is nothing for the private listener to open. List 127.0.0.1 and the WireGuard address (e.g. 127.0.0.1,10.99.0.2).`
- `DROP_API_HOST is unset, which listens on every interface. List 127.0.0.1 and the WireGuard address instead (e.g. 127.0.0.1,10.99.0.2).`
  A worker never listens on every interface. It listens on `127.0.0.1` only
  until you fix the list.
- `A worker requires isolation: docker but isolation is 'none'. Set DROP_ISOLATION=docker.`
- `A worker requires API authentication. Remove DROP_DISABLE_AUTH / set DROP_ENABLE_API_AUTH=true.`
- `A worker must not allow self-service signup. Disable DROP_ALLOW_SIGNUP.`
- `App 'shop': Access rules and shares are not supported on a worker. Remove them with DELETE /api/v1/apps/shop/access (anyone who can reach the app can then open it).`
- `App 'shop': DROP API scopes are not supported on a worker. Clear them with PUT /api/v1/apps/shop/capabilities and {"scopes":[]}, which restarts the app.`
- `App 'shop': mcp.auth: drop is not supported on a worker.` The remedy
  follows in the same line.
- A reason that starts with `Config file ` and says the file
  `could not be loaded`. DROP cannot tell what that app uses. The reason
  says how to repair or remove the file.
- A reason that starts with `DROP_ROLE='` and says the value
  `is not 'standalone' or 'worker'`. Fix the spelling in `drop.env` and
  restart.

Remove an app feature on the worker itself, on loopback. For example:

```bash
curl -s -X DELETE -H "X-API-Key: $DROP_ADMIN_KEY" http://127.0.0.1:3000/api/v1/apps/shop/access
```

The listener opens within a minute. No restart is needed.

---

## Reaching the dashboard of a worker

A worker's dashboard is not served through a public host name. Open an SSH
tunnel from your own computer:

```bash
ssh -L 3000:127.0.0.1:3000 <user>@203.0.113.20
```

While that session is open, browse to `http://localhost:3000/dashboard` on
your own computer. Close the session to close the tunnel.

---

## Back out

To make the server a standalone DROP again, edit `/etc/drop/drop.env`:

1. Remove the `DROP_ROLE` line.
2. Set `DROP_API_HOST=127.0.0.1`.

Then `sudo systemctl restart drop-platform`.

Two rules:

- **Never remove the `DROP_API_HOST` line to back out.** Without it a
  standalone DROP listens on every interface (`0.0.0.0`) again. Removing only
  `DROP_ROLE` is wrong too: a standalone DROP opens the whole API on every
  address in the list, the WireGuard address included, and does not start
  when one of them is missing.
- **Never roll the code back to a release without the worker role while
  `drop.env` lists a WireGuard address.** 1.8.4 opens the whole API on that
  address, with no checks. Releases before 1.8.4 ignore `DROP_API_HOST` and
  listen on every interface. Set `DROP_API_HOST=127.0.0.1` first, then roll
  back.

Check:

```bash
sudo journalctl -u drop-platform --since "5 minutes ago" | grep "Node role"   # Node role: standalone
sudo ss -ltn | grep ':3000 '                                                  # only 127.0.0.1:3000
```

The drop-in of step 3 and the firewall rules of step 6 can stay. They do no
harm on a standalone server. Put the old apex file back (step 4) only if you
want the dashboard on the bare domain again. Each step lists its own undo.

---

## Moving apps to a worker, and restores

- **Move an app by deploying it on the worker.** Never copy files from
  another server's `data/appconf`. A copied config can carry an access rule,
  API scopes or `mcp.auth: drop`. The worker's refusals never see a copied
  file, so the feature lands anyway and closes the private listener.
- Deploying moves the code only. Move the app's database, files and secrets
  yourself.
- **After a `drop restore`, read `/api/v1/admin/node`.** A backup can bring
  back app configs with features a worker does not support. Remove them as
  shown above.

---

## Limits you should know

- The private listener trusts an address, not an identity. Any host that can
  send from the mesh subnet can ask for the two routes. That is why the
  surface is two read-only routes, why `/api/v1/admin/node` still needs an
  admin credential, and why step 6 exists. Proper authentication between
  servers comes with the milestone that lets the main server manage a worker.
- The firewall rules of step 6 are yours to keep. DROP does not check them.
- The main server needs nothing for this milestone except the tunnel and
  rule 2 of step 6.
