---
id: live-reader
title: Live reader
kind: statechart
status: implemented
summary: A selected local reader refreshes after file edits and can opt into
  commands from a paired MCP process.
parent: nessa-docs
sources:
  - server/http.ts
  - server/main.ts
  - server/live-reader/events.ts
  - server/live-reader/watch.ts
  - server/mcp/live-reader.ts
  - server/mcp/main.ts
  - src/app.tsx
  - src/document-page.tsx
  - src/markdown.tsx
  - src/reference-peek.tsx
  - src/styles.css
  - src/live-reader/connection.ts
  - src/live-reader/view.ts
  - src/router.tsx
sourceRevision: "79874f91aee0201c82b48e9b2fe93b692c10d99b"
diagramLinks: {}
model:
  spec: tla/LiveReader.tla
  config: tla/LiveReader.cfg
  steps:
    Init: Start with no connection or agent authority.
    RouteOpen: Open a listener for one of the two tabs.
    RouteEnable: The person opts in on a connected tab.
    RouteClose: A tab disconnects and loses its eligibility.
    RoutePin: Pin the only enabled reader for the current paired process.
    RouteReplacePair: A different paired session replaces the one that owns the pin.
    RouteDispatch: Check the paired session and choose the only eligible tab.
    Connect: Open a new listener for the selected project.
    Enable: The person creates a new grant for this browser connection.
    RequestEnable: The person asks for a grant on the active connection.
    AcceptEnable: The broker issues a grant for a still-open listener.
    Activate: The tab activates the response for its still-pending enable operation.
    HandWhileArming: Hand input aborts enable and closes the stream that was arming.
    Pin: The paired process pins the exact grant for later commands.
    Dispatch: Bind a new request to the listener and grant.
    Deliver: A command reaches the tab and waits to be handled.
    RefuseEarly: Refuse a command that reaches the tab before activation.
    Apply: The browser checks the command and commits its effect.
    Drop: The browser discards an invalid or duplicate delivery.
    Reject: The browser rejects a target from an outdated inventory.
    Reply: Accept only the processed current request's matching reply.
    Manual: Hand navigation revokes local authority before any queued command can
      apply.
    Cancel: The broker cancels work for the exact grant that was revoked.
    ObserveDisconnect: The browser observes the closed stream and revokes local authority.
    BrokerClose: The broker closes work for the exact listener that disconnected.
    ReplaceInventory: A newly accepted inventory replaces the one a command expected.
    Timeout: The broker reports outcome unknown and stops waiting.
    ObserveCancel: The tab observes request cancellation and blocks queued work.
modelCheck:
  sourceRevision: "79874f91aee0201c82b48e9b2fe93b692c10d99b"
  checker: tlc-1.7.4
  date: 2026-11-29T23:19:15.144Z
  config: tla/LiveReader.cfg
  modelDigest: 37cb322228ba42aa27848fe1625add05a6f7c875d81c1b1b62b880e0234a17d4
  states: 1843
  held:
    - PairedDispatch
    - OptInDispatch
    - UniqueDispatch
    - RoutedEnvelope
    - ApplyOnOwner
    - ApplyWithGrant
    - ApplyCurrentInventory
    - ApplyOnce
    - ReplyOnlyPending
    - ReplyAfterDecision
    - ReplyCorrelation
    - ScopedCancel
    - ScopedClose
    - FreshConnection
    - FreshGrant
    - PinnedGrant
    - FreshRequest
    - SinglePending
    - EnableOnClosed
    - ScopedActivation
    - AbortEnableCloses
    - ApplyAfterEarlyDelivery
    - ApplyAfterCancel
    - FreshElement
    - ClosedWithoutGrant
    - ReadyWithGrant
    - BrokerOwnerLive
    - PendingHasOwner
    - TypeOK
  broke: []
  unchecked: []
---
# Live reader

The live reader keeps an open tab up to date as its selected project's
documentation changes. People can use it by hand without an agent. An explicit
opt-in gives a paired agent temporary control of that tab.

## Updates without agent control

The local server watches the already selected `docs/state` tree while it has a
listener. A change or a reconnect refreshes the catalog and current page without
replacing the route, view, scroll, or any selection whose stable target still
exists. The open reference preview is resolved again from the accepted page;
if the target disappears or changes identity, the reader closes the preview.

## Who can control the tab

