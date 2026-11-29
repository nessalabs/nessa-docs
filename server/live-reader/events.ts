import { randomUUID } from 'node:crypto';
import type { ServerResponse } from 'node:http';
import type {
  AgentCommand, AgentCommandResponse, ReaderPeer, ReaderPost, ReaderResult, ReaderResultCode, ReaderTarget,
} from '../../shared/live-reader.js';

const MAX_READERS = 64;
const COMMAND_TIMEOUT_MS = 8_000;

type Stream = ReturnType<typeof eventStream>;
type Pending = { id: string; finish(result: ReaderResult, cancel?: boolean): void };
type Reader = { peer: ReaderPeer; stream: Stream; watchStatus: WatchStatus; target?: ReaderTarget; pending?: Pending };
type Agent = { id: string; stream: Stream; selected?: ReaderTarget; manual?: ReaderTarget };
type WatchStatus = 'active' | 'partial' | 'unavailable';

function eventStream(response: ServerResponse, cleanup: () => void) {
  let closed = false;
  const ping = setInterval(() => write(': ping\n\n'), 15_000);
  const close = () => {
    if (closed) return;
    closed = true;
    clearInterval(ping);
    response.off('close', close);
    cleanup();
    if (!response.writableEnded) response.end();
  };
  const write = (frame: string) => {
    if (closed) return false;
    if (!response.destroyed && !response.writableEnded && response.writableLength <= 128 * 1024) {
      response.write(frame);
      return true;
    }
    close();
    response.destroy();
    return false;
  };
  response.once('close', close);
  response.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  return { close, send: (event: string, value: object) => write(`event: ${event}\ndata: ${JSON.stringify(value)}\n\n`) };
}

const refused = (code: ReaderResultCode): ReaderResult => ({ status: 'refused', code });
const samePeer = (left: ReaderPeer, right: ReaderPeer) =>
  left.listener === right.listener && left.client === right.client && left.project === right.project;
const sameTarget = (left: ReaderTarget | undefined, right: ReaderTarget): boolean =>
  left !== undefined && samePeer(left, right) && left.grant === right.grant;

export function createDocsEvents(watch: { subscribe(root: string, changed: () => void, status?: (state: WatchStatus) => void): () => void }) {
  const readers = new Map<string, Reader>();
  let agent: Agent | undefined;
  let closed = false;

  function revoke(reader: Reader, code: ReaderResultCode) {
    const target = reader.target;
    if (!target) return;
    reader.target = undefined;
    reader.pending?.finish(refused(code), true);
    reader.stream.send('revoked', { target });
    if (agent && sameTarget(agent.selected, target)) agent.stream.send('revoked', { target });
  }

  return {
    open(root: string, project: string, client: string, response: ServerResponse): boolean {
      if (closed) return false;
      for (const current of readers.values()) if (current.peer.client === client) current.stream.close();
      if (readers.size >= MAX_READERS) return false;
      const peer = { listener: randomUUID(), client, project };
      const stream = eventStream(response, () => {
        readers.delete(peer.listener);
        unsubscribe();
        revoke(reader, 'disconnected');
      });
      const reader: Reader = { peer, stream, watchStatus: 'active' };
      let ready = false;
      const unsubscribe = watch.subscribe(root, () => {
        if (reader.watchStatus !== 'unavailable') stream.send('changed', {});
      }, (status) => {
        reader.watchStatus = status;
        if (!ready) return;
        if (status === 'unavailable') revoke(reader, 'unavailable');
        stream.send('watch_status', { status });
      });
      readers.set(peer.listener, reader);
      ready = stream.send('ready', { peer, available: agent !== undefined });
      if (ready) stream.send('watch_status', { status: reader.watchStatus });
      return true;
    },
    openAgent(response: ServerResponse): boolean {
      if (closed || agent) return false;
      const id = randomUUID();
      const stream = eventStream(response, () => {
        if (agent?.id !== id) return;
        agent = undefined;
        for (const reader of readers.values()) {
          revoke(reader, 'disconnected');
          reader.stream.send('availability', { available: false });
        }
      });
      agent = { id, stream };
      if (stream.send('ready', { agent: id })) {
        for (const reader of readers.values()) reader.stream.send('availability', { available: true });
      }
      return true;
    },
    readerPost(input: ReaderPost): { ok: true; target?: ReaderTarget } | null {
      const peer = input.kind === 'enable' ? input.peer : input.target;
      const reader = readers.get(peer.listener);
      if (!reader || !samePeer(reader.peer, peer)) return null;
      if (input.kind === 'enable') {
        if (!agent || reader.target || reader.watchStatus === 'unavailable') return null;
        if (agent.manual && samePeer(agent.manual, peer)) agent.manual = undefined;
        reader.target = { ...reader.peer, grant: randomUUID() };
        return { ok: true, target: reader.target };
      }
      if (input.kind === 'state') {
        if (!agent || !sameTarget(agent.manual, input.target)) return null;
        agent.manual = undefined;
        agent.selected = undefined;
        agent.stream.send('state_changed', { target: input.target, state: input.state });
        return { ok: true };
      }
      if (!sameTarget(reader.target, input.target)) return null;
      if (input.kind === 'revoke') {
        if (agent && sameTarget(agent.selected, input.target)) agent.manual = input.target;
        revoke(reader, 'canceled');
      }
      else {
        if (reader.pending?.id !== input.requestId) return null;
        reader.pending.finish(input.result);
      }
      return { ok: true };
    },
    async dispatch(input: AgentCommand, signal: AbortSignal): Promise<AgentCommandResponse> {
      if (!agent || agent.id !== input.agent || closed) return { result: refused('disconnected') };
      if (signal.aborted) return { result: refused('canceled') };
      const eligible = [...readers.values()].filter((reader) => reader.target !== undefined);
      if (eligible.length > 1) return { result: refused('ambiguous') };
      const reader = eligible[0];
      const target = reader?.target;
      if (!reader || !target) return { result: refused(readers.size === 0 ? 'unavailable' : 'not-enabled') };
      if (input.target && !sameTarget(target, input.target)) return { result: refused('stale-target') };
      if (input.target && !sameTarget(agent.selected, input.target)) return { result: refused('not-pinned') };
      if (reader.pending) return { result: refused('busy') };
      agent.manual = undefined;
      agent.selected = target;
      const requestId = randomUUID();
      return new Promise((resolve) => {
        const abort = () => finish(refused('canceled'), true);
        const timer = setTimeout(() => finish(refused('timeout'), true), COMMAND_TIMEOUT_MS);
        const finish = (result: ReaderResult, cancel = false) => {
          if (reader.pending?.id !== requestId) return;
          reader.pending = undefined;
          clearTimeout(timer);
          signal.removeEventListener('abort', abort);
          if (cancel) reader.stream.send('cancel', { requestId });
          resolve({ target, result });
        };
        reader.pending = { id: requestId, finish };
        signal.addEventListener('abort', abort, { once: true });
        if (!reader.stream.send('command', { target, requestId, command: input.command })) finish(refused('disconnected'));
      });
    },
    close() {
      closed = true;
      agent?.stream.close();
      for (const reader of readers.values()) reader.stream.close();
    },
  };
}

export type DocsEvents = ReturnType<typeof createDocsEvents>;
