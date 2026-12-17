# Nessa Docs in MCP Apps

This adapter adds a document explorer with memory, private durable storage, and opt-in read-only project mode to the existing standalone
browser. Nessa Docs is the agent-authored system map/flow browser; its charts
are Mermaid diagrams, not a generic analytics or spreadsheet product.

## Research and design

Checked against current official sources on 2026-10-31:

- [OpenAI UI guide](https://developers.openai.com/plugins/build/chatgpt-ui):
  use `_meta.ui.resourceUri` and the MCP Apps bridge; retain text fallback.
- [MCP Apps](https://modelcontextprotocol.io/extensions/apps/overview) and
  [SDK](https://apps.extensions.modelcontextprotocol.io/api/): Apps is an
  extension to MCP. Generic MCP support alone does not establish UI support.
  The current official SDK is `@modelcontextprotocol/ext-apps` 2.x, using the
  modular MCP SDK 2.x. Its wire format interoperates with 1.x Apps hosts.
- [OpenAI connection/testing](https://developers.openai.com/plugins/deploy/connect-chatgpt):
  ChatGPT custom MCP servers need a reachable HTTPS endpoint or Secure MCP
  Tunnel, plugin creation/installation and workspace permission. A local stdio
  process alone is not a ChatGPT connection.
- [Nessa extensions](https://github.com/nessalabs/nessa-extensions) already
  targets MCP Apps. The laptop checkout is behind main: its packages are empty,
  but current GitHub main implements `app-shell` (bridge, React binding, fake
  host, build helper) and `server-kit` (tool/view definitions, negotiation,
  stdio and loopback HTTP). Both remain private version 0.0.0 workspace
  packages, bundled by extensions rather than published for independent use.
  This standalone repository therefore uses the official SDK without a sibling
  checkout or private workspace dependency. If this adapter moves into the
  extensions workspace, compose it with those kits rather than duplicate them.
  Current server-kit handles 2025 initialization and 2026-07-28 request-envelope
  negotiation; this slice deliberately negotiates the initialize-based core
  revisions listed below. The gateway hosts extension servers; Nessa Docs
  remains independent of that gateway.

The portable standard is the implementation target. Older `mcp-ui` HTML
resource conventions and OpenAI `window.openai` aliases are unnecessary here.
OpenAI documentation explicitly describes iframe UI in ChatGPT; its mention of
Codex tool support is not proof that every Codex surface renders MCP Apps.
Actual ChatGPT, Codex desktop, Codex CLI and Nessa host behavior must be recorded
separately. CLI users receive the full text/structured fallback.

Design review: compose `server/mcp` around the existing catalog and link
resolver, using a closed virtual repository for bundles and a fixed
documentation boundary for local projects. Compose `src/mcp` around the existing Markdown and Mermaid components,
with an injected chart-navigation callback. Browser onboarding is not part of
this adapter. Do not move model content into the HTML template. Do not turn the
local read-only HTTP API into a remotely writable filesystem service.

## Run and tool flow

```sh
npm ci
npm run build
npm run start:mcp
```

For a local host with stdio MCP support, configure a server command equivalent
to `node /absolute/checkout/dist/server/server/mcp/main.js`. Use `node` directly
rather than npm if the host requires clean protocol stdout. This checkout does
not install that connection or change host configuration.

1. The model calls `replace_docs` with `expectedRevision: 0` and
   `files: [{ path: "docs/state/README.md", markdown: "…" }]`. Include the complete
   frontmatter and all linked pages, following the existing
   [format](../skills/nessa-docs/references/format.md).
2. The catalog validates the bundle and returns revision 1. Invalid bundles do
   not replace an accepted version.
3. The model calls `show_docs`. A capable host reads
   `ui://nessa-docs/explorer-v1.html` and supplies the tool result to that iframe.
   In ChatGPT, `show_docs` also advertises a thread entrypoint so the user can
   open the same MCP explorer as a content tab beside the conversation. An empty
   bundle opens with a prompt to create one; Refresh reads it after creation.
4. The user follows diagram nodes or document buttons, switches between
   diagrams and details, pans/zooms charts, and opens chart explanations beside
   the chart on wide panels. Document, view, and selected chart detail are sent
   to the model through `ui/update-model-context` when the host supports it.
5. For an edit, the model calls `read_docs`, reconciles the complete returned
   `snapshot.files`, then calls `replace_docs` with the current revision and all
   files. Refresh in the explorer reads the latest bundle through the host.

For restart-safe local saving, see [durable bundles](durable-bundles.md).

## Serve over HTTP for remote agents

Agents that run elsewhere, such as a cloud bot or a hosted chat app, connect to
an MCP server by URL rather than by starting a local process. The HTTP entry
point serves the same bundle tools over
[Streamable HTTP](https://modelcontextprotocol.io/specification/2025-06-18/basic/transports#streamable-http):

```sh
npm run build
export NESSA_DOCS_MCP_HTTP_TOKEN="$(openssl rand -hex 32)"
npm run start:mcp:http   # http://127.0.0.1:4312/mcp
```

Every request sends `Authorization: Bearer <token>`. The token is required, must
be at least 32 characters, and is compared in constant time. Configure the
client with the URL and that header.

| Setting | Default | Meaning |
| --- | --- | --- |
| `NESSA_DOCS_MCP_HTTP_TOKEN` | none (required) | Shared bearer secret |
| `NESSA_DOCS_MCP_HTTP_PORT` | `4312` | Listening port |
| `NESSA_DOCS_MCP_HTTP_BIND` | `127.0.0.1` | Listening address |
| `NESSA_DOCS_MCP_HTTP_ALLOWED_HOSTS` | none | Extra public hostnames, comma separated, no scheme or port |
| `NESSA_DOCS_MCP_HTTP_CHECKS` | off | `1` registers `check_model` |

To reach it from the internet, put it behind an HTTPS reverse proxy or tunnel
and add the public hostname to `NESSA_DOCS_MCP_HTTP_ALLOWED_HOSTS`. The server
checks the `Host` header, and any browser `Origin`, against `localhost`,
`127.0.0.1`, `[::1]` and those names, which blocks DNS rebinding. It speaks plain
HTTP itself, so never expose the port without TLS in front of it.
[`deploy/hostinger-vps/`](../deploy/hostinger-vps/README.md) sets this up on one
Ubuntu VPS with Caddy for HTTPS and a hardened systemd service.

Each MCP session gets its own server and memory bundle, so two callers never
see each other's pages. A session ends on `DELETE`, after 30 minutes without a
request, or when the process stops; its pages are gone then. At most 16
sessions are open at once: a new session first closes idle ones, then the one
unused longest. A request body is limited to 1 MiB, which fits the bundle limits
below.

The HTTP server refuses to start with `NESSA_DOCS_MCP_PROJECT`,
`NESSA_DOCS_STORE` or `NESSA_DOCS_LIVE_TOKEN` set. Reading a local project,
saving to a private store and controlling a paired reader tab stay with the
local stdio process. `check_model` is off by default because it downloads the
checker and runs TLC on the server; turn it on only for callers you trust with
that.

The token is one shared secret, not per-user sign-in: anyone holding it can
open sessions. Rotate it by restarting with a new value. OAuth for public
multi-user hosting is not implemented.

To check a running server, set `NESSA_DOCS_MCP_HTTP_URL` to its `/mcp` URL and
`NESSA_DOCS_MCP_HTTP_TOKEN` to its token, then run `npm run verify:mcp-http`.

## Read a local project without writing it

For a trusted local stdio host, set `NESSA_DOCS_MCP_PROJECT=/absolute/path/to/project`
in the MCP server environment. The directory must already contain a real
`docs/state` directory. Do not also set `NESSA_DOCS_STORE`: the server refuses
to start rather than choosing between them. Leave both unset for memory mode.
The standalone reader's `NESSA_DOCS_PROJECT` setting does not opt MCP in.

1. Call `docs_location` to get the fixed absolute paths, the authoring references,
   parsed config including `work.people`, and where to add work records. A
   detected standalone reader URL is a hint; open the same project there.
   The probe checks loopback on port 4311 (or the server's configured `PORT`).
2. Make the edit directly with the agent's file permissions and review its
   diff. Add a new work record for each change; do not edit or remove old ones.
   MCP itself refuses `replace_docs`.
3. Call `validate_docs` to see errors and Health warnings, including rejected
   work records. Warnings do not make the whole project invalid. Call
   `show_docs` or `read_docs` to reread the project, then refresh the standalone
   reader to see the edit there. No watcher or live push is required.

Project reads carry an observation number for the explorer, not a stored
revision or a token for editing. They return accepted pages and their Health
issues if the system document is present; use `validate_docs` if it is missing
or the project exceeds the MCP explorer payload limits. Reads are not atomic
across files. `read_config` without draft text reads the current config.
`check_model` is unavailable in project mode because checker installation and
saved receipts can write to disk. Run that check separately with your own
permissions; `validate_docs` doesn't execute a model.

Project mode discloses documentation and, in `docs_location`, absolute folder
paths to the host and model. Do not enable it for a remote or untrusted host or
for documentation you don't want it to see. It does not inspect source links,
outside note folders or Git history. Symlinks and multiply-linked files are
not read. Changing the selected directory identity requires a restart.
The adapter checks file and path identity around reads; it isn't a sandbox
against an untrusted local process that can race directory moves.

## Control the standalone reader

The stdio process can also control a paired local browser tab, separately from
the bundle explorer. Set the same `NESSA_DOCS_LIVE_TOKEN` on the standalone
server and the stdio process, using a secret of 32 random bytes encoded as 64
lowercase hexadecimal characters. The stdio process connects only to
`127.0.0.1`; set `NESSA_DOCS_LIVE_PORT` if the standalone server uses a
port other than 4311. Without a token, the stdio process does not offer reader-control tools.

After a person chooses **Allow agent control** in the tab, call `get_state`
before calling navigation or interaction tools. More than one enabled reader
is ambiguous, even if they show the same project. **Take control** or hand
navigation revokes the grant. The paired host can receive one committed
`state_changed` update over MCP logging for the takeover; it receives no
continuing feed while control is off. The host needs to surface these logging
notifications if it wants to pass them to its model.

`open_source` can reveal an already available note preview in the reader and
return its public label and repository-relative reference, never its contents
or preview title. `type_text` only targets document search. A timed-out or
disconnected action may have already changed the browser; read its state
before retrying. See the [live reader state map](state/live-reader.md) for
selection, revocation and error handling. These tools do not publish bundles
into the local project.

## Check a model

`check_model` runs TLC on a page in the bundle, or on spec and config text
passed in the call. It is the same checker as the app button. A finished check
of a bundle page writes `modelCheck` into that page and publishes a new
revision. A missing checker is reported, with an install action, and is not a
pass. Rules that hit the state cap or timeout are not checked, and not checked
is not a pass. The model checks the design, not the code. Include linked
`.tla` and `.cfg` files in the bundle when checking by page path. See
[rule checking](model-check.md).

`read_config` is read-only and model-visible. It returns the bundle's
`docs/state/nessa-docs.yaml` as parsed data with the built-in cards and state
roles, or checks a draft passed as `text` without saving it. A bundle may hold
that one YAML file as `{ path, text }`; an invalid config makes `replace_docs`
refuse the bundle.

`replace_docs` is model-visible and mutating/destructive (whole-bundle
replacement). `read_docs` is read-only, model/app-visible. `show_docs` is
read-only and model-visible. `check_model` is model- and app-visible. It can
install TLC (a network download) and it rewrites one page's `modelCheck`. All tools declare schemas, annotations and text
fallback. The HTML resource and `show_docs` thread entrypoint are advertised
at registration time, including to clients that do not advertise an Apps
capability; those clients continue using the text fallback. The server supports
the initialize-based MCP revisions 2025-11-25, 2025-06-18 and 2024-11-05.
The Apps bridge negotiates independently when a host opens the resource.

## State and refusal contract

| Current state | Input | Guard/result | Next state |
| --- | --- | --- | --- |
| Empty | Read | Tool error, no content | Empty |
| Empty | Show | Open the explorer with an empty state | Empty |
| Empty or revision N | Replace | Schema, size, catalog and expected revision pass | Publish revision N+1 atomically |
| Any | Cancellation observed before commit | Refuse publication; release validation admission | Unchanged |
| Any | Invalid bundle | Error, no mutation | Unchanged |
| Revision N | Stale expected revision | Conflict; read/reconcile before retry | Unchanged |
| Concurrent replacements | Same expected revision | One commit wins; check revision again after async validation | One newer revision |
| Explorer at N | Result older than N | Ignore | N |
| Explorer in scope A | Result from scope B | Show refusal, retain accepted content | A |
| Explorer | Refresh/open-link refused | Show readable error | Accepted content retained |
| Process exits/restarts | Memory mode | Recreate from authored files | Empty new scope |
| Graceful restart | Durable mode | Restore validated scope/revision and Markdown | Last committed state |
| Sync unconfirmed after publication | Durable mode | Error; read/reconcile | New visible revision |

Only one replacement is validated at a time; overlapping attempts are refused
before entering the parser queue. One stdio process owns one bundle, limited to
64 files (pages and linked models together), 64 Ki characters per file and 256 KiB of total UTF-8 Markdown. Memory
mode loses documents on restart. Opt-in durable mode writes only to the private,
operator-selected store, commits before reporting durable success, and restores
its scope/revision through validation. A lost/unconfirmed acknowledgement must
be reconciled with `read_docs` before retry. The store drains admitted disk work
before releasing its writer lock on graceful shutdown.

There is no tenant/account service. Over stdio, scope is the MCP
process/store, not a chat conversation; callers sharing it share its bundle.
Run separate processes/stores for separate document sessions. Over HTTP, scope
is the MCP session, as described in [Serve over HTTP](#serve-over-http-for-remote-agents). A UI reload needs
the host to replay its tool result; Refresh obtains the accepted revision.
Selecting a page shares scope/revision/document ID through
`ui/update-model-context` when supported, without triggering a new model turn.
Presentation state stays inside each iframe; denied Web Storage falls back to
memory. Storage status distinguishes session-only, saved locally and
save-unconfirmed, with the current standalone snapshot path where applicable.

Model tools cannot select laptop paths. Without project opt-in the catalog sees
only its closed virtual repository. Durable restore reads only the selected
owned store through bounded containment/identity/hash checks.
Cross-page links resolve only inside this bundle. Source references can display
authored paths but cannot reveal file contents or prove those files exist.
Model HTML is shown as text; Mermaid uses the existing strict renderer. The
static UI carries all its JS/CSS inline and declares empty connection/resource/
frame domain lists and no requested permissions. External links go through the
host's open-link request, which may refuse them.

The packaged HTML currently includes the complete Mermaid bundle (about
5.8 MB uncompressed). Host payload limits and startup behavior need testing in
actual target hosts; local browser success does not establish those limits.

See [host connection and persistence decisions](host-integration.md) for exact
setup steps, inspected laptop configuration, published capability evidence and
the implemented durable-storage contract.

## Verification and remaining host work

```sh
npm run typecheck
npm test
npm run build
npm run verify:mcp
npm run verify:durable
npm run verify:browser
```

`verify:mcp` uses the official SDK as a real stdio client, then Chromium and
WebKit inside a local test host with an opaque, script-only iframe and restrictive
CSP. It tests the protocol, rendering/navigation, refresh, stale/cross-session
results, HTML injection, host refusal and responsive layout. This is not an
independent conformance certification or an actual ChatGPT/Codex session.

The local stdio connection has been tested in ChatGPT desktop with synthetic
documents. The thread entrypoint metadata and side detail layout pass local
protocol and browser tests. A fresh Codex `app-server` connection now lists
the resource and entrypoint; the revised descriptor still needs a desktop host
reconnection and visible panel check. See the [right-panel plan](mcp-right-panel-plan.md).
The HTTP entry point is verified with the official SDK client over a real
socket (`npm run verify:mcp-http`); no actual remote host session is recorded
yet. No public deployment or remote storage was added. Public multi-user
hosting needs per-user sign-in and durable tenant storage; do not expose the
local stdio process or its store as a shared service.
Use synthetic documents when doing the next actual host test. See [the recorded local results](../verification/MCP-RESULTS.md). Record the host
version, capability advertisement, UI result, permissions/refusals, payload
limit and reconnect behavior before claiming that host is supported.
