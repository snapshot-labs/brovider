import http from 'node:http';
import https from 'node:https';
import { NextFunction, Request, Response } from 'express';
import fetch from 'node-fetch';
import { LIGHT_NODE_CLIENTS } from '../constants';
import { lightNodeRequestCount } from '../helpers/metrics';
import { lightNodes } from '../helpers/nodes';

/** Time the light node gets, body included. */
const TIMEOUT = 2e3;
/** A light node that failed to answer is left alone for this long, then checked. */
const PAUSE = 10e3;
/** Largest answer taken from a light node. */
const MAX_SIZE = 32 << 20;

const QUANTITY = /^0x(0|[1-9a-f][0-9a-f]{0,15})$/;
const HASH = /^0x[0-9a-f]{64}$/i;
const ADDRESS = /^0x[0-9a-f]{40}$/i;
const TAGS = new Set(['latest', 'safe', 'finalized']);

const httpAgent = new http.Agent({ keepAlive: true });
const httpsAgent = new https.Agent({ keepAlive: true });
/** Networks whose light node failed, with the time of its next check. Callers do not use it. */
export const pausedUntil = new Map<string, number>();

/**
 * The reads an indexer makes at the chain head, with well-formed params only.
 * Logs need an address: without one the light node would have to prove every block.
 */
export function isLightRead({ id, method, params = [] }: Record<string, any>) {
  if (typeof id !== 'string' && !Number.isSafeInteger(id)) return false;
  if (!Array.isArray(params)) return false;

  const isBlock = (v: unknown) =>
    typeof v === 'string' && (QUANTITY.test(v) || TAGS.has(v));
  const isAddress = (v: unknown) => typeof v === 'string' && ADDRESS.test(v);

  if (method === 'eth_blockNumber') return params.length === 0;
  if (method === 'eth_getBlockByNumber') {
    return params.length === 2 && isBlock(params[0]) && params[1] === false;
  }
  if (method === 'eth_getBlockByHash') {
    return (
      params.length === 2 &&
      typeof params[0] === 'string' &&
      HASH.test(params[0]) &&
      params[1] === false
    );
  }
  if (method === 'eth_getLogs') {
    const filter = params[0];
    if (params.length !== 1 || typeof filter !== 'object' || filter === null) {
      return false;
    }
    const { address } = filter;
    return Array.isArray(address)
      ? address.length > 0 && address.every(isAddress)
      : isAddress(address);
  }
  return false;
}

/** The reason is a fixed word, never the node's own text: its address holds a key. */
function failure(reason: string) {
  return Object.assign(new Error(reason), { code: reason });
}

/**
 * The light node's result, or nothing when it returns an error (it says what it
 * cannot answer in full) or finds the request too large. Throws on a transport
 * failure, a timeout or anything that is not a JSON-RPC answer.
 */
async function ask(url: string, method: string, params: unknown) {
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    // Fixed id and only the JSON-RPC fields
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    agent: target => (target.protocol === 'http:' ? httpAgent : httpsAgent),
    size: MAX_SIZE,
    // The address in the row is the only one that is asked
    redirect: 'error',
    // Aborts reading the body too, unlike a timeout on the headers only
    signal: AbortSignal.timeout(TIMEOUT) as any
  });
  const text = await response.text();
  // Too large for the light node: that is this caller's request, not a failed node
  if (response.status === 413) return;
  if (!response.ok) throw failure(`status ${response.status}`);

  let json: any;
  try {
    json = JSON.parse(text);
  } catch {
    throw failure('not JSON');
  }
  const hasResult = Object.hasOwn(json ?? {}, 'result');
  if (hasResult && json.error === undefined) return { result: json.result };
  if (hasResult || !Number.isInteger(json?.error?.code)) {
    throw failure('not an answer');
  }
}

/**
 * Networks with a light node (a `light` row in `nodes`), for the clients in
 * LIGHT_NODE_CLIENTS. A light node follows the chain head from the peer
 * network, proves what it answers, and returns an error for everything it
 * cannot answer in full.
 *
 * Head reads go to the light node and only a result is used. On any error,
 * timeout or bad answer the main node answers, as it does for every other
 * request. A light node that failed gets no caller until it answers a head
 * read of our own with a result.
 */
export default async function serveLight(
  req: Request,
  res: Response,
  next: NextFunction
) {
  const { network } = (req as any)._node;
  const light = lightNodes[network];
  if (
    !light ||
    req.method !== 'POST' ||
    !LIGHT_NODE_CLIENTS.has(req.query.client as string)
  ) {
    return next();
  }

  const { id, method, params } = req.body;
  let outcome = 'main';
  if (isLightRead(req.body)) {
    const nextCheck = pausedUntil.get(network);
    if (nextCheck === undefined) {
      try {
        const answer = await ask(light, method, params ?? []);
        if (answer) {
          lightNodeRequestCount.inc({ network, outcome: 'light' });
          // The caller's id is put back
          return res.json({ jsonrpc: '2.0', id, result: answer.result });
        }
        outcome = 'refused';
      } catch (err: any) {
        const reason = err.code ?? err.type ?? err.name;
        console.log(`[light] ${network} paused: ${JSON.stringify(reason)}`);
        pausedUntil.set(network, Date.now() + PAUSE);
        outcome = 'failed';
      }
    } else {
      outcome = 'paused';
      if (Date.now() >= nextCheck) {
        // No caller waits for a node that failed: a request of our own tells when it is back
        pausedUntil.set(network, Date.now() + PAUSE);
        ask(light, 'eth_blockNumber', []).then(
          answer => {
            // An error is not enough: it is up but does not follow the chain yet
            if (answer && pausedUntil.delete(network))
              console.log(`[light] ${network} back`);
          },
          () => undefined
        );
      }
    }
  }

  lightNodeRequestCount.inc({ network, outcome });
  next();
}
