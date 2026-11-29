# Live reader verification

Reviewed implementation: `79874f91aee0201c82b48e9b2fe93b692c10d99b`.
Tests use synthetic fixture projects, the real loopback Node server, a real
MCP stdio client, and Playwright Chromium and WebKit on Linux.

| Check | Evidence |
| --- | --- |
| `npm run verify:live-reader` | Both engines opened a chart explanation from MCP, changed views, used history, searched, and opened an already resolved note without getting its preview title or contents. Both rejected ambiguous tabs, old element IDs, a project field, arbitrary paths, a foreign browser origin and an invalid native token. |
| Long-page narration | A fixture scrolls past 240 paragraphs, then reads the visible section. The old walker returned an empty string; the new walk excludes the offscreen prefix without increasing its layout-read budget. |
| Combined project mode | Run the same journey with `NESSA_VERIFY_MCP_PROJECT=1` to check that project validation and live navigation coexist and that `replace_docs` is still refused. |
| Hand and disconnect | In both engines the browser applied a command, the harness captured and blocked its reply, and hand navigation won. Replaying that exact reply received HTTP 409; MCP received the committed hand destination once. A command pending when a tab closed was refused, a new tab required fresh consent, and server shutdown drained both stream types. |
| `node verification/live-refresh.mjs` | Both engines caught an atomic edit and a same-version evidence change, retained Details, its chart selection, route and scroll (180 px), and caught up after a stream interruption and HTTP 503. |
| `npm run verify:mcp` | Default and live stdio protocol checks passed, and both embedded MCP Apps browser harnesses passed. This is not a verified ChatGPT desktop host connection. |
| `npm run verify:extension` | Chromium extension harness passed 20/20; both distribution ZIPs were rebuilt. |
| Review regressions | Both engines followed an inspector link, refreshed a still-current reference preview, and closed it when the reference disappeared. With a held event response and a real partial watch, the 320 px view kept the takeover button reachable at 100% and 250% text size. Stdio tests injected truncated, malformed, uncorrelated and timed-out replies without permitting a replay. |
| TLC | The independent [model checks](live-reader-model.md) held 29 rules in 1,843 states and caught all 49 negative controls. They check the bounded design, not these executables. |

The full browser inventory is not green on this baseline. The two D14 phone
drawer overflow checks fail on untouched main in both engines; D19 (Back
closes the inspector) passed on the reviewed runtime in both. The WebKit
lost-capture sidebar glow check also fails on untouched main. The durable
bundle browser script times out on the same existing **Open Submit or cancel
an order** link selector on both main and this branch. Neither the durable
store nor the extension's project authority was changed.
