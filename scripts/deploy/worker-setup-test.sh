#!/usr/bin/env bash
#
# Exercise `install.sh --worker=` and `--main-node` on a made-up server, with
# systemctl, journalctl, ip and iptables stubbed. Every assertion is on the
# files and rules left behind, and on what a refusal did NOT touch.
#
# install.sh sets its own PATH, so the stubs have to sit in /usr/sbin. Only ever
# in a throwaway container, as CI runs it (see _verify.yml):
#
#   docker run --rm -v "$PWD":/repo:ro ubuntu:24.04 bash /repo/scripts/deploy/worker-setup-test.sh

set -euo pipefail

[[ -f /.dockerenv && ! -d /run/systemd/system ]] || { echo "Run this in a throwaway container only." >&2; exit 1; }

INSTALL="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)/install.sh"
readonly INSTALL
readonly ENV=/etc/drop/drop.env HOSTS=/var/drop/data/appconf/caddy/hosts APPS=/var/drop/data/appconf/webapps
PASS=0
FAIL=0

check() {
  if [[ "$2" == "$3" ]]; then
    printf '  ok   %s\n' "$1"; PASS=$((PASS + 1))
  else
    printf '  FAIL %s\n       expected: %s\n       actual:   %s\n' "$1" "$2" "$3"; FAIL=$((FAIL + 1))
  fi
}
has() { grep -qF -- "$1" "$2" 2>/dev/null && echo yes || echo no; }

stub() { cat > "/usr/sbin/$1"; chmod 755 "/usr/sbin/$1"; }
stub systemctl <<'EOF'
#!/bin/sh
echo "$*" >> /tmp/systemctl.log
if [ "$*" = "restart drop-node-firewall.service" ]; then exec /usr/local/sbin/drop-node-firewall; fi
EOF
stub ip <<'EOF'
#!/bin/sh
[ -s /tmp/cidr ] || exit 1
echo "5: wg0    inet $(cat /tmp/cidr) scope global wg0"
EOF
stub journalctl <<'EOF'
#!/bin/sh
cat /tmp/journal
EOF
# -C looks a rule up, -I puts it in, -N makes a chain.
stub iptables <<'EOF'
#!/bin/sh
shift 2; op=$1; shift
case $op in
  -C) grep -qxF -- "$*" /tmp/rules ;;
  -I) echo "$*" >> /tmp/rules ;;
esac
EOF
# Nothing here waits for a real service.
stub sleep <<'EOF'
#!/bin/sh
EOF
hash -r
id drop >/dev/null 2>&1 || useradd -m drop

