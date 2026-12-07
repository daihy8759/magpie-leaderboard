import { createServer } from 'node:http';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, extname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  isLeaderboardPayload,
  refreshLatest,
  SNAPSHOT_SCHEMA,
} from '../scripts/refresh-data.mjs';

export const DEFAULT_PORT = 3490;
// The previous host can keep the port for most of its own 20s load window
// when another plugin in it is stuck, so the wait stays just under that.
export const BIND_TIMEOUT_MS = 18_000;
const BIND_MAX_DELAY_MS = 1500;
const CACHE_NAME = 'latest.json';
const PAGE_DIR = resolve(fileURLToPath(new URL('../page/', import.meta.url)));
const MIME_TYPES = {
  '.css': 'text/css; charset=utf-8',
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
};

function isLocalHost(host) {
  const name = String(host || '')
    .toLowerCase()
    .replace(/:\d+$/, '')
    .replace(/^\[|\]$/g, '');
  return name === '127.0.0.1' || name === 'localhost' || name === '::1';
}

function isAllowedOrigin(origin) {
  if (!origin || origin === 'null') return true;
  try {
    const url = new URL(origin);
    if (url.protocol === 'wails:' || url.protocol === 'tauri:') return true;
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return false;
    const host = url.hostname.toLowerCase();
    return (
      host === 'localhost' ||
      host === '127.0.0.1' ||
      host === '::1' ||
      host.endsWith('.localhost')
    );
  } catch {
    return false;
  }
}

function corsHeaders(origin) {
  const headers = {
    vary: 'Origin',
    'access-control-allow-methods': 'GET, POST, OPTIONS',
    'access-control-allow-headers': 'accept, content-type',
  };
  if (origin) headers['access-control-allow-origin'] = origin;
  return headers;
}

function sendJson(response, status, body, headers = {}, extra = {}) {
  const data = JSON.stringify(body);
  response.writeHead(status, {
    ...headers,
    ...extra,
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(data),
  });
  response.end(data);
}

function sleep(milliseconds) {
  return new Promise((resolve) => {
    setTimeout(resolve, milliseconds);
  });
}

// Magpie restarts its plugin host often, and the previous host can still hold
// the port for a moment while it shuts down. Waiting out EADDRINUSE keeps the
// plugin loaded instead of leaving the page without a data service.
export async function listenWithRetry(
  create,
  port,
  { timeoutMs = BIND_TIMEOUT_MS, log = console } = {},
) {
  const deadline = Date.now() + Math.max(0, timeoutMs);
  let delay = 200;
  let nextLog = 0;
  for (;;) {
    const server = create();
    try {
      await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(port, '127.0.0.1', () => {
          server.off('error', reject);
          resolve();
        });
      });
      return server;
    } catch (error) {
      try {
        server.close?.();
      } catch {
        // The failed server never listened, so there is nothing to release.
      }
      if (error?.code !== 'EADDRINUSE') throw error;
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        const message = `端口 ${port} 被其他程序占用，请关闭占用它的程序或在插件设置里换一个端口`;
        throw Object.assign(new Error(message, { cause: error }), {
          code: 'EADDRINUSE',
        });
      }
      const wait = Math.min(delay, remaining);
      if (Date.now() >= nextLog) {
        nextLog = Date.now() + 4000;
        log?.warn?.(`[leaderboard] 端口 ${port} 尚未释放，等待上一个宿主退出`);
      }
      await sleep(wait);
      delay = Math.min(delay * 2, BIND_MAX_DELAY_MS);
    }
  }
}

async function sendPage(pathname, response, headers) {
  let relative;
  try {
    relative = decodeURIComponent(pathname.slice('/page/'.length)) || 'index.html';
  } catch {
    sendJson(response, 400, { error: { message: 'Bad path' } }, headers);
    return;
  }
  const file = resolve(PAGE_DIR, relative);
  if (file !== PAGE_DIR && !file.startsWith(PAGE_DIR + sep)) {
    sendJson(response, 404, { error: { message: 'Not found' } }, headers);
    return;
  }
  try {
    let body = await readFile(file);
    if (file.endsWith('.html')) {
      body = Buffer.from(
        body.toString('utf8').replace('<script src="_magpie/bridge.js"></script>', ''),
        'utf8',
      );
    }
    response.writeHead(200, {
      ...headers,
      'content-type': MIME_TYPES[extname(file).toLowerCase()] || 'application/octet-stream',
      'cache-control': 'no-cache',
      'content-length': body.length,
      'x-content-type-options': 'nosniff',
    });
    response.end(body);
  } catch {
    sendJson(response, 404, { error: { message: 'Not found' } }, headers);
  }
}

