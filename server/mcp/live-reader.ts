import type { McpServer, ServerContext } from '@modelcontextprotocol/server';
import { setTimeout as delay } from 'node:timers/promises';
import { DEFAULT_PORT, HOST } from '../config.js';
import {
  agentCommandResponseSchema, agentEvents, liveReaderInputs, readerCommandSchema,
  type AgentCommand, type LiveReaderTool, type ReaderCommand, type ReaderResult, type ReaderResultCode, type ReaderState,
  type ReaderTarget,
} from '../../shared/live-reader.js';

interface LiveReaderConfig { readonly port: number; readonly token: string }

export function readLiveReaderConfig(env: Readonly<Record<string, string | undefined>>): LiveReaderConfig | undefined {
  const token = env.NESSA_DOCS_LIVE_TOKEN;
  if (token === undefined) return undefined;
  if (token.length !== 64 || /[^0-9a-f]/.test(token)) throw new Error('NESSA_DOCS_LIVE_TOKEN must contain exactly 64 lowercase hexadecimal characters.');
  const rawPort = env.NESSA_DOCS_LIVE_PORT ?? String(DEFAULT_PORT);
  const port = Number(rawPort);
  if (/\D/.test(rawPort) || !Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error('NESSA_DOCS_LIVE_PORT must be an integer between 1 and 65535.');
  }
  return { port, token };
}

interface StreamAttempt {
  readonly signal: AbortSignal;
  readonly ready: Promise<void>;
  agent?: string;
  active?: { readonly revoked: ReaderTarget[] };
  pin?: ReaderTarget;
  lastSelected?: ReaderTarget;
}

interface CommandOutcome {
  readonly result: ReaderResult;
  readonly unacknowledged: boolean;
}

const sameTarget = (a: ReaderTarget | undefined, b: ReaderTarget) =>
  a?.listener === b.listener && a.client === b.client && a.project === b.project && a.grant === b.grant;
const refused = (code: ReaderResultCode, unacknowledged = false): CommandOutcome =>
  ({ result: { status: 'refused', code }, unacknowledged });
const httpAdmissionRefusals = new Set([400, 403, 405, 413, 415, 421]);
const brokerAdmissionRefusals = new Set<ReaderResultCode>([
  'disconnected', 'canceled', 'ambiguous', 'unavailable', 'not-enabled', 'stale-target', 'not-pinned', 'busy',
]);
const brokerTerminations = new Set<ReaderResultCode>(['canceled', 'disconnected', 'timeout', 'unavailable']);
const MAX_EVENT_CHARACTERS = 128 * 1024;
const COMMAND_TIMEOUT = 15_000;

