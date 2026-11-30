import { NextFunction, Request, Response } from 'express';
import { isLiveRequest } from '../helpers/classify';
import { publicNodeRequestCount } from '../helpers/metrics';
import { getHead, markFailed, selectNodes, take } from '../helpers/publicNodes';
import { fetchWithKeepAlive } from '../helpers/utils';

/** Total time one request may spend on public nodes before falling back to main. */
const PUBLIC_BUDGET = 5e3;
/** Time each node gets. A node is only tried with its full time, so it is never dropped for a cut-short attempt. */
const ATTEMPT_TIMEOUT = 2.5e3;

/** JSON-RPC "limit exceeded", returned by rate-limited nodes with HTTP 200. */
const LIMIT_EXCEEDED = -32005;

/**
 * A public node's answer is only used when it holds data. An error, a null
 * block or empty logs can mean the node has not seen the block yet, so the
 * main node answers those.
 */
function hasData(json: any): boolean {
  const result = json?.result;
  return (
    json?.error === undefined &&
    result !== null &&
    result !== undefined &&
    !(Array.isArray(result) && result.length === 0)
  );
}

export default async function servePublic(
  req: Request,
  res: Response,
  next: NextFunction
) {
  const { network } = (req as any)._node;
  const { id, method, params } = req.body;

  const head = getHead(network);
  if (head === null || !isLiveRequest(req.body, head)) return next();

  const deadline = Date.now() + PUBLIC_BUDGET;
  // busy: every node used its per-second budget, failed: every attempt failed
  let outcome = 'busy';

  for (const url of selectNodes(network)) {
    if (deadline - Date.now() < ATTEMPT_TIMEOUT) break;
    if (!take(network, url)) continue;
    outcome = 'failed';

    let json: any;
    try {
      // The caller's id stays here: some nodes rewrite or choke on unusual ids
      const response = await fetchWithKeepAlive(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        timeout: ATTEMPT_TIMEOUT,
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params })
      });
      if (!response.ok) throw new Error(`status ${response.status}`);

      json = JSON.parse(response.text);
      if (json?.error?.code === LIMIT_EXCEEDED)
        throw new Error(json.error.message);
    } catch (err) {
      // Quoted: the message can hold text from the node
      console.log(
        `[public] ${network} ${url} failed: ${JSON.stringify((err as Error).message)}`
      );
      markFailed(network, url);
      continue;
    }

    if (!hasData(json)) {
      outcome = 'no_data';
      break;
    }

    publicNodeRequestCount.inc({ network, outcome: 'public_node' });
    return res.json({ ...json, id });
  }

  publicNodeRequestCount.inc({ network, outcome });
  next();
}
