import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { Readable } from 'node:stream';
import { checkToken, type DocsHttpHandler } from './http.js';

// Node adapter for the remote MCP handler. The operator chooses the token,
// bind address and public hostnames at startup; tools never choose paths.
// Project, durable and live-reader modes stay local to the stdio entry point.

export interface HttpConfig { token: string; host: string; port: number; allowedHosts: string[]; checkModel: boolean }

const LOCAL_HOSTS = ['localhost', '127.0.0.1', '[::1]'];

export function readHttpConfig(env: NodeJS.ProcessEnv): HttpConfig {
  for (const name of ['NESSA_DOCS_MCP_PROJECT', 'NESSA_DOCS_STORE', 'NESSA_DOCS_LIVE_TOKEN'] as const) {
    if (env[name] !== undefined) throw new Error(`${name} is for the local stdio server only. The HTTP server keeps each session's documents in memory; unset ${name}.`);
  }
  const token = env.NESSA_DOCS_MCP_HTTP_TOKEN;
  if (!token) throw new Error('Set NESSA_DOCS_MCP_HTTP_TOKEN to a secret of at least 32 characters, for example: openssl rand -hex 32');
  const port = Number(env.NESSA_DOCS_MCP_HTTP_PORT ?? '4312');
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('NESSA_DOCS_MCP_HTTP_PORT must be a port number.');
  const extra = (env.NESSA_DOCS_MCP_HTTP_ALLOWED_HOSTS ?? '').split(',').map((item) => item.trim().toLowerCase()).filter(Boolean);
  for (const item of extra) if (!/^[a-z0-9.-]+$|^\[[0-9a-f:]+\]$/.test(item)) throw new Error(`Allowed host "${item}" should be a hostname without scheme or port, like docs.example.com.`);
  return {
    token: checkToken(token),
    host: env.NESSA_DOCS_MCP_HTTP_BIND ?? '127.0.0.1',
    port,
    allowedHosts: [...new Set([...LOCAL_HOSTS, ...extra])],
    checkModel: env.NESSA_DOCS_MCP_HTTP_CHECKS === '1',
  };
}

function toRequest(req: IncomingMessage, signal: AbortSignal): Request {
  const headers = new Headers();
  for (let index = 0; index + 1 < req.rawHeaders.length; index += 2) headers.append(req.rawHeaders[index]!, req.rawHeaders[index + 1]!);
  const method = req.method ?? 'GET';
  const hasBody = method !== 'GET' && method !== 'HEAD';
  return new Request(new URL(req.url ?? '/', 'http://nessa-docs.invalid'), {
    method, headers, signal,
    ...(hasBody ? { body: Readable.toWeb(req) as ReadableStream<Uint8Array>, duplex: 'half' } : {}),
  } as RequestInit);
}

async function send(response: Response, res: ServerResponse) {
  const headers: Record<string, string> = {};
  response.headers.forEach((value, key) => { headers[key] = value; });
  res.writeHead(response.status, headers);
  if (!response.body) { res.end(); return; }
  const reader = response.body.getReader();
  res.on('close', () => { void reader.cancel().catch(() => {}); });
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      res.write(value);
    }
  } catch { /* client went away */ }
  res.end();
}

export function listenDocsHttp(handler: DocsHttpHandler, config: Pick<HttpConfig, 'host' | 'port'>) {
  const server = createServer((req, res) => {
    const abort = new AbortController();
    res.on('close', () => abort.abort());
    handler.handle(toRequest(req, abort.signal))
      .then((response) => send(response, res))
      .catch((error: unknown) => {
        console.error('nessa-docs http:', error instanceof Error ? error.message : error);
        if (!res.headersSent) res.writeHead(500, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ jsonrpc: '2.0', error: { code: -32603, message: 'Internal error.' }, id: null }));
      });
  });
  server.requestTimeout = 0; // SSE streams stay open; idle sessions are swept instead.
  return new Promise<typeof server>((resolve, reject) => {
    server.once('error', reject);
    server.listen(config.port, config.host, () => { server.off('error', reject); resolve(server); });
  });
}
