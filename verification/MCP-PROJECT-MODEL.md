# Project MCP rule-check evidence

Scope: [project read statechart](../docs/state/mcp-project.md) and its
`ProjectDocs.tla` / `ProjectDocs.cfg`, reviewed independently against
`server/mcp/main.ts`, `server/mcp/server.ts`, `server/mcp/project-docs.ts` and
`server/mcp/project-files.ts`. The source checkpoint is on the statechart.
This does not review the work-lifecycle model or change its saved result.

Reproduce the 29 November 2026 run with the pinned TLC 1.7.4 jar:

```sh
npm run build:server
node verification/mcp-project-model.mjs /absolute/path/to/tla2tools.jar
```

Spec SHA-256: `07f8edf9a7b2da4aadfafd331a6f5348f3df568a5e04df068bfa3499de9dd7af`.
Config SHA-256: `667827a1820bb0501192d541c1fd465be511c687bd3832934ce9a991380310c9`.
The canonical checker found 551 reachable states; all seven invariants held,
with no timeout, state cap, or unchecked rule.

| Negative control | Observed broken rule and relevant path |
| --- | --- |
| Let a memory session return the project location | `OptInOnly`: start in memory, request location. |
| Include outside payload in an escape diagnostic | `Contained`: edit, observe, respond with outside data. |
| Mark an invalid catalog valid | `InvalidIsNotValid`: edit, observe invalid input, respond valid. |
| Fail despite a usable catalog | `CleanReturnsContent`: observe a clean project, return failure. |
| Attach data after the boundary becomes unavailable | `UnavailableFailsClosed`: edit, observe unavailability, respond with data. |
| Return cached content under the current label | `FreshAtRead`: read once, edit, then respond with the older captured payload. |
| Reuse an old observation on a new request | `FreshAtRead`: the new request's generation differs from the reused observation. |
| Let a separate tool write after checking a usable project | `NoProjectWrites`: edit, observe, respond, invoke the tool. |

Each control broke only the named rule, with no unchecked rules. Review found
that status alone could not distinguish stale data or leakage through an
otherwise valid partial result. The model now keeps the request generation,
observed generation, response label and payload provenance separate. A second
review found that installing the checker could write to an operator-selected
cache inside the project. Project mode now omits the writable checker entirely;
the existing memory and private-store tools keep it. The reader URL is a
loopback hint, not proof that the standalone process has opened the same root.

The bounds are one startup, one outstanding catalog request at a time, and two
external changes. TLC checks safety of that abstraction, not executable
TypeScript, liveness, simultaneous filesystem edits, symlink races or transport
ordering. Project observation numbers order explorer responses by request
admission; they are not a version of a transaction on disk. The stdio and
browser test (`npm run verify:mcp-project`) separately exercises project
selection, external edits, work replay, containment, and ordinary refresh.
