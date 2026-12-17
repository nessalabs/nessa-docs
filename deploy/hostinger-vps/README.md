# Host the MCP HTTP server on a Hostinger VPS

These files put [the HTTP server](../../docs/mcp-app.md#serve-over-http-for-remote-agents)
on one small Ubuntu 24.04 VPS, such as Hostinger's KVM 1, at
`https://<your hostname>/mcp`. Caddy in front of it gets the HTTPS certificate
and renews it; systemd keeps the server running.

| File | What it is |
| --- | --- |
| `setup.sh` | Sets up a fresh server, and updates it when run again |
| `nessa-docs-mcp.service` | The systemd service, hardened, on `127.0.0.1:4312` |
| `Caddyfile` | HTTPS for your hostname, passing streamed responses through |

## Before you start

1. A VPS with Ubuntu 24.04 and root SSH access.
2. A hostname for it, such as `mcp.example.com`, with a DNS `A` record that
   points at the VPS's IPv4 address. Caddy can only get the certificate once
   this resolves. Add an `AAAA` record only if the VPS has IPv6.
3. Ports 80 and 443 open in any firewall the provider has in front of the VPS.
   The script opens them in the VPS's own firewall (`ufw`) and keeps SSH open.

## Set it up

SSH in as root (or a sudo user) and run:

```sh
curl -fsSLO https://raw.githubusercontent.com/nessalabs/nessa-docs/main/deploy/hostinger-vps/setup.sh
sudo bash setup.sh mcp.example.com
```

To deploy a branch or commit other than `main`, give it second:
`sudo bash setup.sh mcp.example.com my-branch`.

The script:

1. Installs security updates, turns on automatic security updates, and allows
   only SSH, HTTP and HTTPS through `ufw`.
2. Installs Node.js 24 from NodeSource and Caddy from its official repository.
3. Creates a `nessa` system user, clones this repository to `/opt/nessa-docs`,
   and runs `npm ci --ignore-scripts` and `npm run build` as that user.
4. Makes a random 64-character token and writes it, with the hostname, to
   `/etc/nessa-docs/mcp.env`, which only root can read.
5. Installs and starts the `nessa-docs-mcp` service and checks that it refuses
   a request without the token.
6. Writes `/etc/caddy/Caddyfile` for the hostname (keeping any earlier one as
   `Caddyfile.before-nessa`) and reloads Caddy.
7. Runs `verification/mcp-http.mjs` against `https://<hostname>/mcp`: a wrong
   or missing token is refused, two sessions stay separate, and documents can
   be created, shown and opened in the explorer.

It never prints the token. Read it with:

```sh
sudo sed -n 's/^NESSA_DOCS_MCP_HTTP_TOKEN=//p' /etc/nessa-docs/mcp.env
```

## Connect an agent

Give the agent the URL `https://<hostname>/mcp` and the header
`Authorization: Bearer <token>`. Anyone with the token can open sessions, so
keep it out of slides, screen shares and chat logs.

To check the server from your own machine after `npm ci` in a checkout:

```sh
NESSA_DOCS_MCP_HTTP_URL=https://mcp.example.com/mcp \
NESSA_DOCS_MCP_HTTP_TOKEN=<token> \
npm run verify:mcp-http
```

## Update, rotate, look

| To | Run |
| --- | --- |
| Deploy the latest `main` | `sudo bash /opt/nessa-docs/deploy/hostinger-vps/setup.sh mcp.example.com` |
| Rotate the token | `sudo rm /etc/nessa-docs/mcp.env`, then run the script again |
| See the server's log | `journalctl -u nessa-docs-mcp -n 100` |
| See Caddy's log | `journalctl -u caddy -n 100` |
| Restart | `sudo systemctl restart nessa-docs-mcp` |

A restart, an update or a reboot ends every open MCP session, and memory-mode
pages go with it; agents reconnect and send their documents again.

## What it does not do

- It serves memory mode only. The server refuses to start with a project path,
  a durable store or a live reader token, and `check_model` stays off.
- One shared token is the only sign-in; there is no per-user OAuth.
- It does not back anything up, because the server keeps nothing on disk.
