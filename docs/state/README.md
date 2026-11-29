---
id: nessa-docs
title: Nessa Docs
kind: system
status: implemented
summary: Nessa Docs reads a project's docs/state Markdown and draws it as pages, charts and the work in progress.
parent: null
sources:
  - server/catalog.ts
  - src/app.tsx
diagramLinks:
  Work: track-work
  Live: live-reader
---

# Nessa Docs

Nessa Docs reads the Markdown under a project's `docs/state` folder and shows it
as a map of pages with charts. It never runs the system a chart describes.

These pages describe Nessa Docs itself. Most of how it works is in
[the architecture](../architecture.md). The pages here cover the parts that are
easiest to follow as a chart.

```mermaid card=map title="What Nessa Docs reads"
flowchart LR
    Pages[Pages in docs/state] --> Catalog[Catalog and Health]
    Work[Work records in docs/state/work] --> Catalog
    Catalog --> Reader[Reader and MCP explorer]
    Catalog --> Live[Live updates and reader control]
```

- [Track work on a chart](track-work/README.md): how agents record progress, and how
  the reader shows it.
- [Live reader](live-reader.md): how a local tab sees edits and allows a paired
  MCP process to operate the reader.
- [Read project docs through MCP](mcp-project.md): how to find and validate a
  project's documentation without giving MCP write access.
