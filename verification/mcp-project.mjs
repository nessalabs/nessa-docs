import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createServer } from 'node:http';
import { cp, link, mkdir, mkdtemp, readFile, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { chromium, webkit } from 'playwright';
import { connectDocs, sampleFiles } from './mcp-protocol.mjs';
import { startVerificationServer } from './server.mjs';

const workspace = await realpath(await mkdtemp(join(tmpdir(), 'nessa-docs-mcp-project-')));
const root = join(workspace, 'project');
const docs = join(root, 'docs', 'state');
const store = join(workspace, 'private-store');
const file = join(docs, 'README.md');
const secret = 'outside-project-fixture-sentinel';
const edited = 'Example store after a direct edit';
const call = (client, name, args = {}) => client.callTool({ name, arguments: args });
const checked = async (...args) => {
  const result = await call(...args);
  assert(!result.isError, JSON.stringify(result));
  return result.structuredContent;
};

async function startExplorer(client) {
  const app = (await client.readResource({ uri: 'ui://nessa-docs/explorer-v1.html' })).contents[0].text;
  const host = createServer(async (request, response) => {
    if (request.url === '/app') return response.writeHead(200, {
      'Content-Type': 'text/html',
      'Content-Security-Policy': "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; connect-src 'none'",
    }).end(app);
    if (request.url === '/shown') return response.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(await call(client, 'show_docs')));
    response.writeHead(200, { 'Content-Type': 'text/html' }).end(`<iframe title="MCP explorer" src="/app" sandbox="allow-scripts" style="width:100%;height:760px"></iframe><script>
const frame = document.querySelector('iframe');
window.addEventListener('message', async ({ source, data }) => {
  if (source !== frame.contentWindow) return;
  const send = (message) => source.postMessage({ jsonrpc: '2.0', ...message }, '*');
  if (data.method === 'ui/initialize') send({ id: data.id, result: { protocolVersion: '2026-01-26', hostInfo: { name: 'fixture-host', version: '1' }, hostCapabilities: {}, hostContext: { displayMode: 'inline' } } });
  else if (data.method === 'ui/notifications/initialized') send({ method: 'ui/notifications/tool-result', params: await (await fetch('/shown')).json() });
  else if (data.id !== undefined) send({ id: data.id, result: {} });
});
</script>`);
  });
  await new Promise((resolve) => host.listen(0, '127.0.0.1', resolve));
  return { url: `http://127.0.0.1:${host.address().port}`, stop: () => host.close() };
}

