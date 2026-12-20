import { capture } from '@snapshot-labs/snapshot-sentry';
import db from './db';
import { nodesRefreshCount } from './metrics';
import { sleep } from './utils';

/** A light node, and whether it serves events too (`light = 2`). */
type LightNode = { url: string; hasEvents: boolean };

export let nodes: Record<string, string> = {};
/** The light node of a network, when it has one. */
export let lightNodes: Record<string, LightNode> = {};

const REFRESH_INTERVAL = 10e3; // 10 seconds
let shouldStop = false;

export async function getNodes() {
  const providers = await db.query('SELECT * FROM providers');
  // SELECT *: works before and after the `light` column exists
  const rows = await db.query(
    'SELECT * FROM nodes ORDER BY network, main DESC'
  );

  // Without a prototype: a network can have any name, also one every object has
  const nodes: Record<string, string> = Object.create(null);
  const lightNodes: Record<string, LightNode> = Object.create(null);
  for (const row of rows) {
    const url = providers.reduce(
      (url, key) => url.replace(`\${${key.name.toUpperCase()}}`, key.api_key),
      row.url
    );
    // A light node is never the main node of its network
    if (row.light > 0)
      lightNodes[row.network] ??= { url, hasEvents: row.light > 1 };
    else nodes[row.network] ??= url;
  }

  return { nodes, lightNodes };
}

export async function run() {
  console.log('[nodes] Starting nodes refresh');
  while (!shouldStop) {
    try {
      nodesRefreshCount.inc();
      ({ nodes, lightNodes } = await getNodes());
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