```mermaid card=lifecycle title="Authority in the browser"
stateDiagram-v2
    [*] --> disconnected
    disconnected --> viewing: connect or reconnect with a fresh listener
    viewing --> ready: activate the response for this pending opt-in
    ready --> viewing: hand navigation or take control revokes the grant
    viewing --> disconnected: close stream or abort pending opt-in on hand input
    ready --> disconnected: observed stream closure revokes the grant
    class viewing start
    class ready waiting
    class disconnected ended
```

Each selected-project tab has its own browser client identity, and every
connection gets a fresh listener. The MCP process uses a separate listener session authenticated
with an operator-provided local token. Being admitted as a browser does not
authorize MCP calls. To dispatch a new command, the broker needs exactly one
eligible tab across all projects. It refuses when none have opted in, including
when none are connected, or when two or more have opted in. Reconnecting or
changing projects does not transfer control. Opting in again creates a new grant
and does not transfer the old grant's pin. A pinned command still needs the
current paired owner and exactly one opted-in tab.

The broker cannot grant a listener it has closed. The tab activates a grant
only for the same live listener and the enable operation it still has pending.
If the person navigates or takes control before activation, the tab closes and
replaces that stream; a late enable response has no authority. A command that
arrives before activation is refused rather than held for later.

## What happens to a command

The broker binds one pending command to the listener, client, project, grant and
fresh request identity. For example, an agent can ask to activate a chart node
that the reader listed. Delivery and execution are separate: before applying
the action, the browser checks the live connection, its current grant, and
whether it has already handled this request. Commands that use an element ID
check it against the accepted view's inventory; IDs are never reused. Other
commands resolve their targets when they run. The browser drops invalid or
duplicate deliveries and can report an unavailable target. A matching reply
settles the exact outstanding request without applying the action again.

Hand navigation revokes the grant locally before any later queued action can
apply. It removes the agent-control notice and tells the broker to cancel
work for that grant. After the broker acknowledges that handover, the browser
can publish the committed destination of the original gesture once. If another
gesture supersedes it, the destination changes, or the deadline expires, it
drops the notification. There is no continuing state feed after takeover.
The browser also revokes locally as
soon as it observes stream closure, and the broker cancels the work for the
closed listener independently. An old cancel or close callback cannot cancel a
new grant or replacement listener. An action that already ran is not rolled
back if its reply arrives late or the request is canceled.

If a request times out or its caller goes away before the browser observes
request cancellation, the broker stops waiting and treats the outcome as
unknown. If the caller is still listening, it receives that outcome instead
of an assurance that nothing changed. Queued work can still run until the tab
observes cancellation or revocation. After it does, it drops that work instead
of applying it. If an action may have been dispatched but the paired process
cannot read or correlate its acknowledgment, read the tab before retrying.

Commands address the current accepted page, headings or stable elements and use
only the reader's allowed actions. A source target can open an existing resolved
preview or return unavailable. Its result contains only the existing reference
label and repository-relative path, not the preview title or note body.
Commands cannot accept a local path, open a project, read a local file, or run
arbitrary script. Narration prunes offscreen ranges before checking individual
text against its clipping bounds. The model does not check layout or narration.
The separate [project MCP mode](mcp-project.md) reads and validates direct agent
edits without writing to the repository.

## Where the rules are enforced

The HTTP adapter and its Node composition own stream admission, watcher
lifetime and broker cleanup. The stdio composition owns the paired MCP session
and is separate from the browser. The app owns its selected project and holds
the displayed document in place during refresh, without allowing commands
against a superseded document. The connection owns browser-side revocation.
The router recognizes the exact history event an agent command expects;
other hand navigation follows the same takeover rules as a click or keypress.

The source checkpoint covers the standalone browser, HTTP broker, filesystem
watcher and stdio adapter. Browser and stdio checks used synthetic projects.
They do not establish that a particular desktop host surfaces logging
notifications or that the watcher was tested on macOS.
[Read the browser and stdio verification](../../verification/live-reader-results.md).

## Model scope

The checker explores separate bounded cases for broker routing, repeated
requests, hand takeover and rearm, reconnect, project replacement, pinned
commands, inventory change, enable in flight, and caller timeout. The routing
case has two tabs on the same or different projects; the other cases follow
one tab and let an earlier command arrive again. The checker tests authorization
decisions and request ownership, not wire timing, credential handling, filesystem
events, actual UI effects, or eventual progress.

[Reproduce the bounded check and negative controls](../../verification/live-reader-model.md).
