#!/usr/bin/env bash
# Regenerate the local HTTPS dev certificate (CA + server cert with SANs
# for the machine's CURRENT IPv4 addresses and its Tailscale MagicDNS
# name). Run this after a DHCP address change, then restart `npm run
# dev:https` and reinstall .storage/https/ca.crt on clients (phone).
# Clerk's Secure session cookies require a trusted HTTPS origin on every
# non-localhost host, which this provides.
set -euo pipefail
cd "$(dirname "$0")/.."
mkdir -p .storage/https
cd .storage/https

if [[ ! -f ca.key ]]; then
  openssl req -x509 -newkey rsa:2048 -nodes -keyout ca.key -out ca.crt -days 3650 \
    -subj "/CN=MegaTube Local CA" \
    -addext "basicConstraints=critical,CA:TRUE" \
    -addext "keyUsage=critical,keyCertSign,cRLSign"
fi

IPS=$(hostname -I | tr ' ' '\n' | grep -E '^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+$' | sort -u | paste -sd, -)
FQDN=$(tailscale status --json 2>/dev/null | python3 -c "import sys,json; d=json.load(sys.stdin); print(d.get('Self',{}).get('DNSName','').rstrip('.'))" 2>/dev/null || echo "")
SAN="DNS:localhost,IP:127.0.0.1"
[[ -n "$FQDN" ]] && SAN="$SAN,DNS:$FQDN"
for ip in ${IPS//,/ }; do SAN="$SAN,IP:$ip"; done
echo "SANs: $SAN"

openssl req -newkey rsa:2048 -nodes -keyout server.key -out server.csr \
  -subj "/CN=${FQDN:-localhost}" -addext "subjectAltName=$SAN"
openssl x509 -req -in server.csr -CA ca.crt -CAkey ca.key -CAcreateserial \
  -out server.crt -days 825 -copy_extensions copy 2>/dev/null ||
openssl x509 -req -in server.csr -CA ca.crt -CAkey ca.key -CAcreateserial \
  -out server.crt -days 825 -extfile <(printf "[san]\nsubjectAltName=%s\n" "$SAN") -extensions san
rm -f server.csr ca.srl
openssl x509 -in server.crt -noout -ext subjectAltName
echo "Done. Install ca.crt on clients (Android: Settings > Security > Install certificate)."
