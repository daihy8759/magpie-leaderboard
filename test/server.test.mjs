import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createLeaderboardServer } from '../server/index.mjs';
import { SNAPSHOT_SCHEMA } from '../scripts/refresh-data.mjs';

function fakePayload(refreshedAt = '2026-12-06T12:00:00.000Z') {
  return {
    schema: SNAPSHOT_SCHEMA,
    refreshedAt,
    aa: {
      fetchedAt: '2026-12-06',
      total: 1,
      openCount: 1,
      creators: 1,
      models: [
        {
          slug: 'fixture/model',
          name: 'Fixture Model',
          creator: 'Fixture',
          intelligence: 50,
          rank: 1,
          open: true,
          blended: 1,
          priceIn: 1,
          priceOut: 1,
        },
      ],
    },
    harness: {
      sourceUrl: 'https://huggingface.co/spaces/harness-hub/harness-leaderboard',
      fetchedAt: '2026-12-06',
      models: [{ id: 'fixture/model', name: 'Fixture Model' }],
      harnesses: [{ id: 'fixture-agent', name: 'Fixture Agent' }],
      rows: [
        {
          model: 'fixture/model',
          harness: 'fixture-agent',
          overall: 60,
          rate: 70,
        },
      ],
      noise: { rerunFlip: 1, harnessFlip: 2 },
    },
  };
}

test('data service refreshes, caches and serves the latest snapshot', async (t) => {
  const cacheDir = await mkdtemp(join(tmpdir(), 'leaderboard-service-'));
  let refreshCalls = 0;
  const service = await createLeaderboardServer({
    port: 0,
    cacheDir,
    refresh: async () => {
      refreshCalls += 1;
      return fakePayload();
    },
    log: { warn() {} },
  });
  t.after(async () => {
    await service.close();
    await rm(cacheDir, { recursive: true, force: true });
  });

  const base = `http://127.0.0.1:${service.port}`;
  const empty = await fetch(`${base}/api/data`);
  assert.equal(empty.status, 404);

  const refreshed = await fetch(`${base}/api/refresh`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: '{}',
  });
  assert.equal(refreshed.status, 200);
  const payload = await refreshed.json();
  assert.equal(payload.schema, SNAPSHOT_SCHEMA);
  assert.equal(payload.aa.models.length, 1);
  assert.equal(refreshCalls, 1);

  const cached = await fetch(`${base}/api/data`);
  assert.equal(cached.status, 200);
  assert.equal(cached.headers.get('x-leaderboard-cache'), 'hit');
  assert.equal((await cached.json()).harness.rows.length, 1);

  const health = await fetch(`${base}/api/health`);
  assert.deepEqual(await health.json(), {
    ok: true,
    hasData: true,
    schema: SNAPSHOT_SCHEMA,
    refreshedAt: '2026-12-06T12:00:00.000Z',
  });
});

test('data service persists the last good snapshot across restarts', async (t) => {
  const cacheDir = await mkdtemp(join(tmpdir(), 'leaderboard-cache-'));
  const first = await createLeaderboardServer({
    port: 0,
    cacheDir,
    refresh: async () => fakePayload(),
    log: { warn() {} },
  });
  const firstBase = `http://127.0.0.1:${first.port}`;
  assert.equal(
    (await fetch(`${firstBase}/api/refresh`, { method: 'POST', body: '{}' })).status,
    200,
  );
  await first.close();

  const second = await createLeaderboardServer({
    port: 0,
    cacheDir,
    refresh: async () => {
      throw new Error('should not refresh');
    },
    log: { warn() {} },
  });
  t.after(async () => {
    await second.close();
    await rm(cacheDir, { recursive: true, force: true });
  });

  const cached = await fetch(`http://127.0.0.1:${second.port}/api/data`);
  assert.equal(cached.status, 200);
  assert.equal((await cached.json()).refreshedAt, '2026-12-06T12:00:00.000Z');
});

