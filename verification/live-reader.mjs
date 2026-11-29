import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { appendFile, cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { loadPlaywright, SCREENSHOTS, waitForDiagrams } from './lib.mjs';
import { startVerificationServer } from './server.mjs';
import { sampleFiles } from './mcp-protocol.mjs';

const repo = fileURLToPath(new URL('../', import.meta.url));
const fixture = fileURLToPath(new URL('../fixtures/details-repo/', import.meta.url));
const engines = process.argv.slice(2);
const projectMode = process.env.NESSA_VERIFY_MCP_PROJECT === '1';
for (const engine of engines.length ? engines : ['chromium', 'webkit']) {
  const token = randomBytes(32).toString('hex');
  const project = await mkdtemp(join(tmpdir(), 'nessa-live-reader-'));
  await cp(fixture, project, { recursive: true });
  await writeFile(join(project, 'docs/decisions.md'), '# Decisions\n\n## ADR-1 Synthetic decision\n\nNever return this note body to an MCP tool.\n');
  await writeFile(join(project, 'docs/state/nessa-docs.yaml'), [
    'references:', '  - name: adr', "    match: 'ADR-?(?<n>\\d{1,4})'", "    label: 'ADR {n}'",
    "    open: [{ file: 'docs/decisions.md', heading: 'ADR-{n} *' }]", 'notes: [docs/decisions.md]', '',
  ].join('\n'));
  await appendFile(join(project, 'docs/state/gate/README.md'), '\nThe note is ADR-1.\n');
  await appendFile(join(project, 'docs/state/gate/README.md'), '\n'
    + Array.from({ length: 240 }, (_, index) => `Earlier paragraph ${index}.\n\n`).join('')
    + '## Narration at depth\n\nOnly the visible meadow belongs in this result.\n');

  const running = await startVerificationServer(project, { NESSA_DOCS_LIVE_TOKEN: token });
  const client = new Client({ name: 'nessa-live-reader-verifier', version: '1.0.0' }, { supportedProtocolVersions: ['2025-11-25'] });
  const notifications = [];
  client.setNotificationHandler('notifications/message', (notification) => { notifications.push(notification.params.data); });
  let browser;
  try {
    await client.connect(new StdioClientTransport({
      command: process.execPath, args: ['dist/server/server/mcp/main.js'], cwd: repo, stderr: 'pipe',
      env: { NESSA_DOCS_LIVE_TOKEN: token, NESSA_DOCS_LIVE_PORT: new URL(running.url).port,
        ...(projectMode ? { NESSA_DOCS_MCP_PROJECT: project } : {}) },
    }));
    const call = (name, args = {}) => client.callTool({ name, arguments: args });
    const accepted = async (name, args) => {
      const result = await call(name, args);
      assert.equal(result.isError, undefined, name + ': ' + JSON.stringify(result));
      assert.equal(result.structuredContent.status, 'ok', name);
      return result.structuredContent;
    };
    const refused = async (name, args, codes = []) => {
      const result = await call(name, args);
      assert.equal(result.isError, true, name + ': ' + JSON.stringify(result));
      if (codes.length) assert.ok(codes.includes(result.structuredContent?.code), JSON.stringify(result));
    };
    const tools = (await client.listTools()).tools.map((tool) => tool.name);
    for (const tool of ['get_state', 'list_pages', 'click_element', 'open_source', 'show_docs']) assert.ok(tools.includes(tool), tool);

    assert.equal(tools.includes('docs_location'), projectMode);
    if (projectMode) {
      assert.equal((await call('validate_docs')).isError, undefined);
      const replacement = await call('replace_docs', { expectedRevision: 0, files: await sampleFiles() });
      assert.equal(replacement.isError, true);
      assert.match(replacement.content[0].text, /docs_location.*validate_docs/);
    }

    const deniedAgent = await fetch(`${running.url}/api/live/agent/events`, { headers: { Authorization: 'Bearer invalid' } });
    assert.equal(deniedAgent.status, 403);
    const deniedReader = await fetch(`${running.url}/api/live/reader`, { method: 'POST',
      headers: { Origin: 'https://invalid.example', 'Sec-Fetch-Site': 'cross-site', 'Content-Type': 'application/json' }, body: '{}' });
    assert.equal(deniedReader.status, 403);
    await refused('get_state', {}, ['not-enabled', 'unavailable', 'disconnected']);

    browser = await loadPlaywright()[engine].launch();
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
    await page.goto(`${running.url}/docs/gate`);
    await page.getByRole('heading', { name: 'Call gate', exact: true }).waitFor();
    await waitForDiagrams(page);
    const allow = (p) => p.getByRole('button', { name: 'Allow agent control', exact: true });
    const take = (p) => p.getByRole('button', { name: 'Take control', exact: true });
    await allow(page).click();
    await take(page).waitFor();
    assert.match((await accepted('get_state')).state.page.path, /gate\/README\.md$/);
    const { pages } = (await accepted('list_pages')).data;
    assert.ok(pages.length >= 3);
    const review = pages.find((entry) => entry.title.toLowerCase().includes('review') && entry.path.includes('review.md'));
    assert.ok(review);

    const { elements } = (await accepted('list_elements', { kind: 'node' })).data;
    const admission = elements.find((element) => element.label.includes('Admission'));
    assert.ok(admission, JSON.stringify(elements));
    const opened = await accepted('click_element', { id: admission.id });
    assert.match(opened.state.detail.text, /establishing who is asking/);
    assert.match(await page.locator('dialog.detail-inspector[open]').textContent(), /Call admission/);
    await mkdir(SCREENSHOTS, { recursive: true });
    const agentScreenshot = join(SCREENSHOTS, `live-reader-${engine}.png`);
    await page.screenshot({ path: agentScreenshot });
    await accepted('close_detail');
    assert.equal(await page.locator('dialog.detail-inspector[open]').count(), 0);
    assert.ok((await accepted('zoom_chart', { level: 1.5 })).state.chart.level >= 1.49);
    assert.equal(typeof (await accepted('pan_chart', { dx: 20, dy: 15 })).state.chart.x, 'number');
    await accepted('zoom_chart', { fit: true });
    await accepted('highlight', { id: admission.id, duration: 200 });
    await accepted('click_element', { id: admission.id });
    const inspectorAnchor = (await accepted('list_elements', { kind: 'link' })).data.elements
      .find((item) => item.label === 'the refusal rules');
    assert.ok(inspectorAnchor);
    await accepted('click_element', { id: inspectorAnchor.id });
    assert.match(page.url(), /#admission-refusal-rules$/);
    assert.equal(await page.locator('dialog.detail-inspector[open]').count(), 0);

    assert.equal((await accepted('set_view', { view: 'details' })).state.view, 'details');
    const { sections } = (await accepted('list_sections')).data;
    assert.ok(sections.some((section) => section.anchor === 'call-admission'));
    assert.equal((await accepted('scroll_to_section', { anchor: 'call-admission' })).state.section.anchor, 'call-admission');
    assert.ok((await accepted('read_visible_text', { max_chars: 200 })).data.text.length <= 200);
    await accepted('scroll_to_section', { anchor: 'narration-at-depth' });
    const narration = (await accepted('read_visible_text', { max_chars: 600 })).data.text;
    assert.match(narration, /Only the visible meadow/);
    assert.doesNotMatch(narration, /Earlier paragraph 0\./);

    assert.equal((await accepted('scroll', { direction: 'top' })).state.scroll.top, 0);
    assert.equal((await accepted('type_text', { field: 'search', text: 'admission', submit: true })).data.value, 'admission');
    assert.equal(await page.locator('#doc-search').inputValue(), 'admission');
    await accepted('type_text', { field: 'search', text: '' });
    assert.ok((await accepted('search_docs', { query: 'admission' })).data.matches.length > 0);
    const sources = (await accepted('list_elements', { kind: 'source' })).data.elements;
    const note = sources.find((item) => item.label === 'ADR 1');
    assert.ok(note, JSON.stringify(sources));
    const openedNote = await accepted('open_source', { id: note.id });
    assert.deepEqual(openedNote.data.source, { title: 'ADR 1', path: 'docs/decisions.md' });
    const preview = page.locator('dialog.reference-peek[open]');
    await preview.getByText('Never return this note body', { exact: false }).waitFor();
    assert.doesNotMatch(JSON.stringify(openedNote), /Synthetic decision|Never return this note body/);
    assert.doesNotMatch((await accepted('read_visible_text')).data.text, /Synthetic decision|Never return this note body/);
    const docFile = join(project, 'docs/state/gate/README.md');
    const docText = await readFile(docFile, 'utf8');
    await writeFile(join(project, 'docs/decisions.md'), '# Decisions\n\n## ADR-1 Synthetic decision\n\nUpdated note body.\n');
    await appendFile(docFile, '\nThe project changed.\n');
    await preview.getByText('Updated note body.', { exact: true }).waitFor();
    assert.doesNotMatch((await accepted('read_visible_text')).data.text, /Updated note body/);
    await writeFile(docFile, docText.replace('The note is ADR-1.', 'The reference was removed.'));
    await preview.waitFor({ state: 'hidden' });
    await refused('open_source', { id: note.id }, ['stale-target', 'unsupported']);
    await refused('type_text', { field: 'open-project', text: '/tmp' });
    await refused('open_page', { path: '/etc/passwd' });
    await refused('open_source', { id: '/etc/passwd' }, ['stale-target', 'unsupported']);

    assert.equal((await accepted('open_page', { path: review.path })).state.page.path, review.path);
    await refused('click_element', { id: admission.id }, ['stale-target']);
    assert.match((await accepted('go_back')).state.page.path, /gate\/README\.md$/);
    assert.equal((await accepted('go_forward')).state.page.path, review.path);
    assert.match(page.url(), /\/docs\/review/);

    const other = await browser.newPage();
    await other.goto(`${running.url}/docs/gate`);
    await other.getByRole('heading', { name: 'Call gate', exact: true }).waitFor();
    await allow(other).click();
    await take(other).waitFor();
    await refused('get_state', {}, ['ambiguous']);
    await other.close();
    for (let attempt = 0; ; attempt++) {
      const result = await call('get_state');
      if (!result.isError) break;
      assert.ok(attempt < 20 && result.structuredContent.code === 'ambiguous', JSON.stringify(result));
      await delay(100);
    }

    const gate = pages.find((entry) => entry.path.endsWith('gate/README.md'));
    let markPosted;
    const posted = new Promise((resolve) => { markPosted = resolve; });
    let heldOnce = false;
    await page.route('**/api/live/reader', async (route) => {
      if (!heldOnce && route.request().postDataJSON()?.kind === 'reply') {
        heldOnce = true;
        markPosted(route.request().postData());
        await route.abort();
        return;
      }
      await route.continue();
    });
    const pending = call('open_page', { path: gate.path });
    const lateBody = await Promise.race([posted, pending.then((result) => {
      throw new Error('No held browser reply: ' + JSON.stringify(result));
    })]);
    assert.match(page.url(), /\/docs\/gate/);
    await page.locator('.tree-link[data-doc-id="review"]').click();
    await allow(page).waitFor();
    assert.equal((await pending).isError, true);
    await page.unroute('**/api/live/reader');
    const lateStatus = await page.evaluate(async (body) => (await fetch('/api/live/reader', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body,
    })).status, lateBody);
    assert.equal(lateStatus, 409);
    assert.match(page.url(), /\/docs\/review/);
    await allow(page).waitFor();
    for (let attempt = 0; !notifications.some((event) => event.event === 'state_changed' && event.state?.page?.path === review.path); attempt++) {
      assert.ok(attempt < 30, 'manual navigation did not report committed state');
      await delay(100);
    }
    const noticeCount = notifications.length;
    await page.locator('.tree-link[data-doc-id="gate"]').click();
    await page.getByRole('heading', { name: 'Call gate', exact: true }).waitFor();
    await delay(350);
    assert.equal(notifications.length, noticeCount, 'taking control must not leave a continuing state feed');
    await refused('next_page', {}, ['not-pinned', 'not-enabled', 'stale-target']);
    await page.screenshot({ path: join(SCREENSHOTS, `live-reader-hand-${engine}.png`) });

    await allow(page).click();
    await take(page).waitFor();
    await accepted('get_state');
    let markClosingReply;
    const closingReplyPosted = new Promise((resolve) => { markClosingReply = resolve; });
    await page.route('**/api/live/reader', async (route) => {
      if (route.request().postDataJSON()?.kind === 'reply') {
        await route.abort();
        markClosingReply();
        return;
      }
      await route.continue();
    });
    const closingCommand = call('open_page', { path: review.path });
    await Promise.race([closingReplyPosted, closingCommand.then((result) => {
      throw new Error('No reply was pending at close: ' + JSON.stringify(result));
    })]);
    assert.match(page.url(), /\/docs\/review/);
    await page.close();
    const disconnected = await closingCommand;
    assert.equal(disconnected.isError, true, JSON.stringify(disconnected));
    assert.ok(['disconnected', 'stale-target'].includes(disconnected.structuredContent?.code), JSON.stringify(disconnected));
    const reopened = await browser.newPage();
    await reopened.goto(`${running.url}/docs/gate`);
    await allow(reopened).waitFor();
    await refused('get_state', {}, ['not-enabled', 'unavailable', 'stale-target']);
    await allow(reopened).click();
    await take(reopened).waitFor();
    await accepted('get_state');
    const stopped = once(running.child, 'exit', { signal: AbortSignal.timeout(5_000) });
    running.stop();
    assert.deepEqual(await stopped, [0, null], 'live native and browser streams must not block shutdown');
    await refused('get_state', {}, ['unavailable', 'disconnected', 'stale-target']);
    console.log(JSON.stringify({ engine, projectMode, available: true, authoritativeState: true, allowlistedOnly: true,
      ambiguousRefused: true, manualStateChanged: true, staleReplyRefused: true, pendingDisconnectRefused: true, shutdownDrained: true }));
  } finally {
    await client.close();
    await browser?.close();
    running.stop();
    await rm(project, { recursive: true, force: true });
  }
}
