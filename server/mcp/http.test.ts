import { afterEach, describe, expect, it } from 'vitest';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { DocumentBundle } from './bundle';
import { createDocsHttpHandler, type DocsHttpHandler } from './http';
import { readHttpConfig } from './http-node';
import { createDocsMcpServer } from './server';
import { doc } from '../testing/documents';

const TOKEN = 'a'.repeat(64);
const URL_ = 'http://localhost:4312/mcp';
const files = [{ path: 'docs/state/README.md', markdown: doc('system', null) }];
let handlers: DocsHttpHandler[] = [];
let clock = 0;

function handler(overrides: { maxSessions?: number; idleMs?: number; maxBodyBytes?: number } = {}) {
  const made = createDocsHttpHandler({
    token: TOKEN, allowedHosts: ['localhost', 'docs.example.com'], now: () => clock, ...overrides,
    createServer: () => createDocsMcpServer('<html><script></script></html>', new DocumentBundle(), undefined, undefined, { checkModel: false }),
  });
  handlers.push(made);
  return made;
}

// The SDK client talks to the handler in process: no socket, same Request and Response.
async function connect(target: DocsHttpHandler, token = TOKEN) {
  const client = new Client({ name: 'nessa-docs-http-test', version: '1.0.0' });
  const transport = new StreamableHTTPClientTransport(new URL(URL_), {
    requestInit: { headers: { authorization: `Bearer ${token}` } },
    fetch: (input, init) => {
      const request = new Request(input, init);
      request.headers.set('host', new URL(request.url).host); // a real socket adds this
      return target.handle(request);
    },
  });
  await client.connect(transport);
  return { client, transport };
}

const post = (target: DocsHttpHandler, headers: Record<string, string>, body: unknown = {}) => target.handle(new Request(URL_, {
  method: 'POST', body: JSON.stringify(body), headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...headers },
}));
const init = { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } } };

afterEach(async () => { await Promise.all(handlers.map((item) => item.close())); handlers = []; clock = 0; });

