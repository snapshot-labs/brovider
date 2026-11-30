/** Distance from head, in either direction, that still counts as live. */
const LIVE_BLOCKS = 1000;

function isLiveBlock(value: unknown, head: number): boolean {
  if (typeof value !== 'string' || !value.startsWith('0x')) return false;

  const blockNumber = parseInt(value, 16);
  return (
    Number.isFinite(blockNumber) && Math.abs(head - blockNumber) <= LIVE_BLOCKS
  );
}

/**
 * Whether a request can be tried on a public node: the two reads indexers make
 * at the chain head, a block by number and the logs of a block by hash.
 * Tags like `latest`, `eth_blockNumber` and log ranges stay on the main node:
 * a node a few blocks behind would answer them with older data instead of failing.
 */
export function isLiveRequest(
  body: Record<string, any>,
  head: number
): boolean {
  const { id, method, params } = body;
  if (id === undefined || id === null || !Array.isArray(params)) return false;

  switch (method) {
    case 'eth_getBlockByNumber':
      return isLiveBlock(params[0], head);
    case 'eth_getLogs':
      return typeof params[0]?.blockHash === 'string';
    default:
      return false;
  }
}
