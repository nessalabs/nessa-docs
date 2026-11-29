import { EventEmitter } from 'node:events';
import type { ServerResponse } from 'node:http';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ReaderPeer, ReaderState, ReaderTarget } from '../../shared/live-reader.js';
import { createDocsEvents } from './events.js';

const state: ReaderState = { page: null, view: null, section: null, selectedElement: null, detail: null };
const result = { status: 'ok' as const, state };
const command = { name: 'get_state' as const, input: {} };

class Response extends EventEmitter {
  readonly frames: Array<{ event: string; data: unknown }> = [];
  destroyed = false;
  writableEnded = false;
  writableLength = 0;
  writeHead() {}
  write(frame: string) {
    const match = /^event: (\S+)\ndata: ([^\n]+)/.exec(frame);
    if (match?.[1] && match[2]) this.frames.push({ event: match[1], data: JSON.parse(match[2]) });
    return true;
  }
  end() { this.writableEnded = true; }
  destroy() { this.destroyed = true; this.emit('close'); }
  get wire() { return this as unknown as ServerResponse; }
  last<T>(event: string): T {
    return this.frames.filter((frame) => frame.event === event).at(-1)?.data as T;
  }
}

describe('selected reader broker', () => {
  const unsubscribe = vi.fn();
  let events: ReturnType<typeof createDocsEvents>;

  beforeEach(() => {
    unsubscribe.mockClear();
    events = createDocsEvents({ subscribe: () => unsubscribe });
  });
  afterEach(() => events.close());

  function pair() {
    const response = new Response();
    expect(events.openAgent(response.wire)).toBe(true);
    return { response, agent: response.last<{ agent: string }>('ready').agent };
  }
  function watch(client = 'client', project = 'project') {
    const response = new Response();
    expect(events.open('/fixture', project, client, response.wire)).toBe(true);
    const { peer } = response.last<{ peer: ReaderPeer }>('ready');
    return { response, peer, enable: () => events.readerPost({ kind: 'enable', peer })?.target as ReaderTarget };
  }

  it('checks eligibility even for a pinned session and refuses zero or multiple enabled readers', async () => {
    const { agent } = pair();
    const controller = new AbortController();
    const dispatch = (target: ReaderTarget | null) => events.dispatch({ agent, target, command }, controller.signal);
    expect((await dispatch(null)).result).toEqual({ status: 'refused', code: 'unavailable' });
    const first = watch();
    expect((await dispatch(null)).result).toEqual({ status: 'refused', code: 'not-enabled' });
    const target = first.enable();
    const settled = dispatch(null);
    const { requestId } = first.response.last<{ requestId: string }>('command');
    expect(events.readerPost({ kind: 'reply', target, requestId, result })).toEqual({ ok: true });
    expect(await settled).toEqual({ target, result });
    const second = watch('another', 'project');
    second.enable();
    expect((await dispatch(target)).result).toEqual({ status: 'refused', code: 'ambiguous' });
    second.response.destroy();
    expect((await events.dispatch({ agent: 'wrong-session', target, command }, controller.signal)).result).toEqual({ status: 'refused', code: 'disconnected' });
  });

  it('rejects replies for other peer identities, old requests and disconnected listeners', async () => {
    const { agent } = pair();
    const reader = watch();
    const target = reader.enable();
    const signal = new AbortController().signal;
    const first = events.dispatch({ agent, target: null, command }, signal);
    const firstId = reader.response.last<{ requestId: string }>('command').requestId;
    for (const field of ['listener', 'client', 'project', 'grant'] as const) {
      expect(events.readerPost({ kind: 'reply', target: { ...target, [field]: 'wrong' }, requestId: firstId, result })).toBeNull();
    }
    expect(events.readerPost({ kind: 'reply', target, requestId: firstId, result })).toEqual({ ok: true });
    await expect(first).resolves.toEqual({ target, result });
    const second = events.dispatch({ agent, target, command }, signal);
    const secondId = reader.response.last<{ requestId: string }>('command').requestId;
    expect(secondId).not.toBe(firstId);
    expect(events.readerPost({ kind: 'reply', target, requestId: firstId, result })).toBeNull();
    reader.response.destroy();
    await expect(second).resolves.toEqual({ target, result: { status: 'refused', code: 'disconnected' } });
    expect(unsubscribe).toHaveBeenCalledTimes(1);
    const replacement = watch();
    expect(replacement.peer.listener).not.toBe(reader.peer.listener);
    expect(events.readerPost({ kind: 'enable', peer: reader.peer })).toBeNull();
    expect(events.readerPost({ kind: 'reply', target, requestId: secondId, result })).toBeNull();
    expect((await events.dispatch({ agent, target, command }, signal)).result).toEqual({ status: 'refused', code: 'not-enabled' });
  });

  it('publishes hand state to the bound native session and never rearms on a stale callback', async () => {
    const { agent, response } = pair();
    const reader = watch();
    const original = reader.enable();
    const signal = new AbortController().signal;
    const pending = events.dispatch({ agent, target: null, command }, signal);
    const { requestId } = reader.response.last<{ requestId: string }>('command');
    expect(events.readerPost({ kind: 'revoke', target: original })).toEqual({ ok: true });
    await expect(pending).resolves.toEqual({ target: original, result: { status: 'refused', code: 'canceled' } });
    expect(events.readerPost({ kind: 'state', target: original, state })).toEqual({ ok: true });
    expect(response.last('state_changed')).toEqual({ target: original, state });
    expect(events.readerPost({ kind: 'state', target: original, state })).toBeNull();
    expect(events.readerPost({ kind: 'reply', target: original, requestId, result })).toBeNull();
    const rearmed = reader.enable();
    expect(rearmed.grant).not.toBe(original.grant);
    expect(events.readerPost({ kind: 'revoke', target: original })).toBeNull();
    expect((await events.dispatch({ agent, target: original, command }, signal)).result).toEqual({ status: 'refused', code: 'stale-target' });
    const replacement = events.dispatch({ agent, target: null, command }, signal);
    response.destroy();
    await expect(replacement).resolves.toEqual({ target: rearmed, result: { status: 'refused', code: 'disconnected' } });
    expect(reader.response.last('availability')).toEqual({ available: false });
    expect(events.readerPost({ kind: 'state', target: rearmed, state })).toBeNull();
  });

  it('reports an unavailable watch without admitting commands or forwarding refreshes until recovery', async () => {
    let changed!: () => void;
    let status!: (state: 'active' | 'partial' | 'unavailable') => void;
    events = createDocsEvents({ subscribe(_root, reportChange, reportStatus) {
      changed = reportChange;
      status = reportStatus!;
      status('unavailable');
      return unsubscribe;
    } });
    const { agent } = pair();
    const reader = watch();
    expect(reader.response.last('watch_status')).toEqual({ status: 'unavailable' });
    expect(events.readerPost({ kind: 'enable', peer: reader.peer })).toBeNull();
    changed();
    expect(reader.response.last('changed')).toBeUndefined();
    status('partial');
    changed();
    expect(reader.response.last('watch_status')).toEqual({ status: 'partial' });
    expect(reader.response.last('changed')).toEqual({});
    const target = reader.enable();
    const pending = events.dispatch({ agent, target: null, command }, new AbortController().signal);
    status('unavailable');
    await expect(pending).resolves.toEqual({ target, result: { status: 'refused', code: 'unavailable' } });
    expect(reader.response.last('revoked')).toEqual({ target });
  });
});
