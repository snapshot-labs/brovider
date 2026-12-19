import fetch from 'node-fetch';
import { sleep } from './utils';

const KEYCARD_URL = process.env.KEYCARD_URL || 'https://keycard.snapshot.org';
const INTERVAL = 30e3;
const TIMEOUT = 10e3;

type ApiKey = {
  name: string;
  /** Owned by a Keycard admin: the key of one of our services */
  admin: boolean;
};

/** Active Keycard keys, `null` until Keycard answered once: keys are then not checked. */
export let apiKeys: Map<string, ApiKey> | null = null;
/** Requests of each key since the last report to Keycard. */
export const counts = new Map<string, number>();

async function call(method: string, params: object = {}) {
  const res = await fetch(KEYCARD_URL, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      secret: process.env.KEYCARD_SECRET || ''
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method,
      params: { app: 'brovider', ...params }
    }),
    // Aborts reading the body too, unlike a timeout on the headers only
    signal: AbortSignal.timeout(TIMEOUT) as any
  });
  const json: any = await res.json().catch(() => null);
  if (!res.ok || !json?.result) {
    throw new Error(
      `${method} status ${res.status} ${json?.error?.data ?? ''}`
    );
  }
  return json.result;
}

/** Reads the active keys. On a failure the last list read stays. */
export async function refresh() {
  const list = (await call('get_keys')).brovider?.key_counts;
  if (!list || typeof list !== 'object') throw new Error('get_keys no keys');
  apiKeys = new Map(
    Object.entries(list).map(([key, value]: [string, any]) => [
      key,
      { name: String(value?.name), admin: value?.admin === true }
    ])
  );
}

/** Sends the requests of each key, once: a failed report is not sent again. */
export async function report() {
  if (!counts.size) return;
  const batch = Object.fromEntries(counts);
  counts.clear();
  await call('log_reqs', { counts: batch });
}

export async function run() {
  if (!process.env.KEYCARD_SECRET) {
    return console.log('[keycard] No KEYCARD_SECRET, API keys are not checked');
  }
  for (;;) {
    // Logged only: a Keycard outage must never stop the RPC
    await refresh().catch(err => console.log('[keycard]', err.message));
    await report().catch(err => console.log('[keycard]', err.message));
    await sleep(INTERVAL);
  }
}
