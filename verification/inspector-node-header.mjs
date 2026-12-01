// A long node identifier wraps beside the type Badge instead of pushing it
// out of a phone-width inspector.
import assert from 'node:assert/strict';
import {fileURLToPath} from 'node:url';
import {loadPlaywright, waitForDiagrams} from './lib.mjs';
import {startVerificationServer} from './server.mjs';
const server = await startVerificationServer(fileURLToPath(new URL('../fixtures/details-repo', import.meta.url)));
let browser;
try {
  browser = await loadPlaywright().chromium.launch();
  for (const width of [390, 1440]) {
    const context = await browser.newContext({viewport: {width, height: 1000}, reducedMotion: 'reduce'});
    try {
      const page = await context.newPage();
      await page.goto(`${server.url}/docs/gate`);
      await page.locator('article.document').waitFor();
      await waitForDiagrams(page);
      const before = await page.evaluate(() => document.documentElement.scrollWidth - innerWidth);
      await page.locator('svg g.node[role="button"][data-detail-key]').first().click();
      const dialog = page.locator('dialog.detail-inspector[open]');
      await dialog.waitFor();
      await page.locator('.inspector-element > code').waitFor();
      const facts = await dialog.evaluate(element => {
        // A long identifier, as an authored diagram may name a node.
        element.querySelector('.inspector-element > code').textContent = 'admission_gate_for_requests_outside_the_permitted_origin_and_scope';
        const head = element.querySelector('.inspector-head').getBoundingClientRect();
        const badge = element.querySelector('.inspector-kind').getBoundingClientRect();
        const code = element.querySelector('.inspector-element > code').getBoundingClientRect();
        return {headRight: head.right, badgeRight: badge.right, codeRight: code.right, badgeLeft: badge.left, overflow: document.documentElement.scrollWidth - innerWidth};
      });
      assert.ok(facts.badgeRight <= facts.headRight + 0.5, `${width}: ${JSON.stringify(facts)}`);
      assert.ok(facts.codeRight <= facts.badgeLeft + 0.5, `${width}: ${JSON.stringify(facts)}`);
      assert.ok(facts.overflow <= before, `${width}: page overflow grew from ${before} to ${facts.overflow}`);
      console.log(`PASS long node identifier fits beside the Badge: ${width}`);
    } finally {
      await context.close();
    }
  }
} finally {
  try { await browser?.close(); } finally { await server.stop(); }
}