describe('remote MCP over Streamable HTTP', () => {
  it('serves the bundle tools without check_model, project or live-reader tools', async () => {
    const { client } = await connect(handler());
    const { tools } = await client.listTools();
    expect(tools.map((tool) => tool.name).sort()).toEqual(['read_config', 'read_docs', 'replace_docs', 'show_docs']);
    const created = await client.callTool({ name: 'replace_docs', arguments: { expectedRevision: 0, files } });
    expect(created.isError).toBeUndefined();
    expect((created.structuredContent as { snapshot: { revision: number } }).snapshot.revision).toBe(1);
    const resource = await client.readResource({ uri: 'ui://nessa-docs/explorer-v1.html' });
    expect(resource.contents[0]?.mimeType).toBe('text/html;profile=mcp-app');
    await client.close();
  });

  it('keeps each session in its own bundle', async () => {
    const target = handler();
    const first = await connect(target);
    const second = await connect(target);
    await first.client.callTool({ name: 'replace_docs', arguments: { expectedRevision: 0, files } });
    const other = await second.client.callTool({ name: 'show_docs', arguments: {} });
    expect(other.structuredContent).toEqual({ snapshot: null });
    expect(target.sessionCount).toBe(2);
    await first.client.close(); await second.client.close();
  });

  it('refuses a missing or wrong token, a foreign host and a foreign origin', async () => {
    const target = handler();
    expect((await post(target, { host: 'localhost:4312' }, init)).status).toBe(401);
    expect((await post(target, { host: 'localhost:4312', authorization: `Bearer ${'b'.repeat(64)}` }, init)).status).toBe(401);
    expect((await post(target, { host: 'evil.example', authorization: `Bearer ${TOKEN}` }, init)).status).toBe(403);
    expect((await post(target, { host: 'localhost', origin: 'https://evil.example', authorization: `Bearer ${TOKEN}` }, init)).status).toBe(403);
    await expect(connect(target, 'c'.repeat(64))).rejects.toThrow();
    expect(target.sessionCount).toBe(0);
  });

  it('accepts a configured public hostname', async () => {
    const response = await post(handler(), { host: 'docs.example.com', authorization: `Bearer ${TOKEN}` }, init);
    expect(response.status).toBe(200);
    expect(response.headers.get('mcp-session-id')).toBeTruthy();
  });

  it('needs initialize to open a session and refuses unknown sessions', async () => {
    const target = handler();
    const auth = { host: 'localhost', authorization: `Bearer ${TOKEN}` };
    expect((await post(target, auth, { jsonrpc: '2.0', id: 1, method: 'tools/list' })).status).toBe(400);
    expect((await post(target, { ...auth, 'mcp-session-id': 'nope' }, { jsonrpc: '2.0', id: 1, method: 'tools/list' })).status).toBe(404);
    expect((await target.handle(new Request('http://localhost/other', { headers: auth }))).status).toBe(404);
  });

  it('limits sessions and body size, closing the session unused longest', async () => {
    const target = handler({ maxSessions: 2, idleMs: 60_000, maxBodyBytes: 2048 });
    const auth = { host: 'localhost', authorization: `Bearer ${TOKEN}` };
    const first = await connect(target);
    clock = 10;
    const second = await connect(target);
    clock = 20;
    expect((await post(target, auth, init)).status).toBe(200);
    expect(target.sessionCount).toBe(2);
    await expect(first.client.listTools()).rejects.toThrow();
    expect((await second.client.listTools()).tools.length).toBeGreaterThan(0);
    expect((await post(target, auth, { padding: 'x'.repeat(4096) })).status).toBe(413);
  });

  it('frees idle sessions on sweep', async () => {
    const target = handler({ idleMs: 1000 });
    await connect(target);
    clock = 5000;
    expect(await target.sweep()).toBe(1);
    expect(target.sessionCount).toBe(0);
  });

  it('accepts the bearer scheme in any case', async () => {
    const target = handler();
    for (const scheme of ['bearer', 'BEARER']) {
      expect((await post(target, { host: 'localhost', authorization: `${scheme} ${TOKEN}` }, init)).status).toBe(200);
    }
    expect((await post(target, { host: 'localhost', authorization: TOKEN }, init)).status).toBe(401);
  });

  it('ends a session on DELETE', async () => {
    const target = handler();
    const { client, transport } = await connect(target);
    await transport.terminateSession();
    expect(target.sessionCount).toBe(0);
    await client.close();
  });
});

describe('HTTP server configuration', () => {
  it('needs a strong token and keeps local-only modes off', () => {
    expect(() => readHttpConfig({})).toThrow(/NESSA_DOCS_MCP_HTTP_TOKEN/);
    expect(() => readHttpConfig({ NESSA_DOCS_MCP_HTTP_TOKEN: 'short' })).toThrow(/32 characters/);
    expect(() => createDocsHttpHandler({ token: 'short', allowedHosts: [], createServer: () => { throw new Error('unused'); } })).toThrow(/32 characters/);
    for (const name of ['NESSA_DOCS_MCP_PROJECT', 'NESSA_DOCS_STORE', 'NESSA_DOCS_LIVE_TOKEN']) {
      expect(() => readHttpConfig({ NESSA_DOCS_MCP_HTTP_TOKEN: TOKEN, [name]: '/x' })).toThrow(name);
    }
  });
  it('binds to loopback by default and adds public hostnames', () => {
    const config = readHttpConfig({ NESSA_DOCS_MCP_HTTP_TOKEN: TOKEN, NESSA_DOCS_MCP_HTTP_ALLOWED_HOSTS: 'Docs.Example.com, other.dev' });
    expect(config).toMatchObject({ host: '127.0.0.1', port: 4312, checkModel: false });
    expect(config.allowedHosts).toEqual(['localhost', '127.0.0.1', '[::1]', 'docs.example.com', 'other.dev']);
    expect(() => readHttpConfig({ NESSA_DOCS_MCP_HTTP_TOKEN: TOKEN, NESSA_DOCS_MCP_HTTP_ALLOWED_HOSTS: 'https://x.dev' })).toThrow(/without scheme/);
  });
});
