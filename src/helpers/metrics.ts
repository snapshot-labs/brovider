import init, { client } from '@snapshot-labs/snapshot-metrics';
import { capture } from '@snapshot-labs/snapshot-sentry';
import { Express, Request } from 'express';

export default function initMetrics(app: Express) {
  init(app, {
    whitelistedPath: [
      /^\/$/,
      /^\/\d+\/?$/,
      /^\/sn\/?$/,
      /^\/sn-sep\/?$/,
      /^\/delegation\/[a-zA-Z0-9]+\/?$/,
      /^\/subgraph\/[a-zA-Z]+\/[^\/]+\/?$/
    ],
    normalizedPath: (req: Request) => {
      const raw = (req.baseUrl || '') + (req.path || '');
      const url = raw.length > 1 && raw.endsWith('/') ? raw.slice(0, -1) : raw;
      const subgraphMatch = url.match(/^\/subgraph\/([a-zA-Z]+)\//);
      if (subgraphMatch) return `/subgraph/${subgraphMatch[1]}`;
      return url;
    },
    errorHandler: capture,
    promBundleOptions: {
      buckets: [0.03, 0.3, 1.5, 3, 5, 7, 10]
    }
  });
}

export const cacheHitCount = new client.Counter({
  name: 'cache_hit_count',
  help: 'Number of cache lookups by outcome (status label)',
  labelNames: ['status']
});

export const requestDeduplicatorSize = new client.Gauge({
  name: 'request_deduplicator_size',
  help: 'Total number of items in the deduplicator queue'
});

export const rpcRequestCount = new client.Counter({
  name: 'rpc_request_count',
  help: 'Number of proxied RPC requests, by the Keycard key they carry (key): none, unverified (before Keycard answered), service (a key of ours, client is its name) or external',
  labelNames: ['network', 'client', 'rpc_method', 'key']
});

export const nodesRefreshCount = new client.Counter({
  name: 'node_refresh_count',
  help: 'Number of node refreshes'
});

export const lightNodeRequestCount = new client.Counter({
  name: 'rpc_light_node_request_count',
  help: 'Head reads of the API indexer by outcome: light (served by the light node), or served by the main node: refused (the light node returned an error), failed (with the reason), paused',
  labelNames: ['network', 'outcome', 'reason']
});
