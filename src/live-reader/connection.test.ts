// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ReaderPost, ReaderState } from '../../shared/live-reader';
import { createReaderConnection } from './connection';

const data = {
  page: { title: 'Fixture', index: 0, path: 'docs/state/README.md' },
  view: 'diagrams', section: null, selectedElement: null, detail: null,
} satisfies ReaderState;

class Events extends EventTarget {
  static OPEN = 1;
  static current: Events;
  readonly readyState = Events.OPEN;
  readonly client: string;
  constructor(url: string) {
    super();
    this.client = new URL(url, 'http://localhost').searchParams.get('client')!;
    Events.current = this;
  }
  close() {}
  send(name: string, payload: object) {
    this.dispatchEvent(new MessageEvent(name, { data: JSON.stringify(payload) }));
  }
}

describe('local live reader connection', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal('EventSource', Events);
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  async function arm() {
    let snapshot: ReaderState | null = data;
    const posts: ReaderPost[] = [];
    const fetcher: typeof fetch = async (_path, init) => {
      const message = JSON.parse(String(init?.body)) as ReaderPost;
      posts.push(message);
      return Response.json(message.kind === 'enable' ? { ok: true, target: { ...message.peer, grant: 'grant' } } : { ok: true });
    };
    const control = createReaderConnection('project', fetcher)({
      changed: () => undefined, status: () => undefined, refreshStatus: () => undefined,
      view: {
        snapshot: () => snapshot,
        isAgentPopState: () => false,
        execute: async () => ({ status: 'ok', state: { ...data, page: { ...data.page, title: 'A'.repeat(1001) } } }),
      },
    });
    const stream = Events.current;
    const peer = { listener: 'listener', client: stream.client, project: 'project' };
    stream.send('ready', { peer, available: true });
    stream.send('watch_status', { status: 'active' });
    control.enable();
    await vi.advanceTimersByTimeAsync(0);
    return { control, posts, stream, target: { ...peer, grant: 'grant' }, setSnapshot: (value: ReaderState | null) => { snapshot = value; } };
  }

  it('answers with an explicit refusal when its UI result fails the wire schema', async () => {
    const { control, posts, stream, target } = await arm();
    try {
      stream.send('command', { target, requestId: 'request', command: { name: 'get_state', input: {} } });
      await vi.advanceTimersByTimeAsync(0);
      expect(posts.at(-1)).toEqual({ kind: 'reply', target, requestId: 'request', result: { status: 'refused', code: 'invalid-response' } });
    } finally { control.close(); }
  });

  it('does not restart an expired takeover publication on a later gesture', async () => {
    const { control, posts, setSnapshot } = await arm();
    try {
      setSnapshot(null);
      control.takeControl();
      await vi.advanceTimersByTimeAsync(2700);
      setSnapshot(data);
      control.takeControl();
      await vi.advanceTimersByTimeAsync(300);
      expect(posts.map(({ kind }) => kind)).toEqual(['enable', 'revoke']);
    } finally { control.close(); }
  });

  it('publishes an acknowledged takeover once and not subsequent independent navigation', async () => {
    const { control, posts } = await arm();
    try {
      control.takeControl();
      await vi.advanceTimersByTimeAsync(300);
      control.takeControl();
      await vi.advanceTimersByTimeAsync(300);
      expect(posts.map(({ kind }) => kind)).toEqual(['enable', 'revoke', 'state']);
    } finally { control.close(); }
  });
});
