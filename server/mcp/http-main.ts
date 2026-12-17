import { readFile } from 'node:fs/promises';
import { DocumentBundle } from './bundle.js';
import { createDocsHttpHandler, MCP_HTTP_PATH } from './http.js';
import { listenDocsHttp, readHttpConfig } from './http-node.js';
import { createDocsMcpServer } from './server.js';

// Remote MCP entry point: Streamable HTTP at /mcp, one memory bundle per session.
async function run() {
  const config = readHttpConfig(process.env);
  const html = await readFile(new URL('../../../mcp/mcp.html', import.meta.url), 'utf8');
  const handler = createDocsHttpHandler({
    token: config.token,
    allowedHosts: config.allowedHosts,
    createServer: () => createDocsMcpServer(html, new DocumentBundle(), undefined, undefined, { checkModel: config.checkModel }),
  });
  const server = await listenDocsHttp(handler, config);
  const sweeper = setInterval(() => { void handler.sweep(); }, 60_000);
  sweeper.unref();
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : config.port;
  console.error(`Nessa Docs MCP over HTTP: http://${config.host.includes(':') ? `[${config.host}]` : config.host}:${port}${MCP_HTTP_PATH} (hosts: ${config.allowedHosts.join(', ')})`);
  const stop = () => {
    clearInterval(sweeper);
    server.closeAllConnections();
    server.close();
    void handler.close();
  };
  process.once('SIGTERM', stop);
  process.once('SIGINT', stop);
}

await run();