server() {
  rm -rf /opt/drop /var/drop /etc/drop /etc/systemd/system/drop-* /usr/local/sbin/drop-* /root/*.before-worker
  mkdir -p /opt/drop/dist/core "$HOSTS" "$APPS" /etc/drop /etc/systemd/system
  touch /opt/drop/dist/core/worker-node.js
  : > /tmp/rules; : > /tmp/systemctl.log
  echo 10.99.0.2/24 > /tmp/cidr
  # No newline at the end: an appended setting must still get its own line.
  printf 'DROP_DOMAIN_SUFFIX=n2.example.com\nDROP_API_HOST=0.0.0.0\nDROP_ISOLATION=docker' > "$ENV"
  printf 'n2.example.com {\n    reverse_proxy localhost:3000\n}\n' > "$HOSTS/n2.example.com.caddy"
  printf 'name: shop\ngrantedApiScopes: []\nmcp:\n  path: /mcp\n  auth: none\n' > "$APPS/shop.yaml"
  printf 'Node role: worker\nPrivate API listener is open on 10.99.0.2\n' > /tmp/journal
}
run() { bash "$INSTALL" "$@" > /tmp/out 2>&1 && echo 0 || echo $?; }
# What a refused run must leave as it was.
state() { find /etc/drop /etc/systemd/system /usr/local/sbin "$HOSTS" -type f -exec sha256sum {} + | sort; cat /tmp/rules; grep restart /tmp/systemctl.log || true; }

echo "A server becomes a worker"
server
check "exits 0" 0 "$(run --worker=10.99.0.2)"
check "role" yes "$(has DROP_ROLE=worker "$ENV")"
check "addresses" "DROP_API_HOST=127.0.0.1,10.99.0.2" "$(grep DROP_API_HOST "$ENV")"
check "the setting before is intact" "DROP_ISOLATION=docker" "$(grep DROP_ISOLATION "$ENV")"
check "drop.env is private" 600 "$(stat -c %a "$ENV")"
check "the old drop.env is kept" yes "$(has DROP_API_HOST=0.0.0.0 "$ENV.before-worker")"
check "three firewall rules" 3 "$(wc -l < /tmp/rules)"
check "the API rule names the address" yes "$(has '-d 10.99.0.2 -p tcp --dport 3000' /tmp/rules)"
check "DROP starts after the tunnel" yes "$(has After=wg-quick@wg0.service /etc/systemd/system/drop-platform.service.d/10-wireguard.conf)"
check "and does not depend on it" no "$(has Requires= /etc/systemd/system/drop-platform.service.d/10-wireguard.conf)"
check "the bare domain answers 404" yes "$(has 'respond 404' "$HOSTS/n2.example.com.caddy")"
check "its old file is kept" yes "$(has reverse_proxy /root/n2.example.com.caddy.before-worker)"

echo "A second run changes nothing but the restart"
before="$(state | grep -v restart)"
check "exits 0" 0 "$(run --worker=10.99.0.2)"
check "same state" "$before" "$(state | grep -v restart)"

echo "Settings made by hand are kept"
server
sed -i 's/reverse_proxy .*/reverse_proxy localhost:4001/' "$HOSTS/n2.example.com.caddy"
run --main-node >/dev/null
sed -i 's/^WG_IP6= /WG_IP6=fd00::2 /' /usr/local/sbin/drop-node-firewall
cp /usr/sbin/iptables /usr/sbin/ip6tables
echo "DROP_API_PORT=3100" > /tmp/port; { echo; cat /tmp/port; } >> "$ENV"
check "exits 0" 0 "$(run --worker=10.99.0.2)"
check "a bare domain sent to an app" yes "$(has localhost:4001 "$HOSTS/n2.example.com.caddy")"
check "the IPv6 address" yes "$(has WG_IP6=fd00::2 /usr/local/sbin/drop-node-firewall)"
check "the API port" yes "$(has '--dport 3100' /tmp/rules)"

echo "Refusals touch nothing"
refused() {
  local what=$1 before; shift
  before="$(state)"
  check "$what: refused" 1 "$(run "$@")"
  check "$what: nothing changed" "$before" "$(state)"
}
server; : > /tmp/cidr;                                          refused "no tunnel" --worker=10.99.0.2
server; echo 10.99.0.2/32 > /tmp/cidr;                          refused "a /32" --worker=10.99.0.2
server;                                                         refused "another address" --worker=10.99.0.9
server;                                                         refused "not an address" --worker=n2
server; sed -i 's/=docker/=none/' "$ENV";                       refused "no docker isolation" --worker=10.99.0.2
server; rm /opt/drop/dist/core/worker-node.js;                  refused "an old DROP" --worker=10.99.0.2
server; echo 'access:' >> "$APPS/shop.yaml";                    refused "an access rule" --worker=10.99.0.2
server; sed -i 's/auth: none/auth: drop/' "$APPS/shop.yaml";    refused "mcp.auth: drop" --worker=10.99.0.2
server; printf 'grantedApiScopes:\n  - users:create\n' > "$APPS/a.yaml"; refused "API scopes" --worker=10.99.0.2
server;                                                         refused "another mode as well" --worker=10.99.0.2 --provision

echo "A DROP that does not come up as a worker gets its settings back"
server; cp "$ENV" /tmp/env.old; echo "Node role: standalone" > /tmp/journal
check "fails" 1 "$(run --worker=10.99.0.2)"
check "drop.env is as it was" "$(cat /tmp/env.old)" "$(cat "$ENV")"
check "restarted twice" 2 "$(grep -c 'restart drop-platform' /tmp/systemctl.log)"

echo "A closed listener is reported, and the worker stays"
server; printf 'Node role: worker\nPrivate API listener is closed: signup is on\n' > /tmp/journal
check "fails" 1 "$(run --worker=10.99.0.2)"
check "says why" yes "$(has 'signup is on' /tmp/out)"
check "still a worker" yes "$(has DROP_ROLE=worker "$ENV")"

echo "The main server"
server; echo 10.99.0.1/24 > /tmp/cidr; cp "$ENV" /tmp/env.old
check "exits 0" 0 "$(run --main-node)"
check "one rule" "DOCKER-USER -o wg0 -m conntrack --ctstate NEW -j DROP" "$(cat /tmp/rules)"
check "drop.env is as it was" "$(cat /tmp/env.old)" "$(cat "$ENV")"
check "DROP was not restarted" 0 "$(grep -c 'restart drop-platform' /tmp/systemctl.log || true)"
rm "$ENV"
check "works without a drop.env" 0 "$(run --main-node)"

printf '\n%d passed, %d failed\n' "$PASS" "$FAIL"
[[ "$FAIL" == 0 ]]
