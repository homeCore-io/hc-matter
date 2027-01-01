#!/usr/bin/env bash
# Runs a command where Matter's mDNS can reach nothing real: a new network
# namespace (no root needed) holding loopback and one dummy interface, which
# gives matter.js a multicast link that leads nowhere.
#
#   tests/e2e/confined.sh <command> [arguments...]
#
# Anything the command needs (a broker, a scratch homeCore) must be started
# inside too: nothing outside the namespace is reachable from it.
set -euo pipefail
if [ "${HCM_CONFINED:-}" != 1 ]; then
  exec env HCM_CONFINED=1 unshare -Urn "$0" "$@"
fi
others=$(ip -o link show | awk -F': ' '$2 != "lo" {print $2}')
if [ -n "$others" ]; then
  echo "confined: this is not a fresh namespace, it has: $others. Nothing was started" >&2
  exit 2
fi
ip link set lo up
ip link add hcm0 type dummy
ip addr add 10.77.0.1/24 dev hcm0
ip link set hcm0 up multicast on
ip route add 224.0.0.0/4 dev hcm0
# Left alone, the link-local address is tentative for a moment and matter.js cannot bind it.
for _ in $(seq 1 50); do ip -6 addr show dev hcm0 | grep -q tentative || break; sleep 0.1; done
echo "confined: $(ip -o link show | awk -F': ' '{print $2}' | tr '\n' ' ')and nothing else"
exec "$@"