let server;
let project;
let explorer;
try {
  await cp(new URL('../examples/store/docs/state/', import.meta.url), docs, { recursive: true });
  const original = await readFile(file, 'utf8');
  const config = join(docs, 'nessa-docs.yaml');
  await writeFile(config, `work:\n  people: [operator]\nnotes: [private]\nreferences:\n  - name: private-note\n    match: "PrivateNote"\n    open: { file: private/note.md }\n`);
  await mkdir(join(root, 'private'));
  const privateNote = join(root, 'private', 'note.md');
  await writeFile(privateNote, `# Private\n\n${secret}\n`);
  const outside = join(workspace, 'outside.md');
  await writeFile(outside, `# Outside\n\n${secret}\n`);

  const disabled = await connectDocs(false, undefined, undefined, { NESSA_DOCS_PROJECT: root });
  const durable = await connectDocs(false, undefined, store, { NESSA_DOCS_PROJECT: root });
  try {
    for (const client of [disabled, durable]) {
      const { tools } = await client.listTools();
      assert(!tools.some(({ name }) => ['docs_location', 'validate_docs'].includes(name)));
      const empty = await checked(client, 'show_docs');
      assert.deepEqual(empty, { snapshot: null });
      await assert.rejects(call(client, 'docs_location'), (error) => /not found/.test(error.message) && !error.message.includes(root));
      assert.equal((await checked(client, 'replace_docs', { expectedRevision: 0, files: await sampleFiles() })).snapshot.revision, 1);
    }
  } finally { await Promise.all([disabled.close(), durable.close()]); }

  const startup = (env) => promisify(execFile)(process.execPath, ['dist/server/server/mcp/main.js'], { env, timeout: 3000 });
  await assert.rejects(startup({ NESSA_DOCS_MCP_PROJECT: root, NESSA_DOCS_STORE: join(workspace, 'should-not-exist') }), /not both/);
  await assert.rejects(startup({ NESSA_DOCS_MCP_PROJECT: 'relative' }), /absolute local project path/);
  const alias = join(workspace, 'symlink-project');
  await mkdir(join(alias, 'docs'), { recursive: true });
  await symlink(docs, join(alias, 'docs/state'), 'dir');
  await assert.rejects(startup({ NESSA_DOCS_MCP_PROJECT: alias }), /real docs\/state directory/);

  server = await startVerificationServer(root);
  project = await connectDocs(true, undefined, undefined, { NESSA_DOCS_MCP_PROJECT: root, PORT: new URL(server.url).port });
  const location = await checked(project, 'docs_location');
  assert.equal(location.projectRoot, root);
  assert.equal(location.docsState, docs);
  assert.equal(location.readerUrl, server.url);
  assert.match(location.readerUrlNote, /different project/);
  assert.equal(location.configPath, config);
  assert.deepEqual(location.projectConfig.work.people, ['operator']);
  assert.match(location.formatReference, /\/format\.md$/);
  assert.match(location.lifecycleReference, /\/lifecycle\.json$/);
  assert.match(location.workRecords.task, /<at>-<by>\.md/);
  assert.deepEqual((await checked(project, 'read_config')).work.people, ['operator']);
  for (const name of ['docs_location', 'validate_docs', 'show_docs', 'read_docs']) {
    const result = await call(project, name, { projectRoot: workspace, path: outside });
    assert.equal(result.isError, true, JSON.stringify(result));
  }
  const initial = (await checked(project, 'read_docs')).snapshot;
  assert.deepEqual(initial.storage, { kind: 'project' });
  assert.equal(initial.catalog.rootId, 'example-store');
  const refused = await call(project, 'replace_docs', { expectedRevision: initial.revision, files: await sampleFiles() });
  assert.equal(refused.isError, true);
  assert.match(refused.content[0].text, /docs_location.*validate_docs/);
  assert.equal(await readFile(file, 'utf8'), original);
  const attachment = join(docs, 'services/sdk/attachment.md');
  const attachmentBefore = await readFile(attachment, 'utf8');
  await assert.rejects(call(project, 'check_model', { page: 'attachment' }), /not found/);
  await assert.rejects(call(project, 'check_model', { action: 'install' }), /not found/);
  assert.equal(await readFile(attachment, 'utf8'), attachmentBefore);

  explorer = await startExplorer(project);
  for (const [engine, runner] of Object.entries({ chromium, webkit })) {
    const browser = await runner.launch();
    try {
      await writeFile(file, original);
      const page = await browser.newPage();
      await page.goto(`${server.url}/docs/example-store`);
      await page.getByRole('heading', { name: 'Example store', exact: true }).waitFor();
      await writeFile(file, original.replaceAll('Example store', edited) + '\nPrivateNote\n');
      const health = await checked(project, 'validate_docs');
      assert.equal(health.ok, true, JSON.stringify(health));
      const next = (await checked(project, 'show_docs')).snapshot;
      assert(next.revision > initial.revision);
      assert.equal(next.scope, initial.scope);
      assert(next.documents.some(({ document }) => document.title === edited));
      assert(!JSON.stringify(next).includes(secret));
      assert(!JSON.stringify(next).includes(root));
      assert(!await page.getByRole('heading', { name: edited, exact: true }).isVisible());
      await page.reload();
      await page.getByRole('heading', { name: edited, exact: true }).waitFor();
      await mkdir(new URL('./results/screenshots/', import.meta.url), { recursive: true });
      await page.screenshot({ path: new URL(`./results/screenshots/mcp-project-${engine}.png`, import.meta.url).pathname });
      await page.goto(explorer.url);
      const embedded = page.frameLocator('iframe');
      await embedded.getByText('local project · read-only', { exact: false }).waitFor();
      await embedded.getByRole('heading', { name: edited, exact: true }).waitFor();
      await embedded.getByRole('button', { name: 'Close an attachment' }).click();
      await embedded.getByRole('heading', { name: 'Close an attachment', exact: true }).waitFor();
      assert.equal(await embedded.getByRole('button', { name: 'Check rules' }).count(), 0);
      await page.screenshot({ path: new URL(`./results/screenshots/mcp-project-explorer-${engine}.png`, import.meta.url).pathname });
    } finally { await browser.close(); }
  }

  const work = join(docs, 'work', 'example-store');
  await mkdir(work, { recursive: true });
  const record = (by) => `---\npage: example-store\nevent: accept\nstate: planned\nat: 2026-01-01T01:00:00Z\nby: ${by}\n---\nPlan accepted.\n`;
  const invalidRecord = join(work, '2026-01-01T01-00-00Z-agent.md');
  await writeFile(invalidRecord, record('agent'));
  const workHealth = await checked(project, 'validate_docs');
  assert(workHealth.issues.some((issue) => issue.code === 'refused-record' && issue.message.includes('work.people')), JSON.stringify(workHealth));
  assert.equal(workHealth.ok, false);
  await rm(invalidRecord);
  const acceptedRecord = join(work, '2026-01-01T01-00-00Z-operator.md');
  await writeFile(acceptedRecord, record('operator'));
  const recorded = (await checked(project, 'read_docs')).snapshot.documents.find(({ document }) => document.id === 'example-store');
  assert.equal(recorded.work.summary.state, 'planned');
  assert.equal(await readFile(acceptedRecord, 'utf8'), record('operator'));

  await symlink(outside, join(docs, 'escape.md'));
  await symlink(join(root, 'private'), join(docs, 'escape-dir'), 'dir');
  await link(outside, join(docs, 'hardlink.md'));
  const confined = (await checked(project, 'read_docs')).snapshot;
  assert(!JSON.stringify(confined).includes(secret));
  const confinedHealth = await checked(project, 'validate_docs');
  assert(confinedHealth.issues.some(({ code }) => code === 'symlink-escape'), JSON.stringify(confinedHealth));
  assert(confinedHealth.issues.some(({ code }) => code === 'unreadable-file'));
  await rename(config, `${config}.disabled`);
  await symlink(outside, config);
  const unavailableConfig = await checked(project, 'docs_location');
  assert.equal(unavailableConfig.docsState, docs);
  assert.equal(unavailableConfig.projectConfig, null);
  assert.match(unavailableConfig.configIssue, /could not be read inside/);
  assert(!JSON.stringify(unavailableConfig).includes(secret));
  await rm(config);
  await rename(`${config}.disabled`, config);

  const oversized = join(docs, 'large.md');
  await writeFile(oversized, 'x'.repeat(65537));
  const capped = await call(project, 'read_docs');
  assert.equal(capped.isError, true);
  assert.match(capped.content[0].text, /exceeds the MCP explorer limits/);
  assert((await checked(project, 'validate_docs')).issues.some(({ file }) => file === 'docs/state/large.md'));
  await rm(oversized);

  await rm(file);
  const invalid = await checked(project, 'validate_docs');
  assert.equal(invalid.ok, false);
  assert.equal(invalid.rootId, null);
  assert.equal((await call(project, 'read_docs')).isError, true);
  await rename(docs, `${docs}-old`);
  await mkdir(docs);
  await writeFile(file, original);
  const rebound = await call(project, 'show_docs');
  assert.equal(rebound.isError, true, 'A different docs/state directory cannot take over the startup handle.');
  assert.match(rebound.content[0].text, /Restart MCP/);
  console.log(JSON.stringify({ check: 'project MCP stdio, non-opt-in, no writes, work/Health, containment, Chromium and WebKit ordinary refresh', ok: true }));
} finally {
  explorer?.stop();
  await project?.close();
  server?.stop();
  await rm(workspace, { recursive: true, force: true });
}
