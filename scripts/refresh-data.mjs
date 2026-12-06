import { pullAa } from './sync-aa.mjs';
import { pullHarness } from './sync-harness.mjs';

export const SNAPSHOT_SCHEMA = 'magpie-leaderboard/v1';

export function isLeaderboardPayload(payload) {
  return Boolean(
    payload &&
      payload.schema === SNAPSHOT_SCHEMA &&
      payload.aa &&
      Array.isArray(payload.aa.models) &&
      payload.aa.models.length > 0 &&
      payload.harness &&
      Array.isArray(payload.harness.models) &&
      payload.harness.models.length > 0 &&
      Array.isArray(payload.harness.harnesses) &&
      payload.harness.harnesses.length > 0 &&
      Array.isArray(payload.harness.rows) &&
      payload.harness.rows.length > 0,
  );
}

export async function refreshLatest({ fetcher } = {}) {
  const [aa, harness] = await Promise.all([
    pullAa({ fetcher }),
    pullHarness({ fetcher }),
  ]);
  return {
    schema: SNAPSHOT_SCHEMA,
    refreshedAt: new Date().toISOString(),
    aa,
    harness,
  };
}
