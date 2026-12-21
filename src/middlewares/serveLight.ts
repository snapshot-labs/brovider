import http from 'node:http';
import https from 'node:https';
import { promisify } from 'node:util';
import { gzip } from 'node:zlib';
import { NextFunction, Request, Response } from 'express';
import fetch from 'node-fetch';
import { lightNodeRequestCount } from '../helpers/metrics';
import { lightNodes } from '../helpers/nodes';

/** Time the light node gets, body included. */
const TIMEOUT = 2e3;
/** A light node that failed to answer is left alone for this long, then checked. */
const PAUSE = 10e3;
/** A light node answer at least this long is sent as gzip to a caller that takes it: the events of one block can be hundreds of KB. */
const MIN_GZIP = 1024;
const compress = promisify(gzip);
/** Our indexers: the callers whose head reads go to the light node. */
const CLIENTS = new Set(['api', 'schnaps-api']);
/** The block reads an indexer makes at the chain head. Its events go there too, only those of one block by hash (`isEvents`). */
const METHODS = new Set([
  'eth_blockNumber',
  'eth_getBlockByNumber',
  'eth_getBlockByHash'
]);

const agents = {
  'http:': new http.Agent({ keepAlive: true }),
  'https:': new https.Agent({ keepAlive: true })
};
/** Networks whose light node failed, with the time of its next check. Callers do not use it. */
export const pausedUntil = new Map<string, number>();
/** One slow answer is not a node that is down: a timeout pauses the light node only when another one came within this long. */
const SLOW_WINDOW = 30e3;
/** Networks whose light node was too slow, with the time of its last timeout. */
export const lastTimeout = new Map<string, number>();

/**
 * The light node's result, or nothing when it returns an error (it says what it
 * cannot answer in full) or finds the request too large. Throws on a failure, a
 * timeout or anything that is not a JSON-RPC answer, never with the node's own
 * text: its address holds a key.
 */
async function ask(url: string, method: string, params: unknown) {
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    // Fixed id and only the JSON-RPC fields
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    agent: target => agents[target.protocol as keyof typeof agents],
    size: 32 << 20,
    // The address in the row is the only one that is asked
    redirect: 'error',
    // Aborts reading the body too, unlike a timeout on the headers only
    signal: AbortSignal.timeout(TIMEOUT) as any
  });
  const text = await response.text();
  // Too large for the light node: that is this caller's request, not a failed node
  if (response.status === 413) return;
  const json = response.ok ? JSON.parse(text) : null;
  const hasResult = Object.hasOwn(json ?? {}, 'result');
  if (hasResult && json.error === undefined) return { result: json.result };
  if (hasResult || !Number.isInteger(json?.error?.code)) {
    throw Object.assign(new Error(), { code: `status ${response.status}` });
  }
}

/**
 * Block reads of our indexers at the chain head go to the light node of the
 * network (a `light` row in `nodes`), which follows the chain head from the
 * peer network and returns an error for everything it cannot answer in full.
 * Their events go there too, only those of one block by its hash (how an
 * indexer reads the block it just got): ranges stay on the main node.
 *
 * Only a result is used. On any error, timeout or bad answer the main node
 * answers, as it does for every other request. A light node that failed gets
 * no caller until it answers a head read of our own with a result. A single
 * timeout is not a failed node: only that request goes to the main node.
 */
export default async function serveLight(
  req: Request,
  res: Response,
  next: NextFunction
) {
  const { network } = (req as any)._node;
  const light = lightNodes[network];
  const isIndexer = CLIENTS.has(req.query.client as string);
  if (!light || req.method !== 'POST' || !isIndexer) return next();

  const { id, method, params } = req.body;
  const isEvents =
    method === 'eth_getLogs' && typeof params?.[0]?.blockHash === 'string';
  if (!METHODS.has(method) && !isEvents) return next();

  let outcome = 'paused';
  let reason: string | undefined;
  const nextCheck = pausedUntil.get(network);
  if (nextCheck === undefined) {
    try {
      const answer = await ask(light, method, params ?? []);
      // Events are a list: anything else is a bad answer
      if (isEvents && answer && !Array.isArray(answer.result))
        throw Object.assign(new Error(), { code: 'events not a list' });
      if (answer) {
        lightNodeRequestCount.inc({ network, outcome: 'light' });
        // The caller's id is put back
        const body = { jsonrpc: '2.0', id, result: answer.result };
        res.vary('Accept-Encoding');
        if (!req.acceptsEncodings('gzip')) return res.json(body);
        const text = JSON.stringify(body);
        // The fastest level: JSON of hex strings gets about 8 times smaller
        const zipped =
          text.length >= MIN_GZIP &&
          (await compress(text, { level: 1 }).catch(() => undefined));
        res.type('json');
        if (!zipped) return res.send(text);
        return res.set('Content-Encoding', 'gzip').send(zipped);
      }
      outcome = 'refused';
    } catch (err: any) {
      reason = String(err.code ?? err.type ?? err.name);
      const now = Date.now();
      const isSlow = reason === 'aborted';
      const isAlone =
        isSlow && now - (lastTimeout.get(network) ?? 0) >= SLOW_WINDOW;
      if (isSlow) lastTimeout.set(network, now);
      if (!isAlone) pausedUntil.set(network, now + PAUSE);
      console.log(
        `[light] ${network} ${isAlone ? 'slow' : 'paused'}: ${reason}`
      );
      outcome = 'failed';
    }
  } else if (Date.now() >= nextCheck) {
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

  lightNodeRequestCount.inc({ network, outcome, ...(reason && { reason }) });
  next();
}
