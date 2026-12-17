import http from 'node:http';
import https from 'node:https';
import { NextFunction, Request, Response } from 'express';
import fetch from 'node-fetch';
import { LIGHT_NODE_CLIENTS } from '../constants';
import { lightNodeRequestCount } from '../helpers/metrics';
import { lightNodes } from '../helpers/nodes';

/** Time the light node gets, body included. */
const TIMEOUT = 2e3;
/** A light node that failed to answer is left alone for this long. */
const PAUSE = 10e3;

const QUANTITY = /^0x(0|[1-9a-f][0-9a-f]{0,15})$/;
const HASH = /^0x[0-9a-f]{64}$/i;
const ADDRESS = /^0x[0-9a-f]{40}$/i;
const TAGS = new Set(['latest', 'safe', 'finalized']);

const httpAgent = new http.Agent({ keepAlive: true });
const httpsAgent = new https.Agent({ keepAlive: true });
const pausedUntil = new Map<string, number>();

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

/** Throws on a transport failure, a timeout or anything that is not a JSON answer. */
async function post(url: string, body: unknown) {
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    agent: target => (target.protocol === 'http:' ? httpAgent : httpsAgent),
    // Aborts reading the body too, unlike a timeout on the headers only
    signal: AbortSignal.timeout(TIMEOUT) as any
  });
  const text = await response.text();
  if (!response.ok) throw failure(`status ${response.status}`);

  try {
    return JSON.parse(text);
  } catch {
    throw failure('not JSON');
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
 * request.
 */
export default async function serveLight(
  req: Request,
  res: Response,
  next: NextFunction
) {
  const { network } = (req as any)._node;
  const light = lightNodes[network];
  if (!light || !LIGHT_NODE_CLIENTS.has(req.query.client as string)) {
    return next();
  }

  const { id, method, params } = req.body;
  let outcome = 'main';
  if (isLightRead(req.body)) {
    outcome = 'paused';
    if (Date.now() >= (pausedUntil.get(light) ?? 0)) {
      try {
        // Fixed id and only the JSON-RPC fields, the caller's id is put back
        const json = await post(light, {
          jsonrpc: '2.0',
          id: 1,
          method,
          params: params ?? []
        });
        const hasResult = Object.hasOwn(json ?? {}, 'result');
        if (hasResult && json.error === undefined) {
          lightNodeRequestCount.inc({ network, outcome: 'light' });
          return res.json({ jsonrpc: '2.0', id, result: json.result });
        }
        if (hasResult || !Number.isInteger(json?.error?.code)) {
          throw failure('not an answer');
        }
        // It says what it cannot answer in full
        outcome = 'refused';
      } catch (err: any) {
        const reason = err.code ?? err.type ?? err.name;
        console.log(`[light] ${network} paused: ${JSON.stringify(reason)}`);
        pausedUntil.set(light, Date.now() + PAUSE);
        outcome = 'failed';
      }
    }
  }

  lightNodeRequestCount.inc({ network, outcome });
  next();
}
