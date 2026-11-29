# Live reader verification

Reviewed implementation: `fcde35ffbd576859d759ef2071c93c75f3cf3e6f`.
Tests use synthetic fixture projects, the real loopback Node server, a real
MCP stdio client, and Playwright Chromium and WebKit on Linux.

| Check | Evidence |
| --- | --- |
| `npm run verify:live-reader` | Both engines opened a chart explanation from MCP, changed views, used history, searched, and opened an already resolved note without getting its preview title or contents. Both rejected ambiguous tabs, old element IDs, a project field, arbitrary paths, a foreign browser origin and an invalid native token. |
| Hand and disconnect | In both engines the browser applied a command, the harness held its reply, and hand navigation won. The late reply received HTTP 409; MCP received the committed hand destination once. A command pending when a tab closed was refused, a new tab required fresh consent, and server shutdown drained both stream types. |
| `node verification/live-refresh.mjs` | Both engines caught an atomic edit and a same-version evidence change, retained Details, its chart selection, route and scroll (180 px), and caught up after a stream interruption and HTTP 503. |
| `npm run verify:mcp` | Default and live stdio protocol checks passed, and both embedded MCP Apps browser harnesses passed. This is not a verified ChatGPT desktop host connection. |
| `npm run verify:extension` | Chromium extension harness passed 20/20; both distribution ZIPs were rebuilt. |
| TLC | The independent [model checks](live-reader-model.md) held 29 rules in 1,843 states and caught all 49 negative controls. They check the bounded design, not these executables. |

The full browser inventory is not green on this baseline. The two D14 phone
drawer overflow checks fail on untouched main in both engines; D19 (Back
closes the inspector) passed on the reviewed runtime in both. The WebKit
lost-capture sidebar glow check also fails on untouched main. The durable
bundle browser script times out on the same existing **Open Submit or cancel
an order** link selector on both main and this branch. Neither the durable
store nor the extension's project authority was changed.
