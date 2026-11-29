---
id: mcp-project
title: Read project docs through MCP
kind: statechart
status: implemented
summary: A local operator can point MCP at one project's documentation without
  giving it a way to edit the project.
parent: nessa-docs
diagramLinks: {}
sources:
  - server/mcp/main.ts
  - server/mcp/server.ts
  - server/mcp/project-docs.ts
  - server/mcp/project-files.ts
  - server/catalog.ts
sourceRevision: "58f3c389788a2cbfa93b437fea36239a5aabb7bf"
model:
  spec: tla/mcp-project/ProjectDocs.tla
  config: tla/mcp-project/ProjectDocs.cfg
  steps:
    Start: The operator selects the mode before tools are available.
    Edit: An external editor changes the project independently of MCP.
    Location: Report the fixed location only in project mode.
    Observe: Read the currently available documentation under the fixed boundary.
    Respond: Return the observed docs or Health result, or report that the read failed.
    OtherTools: Refuse replacement and keep the writable checker off the project
      tool surface.
modelCheck:
  sourceRevision: "58f3c389788a2cbfa93b437fea36239a5aabb7bf"
  checker: tlc-1.7.4
  date: 2026-11-29T22:26:03.788Z
  config: tla/mcp-project/ProjectDocs.cfg
  modelDigest: 472aa90a1b84ba6c2b3cdc8b3826281651f54f3e34ce7ebf0456d9d3bc7b0735
  states: 551
  held:
    - OptInOnly
    - Contained
    - InvalidIsNotValid
    - CleanReturnsContent
    - UnavailableFailsClosed
    - FreshAtRead
    - NoProjectWrites
  broke: []
  unchecked: []
---
# Read project docs through MCP

A local agent can ask MCP where the documentation lives, edit it with its own
file permissions, then check the result. The operator selects one project at
startup. MCP does not edit it, and a tool call cannot change the selection.

```mermaid card=lifecycle title="Read a fixed project"
stateDiagram-v2
    [*] --> Startup
    Startup --> Bundle: start with memory or private storage
    Startup --> Project: start with one project only
    Startup --> Refused: conflicting or unusable startup configuration
    Project --> Project: docs_location / give authoring context
    Project --> Reading: read, show or validate / read disk again
    Project --> Project: replace_docs / refuse project writes
    Reading --> Project: available / return pages or Health
    Reading --> Project: unavailable / report the failure
    class Startup start
    class Reading working
    class Refused ended
```

## Edit and check

Call `docs_location` to get paths and authoring rules. Make the edit in the
agent's editor, then call `validate_docs` for errors and Health warnings.
Call `read_docs` or `show_docs` again to see disk content. Refresh the ordinary
reader to see the same edit there. MCP is not a file watcher and a read is not
a transaction across several files. If validation overlaps an edit, run it
again after the editor finishes.

Keep work history append-only: add one record named `<at>-<by>.md` per change,
under the page's work folder (or its task subfolder). The existing lifecycle
validator refuses invalid events and checks `accept` and `answer` against
`work.people`. It cannot prove who wrote a file or restore edits or deletions
made independently of MCP. Review the agent's diff in its own host.

## Rule check

The model covers one startup and up to two external changes. It checks that
default tools do not disclose project paths, project reads stay inside the
configured boundary, invalid work is not reported as valid, each request
observes disk afresh, and MCP does not write the project. It models observed
read outcomes, not operating-system races, authentication, or liveness.
See [rule-check evidence](../../verification/MCP-PROJECT-MODEL.md) for the
checks, their counterexamples and the mapping to code.
