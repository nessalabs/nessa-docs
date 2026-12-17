# Nessa Docs

A reader for system maps that live next to a project's code. A coding agent
writes the maps as Markdown pages with Mermaid diagrams in the project's
`docs/state` folder. Nessa Docs shows them as clickable charts: open a box to
read what that state means, or follow it to a deeper page. The pages still
read fine on their own, without the app.

![Nessa Docs showing a statechart from the included example](docs/images/standalone-flow.png)

Nessa Docs only reads. It does not write the pages, upload anything, or run
the system it shows. It works on its own, without the rest of Nessa.

## Try it

You need Node.js 22.13+ (22.x, 24.x or 26+) on macOS or Linux.

```sh
git clone https://github.com/nessalabs/nessa-docs.git
cd nessa-docs
npm ci
npm run build
npm start
```

Open <http://127.0.0.1:4311> and choose **Browse example**. To read your own
project, choose **Open project** and pick a folder that has a
`docs/state/README.md`.

## Write maps for your project

The [nessa-docs skill](skills/nessa-docs/SKILL.md) teaches a coding agent to
write the pages from your source. Copy it into your project:

```sh
mkdir -p /path/to/your-project/.agents/skills
cp -R skills/nessa-docs /path/to/your-project/.agents/skills/
```

Then ask your agent:

> Use the nessa-docs skill to map this project's system and important user
> flows in docs/state. Read the source, explain the main states and decisions in
> plain English, and mark anything proposed or not yet verified.

Check the pages before you open them:

```sh
npm run --silent validate:docs -- --project /absolute/path/to/your-project
```

This checks structure, links and diagrams. It cannot tell whether the text
matches the code, so read the pages against the code they cite. The
[format reference](skills/nessa-docs/references/format.md) has the rules, and
the [store example](examples/store) is a complete map.

## Other ways to use it

- **On GitHub:** a browser extension shows a repository's `docs/state` in this
  reader. Get it for
  [Chrome](https://github.com/nessalabs/nessa-docs/raw/main/extension/downloads/nessa-docs-chrome.zip)
  or [Firefox](https://github.com/nessalabs/nessa-docs/raw/main/extension/downloads/nessa-docs-firefox.zip),
  then follow the [install steps](extension/README.md#install). It collects no
  personal data ([privacy policy](PRIVACY.md)).
- **In Claude Code:** `/plugin marketplace add nessalabs/nessa-docs`, then
  `/plugin install nessa-docs@nessa-docs`. It adds `/nessa-docs:map` and
  `/nessa-docs:refresh`. See the [plugin README](plugins/nessa-docs/README.md).
- **Through MCP:** an agent can send a set of pages to an MCP server and show
  the same reader in a host that supports MCP Apps. After `npm run build`,
  register it with
  `codex mcp add nessa-docs -- node "$PWD/dist/server/server/mcp/main.js"`.
  Pages are kept in memory unless you turn on
  [local saving](docs/durable-bundles.md). Agents that connect by URL can use
  `npm run start:mcp:http` with a bearer token
  ([Serve over HTTP](docs/mcp-app.md#serve-over-http-for-remote-agents)).
  See [MCP Apps](docs/mcp-app.md) and
  [host integration](docs/host-integration.md).

## Develop

```sh
npm run typecheck
npm test
npm run build
npm run verify:mcp
```

For UI work, run `npm run dev:api` and `npm run dev:client` in two terminals,
then open <http://127.0.0.1:5173>. [AGENTS.md](AGENTS.md) has the code map and
checks; see also the [architecture](docs/architecture.md) and
[browser verification](verification/CHECKLIST.md).

MIT licensed. Third-party notices are in
[THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