export async function createLeaderboardServer({
  port = DEFAULT_PORT,
  cacheDir = join(
    process.env.XDG_CONFIG_HOME || join(homedir(), '.config'),
    'magpie',
    'magpie-leaderboard',
  ),
  bindTimeoutMs = BIND_TIMEOUT_MS,
  refresh = refreshLatest,
  log = console,
} = {}) {
  const cacheFile = join(cacheDir, CACHE_NAME);
  let cached = null;
  let refreshing = null;

  async function loadCache() {
    if (cached) return cached;
    try {
      const payload = JSON.parse(await readFile(cacheFile, 'utf8'));
      if (isLeaderboardPayload(payload)) cached = payload;
    } catch {
      // No usable cache yet.
    }
    return cached;
  }

  async function saveCache(payload) {
    await mkdir(dirname(cacheFile), { recursive: true });
    const temporary = `${cacheFile}.${process.pid}.tmp`;
    await writeFile(temporary, JSON.stringify(payload), 'utf8');
    await rename(temporary, cacheFile);
  }

  async function handle(request, response) {
    const origin = request.headers.origin || '';
    const headers = corsHeaders(origin);

    if (!isLocalHost(request.headers.host)) {
      sendJson(response, 403, { error: { message: 'Forbidden host' } }, headers);
      return;
    }
    if (origin && !isAllowedOrigin(origin)) {
      sendJson(response, 403, { error: { message: 'Forbidden origin' } }, headers);
      return;
    }
    if (request.method === 'OPTIONS') {
      response.writeHead(204, headers);
      response.end();
      return;
    }

    const url = new URL(request.url || '/', 'http://127.0.0.1');
    const pathname = url.pathname.replace(/\/+$/, '') || '/';

    try {
      if (pathname === '/' && request.method === 'GET') {
        response.writeHead(302, { ...headers, location: 'page/index.html?service=1' });
        response.end();
        return;
      }

      if (pathname.startsWith('/page/') && request.method === 'GET') {
        await sendPage(pathname, response, headers);
        return;
      }

      if (pathname === '/health' || pathname === '/api/health') {
        const payload = await loadCache();
        sendJson(
          response,
          200,
          {
            ok: true,
            hasData: Boolean(payload),
            schema: SNAPSHOT_SCHEMA,
            ...(payload ? { refreshedAt: payload.refreshedAt } : {}),
          },
          headers,
        );
        return;
      }

      if (pathname === '/api/data' && request.method === 'GET') {
        const payload = await loadCache();
        if (!payload) {
          sendJson(
            response,
            404,
            { error: { message: '尚未刷新，点击刷新获取最新数据' } },
            headers,
          );
          return;
        }
        sendJson(response, 200, payload, headers, { 'x-leaderboard-cache': 'hit' });
        return;
      }

      if (pathname === '/api/refresh' && request.method === 'POST') {
        request.resume();
        if (!refreshing) {
          refreshing = (async () => {
            const payload = await refresh();
            if (!isLeaderboardPayload(payload)) {
              throw new Error('上游返回的数据结构不完整');
            }
            await saveCache(payload);
            cached = payload;
            return payload;
          })().finally(() => {
            refreshing = null;
          });
        }
        const payload = await refreshing;
        sendJson(response, 200, payload, headers, { 'x-leaderboard-cache': 'refresh' });
        return;
      }

      sendJson(response, 404, { error: { message: 'Not found' } }, headers);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      log?.warn?.(`[leaderboard] ${message}`);
      sendJson(
        response,
        502,
        { error: { message: `刷新失败：${message}` } },
        headers,
      );
    }
  }

  const server = await listenWithRetry(() => createServer(handle), port, {
    timeoutMs: bindTimeoutMs,
    log,
  });
  server.on('error', (error) => log?.warn?.(`[leaderboard] ${error.message}`));

  await loadCache();
  const address = server.address();
  return {
    port: typeof address === 'object' && address ? address.port : port,
    cacheFile,
    async close() {
      await new Promise((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      });
    },
  };
}

let active = null;

export default {
  id: 'magpie-leaderboard',
  async server(input = {}, options = {}) {
    if (active) {
      await active;
      return {};
    }
    const configured = Number(options?.port ?? DEFAULT_PORT);
    const port =
      Number.isInteger(configured) && configured > 0 && configured < 65536
        ? configured
        : DEFAULT_PORT;
    const configDir =
      input.directory ||
      join(process.env.XDG_CONFIG_HOME || join(homedir(), '.config'), 'magpie');
    active = createLeaderboardServer({
      port,
      cacheDir: join(configDir, 'magpie-leaderboard'),
    });
    try {
      const instance = await active;
      console.log(`[leaderboard] ready on 127.0.0.1:${instance.port}`);
    } catch (error) {
      active = null;
      throw error;
    }
    return {};
  },
};

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const port = Number(process.env.PORT || DEFAULT_PORT);
  // A human waits for this one, so it gives up sooner than the plugin does.
  const instance = await createLeaderboardServer({ port, bindTimeoutMs: 5000 });
  console.log(`Leaderboard data service: http://127.0.0.1:${instance.port}/`);
}
