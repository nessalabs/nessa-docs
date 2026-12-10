// A real SDK client exercises the built HTTP server over a socket.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { sampleFiles } from './mcp-protocol.mjs';
const root = new URL('../', import.meta.url);

async function startHttp(token) {
  const child = spawn(process.execPath, ['dist/server/server/mcp/http-main.js'], {
    cwd: root.pathname, stdio: ['ignore', 'ignore', 'pipe'],
    env: { PATH: process.env.PATH, NESSA_DOCS_MCP_HTTP_TOKEN: token, NESSA_DOCS_MCP_HTTP_PORT: '0' },
  });
  const url = await new Promise((resolve, reject) => {
    let text = '';
    child.stderr.on('data', (chunk) => {
      text += chunk;
      const match = /(http:\/\/127\.0\.0\.1:\d+\/mcp)/.exec(text);
      if (match) resolve(match[1].replace('127.0.0.1', 'localhost'));
    });
    child.once('exit', (code) => reject(new Error(`HTTP server exited (${code}): ${text}`)));
  });
  return { url, stop: () => new Promise((resolve) => { child.once('exit', resolve); child.kill('SIGTERM'); }) };
}

async function connect(url, token) {
  const client = new Client({ name: 'nessa-docs-http-verifier', version: '1.0.0' }, { capabilities: { extensions: { 'io.modelcontextprotocol/ui': { mimeTypes: ['text/html;profile=mcp-app'] } } } });
  const transport = new StreamableHTTPClientTransport(new URL(url), { requestInit: { headers: { authorization: `Bearer ${token}` } } });
  await client.connect(transport);
  return { client, transport };
}

export async function verifyHttp() {
  const token = randomBytes(32).toString('hex');
  const server = await startHttp(token);
  try {
    const refused = await fetch(server.url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
    assert.equal(refused.status, 401);
    const first = await connect(server.url, token);
    const second = await connect(server.url, token);
    const { tools } = await first.client.listTools();
    assert.deepEqual(tools.map((tool) => tool.name).sort(), ['read_config', 'read_docs', 'replace_docs', 'show_docs']);
    const created = await first.client.callTool({ name: 'replace_docs', arguments: { expectedRevision: 0, files: await sampleFiles() } });
    assert.equal(created.isError, undefined, JSON.stringify(created));
    assert.equal(created.structuredContent.snapshot.revision, 1);
    const shown = await first.client.callTool({ name: 'show_docs', arguments: {} });
    assert.deepEqual(shown.structuredContent, created.structuredContent);
    const isolated = await second.client.callTool({ name: 'show_docs', arguments: {} });
    assert.deepEqual(isolated.structuredContent, { snapshot: null });
    const resource = await first.client.readResource({ uri: 'ui://nessa-docs/explorer-v1.html' });
    assert.equal(resource.contents[0].mimeType, 'text/html;profile=mcp-app');
    assert(resource.contents[0].text.includes('<script'));
    await first.transport.terminateSession();
    await first.client.close();
    await second.client.close();
  } finally { await server.stop(); }
  console.log(JSON.stringify({ check: 'MCP HTTP: bearer token, per-session bundles, create, show, resource over a real socket', ok: true }));
}
if (process.argv[1] === new URL(import.meta.url).pathname) await verifyHttp();
