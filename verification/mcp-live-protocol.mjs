import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { liveReaderInputs } from '../dist/server/shared/live-reader.js';

const cwd = new URL('../', import.meta.url).pathname;
const names = ['check_model', 'read_config', 'read_docs', 'replace_docs', 'show_docs'];
const target = { listener: 'reader-a', project: 'project-a', client: 'client-a', grant: 'grant-a' };
const nextGrant = { ...target, grant: 'grant-b' };
const state = (title) => ({
  page: { index: 0, title, path: 'docs/state/README.md' },
  view: 'diagrams', section: null, selectedElement: null, detail: null,
});
const success = (title) => ({ status: 'ok', state: state(title) });

async function waitUntil(predicate) {
  for (let i = 0; !predicate(); i++) {
    assert.ok(i < 120, 'Timed out waiting for the live MCP transport.');
    await delay(25);
  }
}

export async function verifyLiveMcpProtocol() {
  const token = randomBytes(32).toString('hex');
  const badToken = token.slice(0, -1) + '\n';
  await assert.rejects(promisify(execFile)(process.execPath, ['dist/server/server/mcp/main.js'], {
    cwd, env: { NESSA_DOCS_LIVE_TOKEN: badToken }, timeout: 3000,
  }), (error) => error.code === 1 && error.stderr.includes('exactly 64 lowercase hexadecimal characters') &&
    !error.stderr.includes(badToken.trim()) && !error.stdout);
  const events = [];
  const calls = [];
  const notifications = [];
  const errors = [];
  let held;
  let nextActionReply;
  let title = 'Orders';
  const emit = (name, data) => events.at(-1).write(`event: ${name}\ndata: ${JSON.stringify(data)}\n\n`);
  const http = createServer(async (request, response) => {
    try {
      assert.ok(request.headers.authorization === `Bearer ${token}`, 'Expected native bearer authentication.');
      assert.equal(request.headers.origin, undefined);
      if (request.url === '/api/live/agent/events') {
        assert.equal(request.method, 'GET');
        response.writeHead(200, { 'Content-Type': 'text/event-stream' });
        events.push(response);
        response.on('close', () => events.splice(events.indexOf(response), 1));
        emit('ready', { agent: 'agent-a' });
      } else {
        assert.equal(request.url, '/api/live/agent/command');
        assert.equal(request.method, 'POST');
        let raw = '';
        for await (const chunk of request) raw += chunk;
        const body = JSON.parse(raw);
        const reply = (value) => {
          response.writeHead(200, { 'Content-Type': 'application/json' });
          response.end(JSON.stringify(value));
        };
        assert.equal(body.agent, 'agent-a');
        calls.push(body);
        if (held) {
          held.reply = reply;
          return;
        }
        if (body.command.name === 'click_element') {
          reply({ target: body.target, result: { status: 'refused', code: 'stale-target' } });
          return;
        }
        if (body.command.name === 'next_page' && nextActionReply) {
          const action = nextActionReply;
          nextActionReply = undefined;
          action(response, reply);
          return;
        }
        reply({ target: body.target ?? target, result: success(title) });
      }
    } catch (error) {
      errors.push(error);
      response.destroy();
    }
  });
  http.listen(0, '127.0.0.1');
  await once(http, 'listening');
  const client = new Client({ name: 'nessa-docs-live-protocol', version: '1.0.0' }, { supportedProtocolVersions: ['2025-11-25'] });
  client.setNotificationHandler('notifications/message', (message) => { notifications.push(message.params); });
  const call = (name, input = {}) => client.callTool({ name, arguments: input });
  const refused = (result, code, unacknowledged = false) => {
    assert.equal(result.isError, true);
    assert.deepEqual(result.structuredContent, { status: 'refused', code });
    if (unacknowledged) assert.match(result.content[0].text, /No reader acknowledgement.*check the reader before retrying/);
    else assert.equal(result.content[0].text, JSON.stringify(result.structuredContent));
  };
  try {
    await client.connect(new StdioClientTransport({
      command: process.execPath, args: ['dist/server/server/mcp/main.js'], cwd, stderr: 'pipe',
      env: { NESSA_DOCS_LIVE_TOKEN: token, NESSA_DOCS_LIVE_PORT: String(http.address().port) },
    }));
    assert.deepEqual(client.getServerCapabilities().logging, {});
    const { tools } = await client.listTools();
    assert.deepEqual(tools.map((tool) => tool.name).sort(), [...names, ...Object.keys(liveReaderInputs)].sort());
    assert.ok(tools.every((tool) => tool.inputSchema.type === 'object'));
    assert.equal(tools.find((tool) => tool.name === 'type_text').inputSchema.properties.field.const, 'search');
    await waitUntil(() => events.length === 1);

    refused(await call('next_page'), 'not-pinned');
    assert.equal(calls.length, 0);
    assert.deepEqual((await call('get_state')).structuredContent, success('Orders'));
    assert.deepEqual(calls[0], { agent: 'agent-a', target: null, command: { name: 'get_state', input: {} } });
    assert.deepEqual((await call('get_state')).structuredContent, success('Orders'));
    assert.deepEqual(calls[1].target, target);
    assert.equal((await call('get_state', { target: nextGrant })).isError, true);
    assert.equal(calls.length, 2);
    refused(await call('click_element', { id: 'removed' }), 'stale-target');
    const accepted = await call('next_page');
    assert.deepEqual(accepted.structuredContent, success('Orders'));
    assert.equal(accepted.content[0].text, JSON.stringify(accepted.structuredContent));
    assert.deepEqual(calls.at(-1).target, target);
    assert.equal((await call('type_text', { field: 'open_project', text: '/tmp' })).isError, true);
    assert.equal(calls.length, 4);

    const eventStream = events[0];
    for (const [page, code, respond] of [
      ['Truncated body', 'unavailable', (response) => {
        response.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': '64', Connection: 'close' });
        response.end('{');
      }],
      ['Malformed acknowledgement', 'unavailable', (_, reply) => reply({ target, result: { status: 'ok' } })],
      ['Wrong target', 'stale-target', (_, reply) => reply({ target: nextGrant, result: success('Wrong grant') })],
      ['Broker timeout', 'timeout', (_, reply) => reply({ target, result: { status: 'refused', code: 'timeout' } })],
    ]) {
      nextActionReply = (response, reply) => {
        title = page;
        respond(response, reply);
      };
      const before = calls.length;
      refused(await call('next_page'), code, true);
      assert.equal(events[0], eventStream, page);
      assert.deepEqual((await call('get_state')).structuredContent, success(page));
      assert.deepEqual(calls.slice(before).map(({ command }) => command.name), ['next_page', 'get_state'], page);
    }
    nextActionReply = (_, reply) => reply({ result: { status: 'refused', code: 'canceled' } });
    refused(await call('next_page'), 'canceled');
    nextActionReply = (response) => {
      response.writeHead(403, { 'Content-Type': 'application/json' });
      response.end(JSON.stringify({ error: 'pairing-refused' }));
    };
    refused(await call('next_page'), 'unavailable');
    assert.deepEqual((await call('get_state')).structuredContent, success(title));

    emit('state_changed', { target: nextGrant, state: state('Wrong grant') });
    emit('revoked', { target });
    emit('state_changed', { target, state: state('Hand navigation') });
    await waitUntil(() => notifications.length > 0);
    assert.deepEqual(notifications, [{
      level: 'info', logger: 'nessa-docs.live-reader', data: { event: 'state_changed', state: state('Hand navigation') },
    }]);
    refused(await call('next_page'), 'not-pinned');

    held = {};
    const late = call('get_state');
    await waitUntil(() => held.reply);
    refused(await call('get_state'), 'busy');
    emit('revoked', { target: nextGrant });
    emit('state_changed', { target, state: state('Revocation observed') });
    await delay(100);
    held.reply({ target: nextGrant, result: success('Late reply') });
    refused(await late, 'stale-target');
    assert.equal(notifications.length, 1);
    held = undefined;
    refused(await call('next_page'), 'not-pinned');

    held = {};
    const oldStream = call('get_state');
    await waitUntil(() => held.reply);
    events[0].end();
    refused(await oldStream, 'disconnected');
    held = undefined;
    assert.deepEqual((await call('show_docs')).structuredContent, { snapshot: null });
    await waitUntil(() => events.length === 1);
    refused(await call('next_page'), 'not-pinned');
    assert.deepEqual(errors, []);
  } finally {
    await client.close();
    http.closeAllConnections();
    await new Promise((resolve) => http.close(resolve));
  }
  console.log(JSON.stringify({ check: 'MCP live stdio: negotiated logging, tool discovery, direct results, scoped notifications, revoked reply rejection, unacknowledged actions without replay, bundle isolation', ok: true }));
}
