/** Distance from head, in either direction, that still counts as live. */
const LIVE_BLOCKS = 1000;

const QUANTITY = /^0x[0-9a-f]{1,16}$/i;
const HASH = /^0x[0-9a-f]{64}$/i;

function isLiveBlock(value: unknown, head: number): boolean {
  if (typeof value !== 'string' || !QUANTITY.test(value)) return false;

  return Math.abs(head - parseInt(value, 16)) <= LIVE_BLOCKS;
}

/**
 * Whether a request can be tried on a public node: the two reads indexers make
 * at the chain head, a block by number and the logs of a block by hash, with
 * well-formed params only. Tags like `latest`, `eth_blockNumber` and log ranges
 * stay on the main node: a node a few blocks behind would answer them with
 * older data instead of failing.
 */
export function isLiveRequest(
  body: Record<string, any>,
  head: number
): boolean {
  const { id, method, params } = body;
  // Other ids (none, null, fractional) get the main node's exact answer
  if (typeof id !== 'string' && !Number.isSafeInteger(id)) return false;
  if (!Array.isArray(params)) return false;

  switch (method) {
    case 'eth_getBlockByNumber':
      return (
        params.length === 2 &&
        typeof params[1] === 'boolean' &&
        isLiveBlock(params[0], head)
      );
    case 'eth_getLogs': {
      const filter = params[0];
      return (
        params.length === 1 &&
        typeof filter === 'object' &&
        filter !== null &&
        Object.keys(filter).length === 1 &&
        typeof filter.blockHash === 'string' &&
        HASH.test(filter.blockHash)
      );
    }
    default:
      return false;
  }
}
