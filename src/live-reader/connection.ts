import {
  MAX_READER_POST_BYTES, readerEnableResponseSchema, readerEvents, readerResultSchema, readerStateSchema,
  type ReaderCommand, type ReaderPeer, type ReaderPost, type ReaderResult,
  type ReaderState, type ReaderTarget,
} from '../../shared/live-reader';

export interface ReaderViewPort {
  execute(command: ReaderCommand, signal: AbortSignal): Promise<ReaderResult>;
  snapshot(): ReaderState | null;
  isAgentPopState(event: PopStateEvent): boolean;
}

export type ReaderControlStatus = 'hidden' | 'available' | 'enabling' | 'armed';
export type ReaderRefreshStatus = 'active' | 'partial' | 'unavailable' | 'reconnecting';
export type ConnectReader = (options: {
  changed: () => void;
  status: (status: ReaderControlStatus) => void;
  refreshStatus: (status: ReaderRefreshStatus) => void;
  view: ReaderViewPort;
}) => { enable(): void; takeControl(): void; close(): void };

const matchingPeer = (left: ReaderPeer | null, right: ReaderPeer) =>
  left?.listener === right.listener && left.client === right.client && left.project === right.project;
const matchingTarget = (left: ReaderTarget | null, right: ReaderTarget) => matchingPeer(left, right) && left?.grant === right.grant;
const unknown = { status: 'refused', code: 'unavailable' } as const;
const RECONNECT_MS = 1_250;
const MAX_COMMANDS_PER_GRANT = 4096;
type Takeover = { target: ReaderTarget; posted: Promise<boolean>; pointerId?: number };

const parse = (event: Event): unknown => {
  try { return JSON.parse((event as MessageEvent<string>).data) as unknown; } catch { return undefined; }
};

