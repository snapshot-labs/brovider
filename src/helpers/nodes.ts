import { capture } from '@snapshot-labs/snapshot-sentry';
import db from './db';
import { nodesRefreshCount } from './metrics';
import { sleep } from './utils';

export let nodes: Record<string, string> = {};
/** Free nodes per network, biggest req/s budget first. */
export let publicNodes: Record<string, { url: string; rps: number }[]> = {};

const REFRESH_INTERVAL = 10e3; // 10 seconds
let shouldStop = false;

export async function getNodes() {
  const providers = await db.query('SELECT * FROM providers');
  // SELECT *: works before and after the `public` column exists
  const rows = await db.query(
    'SELECT * FROM nodes ORDER BY network, main DESC'
  );

  const nodes: Record<string, string> = {};
  const publicNodes: Record<string, { url: string; rps: number }[]> = {};
  for (const row of rows) {
    const url = providers.reduce(
      (url, key) => url.replace(`\${${key.name.toUpperCase()}}`, key.api_key),
      row.url
    );
    // `public` is the req/s a free node may get, 0 or missing for regular nodes
    if (row.public > 0) {
      (publicNodes[row.network] ??= []).push({ url, rps: row.public });
    } else {
      nodes[row.network] ??= url;
    }
  }
  for (const list of Object.values(publicNodes)) {
    list.sort((a, b) => b.rps - a.rps);
  }

  return { nodes, publicNodes };
}

export async function run() {
  console.log('[nodes] Starting nodes refresh');
  while (!shouldStop) {
    try {
      nodesRefreshCount.inc();
      ({ nodes, publicNodes } = await getNodes());
    } catch (err) {
      console.error('[nodes] Error refreshing nodes:', err);
      capture(err);
    }
    await sleep(REFRESH_INTERVAL);
  }
}

export function stop() {
  console.log('[nodes] Stopping nodes refresh');
  shouldStop = true;
}
