import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import { isInitializeRequest, validateHostHeader, validateOriginHeader, WebStandardStreamableHTTPServerTransport, type McpServer } from '@modelcontextprotocol/server';

// Remote MCP over Streamable HTTP. Each MCP session owns its own server and
// memory bundle, so one caller never sees another caller's documents. The
// adapter never opens a project folder, a durable store or the live reader:
// those authorities stay with the local stdio process.

export const MCP_HTTP_PATH = '/mcp';
export const MCP_HTTP_LIMITS = { sessions: 16, idleMs: 30 * 60_000, bodyBytes: 1024 * 1024 } as const;
export const MIN_TOKEN_LENGTH = 32;

export interface DocsHttpOptions {
  /** Shared secret every request sends as `Authorization: Bearer <token>`. */
  token: string;
  /** Makes a fresh MCP server for one session. */
  createServer: () => McpServer;
  /** Hostnames (no port) accepted in the Host header and in a browser Origin. */
  allowedHosts: readonly string[];
  maxSessions?: number;
  idleMs?: number;
  maxBodyBytes?: number;
  now?: () => number;
}

interface Session { server: McpServer; transport: WebStandardStreamableHTTPServerTransport; seen: number }

export interface DocsHttpHandler {
  handle(request: Request): Promise<Response>;
  /** Close sessions idle for longer than the limit. Returns how many closed. */
  sweep(): Promise<number>;
  readonly sessionCount: number;
  close(): Promise<void>;
}

const digest = (value: string) => createHash('sha256').update(value, 'utf8').digest();

function failure(status: number, message: string, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify({ jsonrpc: '2.0', error: { code: -32000, message }, id: null }), {
    status, headers: { 'content-type': 'application/json', ...headers },
  });
}

export function checkToken(token: string): string {
  if (token.length < MIN_TOKEN_LENGTH || /\s/.test(token)) throw new Error(`The HTTP token must be at least ${MIN_TOKEN_LENGTH} characters with no spaces. For example: openssl rand -hex 32`);
  return token;
}

async function readBounded(request: Request, limit: number): Promise<string | null> {
  const declared = Number(request.headers.get('content-length') ?? '0');
  if (declared > limit) return null;
  if (!request.body) return '';
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > limit) { await reader.cancel().catch(() => {}); return null; }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString('utf8');
}

export function createDocsHttpHandler(options: DocsHttpOptions): DocsHttpHandler {
  const expected = digest(checkToken(options.token));
  const hosts = [...options.allowedHosts];
  const maxSessions = options.maxSessions ?? MCP_HTTP_LIMITS.sessions;
  const idleMs = options.idleMs ?? MCP_HTTP_LIMITS.idleMs;
  const maxBodyBytes = options.maxBodyBytes ?? MCP_HTTP_LIMITS.bodyBytes;
  const now = options.now ?? Date.now;
  const sessions = new Map<string, Session>();
  let pending = 0;
  let closed = false;

  const authorized = (request: Request) => {
    // The scheme is case-insensitive (RFC 9110 11.1); some clients send `bearer`.
    const match = /^Bearer +(\S+)$/i.exec(request.headers.get('authorization') ?? '');
    return match?.[1] !== undefined && timingSafeEqual(digest(match[1]), expected);
  };

  const end = async (id: string) => {
    const session = sessions.get(id);
    if (!session) return;
    sessions.delete(id);
    await session.server.close().catch(() => {});
  };

  const sweep = async () => {
    const stale = [...sessions].filter(([, session]) => now() - session.seen > idleMs).map(([id]) => id);
    await Promise.all(stale.map(end));
    return stale.length;
  };

  const evictOldest = async () => {
    let oldest: [string, Session] | undefined;
    for (const entry of sessions) if (!oldest || entry[1].seen < oldest[1].seen) oldest = entry;
    if (oldest) await end(oldest[0]);
  };

  async function open(request: Request, body: unknown): Promise<Response> {
    if (!isInitializeRequest(body)) return failure(400, 'Start a session with an initialize request, or send its Mcp-Session-Id header.');
    if (sessions.size + pending >= maxSessions) await sweep();
    // Clients that never send DELETE (one session per call) would otherwise
    // fill every slot until the idle sweep: close the one unused longest.
    if (sessions.size + pending >= maxSessions) await evictOldest();
    if (sessions.size + pending >= maxSessions) return failure(503, 'Too many sessions are starting at once. Try again shortly.', { 'retry-after': '60' });
    pending += 1;
    const server = options.createServer();
    let registered = false;
    const transport = new WebStandardStreamableHTTPServerTransport({
      sessionIdGenerator: () => randomUUID(),
      onsessioninitialized: (id) => { registered = true; sessions.set(id, { server, transport, seen: now() }); },
      onsessionclosed: (id) => { void end(id); },
      maxRequestBodySize: maxBodyBytes,
    });
    transport.onclose = () => { if (transport.sessionId) sessions.delete(transport.sessionId); };
    try {
      await server.connect(transport);
      const response = await transport.handleRequest(request, { parsedBody: body });
      if (!registered || closed) await server.close().catch(() => {});
      return response;
    } catch (error) {
      if (transport.sessionId) sessions.delete(transport.sessionId);
      await server.close().catch(() => {});
      throw error;
    } finally { pending -= 1; }
  }

  async function handle(request: Request): Promise<Response> {
    if (closed) return failure(503, 'The server is shutting down.');
    if (new URL(request.url).pathname !== MCP_HTTP_PATH) return failure(404, `Not found. The MCP endpoint is ${MCP_HTTP_PATH}.`);
    const host = validateHostHeader(request.headers.get('host'), hosts);
    if (!host.ok) return failure(403, host.message);
    const origin = validateOriginHeader(request.headers.get('origin'), hosts);
    if (!origin.ok) return failure(403, origin.message);
    if (!authorized(request)) return failure(401, 'Missing or wrong bearer token.', { 'www-authenticate': 'Bearer realm="nessa-docs"' });

    let body: unknown;
    if (request.method === 'POST') {
      const text = await readBounded(request, maxBodyBytes);
      if (text === null) return failure(413, `Request bodies are limited to ${maxBodyBytes} bytes.`);
      try { body = JSON.parse(text); } catch { return failure(400, 'The request body is not valid JSON.'); }
    }

    const id = request.headers.get('mcp-session-id');
    if (id === null) {
      if (request.method !== 'POST') return failure(400, 'Send the Mcp-Session-Id header from initialization.');
      return open(request, body);
    }
    const session = sessions.get(id);
    if (!session) return failure(404, 'Session not found. It may have expired; initialize a new one.');
    session.seen = now();
    return session.transport.handleRequest(request, body === undefined ? undefined : { parsedBody: body });
  }

  return {
    handle,
    sweep,
    get sessionCount() { return sessions.size; },
    async close() {
      closed = true;
      await Promise.all([...sessions.keys()].map(end));
    },
  };
}
