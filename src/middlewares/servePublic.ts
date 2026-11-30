import http from 'node:http';
import https from 'node:https';
import { NextFunction, Request, Response } from 'express';
import fetch from 'node-fetch';
import { publicNodeRequestCount } from '../helpers/metrics';
import { publicNodes } from '../helpers/nodes';

/** Time each free node gets, body included. */
const ATTEMPT_TIMEOUT = 2.5e3;
/** Total time one request may spend on free nodes before the main node answers. */
const BUDGET = 5e3;
/** A node that failed is left alone for this long. */
const PAUSE = 30e3;
/** JSON-RPC "limit exceeded", returned by rate-limited nodes with HTTP 200. */
const LIMIT_EXCEEDED = -32005;

const QUANTITY = /^0x[0-9a-f]{1,16}$/i;
const HASH = /^0x[0-9a-f]{64}$/i;

const httpAgent = new http.Agent({ keepAlive: true });
const httpsAgent = new https.Agent({ keepAlive: true });

type State = {
  tokens: number;
  refilledAt: number;
  pausedUntil: number;
  isRightChain: boolean;
};
const states = new Map<string, State>();

/**
 * The two reads indexers make at the chain head, with well-formed params only:
 * a block by hex number and the logs of a block by hash. Everything else, and
 * ids other than a string or an integer, stays on the main node.
 */
export function isHeadRead({ id, method, params }: Record<string, any>) {
  if (typeof id !== 'string' && !Number.isSafeInteger(id)) return false;
  if (!Array.isArray(params)) return false;

  if (method === 'eth_getBlockByNumber') {
    return (
      params.length === 2 &&
      typeof params[0] === 'string' &&
      QUANTITY.test(params[0]) &&
      typeof params[1] === 'boolean'
    );
  }
  if (method === 'eth_getLogs') {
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
  return false;
}

/** Takes one request from the node's per-second budget. */
function take(state: State, rps: number): boolean {
  const now = Date.now();
  const elapsed = Math.max(0, now - state.refilledAt) / 1000;
  state.tokens = Math.min(rps, state.tokens + elapsed * rps);
  state.refilledAt = now;
  if (state.tokens < 1) return false;

  state.tokens -= 1;
  return true;
}

/** Throws on any transport, HTTP or rate-limit failure. */
async function post(url: string, method: string, params: unknown[]) {
  // Fixed id: some nodes rewrite or choke on unusual ids
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    agent: target => (target.protocol === 'http:' ? httpAgent : httpsAgent),
    // Aborts reading the body too, unlike a timeout on the headers only
    signal: AbortSignal.timeout(ATTEMPT_TIMEOUT) as any
  });
  const text = await response.text();
  if (!response.ok) throw new Error(`status ${response.status}`);

  const json = JSON.parse(text);
  if (json?.error?.code === LIMIT_EXCEEDED) throw new Error(json.error.message);
  return json;
}

/**
 * An answer is only used when it holds data. An error, a null block or empty
 * logs can mean the node has not seen the block yet: the main node answers.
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
  const nodes = publicNodes[network];
  if (!nodes || !isHeadRead(req.body)) return next();

  const { id, method, params } = req.body;
  const deadline = Date.now() + BUDGET;
  // busy: every node is paused or used its budget, failed: every attempt failed
  let outcome = 'busy';

  for (const { url, rps } of nodes) {
    if (deadline - Date.now() < ATTEMPT_TIMEOUT) break;

    let state = states.get(url);
    if (!state) {
      state = {
        tokens: rps,
        refilledAt: Date.now(),
        pausedUntil: 0,
        isRightChain: false
      };
      states.set(url, state);
    }
    if (Date.now() < state.pausedUntil || !take(state, rps)) continue;
    outcome = 'failed';

    let json: any;
    try {
      if (!state.isRightChain) {
        const { result } = await post(url, 'eth_chainId', []);
        if (parseInt(result, 16) !== Number(network)) {
          throw new Error(`wrong chain id ${result}`);
        }
        state.isRightChain = true;
      }
      json = await post(url, method, params);
    } catch (err) {
      // Quoted: the message can hold text from the node
      console.log(
        `[public] ${network} ${url} paused: ${JSON.stringify((err as Error).message)}`
      );
      state.pausedUntil = Date.now() + PAUSE;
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
