import { createServer } from 'node:http';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  isLeaderboardPayload,
  refreshLatest,
  SNAPSHOT_SCHEMA,
} from '../scripts/refresh-data.mjs';

export const DEFAULT_PORT = 3490;
const CACHE_NAME = 'latest.json';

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

export async function createLeaderboardServer({
  port = DEFAULT_PORT,
  cacheDir = join(
    process.env.XDG_CONFIG_HOME || join(homedir(), '.config'),
    'magpie',
    'magpie-leaderboard',
  ),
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

  const server = createServer(async (request, response) => {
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
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => {
      server.off('error', reject);
      resolve();
    });
  });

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
  const instance = await createLeaderboardServer({ port });
  console.log(`Leaderboard data service: http://127.0.0.1:${instance.port}/`);
}
