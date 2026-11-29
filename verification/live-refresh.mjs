import assert from 'node:assert/strict';
import { once } from 'node:events';
import { cp, mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { createServer, request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadPlaywright, SCREENSHOTS } from './lib.mjs';
import { startVerificationServer } from './server.mjs';

async function interruptible(upstream) {
  const target = new URL(upstream);
  const streams = new Set();
  let blocked = false;
  let refuse = false;
  const proxy = createServer((incoming, outgoing) => {
    const event = new URL(incoming.url, upstream).pathname === '/api/events';
    if (event && blocked) { outgoing.destroy(); return; }
    if (event && refuse) { refuse = false; outgoing.writeHead(503); outgoing.end(); return; }
    const headers = { ...incoming.headers, host: target.host };
    if (headers.origin) headers.origin = target.origin;
    const outbound = request(new URL(incoming.url, upstream), { method: incoming.method, headers }, (answer) => {
      outgoing.writeHead(answer.statusCode, answer.headers);
      answer.pipe(outgoing);
    });
    outbound.on('error', () => outgoing.destroy());
    outgoing.on('close', () => { streams.delete(outgoing); outbound.destroy(); });
    if (event) streams.add(outgoing);
    incoming.pipe(outbound);
  });
  proxy.listen(0, '127.0.0.1');
  await once(proxy, 'listening');
  return {
    url: `http://127.0.0.1:${proxy.address().port}`,
    disconnect() { blocked = true; for (const stream of streams) stream.destroy(); },
    reconnect() { blocked = false; refuse = true; },
    close() { proxy.close(); proxy.closeAllConnections(); },
  };
}

export async function runLiveRefresh(engine) {
  const project = await mkdtemp(join(tmpdir(), 'nessa-live-refresh-'));
  const file = join(project, 'docs/state/gate/README.md');
  let running, proxy, browser;
  try {
    await cp(fileURLToPath(new URL('../fixtures/details-repo/', import.meta.url)), project, { recursive: true });
    const original = (await readFile(file, 'utf8')) + '\n[Live reference](sample.txt)\n';
    await writeFile(file, original);
    const replace = async (text) => {
      await writeFile(`${file}.new`, text);
      await rename(`${file}.new`, file);
    };
    running = await startVerificationServer(project);
    proxy = await interruptible(running.url);
    browser = await loadPlaywright()[engine].launch();
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
    let events;
    page.on('response', (response) => {
      if (new URL(response.url()).pathname === '/api/events' && response.ok()) events = response.url();
    });
    await page.goto(`${proxy.url}/docs/gate?view=details`);
    await page.getByRole('heading', { name: 'Call gate', exact: true }).waitFor();
    await page.waitForFunction(() => !!document.querySelector('.document-layout[data-view="details"]'));
    assert.ok(events);
    const node = page.locator('figure[data-diagram-index="0"] [role="button"][data-detail-key="0"]').first();
    await node.click();
    const inspector = page.locator('dialog.detail-inspector[open] .inspector-body');
    await inspector.waitFor();
    const position = await page.locator('#main').evaluate((el) => {
      el.scrollTop = 180;
      return el.scrollTop;
    });
    assert.ok(position > 0, 'fixture must actually scroll');
    const url = page.url();
    const scope = new URL(url).searchParams.get('project');
    const catalogVersion = () => fetch(`${running.url}/api/catalog?project=${scope}`).then((response) => response.json()).then((body) => body.version);
    const beforeReference = await catalogVersion();
    await page.locator('.evidence-missing').filter({ hasText: 'Live reference' }).waitFor({ state: 'attached' });
    await writeFile(join(project, 'docs/state/gate/sample.txt'), 'A path-only link does not change the catalog hash.');
    await page.locator('.evidence-present').filter({ hasText: 'Live reference' }).waitFor({ state: 'attached' });
    assert.equal(await catalogVersion(), beforeReference);
    await replace(original
      .replace('title: Call gate', 'title: Updated call gate')
      .replace('# Call gate', '# Updated call gate')
      .replace('Second overview paragraph of admission', 'Refreshed overview of admission'));
    await page.getByRole('heading', { name: 'Updated call gate', exact: true }).waitFor();
    await inspector.getByText('Refreshed overview of admission', { exact: false }).waitFor();
    assert.equal(page.url(), url);
    assert.equal(await page.locator('#main').evaluate((el) => el.scrollTop), position);
    assert.equal(await page.locator('.document-layout').getAttribute('data-view'), 'details');
    assert.equal(await page.locator('.tree-link[data-doc-id="gate"]').textContent().then((text) => text.trim()), 'Updated call gate');
    const untrusted = await fetch(new URL(new URL(events).pathname + new URL(events).search, running.url), { headers: { Origin: 'https://invalid.example', 'Sec-Fetch-Site': 'cross-site' } });
    assert.equal(untrusted.status, 403);
    proxy.disconnect();
    await replace(original
      .replace('Second overview paragraph of admission', 'Recovered after the stream was offline'));
    assert.equal(await inspector.getByText('Refreshed overview of admission', { exact: false }).count(), 1);
    proxy.reconnect();
    await inspector.getByText('Recovered after the stream was offline', { exact: false }).waitFor();
    assert.equal(page.url(), url);
    assert.equal(await page.locator('#main').evaluate((el) => el.scrollTop), position);
    await mkdir(SCREENSHOTS, { recursive: true });
    await page.screenshot({ path: join(SCREENSHOTS, `live-refresh-${engine}.png`) });
    const stopped = once(running.child, 'exit', { signal: AbortSignal.timeout(5_000) });
    running.stop();
    assert.deepEqual(await stopped, [0, null], 'the active reader stream must not block shutdown');
    return { engine, updatedCatalog: true, updatedOpenView: true, refreshedSameVersion: true, preservedScroll: position, preservedSelection: true, refusedCrossOrigin: true, reconnectedAfter503: true, shutdownDrained: true };
  } finally {
    await browser?.close();
    proxy?.close();
    running?.stop();
    await rm(project, { recursive: true, force: true });
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const engines = process.argv.slice(2);
  for (const engine of engines.length ? engines : ['chromium', 'webkit']) console.log(JSON.stringify(await runLiveRefresh(engine)));
}
