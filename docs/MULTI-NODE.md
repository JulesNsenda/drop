# Multi-node: setting up a worker server

A worker is a second DROP server that runs apps of its own, next to your main
server. This page turns an installed DROP into a worker. Each step says what
the command does, how to check it and how to undo it.

- **The main server can register a worker, watch its health and show its
  apps**, with their logs, metrics and deploys. From the main dashboard you can
  also deploy to a worker, start, stop, restart, redeploy, roll back and delete
  its apps, and set their environment variables and custom domains.
- The rest is done on the worker itself: an app's database panel and attached
  services, deleting an app that has a storage bucket, and
  storing git tokens. Use the `drop` CLI there, the API on `127.0.0.1`, or its
  dashboard through an SSH tunnel.
- **Visitors reach a worker's apps on the worker itself**, never through the main
  server. The worker has its own domain and gets its own certificates, so its apps
  keep answering while the main server is down. See
  [Domains and certificates](#domains-and-certificates-of-a-worker).
- **The installer does steps 3 to 7 for you**: see [The short way](#the-short-way).
  The steps stay here for checking, undoing and doing it by hand.

---

## What a worker is

A worker is an ordinary `drop serve` with `DROP_ROLE=worker`. It still builds
and runs its own apps, with its own Caddy, PostgreSQL, Redis and logs. What
changes is who can reach its API (port 3000 unless you set `DROP_API_PORT`):

| Listener | Caller | What it answers |
|---|---|---|
| Loopback (`127.0.0.1`) | A local caller: it connects from this server and names `localhost`, `127.0.0.1` or `[::1]` as the host, with any port | The whole API and the dashboard |
| Loopback (`127.0.0.1`) | Anyone else. That is what Caddy forwards from the internet | `GET` and `HEAD` on `/api/v1/health`. A 404 for the rest |
| Private (the WireGuard address) | A server in the WireGuard subnet. Other connections are dropped | `GET` and `HEAD` on `/api/v1/health`; on `/api/v1/admin/node`, which needs an admin credential; and on `/api/v1/apps`, `/api/v1/apps/<app>`, `/api/v1/logs/<app>` (with `/stream` and `/build`) and `/api/v1/deploys`, which need a credential and show what it may see. Also, with a credential, the reads and writes listed under [Changing a worker's apps](#changing-a-workers-apps). A 404 for the rest |

**A failed check closes the private listener and nothing else.** A worker
never refuses to start because of a worker check. Caddy, the databases and the
apps keep running. DROP logs the reason, reports it on `/api/v1/admin/node`,
and checks again by itself: after 2 seconds, then twice as long each time, up
to once a minute. When the cause is gone, the listener opens without a
restart. Only a changed setting in `drop.env` needs one.

The loopback listener is different: if DROP cannot listen on `127.0.0.1`, it
does not start. That is the same on every DROP.

### The checks

- `DROP_ROLE` is `worker`, in any letter case. Any other value that is not
  `standalone` runs as a worker with the private listener closed, and logs an
  error.
- Isolation is `docker`, API authentication is on, and signup is off.
- `DROP_API_HOST` lists at least one address that is not loopback, and no
  wildcard (`0.0.0.0`, `::`). Each entry is a plain IP address, listed once.
- Each of those addresses is on the tunnel interface: `wg0`, or the name in
  `DROP_NODE_INTERFACE`. That interface has no hardware address.
- The tunnel address has the mesh prefix, for example `10.99.0.2/24`. A `/32`
  is refused, and so is a prefix wider than `/16` (IPv6: `/128`, `/48`).
- The tunnel subnet overlaps no other interface, and none of the ranges Docker
  uses: `DROP_NET_SUBNET` (default `10.83.0.0/24`), `172.16.0.0/12` and
  `192.168.0.0/16`.
- No app uses a feature that a worker does not support (below).
- Every app config file under `data/appconf/webapps` can be loaded. An app
  whose file cannot be loaded is also down (see "When something is not
  right").

### What a worker does not support

| Feature | How to remove it from an app |
|---|---|
| Access rules and shares (guest invitations need them) | `DELETE /api/v1/apps/<app>/access`. Anyone who can reach the app can then open it. |
| DROP API scopes (an app that calls DROP's own API) | `PUT /api/v1/apps/<app>/capabilities` with `{"scopes":[]}`. This restarts the app. |
| `mcp.auth: drop` in `drop.yaml` | Follow the remedy in the violation text. With `auth: none` the endpoint is open unless the app checks its callers. |

An app that already uses one of these keeps the private listener closed until
you remove the feature, and its visitors notice:

- An app with an access rule or a share answers every visitor with a 404,
  because its sign-in goes through the public API. It is closed, not open.
- With `mcp.auth: drop`, the app's MCP endpoint answers 404. The rest of the
  app is served as before.

A worker also refuses to *add* one of them. Setting an access rule, granting
scopes, sharing an app or inviting a guest returns HTTP 409 with the code
`NOT_SUPPORTED_ON_WORKER`. A deploy whose `drop.yaml` says `mcp.auth: drop` is
refused, and a version that is already running keeps serving. Nothing is saved
in either case. Removing is always allowed.

Because Caddy's requests get only `/api/v1/health`, these stop working too:

- the dashboard and the API through a public host name;
- anything else that reaches DROP's API through Caddy: an inbound git webhook,
  or an outside check of `/api/v1/health/live` (use `/api/v1/health`);
- a deploy job that calls the API through a public host name. It must call
  `http://127.0.0.1:3000` on the worker itself, for example over SSH.

Never remove `X-Forwarded-For` or `X-Forwarded-Host` in a Caddy host file that
points at the API. DROP would take such a request for a local one.

---

## Before you start

You need all of these. They are not part of this page.

- **Two servers with DROP installed.** The worker runs under docker isolation
  ([DOCKER-ISOLATION.md](DOCKER-ISOLATION.md)):
  `sudo grep '^DROP_ISOLATION=' /etc/drop/drop.env` prints
  `DROP_ISOLATION=docker`.
- **A WireGuard tunnel between them**, named `wg0` and started by
  `wg-quick@wg0`. A provider's private network is not a replacement: it is
  usually not encrypted, and the checks refuse an interface with a hardware
  address.
- **A domain for the worker**, with DNS pointing at its public address.
- **A firewall at your provider, in front of both servers.** Not `ufw`, and
  not INPUT rules on the server: those do not filter the ports Docker
  publishes. Open only SSH (22), HTTP (80), HTTPS (443) and the WireGuard UDP
  port. The API (3000) and Redis (6380) must not be reachable from the
  internet: under docker isolation Docker publishes Redis on every interface,
  with a password as its only protection.
- **An admin API key of the worker.** Keep it out of your shell history, and
  off the command line:

  ```bash
  read -rs DROP_ADMIN_KEY    # paste the key, press Enter; nothing is shown
  ```

  The `curl` commands below pass it on standard input (`-H @-`).

This page uses these addresses. Replace them with your own.

| What | Example |
|---|---|
| Mesh (WireGuard) subnet | `10.99.0.0/24` |
| Main server: WireGuard, public | `10.99.0.1`, `203.0.113.10` |
| Worker: WireGuard, public | `10.99.0.2`, `203.0.113.20` |
| Worker's domain (`DROP_DOMAIN_SUFFIX`) | `example.com` |

Paths are those of the default install: code in `/opt/drop`, data in
`/var/drop`, settings in `/etc/drop/drop.env`, service `drop-platform`, user
`drop`. Run every command on the **worker** unless the step says otherwise.
Every `systemctl restart drop-platform` also restarts Caddy, so the sites on
that server do not answer for a short time.

---

## Step 1: upgrade, and change nothing else

Upgrade the worker to a release that has the worker role, the way you normally
upgrade. 1.9.0 is the first one. Do not touch `drop.env` yet.

Check:

```bash
sudo journalctl -u drop-platform -b | grep "Node role" | tail -n 1   # ends in: Node role: standalone
drop list --all                                                      # every app is still running
```

If the first command prints nothing, the release is too old. Stop here. Run
`drop` as the `drop` user; if it is not on your `PATH`, use
`node /opt/drop/dist/cli/index.js` in its place.

**Never run `/opt/drop/dist/index.js` by hand.** That file is the server, not the
CLI: whatever arguments you give it, it starts a second DROP, which stops the
running one's Caddy and PostgreSQL when it exits. Every site on the server is
then down until you run `sudo systemctl restart drop-platform`.

Undo: none needed. The worker role is off until you set `DROP_ROLE`.

## Step 2: check the tunnel

In `/etc/wireguard/wg0.conf` on the worker, three lines matter to DROP:

```ini
[Interface]
Address = 10.99.0.2/24

[Peer]
Endpoint = 203.0.113.10:51820
AllowedIPs = 10.99.0.1/32
```

- `Address` carries the mesh prefix, not `/32`. DROP admits callers from the
  subnet of this address, and a `/32` holds nobody else.
- `Endpoint` is an IP address, not a host name. A name must be looked up when
  the tunnel starts. If DNS is not ready, the tunnel starts late or fails, and
  DROP is ordered after it (step 4).
- `AllowedIPs` is the peer's own address with `/32`, one line per peer.
  WireGuard then accepts only that address from that peer.

The mesh subnet must not overlap another interface, `drop-net`, or any other
Docker network on either server.

Check:

```bash
ip -br addr show dev wg0            # shows 10.99.0.2/24
systemctl is-enabled wg-quick@wg0   # prints: enabled
sudo wg show wg0                    # the peer has a recent "latest handshake"
ping -c 3 10.99.0.1                 # the main server answers
ip -br addr                         # no other interface is inside 10.99.0.0/24
```

Apply a changed `wg0.conf` with `sudo systemctl restart wg-quick@wg0`. This
cuts the tunnel for a moment. Undo: put the old file back and restart again.

## The short way

`install.sh` does steps 3 to 7 in one command. Do steps 1 and 2 first: DROP
1.9.0 or later, and a working tunnel. Use the `install.sh` of a release that
has these options (the one after 1.9.0). Download it; do not run the copy in
`/opt/drop` as root, because the `drop` user can change that one.

```bash
curl -fsSL https://github.com/JulesNsenda/drop/releases/latest/download/install.sh -o install.sh
```

**On the main server** first. This only adds the firewall rule and restarts
nothing:

```bash
sudo bash install.sh --main-node
```

**On the worker**, with its own tunnel address:

```bash
sudo bash install.sh --worker=10.99.0.2
```

It first checks the tunnel, the DROP release, docker isolation, and that no app
uses something a worker does not support. If a check fails, it says why and
changes nothing. Then it adds the firewall rules, makes DROP start after the
tunnel, makes the bare domain answer `404`, sets the worker role and restarts
DROP once. The sites on that server drop for a moment.

- If DROP does not come up as a worker, the old `drop.env` is put back and DROP
  is restarted.
- If it is a worker but its private listener stays closed, the command fails
  and prints the reason. The apps run. See "When something is not right", and
  run the command again after the fix.
- It keeps the files from before: `/etc/drop/drop.env.before-worker` and
  `/root/<domain>.caddy.before-worker`. To go back, see "Back out".
- It is safe to run again. A tunnel that is not called `wg0` needs
  `--node-interface=<name>` on both servers.

Then run the two tests of step 3 that ask the other server, and go on with
step 8.

---

## Step 3: add the firewall rules, on both servers

DROP's own checks cannot cover three cases. Do this step right after the
tunnel works, on the main server first.

| Rule | On | What it does | Why |
|---|---|---|---|
| 1 | worker | The API port on the tunnel address answers only on `wg0` | Linux accepts a packet for that address on any interface |
| 2 | both | No container may open a connection into the tunnel | Docker rewrites a container's source address, so the other server would take the container for its host |
| 3 | worker | Nothing from the tunnel may open a connection to a container | Docker publishes ports (Redis on 6380) with NAT rules that INPUT rules never see |

Rule 2 on the **main server** protects the worker, and rule 2 on the worker
protects the main server. It also means that an app in a container cannot use
the tunnel at all.

A script adds the rules, and systemd runs it at every boot, before Docker and
DROP start. Install both files on **each** server:

```bash
sudo tee /usr/local/sbin/drop-node-firewall >/dev/null <<'EOF'
#!/bin/sh
# Firewall rules for a DROP server in a WireGuard mesh.
#   drop-node-firewall         add the rules that are missing (safe to run again)
#   drop-node-firewall check   say which rules are in place; changes nothing
set -eu
ROLE=worker       # worker, or main for the main server
WG_IF=wg0
WG_IP=10.99.0.2   # this server's WireGuard address
WG_IP6=           # its IPv6 WireGuard address, if it has one
API_PORT=3000
MODE=${1:-add}
MISSING=0

# One rule: report it (check), or put it at the top of its chain if it is missing.
rule() {
  cmd=$1 chain=$2
  shift 2
  if "$cmd" -w 5 -C "$chain" "$@" 2>/dev/null; then
    [ "$MODE" != check ] || echo "ok       $cmd $chain $*"
  elif [ "$MODE" = check ]; then
    echo "MISSING  $cmd $chain $*"
    MISSING=1
  else
    "$cmd" -w 5 -I "$chain" "$@"
  fi
}

rules() {
  cmd=$1 addr=$2
  # Made here so the rules exist before Docker starts. Docker keeps a chain that is already there.
  [ "$MODE" = check ] || "$cmd" -w 5 -N DOCKER-USER 2>/dev/null || true
  # Rule 2: no container may open a connection into the tunnel.
  rule "$cmd" DOCKER-USER -o "$WG_IF" -m conntrack --ctstate NEW -j DROP
  [ "$ROLE" = worker ] || return 0
  # Rule 3: nothing from the tunnel may open a connection to a container.
  rule "$cmd" DOCKER-USER -i "$WG_IF" -m conntrack --ctstate NEW -j DROP
  # Rule 1: the API port on the tunnel address answers only on the tunnel.
  rule "$cmd" INPUT ! -i "$WG_IF" -d "$addr" -p tcp --dport "$API_PORT" -j DROP
}

rules iptables "$WG_IP"
[ -z "$WG_IP6" ] || rules ip6tables "$WG_IP6"
exit "$MISSING"
EOF
sudo chmod 755 /usr/local/sbin/drop-node-firewall

sudo tee /etc/systemd/system/drop-node-firewall.service >/dev/null <<'EOF'
[Unit]
Description=Firewall rules for a DROP server in a WireGuard mesh
DefaultDependencies=no
Wants=network-pre.target
After=local-fs.target
Before=network-pre.target docker.service drop-platform.service shutdown.target
Conflicts=shutdown.target

[Service]
Type=oneshot
RemainAfterExit=yes
ExecStart=/usr/local/sbin/drop-node-firewall

[Install]
WantedBy=multi-user.target
EOF
```

**On the main server**, set `ROLE=main` at the top of the script (`WG_IP` is
not used there). Then start it and check:

```bash
sudo systemctl daemon-reload
sudo systemctl enable --now drop-node-firewall.service
sudo /usr/local/sbin/drop-node-firewall check     # one line, starting with "ok"
sudo docker run --rm --network drop-net busybox wget -T 5 -qO- http://10.99.0.2:3000/api/v1/health
ping -c 1 10.99.0.2                               # the server itself still reaches the worker
```

`check` runs `iptables -C` for each rule, so it tells you what is in the
kernel now, not whether the unit once ran. The `docker run` line asks the
other server from inside a container. It must end in
`wget: download timed out`. An answer, or `Connection refused`, means rule 2
is not working. If Docker says the network `drop-net` does not exist, leave
`--network drop-net` out: the rule covers every Docker network.

**On the worker**, keep `ROLE=worker` and set `WG_IP` (and `WG_IP6`, if the
tunnel has an IPv6 address you will list in `DROP_API_HOST`). Then run the
same commands, with `10.99.0.1` as the other server. The check prints three
lines that start with `ok`, or six with `WG_IP6`.

Then test rule 3 from the **main server**:

```bash
timeout 5 bash -c '</dev/tcp/10.99.0.2/6380' && echo open || echo closed    # must print: closed
```

`enable` makes the script run at every boot. Run the check again after the
next reboot. A firewall reload (`ufw reload`, `iptables -F`, a firewall
manager) can remove the rules while the server runs. After any such reload:
`sudo systemctl restart drop-node-firewall`.

Undo, on either server:

```bash
sudo systemctl disable drop-node-firewall.service
sudo iptables -D DOCKER-USER -o wg0 -m conntrack --ctstate NEW -j DROP
sudo iptables -D DOCKER-USER -i wg0 -m conntrack --ctstate NEW -j DROP            # worker only
sudo iptables -D INPUT ! -i wg0 -d 10.99.0.2 -p tcp --dport 3000 -j DROP          # worker only
sudo rm /etc/systemd/system/drop-node-firewall.service /usr/local/sbin/drop-node-firewall
sudo systemctl daemon-reload
```

## Step 4: start DROP after the tunnel

This makes systemd start the tunnel before DROP at boot. It goes in a drop-in
file, because the installer rewrites `drop-platform.service` on every deploy
and does not touch the drop-in directory.

```bash
sudo mkdir -p /etc/systemd/system/drop-platform.service.d
sudo tee /etc/systemd/system/drop-platform.service.d/10-wireguard.conf >/dev/null <<'EOF'
[Unit]
Wants=wg-quick@wg0.service
After=wg-quick@wg0.service
EOF
sudo systemctl daemon-reload
```

`Wants=` starts the tunnel together with DROP. `After=` makes DROP wait until
the tunnel has started or failed. `daemon-reload` reads the file and restarts
nothing.

**Use only `Wants=` and `After=`. Never `Requires=`, `BindsTo=` or `PartOf=`.**
With those, a tunnel that fails, stops or restarts takes DROP down with it,
and every site on the server. With `Wants=`, DROP starts even when the tunnel
does not, and keeps trying to open the private listener.

Because of `Wants=`, stopping `wg-quick@wg0` does not last: the next start of
DROP starts it again. To keep a worker off the mesh, mask the unit
(`sudo systemctl mask --now wg-quick@wg0`) or set `DROP_API_HOST=127.0.0.1`.

Check:

```bash
systemctl cat drop-platform                      # ends with the drop-in file
systemctl show drop-platform -p Wants -p After   # both lists name wg-quick@wg0.service
```

Undo: `sudo rm` the drop-in file, then `sudo systemctl daemon-reload`.

If your tunnel has another name, use it here and in the firewall script, and
set `DROP_NODE_INTERFACE` in step 7.

## Step 5: replace the apex host file with a stub

The installer writes one Caddy file for the bare domain:
`/var/drop/data/appconf/caddy/hosts/example.com.caddy`. It sends that host
name to the API on port 3000. If your file already sends the bare domain
somewhere else, for example to a deployed app, leave it and go to step 6.

**Overwrite the file. Never delete it.** `install.sh --provision` runs on
every deploy. It writes the default again when the file is missing, and
leaves an existing file alone.

Keep a copy outside the `hosts` directory (Caddy loads every `*.caddy` file in
it), then write the stub. If the file does not exist yet, skip the `cp`.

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

Any content is fine as long as nothing in it uses `reverse_proxy` to port
3000.

Check:

```bash
curl -s -o /dev/null -w '%{http_code}\n' -H 'Host: example.com' http://127.0.0.1/api/v1/health
```

It must print `404`. A `200` means the bare domain still reaches the API. A
`308` means the old file is still in use and redirects to HTTPS.

On a worker, a default file that came back by mistake exposes only
`/api/v1/health`. Keep the stub anyway: while the server still runs as
`standalone`, the stub is what keeps the API off the bare domain.

Undo: copy `/root/example.com.caddy.before-worker` back over the file and
restart `drop-platform`.

## Step 6: narrow the API to loopback

Unless you set `DROP_API_HOST` before, the API listens on every interface
(`0.0.0.0`). This step limits it to `127.0.0.1` while the server is still
`standalone`, so you find out what depended on the wide bind before the worker
role is involved.

First find the apps that need attention:

```bash
sudo sh -c "grep -lE '^(access|grantedApiScopes|mcp):' /var/drop/data/appconf/webapps/*.yaml"
```

Look at each file it prints. An empty `grantedApiScopes` list and an `mcp`
block with `auth: none` are fine. Remove anything else before step 7 (see
"What a worker does not support").

One thing breaks in this step already: an app with DROP API scopes calls the
API at `http://drop-host:3000` (its `DROP_API_URL`). **That address stops
answering as soon as the API listens on `127.0.0.1` only.**

`drop.env` belongs to root. Keep a copy, then edit it:

```bash
sudo cp -p /etc/drop/drop.env /etc/drop/drop.env.before-worker
sudoedit /etc/drop/drop.env
```

Add this line, or change the existing one, and restart:

```
DROP_API_HOST=127.0.0.1
```

```bash
sudo systemctl restart drop-platform
sudo ss -ltn | grep ':3000 '                           # one line, on 127.0.0.1:3000
curl -fsS http://localhost:3000/api/v1/health/live     # what the deploy script's health gate asks
drop list --all                                        # the CLI still works
```

Then run every job that calls this server's API, for example a CI deploy, and
see that it still works. Do it now, not after step 7.

Undo, **only before step 7**: put `/etc/drop/drop.env.before-worker` back and
restart `drop-platform`. After step 7 that copy is the wrong way back; use
"Back out".

## Step 7: turn the worker role on, in two restarts

**First the role alone.** Add one line to `drop.env`
(`sudoedit /etc/drop/drop.env`) and leave `DROP_API_HOST=127.0.0.1` as it is:

```
DROP_ROLE=worker
```

```bash
sudo systemctl restart drop-platform
sudo journalctl -u drop-platform --since "5 minutes ago" | grep "Node role"    # ends in: Node role: worker
```

Do not go on until you see `Node role: worker`. If the line says `standalone`,
the name of the variable is misspelt, and a standalone DROP would open the
whole API on the WireGuard address in the next part. If the log has a line
that starts with `DROP_ROLE='`, the value is misspelt.

From this restart on, Caddy's requests get only `/api/v1/health`, and the log
says the private listener is closed because `DROP_API_HOST` has no private
address. That is expected.

**Then the address.** Change the list and restart again:

```
DROP_API_HOST=127.0.0.1,10.99.0.2
```

```bash
sudo systemctl restart drop-platform
sudo journalctl -u drop-platform --since "5 minutes ago" | grep "Private API"
sudo ss -ltn | grep ':3000 '
```

The log must have this message (each line also has a time and a level):

```
Private API listener is open on 10.99.0.2 (peers: 10.99.0.2/24)
```

`peers` is the tunnel address with its prefix: every address in
`10.99.0.0/24` may connect. `ss` shows two lines, `127.0.0.1:3000` and
`10.99.0.2:3000`, and nothing on `0.0.0.0`.

If the message is missing, the listener is closed. See "When something is not
right". The apps are not affected.

- Keep `127.0.0.1` in the list. A worker listens on it even when you leave it
  out, because the CLI and Caddy call the API there.
- Add `DROP_NODE_INTERFACE=<name>` only if your tunnel is not called `wg0`.

Undo: see "Back out".

## Step 8: read the node status

On the worker:

```bash
curl -s -H @- http://127.0.0.1:3000/api/v1/admin/node <<<"X-API-Key: $DROP_ADMIN_KEY"
```

You want `"role":"worker"`, `"state":"open"` and an empty `"violations"` list.

Then from the **main server**, through the tunnel. Set `DROP_ADMIN_KEY` there
the same way first; it is the worker's key.

```bash
curl -s http://10.99.0.2:3000/api/v1/health
curl -s -H @- http://10.99.0.2:3000/api/v1/admin/node <<<"X-API-Key: $DROP_ADMIN_KEY"
curl -s -o /dev/null -w '%{http_code}\n' http://10.99.0.2:3000/dashboard
curl -s -o /dev/null -w '%{http_code}\n' http://10.99.0.2:3000/api/v1/auth/status
```

The first two answer. The last two print `404`. Do not run these on the worker
itself: with rule 1 in place, a call from the worker to its own
`10.99.0.2:3000` gets no answer, because it does not arrive on `wg0`.

## Step 9: register the worker on the main server

On the **main server's** dashboard, signed in as an admin, open **Nodes** and
choose **Add node**. Give it a name, the worker's WireGuard address
(`10.99.0.2`), its API port and the worker's admin API key. The node should
show **Healthy** with its DROP version.

- The key is stored encrypted and cannot be read back. It is sent only to an
  address in the network of a tunnel on the main server, never over another
  interface. The tunnel address there needs the mesh prefix too (`/24`, not
  `/32`).
- Changing a node's address or port needs the key again.
- The first healthy answer ties the node to that installation (`instanceId`).
  If you rebuild the worker, remove the node and add it again.
- Removing a node changes nothing on the worker. Revoke its API key there.
- A backup of the main server holds the list of nodes but not their keys.
  After a `drop restore` on a new server, each node shows **Needs a key**: edit
  it and enter one. On the same server that is needed only for a node whose
  address or port has changed since the backup.

| Status | What to do |
|---|---|
| No tunnel | Bring the tunnel up on the main server, or correct the address. Nothing was sent. |
| Needs a key | Edit the node and enter an admin API key of the worker. |
| Unreachable | Check that DROP runs on the worker, that its private listener is open (step 8), and the firewall rules (step 3). |
| Key refused | The key was revoked, is not an admin key, or its owner must change their password on the worker. |
| Not a worker | Set `DROP_ROLE=worker` there (step 7). |
| Wrong server | Another installation answers at that address, or one that is registered already. |
| Version mismatch | Upgrade the server the message names. |
| Bad response | Something else answers at that address, a DROP from before the worker role, or a worker without an instance id. |

**Applications** now lists the apps of every server, with a filter per server.
Open a worker's app to see its logs, metrics and deploys, and to change it. When
a worker cannot be read, its own apps are replaced by a notice and the rest of
the list is not affected. Its apps may well still be running: only the main
server cannot see them. All of this is for admins.

To undo it, remove the node.

### Changing a worker's apps

On **Deploy**, choose the server under **Deploy to**, then upload files or give a
repository. An app's page has the buttons for the rest. All of it is for admins,
and the main server's activity log records who did it.

- **The worker decides.** It applies its own checks and limits, and the main
  dashboard shows its reason when it refuses.
- **A new app on a worker needs a name that is free on every server**: on this
  one, and among the apps and monorepos each worker last listed. Upper and lower
  case count as the same. The names of the services inside a new monorepo are not
  checked. Apps that already share a name keep working. A worker that has not answered since the main server started
  cannot be checked, and a deploy to the main server itself does not look at the
  workers' names.
- **All admins count as one user on a worker**, because the main server has one API
  key for it. They share its limits: one upload at a time, and 20 deploys an hour
  (`DROP_MAX_REDEPLOYS_PER_HOUR` in the worker's `drop.env`).
- **Authentication must be on** on the main server.
- **A git deploy uses the worker's own git tokens** and its own network access to
  the repository. A push does not redeploy it, because GitHub cannot reach a
  worker. Use **Redeploy**.
- **If the connection breaks during a change**, the message says that the outcome
  is not known. Look at the app before you try again.
- **Both servers need this version of DROP.** An older worker still shows its apps,
  but refuses changes until you upgrade it.

What the private listener takes for this, always with a credential:

| Method | Routes under `/api/v1` |
|---|---|
| `GET`, `HEAD` | `/apps/<app>/rollback`, `/apps/<app>/domain`, `/secrets/<app>` (names only), `/git/tokens` (names only) |
| `POST` | `/apps/<app>/` followed by `source`, `start`, `stop`, `restart`, `redeploy`, `rollback`, `promote` or `domain/verify`; `/git/deploy` |
| `PUT` | `/secrets/<app>`, `/apps/<app>/domain` |
| `DELETE` | `/apps/<app>`, `/secrets/<app>/<KEY>` |

---

## Domains and certificates of a worker

An app on a worker gets `<app>.<the worker's domain>`, and Caddy on the worker
gets the certificate. The main server takes no part, so these need to be right
on the worker:

1. **Find its public IP address.** The **Nodes** page shows it under the app
   domain. "No public IP on this server" means that the worker is behind NAT. Its
   provider's console shows the address then, and `DROP_PUBLIC_IPS=<address>` in
   its `/etc/drop/drop.env` tells DROP (restart DROP after that).
2. **Point DNS at it:** an `A` record for `*.<the worker's domain>`. The worker's
   domain must not be the main server's. A subdomain of it is fine: with
   `*.example.com` on the main server, `*.n2.example.com` can be the worker, because
   DNS prefers the closer name.
3. **Open TCP 80 and 443** to the worker in your provider's firewall, and nothing
   else new. Behind NAT, forward both ports to it.

Check from your own computer, with an app that runs on the worker:
`curl -I https://<app>.<the worker's domain>`.

**A custom domain** is set on the app's page on the main dashboard, under
**Domains**. Create the DNS record it shows, then choose **Verify DNS**. The worker
checks that the name points at the worker, routes it, and gets the certificate.
To move a name from an app on the main server to one on a worker, set it on the
worker first, change the DNS record, verify, and then remove it from the old app.
Visitors get a certificate error between the DNS change and the verification.

---

## Reading `/api/v1/admin/node`

The answer uses the API's usual envelope. These fields are inside `data`:

| Field | Meaning |
|---|---|
| `role`, `roleKnown` | `standalone` or `worker`. `roleKnown` is `false` when `DROP_ROLE` has a value DROP does not know. |
| `version`, `isolation`, `domainSuffix`, `time` | What this DROP runs, and its clock. |
| `publicAddresses` | The addresses its DNS records should point at: `DROP_PUBLIC_IPS`, else the public addresses on its interfaces. Empty behind NAT. |
| `apiCompat`, `surfaceVersion` | What the main server checks before it works with this one. Nothing to do with them by hand. |
| `instanceId` | A random id for this installation, kept in `/var/drop/data/drop-svc/node.json` and not part of a backup. `null` means the file cannot be used; the log has a warning. It is a label, not a password. |
| `privateListener.state` | `n/a`: a standalone server. `closed`: not listening, see `violations`. `binding`: the checks pass but no address is open yet. `partial`: some addresses are open. `open`: all of them are. |
| `privateListener.configured`, `.addresses` | The private addresses in `DROP_API_HOST`, and those listening now. |
| `privateListener.violations` | Why the listener may not open, checked at the moment you ask. Each entry says how to fix it. |
| `privateListener.lastCheck` | What the listener last acted on. It can lag behind `violations` by up to a minute. `closed` with an empty `violations` means the next check will open it. |
| `privateListener.bindErrors` | The addresses that could not be opened, each with the error. |
| `refused.private`, `refused.loopback` | What each listener has turned away since DROP started: `requests` (answered with a 404) and `connections` (dropped). `loopback` counts the requests that were not local. |

A healthy worker shows `state: open` **and** an empty `violations`. A
`refused` count that keeps growing means something keeps asking for a route
that is not offered. The log names the caller.

On a server made from an image of another DROP, remove
`/var/drop/data/drop-svc/node.json` before the first start. Otherwise both
servers report the same `instanceId`.

---

## When something is not right

A closed private listener takes nothing down. The apps, Caddy and the local
API keep working, with one exception:

**An app whose config file cannot be loaded is down, on any DROP.** Its status
is `errored`, and it is not started and not routed until the file is repaired
with DROP stopped. The reason in the log starts with `Config file ` and says
how. If you remove the file instead, the app loses its access rule, its API
scopes and its domains. Set them again before you open the app.

Find the reason:

```bash
sudo journalctl -u drop-platform --since "1 hour ago" | grep -E "Private API|Worker loopback door"
```

or read `violations` on `/api/v1/admin/node`. The log shows a reason once,
when it changes. It is a warning at first, and an error once the retries have
slowed to one a minute.

| Log message starts with | Meaning |
|---|---|
| `Private API listener is closed: ` | A check failed. The reasons follow, separated by ` \| `. |
| `Private API listener is waiting to bind (will keep retrying): ` | The checks pass, but an address could not be opened. Each address and its error follow. |
| `Private API listener has no address to open` | No private address is configured. |
| `Private API listener on 10.99.0.2 failed and was closed (will retry): ` | A listener that was open reported an error. |
| `Private API listener now admits peers from: ` | The tunnel subnet changed while the listener was open. |
| `Private API door refused GET "/dashboard" from "10.99.0.1"` | A caller on the mesh asked for a route that is not offered. It got a 404. |
| `Private API door dropped a connection from "203.0.113.7": not a peer on the node interface` | A caller outside the WireGuard subnet connected. |
| `Worker loopback door refused GET "/dashboard" from "127.0.0.1" (forwarded for "203.0.113.7")` | A request that was not local asked for more than `/api/v1/health`. It got a 404. The last address is the one Caddy forwarded it for. |

The `door` lines are logged at most once a minute for the same route or
caller. The counts under `refused` are complete.

The reasons you are most likely to see, as DROP prints them:

- `DROP_API_HOST address '10.99.0.2' is not assigned to interface 'wg0'. Check that the tunnel is up and that this is the node's WireGuard address. DROP_NODE_INTERFACE only needs setting if the tunnel is not named 'wg0'.`
  Run `ip -br addr show dev wg0`. If the tunnel is only late, the listener
  opens by itself.
- `DROP_API_HOST address '10.99.0.2' is configured on 'wg0' as 10.99.0.2/32, a single-host subnet, so no peer could reach it. Give the tunnel address the mesh prefix (e.g. 10.99.0.2/24).`
  Fix `Address` in `wg0.conf` (step 2).
- `No private address in DROP_API_HOST, so there is nothing for the private listener to open. List 127.0.0.1 and the WireGuard address (e.g. 127.0.0.1,10.99.0.2).`
  Expected between the two restarts of step 7.
- `App 'shop': Access rules and shares are not supported on a worker. Remove them with DELETE /api/v1/apps/shop/access (anyone who can reach the app can then open it).`
  The lines for API scopes and `mcp.auth: drop` have the same shape.
- A reason that starts with `DROP_ROLE='`: the value is misspelt. Fix it in
  `drop.env` and restart.

Every reason ends with its remedy. Remove an app feature on the worker itself:

```bash
curl -s -X DELETE -H @- http://127.0.0.1:3000/api/v1/apps/shop/access <<<"X-API-Key: $DROP_ADMIN_KEY"
```

The listener opens within a minute, without a restart.

---

## Reaching the dashboard of a worker

A worker's dashboard is not served through a public host name. Open an SSH
tunnel from your own computer:

```bash
ssh -L 13000:127.0.0.1:3000 <user>@203.0.113.20
```

While that session is open, browse to `http://localhost:13000/dashboard` on
your own computer. Sign out of the dashboard before you close the session.

---

## Back out

To make the server a standalone DROP again, edit `/etc/drop/drop.env`: remove
the `DROP_ROLE` line **and** set `DROP_API_HOST=127.0.0.1`. Then
`sudo systemctl restart drop-platform`.

- **Never remove the `DROP_API_HOST` line to back out.** Without it a
  standalone DROP listens on every interface again. Removing only `DROP_ROLE`
  is wrong too: a standalone DROP opens the whole API on every address in the
  list, the WireGuard address included, and does not start when one is
  missing.
- **Never roll the code back to a release without the worker role while
  `drop.env` lists a WireGuard address.** 1.8.4 opens the whole API on that
  address, with no checks. Older releases ignore `DROP_API_HOST` and listen on
  every interface. Set `DROP_API_HOST=127.0.0.1` first, then roll back.

Check:

```bash
sudo journalctl -u drop-platform --since "5 minutes ago" | grep "Node role"   # Node role: standalone
sudo ss -ltn | grep ':3000 '                                                  # only 127.0.0.1:3000
```

The firewall rules (step 3) and the drop-in (step 4) can stay. They do no harm
on a standalone server. Put the old apex file back (step 5) only if you want
the dashboard on the bare domain again.

---

## Upgrading

Upgrade the main server first, then the workers. A main server works with a
worker one release behind; it offers only what that worker knows. By hand, use
on each server the way you installed it.

**With the deploy pipeline of this repository** (`.github/workflows/deploy.yml`),
every deploy can update the workers too. The pipeline deploys the main server,
waits until it is healthy, and then gives each worker the same build, one at a
time. A worker that fails its health check is rolled back, the workers after it
are left alone, and the run fails. If the main server fails, no worker is
touched.

A worker needs no SSH from the internet: GitHub connects to the main server,
and from there through the tunnel. Set it up once per worker:

1. Install the deploy key on the worker, the same public key as on the main
   server. This restarts nothing.

   ```bash
   sudo bash install.sh --bootstrap --deploy-pubkey="ssh-ed25519 AAAA..."
   ```

2. If `/opt/drop` is a git clone (`ls -d /opt/drop/.git` finds it), move the
   clone's data away. From then on upgrade this server only with the pipeline.

   ```bash
   sudo mv /opt/drop/.git /root/drop-git-before-pipeline
   ```

3. From the main server, check that SSH answers on the tunnel. Any answer that
   names SSH is right:

   ```bash
   timeout 5 bash -c 'exec 3<>/dev/tcp/10.99.0.2/22; head -n 1 <&3'
   ```

4. In the GitHub repository, under **Settings > Secrets and variables > Actions >
   Variables**, add the **repository** variable `DROP_WORKERS` with the tunnel
   addresses as a JSON list: `["10.99.0.2"]`. An environment variable does not
   work here.

To stop, delete the variable. A rollback by hand works on a worker as on the
main server: see [DEPLOY-ROLLBACK.md](DEPLOY-ROLLBACK.md).

---

## Backing up and restoring a worker

**Each server makes its own backups.** A backup of the main server holds the
list of its workers and nothing of their apps.

`drop backup` saves the settings, secrets, app configs and databases. It does
**not** save the apps' code (`data/webapps`) or the files they wrote
(`data/appdata`). Save those next to it, and copy both off the server: the
backup holds the key that opens the secrets, so keep the copy private.

```bash
sudo -u drop env DROP_ROOT=/var/drop node /opt/drop/dist/cli/index.js backup
sudo -u drop tar -C /var/drop/data -czf /var/drop/data/backup/files.tgz webapps appdata
```

If `tar` is refused a file, a container wrote it as another user: run that line
without `-u drop`.

### Restoring it on a new server

The main server and the other workers are not involved.

1. Install the same DROP release with docker isolation and the same domain
   (see the README), and wait until it has started once. That first start makes
   its database server. Put the backup and `files.tgz` in a folder that the
   `drop` user can read, here `/var/drop/restore`.
2. Stop DROP, put the files back, start only the database server, and restore:

   ```bash
   sudo systemctl stop drop-platform
   sudo tar -C /var/drop/data -xzpf /var/drop/restore/files.tgz --same-owner
   PG="sudo -u drop /var/drop/apps/drop-svc/pgsql/bin/pg_ctl -D /var/drop/data/db/pgdata"
   $PG -o "-p 5433 -k /var/drop/data/pgsock" -l /tmp/drop-restore-pg.log -w start
   sudo -u drop env DROP_ROOT=/var/drop node /opt/drop/dist/cli/index.js restore /var/drop/restore/backup-<timestamp> --confirm
   $PG -w stop
   sudo systemctl start drop-platform
   ```

   The restore reports one issue on a new server: `database "drop_internal"
   already exists`. That one is harmless, because this database is empty. Any
   other issue is real.
3. Check that the apps run: `drop list --all`.
4. Point the domain's DNS at the new server. Set up the tunnel with the same
   tunnel address, and put the new server's WireGuard key in the main server's
   `wg0.conf`. Then make it a worker again with [The short way](#the-short-way).
5. On the main dashboard, remove the node and add it again. It is a new
   installation, so the old entry says **Wrong server**. The worker's API keys
   came back with the backup; the main server still needs one typed in.

On the **same** server, skip steps 1 and 4 and the last step.

---

## Moving apps to a worker, and restores

- **Move an app by deploying it on the worker.** Never copy files from another
  server's `data/appconf`. A copied config can carry an access rule, API
  scopes or `mcp.auth: drop`. The worker's refusals never see a copied file,
  so the feature lands anyway and closes the private listener.
- Deploying moves the code only. Move the app's database, files and secrets
  yourself.
- **After a `drop restore`, read `/api/v1/admin/node`.** A backup can bring
  back app configs with features a worker does not support.

## What the private listener does not prove

It trusts an address, not an identity: any host that can send from the mesh
subnet can ask for its few routes. Everything but the health route also needs a
credential of the worker. An admin API key of a worker can deploy code there and
delete its apps, so guard it, and keep the firewall rules of step 3. DROP does not check them.
Authentication between servers comes with a later milestone.
