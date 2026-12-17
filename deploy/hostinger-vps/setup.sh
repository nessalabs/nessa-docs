#!/usr/bin/env bash
# Sets up the Nessa Docs MCP HTTP server on a fresh Ubuntu 24.04 VPS, behind
# Caddy for HTTPS. Run as root after the hostname's DNS A record points here:
#
#   sudo bash setup.sh mcp.example.com [git-ref]
#
# Safe to run again: later runs update the code to git-ref (default main),
# rebuild, restart, and keep the existing token. See README.md beside this file.
set -euo pipefail

REPO_URL="https://github.com/nessalabs/nessa-docs.git"
APP_DIR="/opt/nessa-docs"
DATA_DIR="/var/lib/nessa-docs"
ENV_DIR="/etc/nessa-docs"
ENV_FILE="$ENV_DIR/mcp.env"
UNIT="nessa-docs-mcp"
NODE_MAJOR=24

say() { printf '\n==> %s\n' "$*"; }
die() { printf 'setup.sh: %s\n' "$*" >&2; exit 1; }

HOSTNAME_ARG="${1:-}"
GIT_REF="${2:-main}"
[[ $EUID -eq 0 ]] || die "run as root (sudo bash setup.sh <hostname>)"
[[ -n "$HOSTNAME_ARG" ]] || die "usage: sudo bash setup.sh <hostname> [git-ref]"
MCP_HOST="${HOSTNAME_ARG,,}"
[[ "$MCP_HOST" =~ ^([a-z0-9]([a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,}$ ]] \
  || die "'$HOSTNAME_ARG' is not a hostname like mcp.example.com (no https:// or path)"
[[ "$GIT_REF" =~ ^[A-Za-z0-9._/-]+$ ]] || die "'$GIT_REF' is not a branch, tag or commit"
. /etc/os-release
[[ "${ID:-}" == "ubuntu" ]] || die "this script is written for Ubuntu 24.04 (found ${PRETTY_NAME:-unknown})"
[[ "${VERSION_ID:-}" == "24.04" ]] || echo "warning: tested on Ubuntu 24.04, found $PRETTY_NAME" >&2

export DEBIAN_FRONTEND=noninteractive

say "Installing base packages and security updates"
apt-get update -q
apt-get install -y -q ca-certificates curl git gnupg openssl ufw unattended-upgrades \
  debian-keyring debian-archive-keyring apt-transport-https
dpkg-reconfigure -f noninteractive unattended-upgrades

say "Firewall: allow SSH, HTTP and HTTPS only"
ufw allow OpenSSH
# Keep the port this SSH session came in on, in case it is not 22.
SSH_PORT="$(awk '{print $4}' <<<"${SSH_CONNECTION:-}")"
if [[ "$SSH_PORT" =~ ^[0-9]+$ && "$SSH_PORT" != 22 ]]; then ufw allow "$SSH_PORT/tcp"; fi
ufw allow 80/tcp
ufw allow 443/tcp
ufw allow 443/udp
ufw --force enable

say "Node.js $NODE_MAJOR (NodeSource)"
if ! command -v node >/dev/null || [[ "$(node -p 'process.versions.node.split(".")[0]')" != "$NODE_MAJOR" ]]; then
  curl -fsSL "https://deb.nodesource.com/setup_${NODE_MAJOR}.x" -o /tmp/nodesource_setup.sh
  bash /tmp/nodesource_setup.sh
  rm -f /tmp/nodesource_setup.sh
  apt-get install -y -q nodejs
fi
node -v

say "Caddy (official apt repository)"
if ! command -v caddy >/dev/null; then
  curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/gpg.key' \
    | gpg --dearmor --yes -o /usr/share/keyrings/caddy-stable-archive-keyring.gpg
  curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/debian.deb.txt' \
    > /etc/apt/sources.list.d/caddy-stable.list
  chmod o+r /usr/share/keyrings/caddy-stable-archive-keyring.gpg /etc/apt/sources.list.d/caddy-stable.list
  apt-get update -q
  apt-get install -y -q caddy
fi
caddy version

say "Service user and code in $APP_DIR ($GIT_REF)"
if ! id nessa >/dev/null 2>&1; then
  useradd --system --home-dir "$DATA_DIR" --create-home --shell /usr/sbin/nologin nessa
fi
install -d -o nessa -g nessa -m 0755 "$APP_DIR"
as_nessa() { runuser -u nessa -- env HOME="$DATA_DIR" "$@"; }
if [[ ! -d "$APP_DIR/.git" ]]; then
  as_nessa git clone --quiet "$REPO_URL" "$APP_DIR"
fi
as_nessa git -C "$APP_DIR" fetch --quiet --tags origin "$GIT_REF"
as_nessa git -C "$APP_DIR" checkout --quiet --detach FETCH_HEAD
echo "at $(as_nessa git -C "$APP_DIR" log -1 --format='%h %s')"

say "Installing dependencies and building"
# --ignore-scripts: no package install hooks run on the server; the build
# does not need them.
(cd "$APP_DIR" && as_nessa npm ci --ignore-scripts --no-audit --no-fund && as_nessa npm run build --silent)
[[ -f "$APP_DIR/dist/server/server/mcp/http-main.js" ]] || die "build did not produce the HTTP server"

say "Token and settings in $ENV_FILE"
install -d -o root -g root -m 0700 "$ENV_DIR"
TOKEN=""
if [[ -f "$ENV_FILE" ]]; then
  TOKEN="$(sed -n 's/^NESSA_DOCS_MCP_HTTP_TOKEN=//p' "$ENV_FILE")"
fi
if [[ -z "$TOKEN" ]]; then
  TOKEN="$(openssl rand -hex 32)"
  echo "made a new token"
else
  echo "kept the existing token"
fi
umask 077
cat > "$ENV_FILE" <<ENV
NESSA_DOCS_MCP_HTTP_TOKEN=$TOKEN
NESSA_DOCS_MCP_HTTP_ALLOWED_HOSTS=$MCP_HOST
ENV
chmod 0600 "$ENV_FILE"
umask 022

say "systemd service $UNIT"
install -m 0644 "$APP_DIR/deploy/hostinger-vps/nessa-docs-mcp.service" "/etc/systemd/system/$UNIT.service"
systemctl daemon-reload
systemctl enable --quiet "$UNIT"
systemctl restart "$UNIT"
for _ in $(seq 1 20); do
  code="$(curl -s -o /dev/null -w '%{http_code}' -X POST http://127.0.0.1:4312/mcp || true)"
  [[ "$code" == "401" ]] && break
  sleep 1
done
[[ "${code:-}" == "401" ]] || { journalctl -u "$UNIT" -n 30 --no-pager; die "the service did not start"; }
echo "listening on 127.0.0.1:4312 (refuses requests without the token, as it should)"

say "Caddy for https://$MCP_HOST"
if [[ -f /etc/caddy/Caddyfile && ! -f /etc/caddy/Caddyfile.before-nessa ]]; then
  cp /etc/caddy/Caddyfile /etc/caddy/Caddyfile.before-nessa
fi
sed "s/MCP_HOSTNAME/$MCP_HOST/" "$APP_DIR/deploy/hostinger-vps/Caddyfile" > /etc/caddy/Caddyfile
caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile >/dev/null
systemctl enable --quiet caddy
systemctl reload caddy 2>/dev/null || systemctl restart caddy

say "Checking https://$MCP_HOST/mcp end to end"
ok=""
for _ in $(seq 1 12); do
  if (cd "$APP_DIR" && as_nessa env NESSA_DOCS_MCP_HTTP_URL="https://$MCP_HOST/mcp" \
        NESSA_DOCS_MCP_HTTP_TOKEN="$TOKEN" node verification/mcp-http.mjs); then
    ok=1; break
  fi
  sleep 10
done
unset TOKEN

if [[ -n "$ok" ]]; then
  say "Done. Nessa Docs MCP is live at https://$MCP_HOST/mcp"
else
  say "The service runs, but https://$MCP_HOST/mcp did not answer yet"
  echo "Usually the DNS A record does not point at this server yet, or Caddy is"
  echo "still getting the certificate. Check with: journalctl -u caddy -n 50"
  echo "Then run this script again; it keeps the token."
fi
echo
echo "Connect an agent with:"
echo "  URL:    https://$MCP_HOST/mcp"
echo "  Header: Authorization: Bearer <token>"
echo "Read the token with:  sudo sed -n 's/^NESSA_DOCS_MCP_HTTP_TOKEN=//p' $ENV_FILE"
