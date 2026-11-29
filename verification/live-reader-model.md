# Live reader model

From the repository root, run:

```sh
npm run build:server
node verification/live-reader-model.mjs /absolute/path/to/tla2tools.jar
```

Use the pinned TLC 1.7.4 jar. The harness verifies the checksum, then invokes the
repository's canonical checker on the authored inputs and each isolated
mutation. The authored model uses the normal 2,000-state limit. Mutants may
explore up to 6,000 states; every invocation retains the 20-second limit. Each
control must break its named semantic rule first, finish all rules, and report
only the explicitly expected additional violations. The harness checks the
terminal action, preceding events, chart state and mapped prose path; for
selected cases it also verifies distinguishing raw state values.

## Baseline

On 2026-11-29 UTC, the default TLC 1.7.4 run explored 1,843 distinct states
and held all 29 configured invariants, with none broken or unchecked.
All 49 controls produced their expected semantic failures, with nothing
unchecked; the largest explored 2,207 states. The closed-listener approval
control also reported the expected `BrokerOwnerLive` violation. The timeout
probe reached `Dispatch → Deliver → Timeout → Apply` without observing
cancellation. The catalog accepted all four documents with no issues.

| Input | SHA-256 |
| --- | --- |
| Spec | `8122d12166f9d6c44bed854e084dddb86615431e8bfdaacb9b804c2a676782be` |
| Config | `d501ce8f91c2eaa2ebdced78756c7bd9a3c7f9772efd0925daea24df25b919ed` |
| Spec, NUL, config | `37cb322228ba42aa27848fe1625add05a6f7c875d81c1b1b62b880e0234a17d4` |

## Bounds and assumptions

TLC explores one routing case and eight in-flight cases separately. Routing
allows two tabs on the same or different projects and independently varies
their eligibility. A call with a pin still needs the current paired owner
and one eligible reader. The authorized MCP session, another session and
the browser are distinct identities. This is an admission abstraction, not
a model of token creation, storage or transport security.

The in-flight cases assume the broker already selected its only eligible
reader and follow one tab through serial requests, manual revocation and rearm,
reconnect, project replacement, a pinned grant, an inventory change, enable
in flight, or request timeout. The connection cases allow closure to reach
the broker before or after the tab notices it. At most two connections, two
consents in one connection, two issued requests and one queued delivery are
represented. The enable-in-flight case represents one enable operation per
listener, so the listener's ordinal can also identify its pending operation.
The broker's acceptance and the browser's activation are separate. Work can
be delivered between them, but the browser cannot save it to apply once the
grant activates. Closure disables server-side approval for that listener
even if its enable request was already sent.

Delivery can repeat from the bounded history even after cancellation. The
broker compares each reply's five identity fields with the pending request.
A wrong field can vary independently, or the whole reply can come from an
earlier request. Grant and request numbers are ordinals within enclosing
identity scopes. Deliberate ordinal reuse across scopes makes a missing scope
check observable; the runtime uses fresh opaque identities. The inventory case
uses a never-reused live element ID or a command that resolves at execution,
not an inventory generation on every command.

The timeout case models one abandoned request, with no claim that clearing it
from the broker retracts a queued command. A reachability probe uses the
unmodified transitions to witness an effect after the caller's outcome became
unknown but before the browser observes cancellation. An independent negative
control wrongly allows the effect *after* cancellation reaches the browser.

The scenarios do not test all cross-products (for example, two tabs competing
during a project change and simultaneous manual revocation). The model treats
browser input and local disconnect observation as ordered with the browser's
decision to apply, not with wire delivery. It does not verify timer duration,
streaming or filesystem timing, admission credentials, UI state rendering,
automatic retry, server restart or eventual progress. A run may intentionally
stop at its bound or after a dispatch decision, so the config disables deadlock
checking. A fault record captures the first bad decision and stops that trace,
so each independent guard is checked by its own mutation.

## Independent review

The first review inspected the initial model against source
`108883365cc01e9c8996423739b65ef1c29acd8c`. It found that removing consent
or ambiguity checks still passed, that broker cleanup did not model work
already delivered to the browser, and that the disconnect control reported
the intended failure plus later consequences the original harness had not allowed.
The revised model separates selection, delivery, application, settlement and
owner-scoped cleanup, and the harness checks the specific failure windows.
The second review identified pinned dispatch after an eligibility or paired
owner change, and enable responses that outlive hand input or disconnect.
The routing and in-flight enable cases now exercise those windows separately
from server publication and browser transport timing.
The model was checked as a proposal against that source baseline. The owning
page records the separate implementation checkpoint; runtime checks are
recorded in [live reader verification](live-reader-results.md).