test('data service serves the page beside its API', async (t) => {
  const cacheDir = await mkdtemp(join(tmpdir(), 'leaderboard-page-'));
  const service = await createLeaderboardServer({
    port: 0,
    cacheDir,
    refresh: async () => fakePayload(),
    log: { warn() {} },
  });
  t.after(async () => {
    await service.close();
    await rm(cacheDir, { recursive: true, force: true });
  });

  const base = `http://127.0.0.1:${service.port}`;
  const page = await fetch(`${base}/page/index.html?service=1`);
  assert.equal(page.status, 200);
  const html = await page.text();
  assert.match(html, /data-harness\.js/);
  assert.doesNotMatch(html, /_magpie\/bridge\.js/);

  const script = await fetch(`${base}/page/app.js`);
  assert.equal(script.status, 200);
  assert.match(script.headers.get('content-type'), /javascript/);
});

test('data service refuses non-local origins and keeps data after a failed refresh', async (t) => {
  const cacheDir = await mkdtemp(join(tmpdir(), 'leaderboard-origin-'));
  let fail = false;
  const service = await createLeaderboardServer({
    port: 0,
    cacheDir,
    refresh: async () => {
      if (fail) throw new Error('upstream unavailable');
      return fakePayload();
    },
    log: { warn() {} },
  });
  t.after(async () => {
    await service.close();
    await rm(cacheDir, { recursive: true, force: true });
  });

  const base = `http://127.0.0.1:${service.port}`;
  await fetch(`${base}/api/refresh`, { method: 'POST', body: '{}' });

  const blocked = await fetch(`${base}/api/data`, {
    headers: { origin: 'https://example.com' },
  });
  assert.equal(blocked.status, 403);

  const opaque = await fetch(`${base}/api/data`, { headers: { origin: 'null' } });
  assert.equal(opaque.status, 200);

  fail = true;
  const failed = await fetch(`${base}/api/refresh`, { method: 'POST', body: '{}' });
  assert.equal(failed.status, 502);
  assert.match((await failed.json()).error.message, /upstream unavailable/);

  const stillCached = await fetch(`${base}/api/data`);
  assert.equal(stillCached.status, 200);
  assert.equal((await stillCached.json()).aa.models[0].slug, 'fixture/model');
});

async function holdPort() {
  const holder = createServer((request, response) => response.end());
  await new Promise((resolve, reject) => {
    holder.once('error', reject);
    holder.listen(0, '127.0.0.1', resolve);
  });
  return {
    port: holder.address().port,
    close: () => new Promise((resolve) => holder.close(() => resolve())),
  };
}

test('data service waits for a restarting host to release the port', async (t) => {
  const cacheDir = await mkdtemp(join(tmpdir(), 'leaderboard-bind-'));
  const holder = await holdPort();
  const started = Date.now();
  const release = setTimeout(() => holder.close(), 300);
  t.after(async () => {
    clearTimeout(release);
    await holder.close();
    await rm(cacheDir, { recursive: true, force: true });
  });

  const service = await createLeaderboardServer({
    port: holder.port,
    cacheDir,
    bindTimeoutMs: 5000,
    refresh: async () => fakePayload(),
    log: { warn() {} },
  });
  t.after(async () => service.close());

  assert.equal(service.port, holder.port);
  assert.ok(Date.now() - started >= 250);
  assert.equal((await fetch(`http://127.0.0.1:${service.port}/health`)).status, 200);
});

test('data service names the port when another program keeps it', async (t) => {
  const cacheDir = await mkdtemp(join(tmpdir(), 'leaderboard-busy-'));
  const holder = await holdPort();
  t.after(async () => {
    await holder.close();
    await rm(cacheDir, { recursive: true, force: true });
  });

  await assert.rejects(
    createLeaderboardServer({
      port: holder.port,
      cacheDir,
      bindTimeoutMs: 400,
      log: { warn() {} },
    }),
    (error) => error.code === 'EADDRINUSE' && error.message.includes(String(holder.port)),
  );
});
