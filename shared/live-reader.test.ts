import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import {
  agentCommandResponseSchema, agentCommandSchema, agentEvents, liveReaderInputs,
  readerCommandSchema, readerEnableResponseSchema, readerEvents, readerPostSchema,
} from './live-reader.js';

const peer = { listener: 'listener-a', client: 'client-a', project: 'project-a' };
const target = { ...peer, grant: 'grant-a' };
const state = {
  page: { index: 0, title: 'Orders', path: 'docs/state/orders.MD' },
  view: 'diagrams', section: null, selectedElement: null, detail: null,
};
const getState = { name: 'get_state', input: {} };
const ok = { status: 'ok', state };

describe('live reader wire schema', () => {
  it('registers the same strict object inputs for discovery and for command delivery', () => {
    const valid = {
      list_pages: {}, open_page: { index: 0 }, next_page: {}, previous_page: {},
      go_back: {}, go_forward: {}, list_sections: {}, scroll_to_section: { anchor: 'details' },
      scroll: { direction: 'bottom' }, set_view: { view: 'diagrams' }, list_elements: { kind: 'node' },
      click_element: { id: 'node-4' }, close_detail: {}, zoom_chart: { fit: true }, pan_chart: { dx: -12, dy: 23 },
      highlight: { id: 'node-4', duration: 250 }, type_text: { field: 'search', text: '' },
      search_docs: { query: 'orders' }, open_source: { id: 'source-2' }, get_state: {}, read_visible_text: { max_chars: 300 },
    } satisfies Record<keyof typeof liveReaderInputs, object>;
    for (const [name, input] of Object.entries(valid)) {
      const schema = liveReaderInputs[name as keyof typeof liveReaderInputs];
      expect(z.toJSONSchema(schema, { io: 'input' })).toMatchObject({ type: 'object', additionalProperties: false });
      expect(readerCommandSchema.parse({ name, input })).toEqual({ name, input });
      expect(readerCommandSchema.safeParse({ name, input: { ...input, extra: true } }).success).toBe(false);
    }
  });

  it('refuses commands outside the reader and ambiguous or out-of-range inputs', () => {
    for (const [name, input] of [
      ['open_project', { path: '/a/project' }], ['type_text', { field: 'open_project', text: '/a/project' }],
      ['open_source', { url: 'https://example.org' }], ['open_source', { path: '/private.md' }],
      ['open_page', { path: 'https://example.org/docs/state/README.md' }],
      ['open_page', { path: 'docs/state/../private.md' }], ['open_page', { path: 'docs/state/a/../private.md' }],
      ['open_page', { path: 'docs/state//README.md' }], ['open_page', { title: 'Orders', index: 0 }], ['open_page', {}],
      ['scroll_to_section', { heading: 'Orders', anchor: 'orders' }], ['scroll', { direction: 'top', amount: 25 }],
      ['click_element', { id: 'a', label: 'a' }], ['zoom_chart', { fit: true, level: 1 }],
      ['pan_chart', { dx: Infinity, dy: 0 }], ['read_visible_text', { max_chars: 16001 }],
    ] as const) {
      expect(readerCommandSchema.safeParse({ name, input }).success, name).toBe(false);
    }
    expect(readerCommandSchema.safeParse({ name: 'open_page', input: { path: state.page.path } }).success).toBe(true);
  });

  it('binds a dispatch and its reply to a complete identity with no unpinned action except get_state', () => {
    const agent = 'session-a';
    const requestId = 'request-a';
    const action = { name: 'next_page', input: {} };
    expect(agentEvents.ready.parse({ agent })).toEqual({ agent });
    expect(agentCommandSchema.safeParse({ agent, target: null, command: getState }).success).toBe(true);
    expect(agentCommandSchema.safeParse({ agent, target: null, command: action }).success).toBe(false);
    expect(agentCommandSchema.safeParse({ agent, target: peer, command: action }).success).toBe(false);
    expect(agentCommandSchema.safeParse({ agent, target, command: action }).success).toBe(true);
    expect(readerEnableResponseSchema.safeParse({ ok: true, target }).success).toBe(true);
    expect(readerEvents.command.safeParse({ target, requestId, command: action }).success).toBe(true);
    expect(readerPostSchema.safeParse({ kind: 'reply', target, requestId, result: ok }).success).toBe(true);
    expect(readerPostSchema.safeParse({ kind: 'reply', target, result: ok }).success).toBe(false);
  });

  it('accepts only finite result types and requires a target for success', () => {
    expect(agentEvents.state_changed.safeParse({ target, state }).success).toBe(true);
    expect(agentCommandResponseSchema.safeParse({ target, result: ok }).success).toBe(true);
    expect(agentCommandResponseSchema.safeParse({ result: ok }).success).toBe(false);
    expect(agentCommandResponseSchema.safeParse({ result: { status: 'refused', code: 'not-enabled' } }).success).toBe(true);
    expect(agentCommandResponseSchema.safeParse({ result: { status: 'refused', code: 'arbitrary' } }).success).toBe(false);
    expect(agentCommandResponseSchema.safeParse({ target, result: { ...ok, data: { html: '<p>arbitrary</p>' } } }).success).toBe(false);
  });
});