async function readAgentEvents(response: Response, receive: (name: string, data: unknown) => void) {
  if (!response.ok || !response.headers.get('content-type')?.match(/^text\/event-stream(?:\s*;|$)/i) || !response.body) {
    await response.body?.cancel();
    return;
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let tail = '';
  let event = '';
  let data = '';
  try {
    while (true) {
      const next = await reader.read();
      if (next.done) return;
      tail += decoder.decode(next.value, { stream: true });
      let end: number;
      while ((end = tail.indexOf('\n')) >= 0) {
        if (end + data.length > MAX_EVENT_CHARACTERS) throw new Error('Live reader event is too large.');
        const line = tail.slice(0, end).replace(/\r$/, '');
        tail = tail.slice(end + 1);
        if (line === '') {
          if (event && data) receive(event, JSON.parse(data));
          event = '';
          data = '';
          continue;
        }
        const separator = line.indexOf(':');
        const field = separator < 0 ? line : line.slice(0, separator);
        const value = separator < 0 ? '' : line.slice(separator + 1).replace(/^ /, '');
        if (field === 'event') event = value;
        if (field === 'data') data += value + '\n';
      }
      if (tail.length + data.length > MAX_EVENT_CHARACTERS) throw new Error('Live reader event is too large.');
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
}

export function createLiveReaderBridge(config: LiveReaderConfig, request: typeof fetch = fetch) {
  const origin = `http://${HOST}:${config.port}`;
  const authorization = `Bearer ${config.token}`;
  const lifetime = new AbortController();
  let stream: StreamAttempt | undefined;
  let task: Promise<void> | undefined;

  async function listen(notify: (state: ReaderState) => void): Promise<void> {
    let retryDelay = 250;
    while (!lifetime.signal.aborted) {
      const handshake = new AbortController();
      const signal = AbortSignal.any([handshake.signal, lifetime.signal]);
      let ready!: () => void;
      const attempt: StreamAttempt = { signal, ready: new Promise((resolve) => { ready = resolve; }) };
      stream = attempt;
      const timer = setTimeout(() => handshake.abort(), 2500);
      try {
        const response = await request(`${origin}/api/live/agent/events`, {
          headers: { Authorization: authorization, Accept: 'text/event-stream' }, redirect: 'error', signal,
        });
        await readAgentEvents(response, (name, data) => {
          if (signal.aborted) return;
          if (!attempt.agent) {
            if (name !== 'ready') throw new Error('Live reader stream was not initialized.');
            attempt.agent = agentEvents.ready.parse(data).agent;
            clearTimeout(timer);
            ready();
            return;
          }
          if (name === 'ready') throw new Error('Live reader stream identity changed.');
          if (name === 'revoked') {
            const { target } = agentEvents.revoked.parse(data);
            attempt.active?.revoked.push(target);
            if (sameTarget(attempt.pin, target)) attempt.pin = undefined;
          } else if (name === 'state_changed') {
            const { target, state } = agentEvents.state_changed.parse(data);
            if (sameTarget(attempt.lastSelected, target)) {
              attempt.lastSelected = undefined;
              notify(state);
            }
          }
        });
      } catch {
      } finally {
        clearTimeout(timer);
        handshake.abort();
        stream = undefined;
        ready();
      }
      if (attempt.agent) retryDelay = 250;
      await delay(retryDelay, undefined, { signal: lifetime.signal }).catch(() => {});
      retryDelay = Math.min(retryDelay * 2, 4000);
    }
  }

  return {
    start(notify: (state: ReaderState) => void) {
      task ??= listen(notify);
    },
    async close() {
      lifetime.abort();
      await task;
    },
    async call(command: ReaderCommand, signal: AbortSignal): Promise<CommandOutcome> {
      const attempt = stream;
      if (!attempt) return refused('disconnected');
      await attempt.ready;
      if (signal.aborted) return refused('canceled');
      if (stream !== attempt || attempt.signal.aborted || !attempt.agent) return refused('disconnected');
      const target = attempt.pin ?? null;
      if (command.name !== 'get_state' && !target) return refused('not-pinned');
      if (attempt.active) return refused('busy');
      const active = { revoked: [] as ReaderTarget[] };
      attempt.active = active;
      const timeout = AbortSignal.timeout(COMMAND_TIMEOUT);
      const commandSignal = AbortSignal.any([signal, attempt.signal, timeout]);
      let unacknowledged = true;
      const refuse = (code: ReaderResultCode) => refused(code, unacknowledged);
      try {
        const body: AgentCommand = { agent: attempt.agent, target, command };
        const response = await request(`${origin}/api/live/agent/command`, {
          method: 'POST', headers: { Authorization: authorization, 'Content-Type': 'application/json' },
          body: JSON.stringify(body), redirect: 'error', signal: commandSignal,
        });
        unacknowledged = !httpAdmissionRefusals.has(response.status);
        const parsed = agentCommandResponseSchema.safeParse(await response.json());
        const envelope = parsed.success && (response.ok || parsed.data.result.status === 'refused') ? parsed.data : undefined;
        if (envelope && unacknowledged) {
          const { target: routed, result } = envelope;
          if (routed && (!target || sameTarget(target, routed))) {
            unacknowledged = result.status === 'refused' && !result.state && brokerTerminations.has(result.code);
          } else if (!routed && result.status === 'refused' && !result.state && brokerAdmissionRefusals.has(result.code)) {
            unacknowledged = false;
          }
        }
        if (signal.aborted) return refuse('canceled');
        if (stream !== attempt || attempt.signal.aborted) return refuse('disconnected');
        if (timeout.aborted) return refuse('timeout');
        if (!envelope) return refuse('unavailable');
        const { target: routed, result } = envelope;
        if (routed && target && !sameTarget(target, routed)) return refuse('stale-target');
        if (active.revoked.some((revoked) => sameTarget(routed ?? target ?? undefined, revoked))) return refuse('stale-target');
        if (result.status === 'ok' && command.name === 'get_state' && routed) {
          attempt.pin = routed;
          attempt.lastSelected = routed;
        } else if (result.status === 'refused' && !routed && target && sameTarget(attempt.pin, target) &&
          (result.code === 'not-enabled' || result.code === 'stale-target' || result.code === 'disconnected')) {
          attempt.pin = undefined;
        }
        return { result, unacknowledged };
      } catch {
        return refuse(signal.aborted ? 'canceled' : attempt.signal.aborted ? 'disconnected' : timeout.aborted ? 'timeout' : 'unavailable');
      } finally {
        attempt.active = undefined;
      }
    },
  };
}

export type LiveReaderBridge = ReturnType<typeof createLiveReaderBridge>;

const tools: Record<LiveReaderTool, { readonly description: string; readonly readOnly?: true }> = {
  list_pages: { description: 'List accepted pages in the local reader, in navigation order with zero-based indexes.', readOnly: true },
  open_page: { description: 'Open one accepted page in the paired reader by exact title, zero-based index, or catalog path from list_pages.' },
  next_page: { description: 'Open the next accepted page in the paired reader.' },
  previous_page: { description: 'Open the previous accepted page in the paired reader.' },
  go_back: { description: 'Go back in the paired reader navigation history.' },
  go_forward: { description: 'Go forward in the paired reader navigation history.' },
  list_sections: { description: 'List headings and anchors on the current reader page.', readOnly: true },
  scroll_to_section: { description: 'Scroll to one exact heading or anchor on the current page.' },
  scroll: { description: 'Scroll up or down by an optional pixel amount, or scroll to the top or bottom.' },
  set_view: { description: 'Switch the current reader page to Diagrams or Details.' },
  list_elements: { description: 'List the current reader elements and their stable IDs, optionally filtered by kind.', readOnly: true },
  click_element: { description: 'Activate one current reader element by stable ID or exact unambiguous label.' },
  close_detail: { description: 'Close the open explanation or preview in the paired reader.' },
  zoom_chart: { description: 'Zoom the current chart to a scale or fit it to the view.' },
  pan_chart: { description: 'Pan the current chart by pixel deltas.' },
  highlight: { description: 'Briefly highlight a current reader element by stable ID; duration is in milliseconds.' },
  type_text: { description: 'Enter text in the reader search field, optionally submitting it.' },
  search_docs: { description: 'Search accepted reader pages and return matches with snippets.', readOnly: true },
  open_source: { description: 'Show an already resolved local note preview for a current element ID. Does not open files or URLs.' },
  get_state: { description: 'Read the live state and pin the uniquely enabled reader. Later tools use only this pinned reader.', readOnly: true },
  read_visible_text: { description: 'Read text currently visible in the paired reader, up to the requested character limit.', readOnly: true },
};

export function registerLiveReader(server: McpServer, bridge: LiveReaderBridge) {
  server.server.registerCapabilities({ logging: {} });
  server.server.oninitialized = () => bridge.start((state) => {
    void server.sendLoggingMessage({ level: 'info', logger: 'nessa-docs.live-reader', data: { event: 'state_changed', state } }).catch(() => {});
  });
  for (const name of Object.keys(liveReaderInputs) as LiveReaderTool[]) {
    const { description, readOnly } = tools[name];
    server.registerTool(name, {
      description,
      inputSchema: liveReaderInputs[name],
      annotations: { readOnlyHint: readOnly ?? false, destructiveHint: false, openWorldHint: false },
      _meta: { ui: { visibility: ['model'] } },
    }, async (input: unknown, context: ServerContext) => {
      const command = readerCommandSchema.safeParse({ name, input });
      const { result, unacknowledged } = command.success
        ? await bridge.call(command.data, context.mcpReq.signal) : refused('invalid-command');
      return {
        content: [{ type: 'text' as const, text: (!readOnly && unacknowledged
          ? 'No reader acknowledgement. If a command already took effect, it was not rolled back; check the reader before retrying.\n'
          : '') + JSON.stringify(result) }],
        structuredContent: result,
        ...(result.status === 'refused' ? { isError: true } : {}),
      };
    });
  }
}