export function createReaderConnection(project: string, fetcher: typeof fetch): ConnectReader {
  return ({ changed, status, refreshStatus, view }) => {
    const client = crypto.randomUUID();
    const url = new URLSearchParams({ project, client });
    let closed = false;
    let stream: EventSource | null = null;
    let reconnect: number | undefined;
    let peer: ReaderPeer | null = null;
    let available = false;
    let watched: 'active' | 'partial' | 'unavailable' | null = null;
    let enabling: AbortController | null = null;
    let target: ReaderTarget | null = null;
    let takeover: Takeover | null = null;
    let running: { id: string; abort: AbortController } | null = null;
    let handTimer: number | undefined;
    let handExpiry: number | undefined;
    const seen = new Set<string>();

    const post = (message: ReaderPost, signal?: AbortSignal) => {
      const invalid = message.kind === 'reply' && !readerResultSchema.safeParse(message.result).success;
      let body = JSON.stringify(invalid ? { ...message, result: { status: 'refused', code: 'invalid-response' } } : message);
      if (message.kind === 'reply' && new TextEncoder().encode(body).byteLength > MAX_READER_POST_BYTES) {
        body = JSON.stringify({ ...message, result: { status: 'refused', code: 'response-too-large' } });
      }
      return fetcher('/api/live/reader', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body, signal });
    };
    const tell = (message: ReaderPost, signal?: AbortSignal) => {
      void post(message, signal).catch(() => undefined);
    };
    const report = () => status(target ? 'armed' : enabling ? 'enabling'
      : available && peer && watched && watched !== 'unavailable' ? 'available' : 'hidden');

    function reset() {
      enabling?.abort();
      enabling = null;
      running?.abort.abort();
      running = null;
      target = null;
      abandonTakeover();
      available = false;
      watched = null;
      peer = null;
      seen.clear();
    }

    function restore() {
      stream?.close();
      stream = null;
      reset();
      report();
      window.clearTimeout(reconnect);
      if (!closed) {
        refreshStatus('reconnecting');
        reconnect = window.setTimeout(open, RECONNECT_MS);
      }
    }

    function open() {
      if (closed) return;
      const next = new EventSource(`/api/events?${url}`);
      stream = next;
      const current = () => !closed && stream === next;
      next.addEventListener('error', () => { if (current()) restore(); });
      next.addEventListener('ready', (event) => {
        if (!current()) return;
        const parsed = readerEvents.ready.safeParse(parse(event));
        if (!parsed.success || parsed.data.peer.client !== client || parsed.data.peer.project !== project || peer) { restore(); return; }
        peer = parsed.data.peer;
        available = parsed.data.available;
        report();
      });
      next.addEventListener('changed', () => { if (current() && peer) changed(); });
      next.addEventListener('watch_status', (event) => {
        if (!current() || !peer) return;
        const parsed = readerEvents.watch_status.safeParse(parse(event));
        if (!parsed.success) return;
        const previous = watched;
        watched = parsed.data.status;
        refreshStatus(watched);
        if (watched !== 'unavailable' && (previous === null || previous === 'unavailable')) changed();
        report();
      });
      next.addEventListener('availability', (event) => {
        if (!current() || !peer) return;
        const parsed = readerEvents.availability.safeParse(parse(event));
        if (!parsed.success) return;
        available = parsed.data.available;
        if (!available) {
          enabling?.abort();
          enabling = null;
          running?.abort.abort();
          running = null;
          target = null;
          abandonTakeover();
        }
        report();
      });
      next.addEventListener('revoked', (event) => {
        if (!current()) return;
        const parsed = readerEvents.revoked.safeParse(parse(event));
        if (!parsed.success || !matchingTarget(target, parsed.data.target)) return;
        running?.abort.abort();
        running = null;
        target = null;
        report();
      });
      next.addEventListener('cancel', (event) => {
        if (!current()) return;
        const parsed = readerEvents.cancel.safeParse(parse(event));
        if (!parsed.success || running?.id !== parsed.data.requestId) return;
        running.abort.abort();
        running = null;
      });
      next.addEventListener('command', (event) => {
        if (!current() || next.readyState !== EventSource.OPEN) return;
        const parsed = readerEvents.command.safeParse(parse(event));
        if (!parsed.success) return;
        const command = parsed.data;
        if (!matchingTarget(target, command.target)) {
          if (enabling && matchingPeer(peer, command.target)) tell({ kind: 'reply', ...commandFields(command), result: unknown });
          return;
        }
        if (seen.has(command.requestId)) return;
        if (seen.size >= MAX_COMMANDS_PER_GRANT) { takeControl(); return; }
        seen.add(command.requestId);
        if (running) {
          tell({ kind: 'reply', ...commandFields(command), result: { status: 'refused', code: 'busy' } });
          return;
        }
        const task = { id: command.requestId, abort: new AbortController() };
        running = task;
        void Promise.resolve().then(() => {
          task.abort.signal.throwIfAborted();
          if (!current() || next.readyState !== EventSource.OPEN || !matchingTarget(target, command.target)) return unknown;
          return view.execute(command.command, task.abort.signal);
        }).catch(() => unknown).then((result) => {
          if (running !== task || task.abort.signal.aborted || !current() || !matchingTarget(target, command.target)) return;
          running = null;
          tell({ kind: 'reply', ...commandFields(command), result }, task.abort.signal);
        });
      });
    }

    function abandonTakeover() {
      takeover = null;
      window.clearTimeout(handTimer);
      window.clearTimeout(handExpiry);
    }

    function finishTakeover(taken: Takeover) {
      handTimer = window.setTimeout(() => {
        const destination = window.location.href;
        const publish = () => {
          if (takeover !== taken) return;
          if (closed || target !== null || !available || window.location.href !== destination) { abandonTakeover(); return; }
          const snapshot = view.snapshot();
          if (!snapshot) { handTimer = window.setTimeout(publish, 50); return; }
          abandonTakeover();
          const state = readerStateSchema.safeParse(snapshot);
          if (state.success) tell({ kind: 'state', target: taken.target, state: state.data });
        };
        void taken.posted.then((accepted) => {
          if (takeover !== taken) return;
          if (accepted) publish();
          else abandonTakeover();
        });
      }, 50);
    }

    function takeControl(pointerId?: number) {
      if (enabling) {
        restore();
        return;
      }
      if (!target) return;
      const revoked = target;
      target = null;
      running?.abort.abort();
      running = null;
      report();
      const taken = { target: revoked, pointerId, posted: post({ kind: 'revoke', target: revoked }).then((response) => response.ok, () => false) };
      takeover = taken;
      handExpiry = window.setTimeout(abandonTakeover, 2500);
      if (pointerId === undefined) finishTakeover(taken);
    }

    function hand(event: Event) {
      if (!event.isTrusted || !(event.target instanceof Element) || event.target.closest('[data-reader-control]')) return;
      if (takeover && (event.type === 'pointerdown' || event.type === 'keydown')) abandonTakeover();
      takeControl(event.type === 'pointerdown' ? (event as PointerEvent).pointerId : undefined);
    }

    function pointerReleased(event: PointerEvent) {
      if (event.isTrusted && takeover?.pointerId === event.pointerId) {
        takeover.pointerId = undefined;
        finishTakeover(takeover);
      }
    }

    function history(event: PopStateEvent) {
      if (!view.isAgentPopState(event)) takeControl();
    }

    for (const type of ['pointerdown', 'keydown', 'wheel', 'touchmove']) window.addEventListener(type, hand, { capture: true, passive: true });
    window.addEventListener('pointerup', pointerReleased, true);
    window.addEventListener('pointercancel', pointerReleased, true);
    window.addEventListener('popstate', history);
    report();
    open();
    return {
      enable() {
        if (closed || !peer || !available || watched === null || watched === 'unavailable' || target || enabling || !view.snapshot()?.page) return;
        const from = peer;
        abandonTakeover();
        const controller = new AbortController();
        enabling = controller;
        report();
        void post({ kind: 'enable', peer: from }, controller.signal).then(async (response) => {
          if (!response.ok) { if (enabling === controller) restore(); return; }
          const parsed = readerEnableResponseSchema.safeParse(await response.json());
          if (closed || controller.signal.aborted || enabling !== controller || !matchingPeer(peer, from)) return;
          if (!parsed.success || !matchingPeer(from, parsed.data.target) || !available) { restore(); return; }
          enabling = null;
          seen.clear();
          target = parsed.data.target;
          report();
        }).catch(() => { if (enabling === controller) restore(); });
      },
      takeControl,
      close() {
        closed = true;
        restore();
        for (const type of ['pointerdown', 'keydown', 'wheel', 'touchmove']) window.removeEventListener(type, hand, true);
        window.removeEventListener('pointerup', pointerReleased, true);
        window.removeEventListener('pointercancel', pointerReleased, true);
        window.removeEventListener('popstate', history);
      },
    };
  };
}

function commandFields(command: { target: ReaderTarget; requestId: string }) {
  return { target: command.target, requestId: command.requestId };
}
