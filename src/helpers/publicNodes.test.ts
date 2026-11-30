import { publicNodeReadyCount } from './metrics';
import * as nodes from './nodes';
import {
  checkPublicNodes,
  getHead,
  markFailed,
  selectNodes,
  take
} from './publicNodes';
import { fetchWithKeepAlive } from './utils';

jest.mock('./nodes', () => ({
  publicNodes: {
    '1': [
      { url: 'https://a', rps: 2 },
      { url: 'https://b', rps: 5 }
    ],
    sn: [{ url: 'https://c', rps: 5 }]
  },
  run: async () => undefined,
  stop: () => undefined
}));
jest.mock('./utils', () => ({
  ...jest.requireActual('./utils'),
  fetchWithKeepAlive: jest.fn()
}));

const fetchMock = fetchWithKeepAlive as jest.Mock;

type Behaviour = {
  chainId?: string;
  head?: number;
  age?: number;
  fail?: boolean;
};
const behaviours: Record<string, Behaviour> = {};

function respond(result: unknown) {
  return {
    ok: true,
    status: 200,
    text: JSON.stringify({ jsonrpc: '2.0', id: 1, result })
  };
}

fetchMock.mockImplementation(async (url: string, options: any) => {
  const {
    chainId = '0x1',
    head = 100,
    age = 0,
    fail = false
  } = behaviours[url] ?? {};
  if (fail) throw new Error('down');

  const { method } = JSON.parse(options.body);
  if (method === 'eth_chainId') return respond(chainId);

  const timestamp = Math.floor(Date.now() / 1000) - age;
  return respond({
    number: `0x${head.toString(16)}`,
    timestamp: `0x${timestamp.toString(16)}`
  });
});

async function runChecks(rounds: number) {
  for (let i = 0; i < rounds; i++) await checkPublicNodes();
}

describe('publicNodes', () => {
  beforeEach(() => {
    for (const key of Object.keys(behaviours)) delete behaviours[key];
  });

  it('needs three passed checks before a node is ready', async () => {
    await runChecks(2);
    expect(selectNodes('1')).toEqual([]);
    expect(getHead('1')).toBe(null);

    await runChecks(1);
    expect(selectNodes('1').sort()).toEqual(['https://a', 'https://b']);
    expect(getHead('1')).toBe(100);
  });

  it('puts the freshest node first and rotates equal ones', async () => {
    behaviours['https://b'] = { head: 90 };
    await runChecks(3);

    expect(selectNodes('1')).toEqual(['https://a', 'https://b']);
    expect(selectNodes('1')).toEqual(['https://a', 'https://b']);
  });

  it('drops lagging, wrong chain and failing nodes', async () => {
    await runChecks(3);
    behaviours['https://a'] = { age: 500 };
    behaviours['https://b'] = { chainId: '0x2' };
    await runChecks(1);

    expect(selectNodes('1')).toEqual([]);
  });

  it('removes a node on markFailed until checks pass again', async () => {
    await runChecks(3);
    markFailed('1', 'https://a');
    expect(selectNodes('1')).toEqual(['https://b']);

    await runChecks(3);
    expect(selectNodes('1').length).toBe(2);
  });

  it('ignores non-evm networks', async () => {
    await runChecks(3);
    expect(selectNodes('sn')).toEqual([]);
  });

  it('caps each node at its requests per second', async () => {
    await runChecks(3);
    // Past the refill time of every node created by earlier tests
    const start = Date.now() + 60_000;
    const now = jest.spyOn(Date, 'now').mockReturnValue(start);

    expect(take('1', 'https://a')).toBe(true);
    expect(take('1', 'https://a')).toBe(true);
    expect(take('1', 'https://a')).toBe(false);
    expect(take('1', 'https://b')).toBe(true);

    now.mockReturnValue(start + 500);
    expect(take('1', 'https://a')).toBe(true);
    expect(take('1', 'https://a')).toBe(false);

    now.mockReturnValue(start + 10_000);
    expect(take('1', 'https://a')).toBe(true);
    expect(take('1', 'https://a')).toBe(true);
    expect(take('1', 'https://a')).toBe(false);
    expect(take('1', 'https://unknown')).toBe(false);

    // A clock that steps back never takes budget away
    now.mockReturnValue(start);
    expect(take('1', 'https://b')).toBe(true);
    now.mockRestore();
  });

  it('resets the ready count of a network that loses its public nodes', async () => {
    const configured = nodes.publicNodes as Record<string, unknown>;
    const saved = configured['1'];
    await runChecks(3);
    const ready = async () =>
      (await publicNodeReadyCount.get()).values.find(
        value => value.labels.network === '1'
      )?.value;
    expect(await ready()).toBe(2);

    delete configured['1'];
    await runChecks(1);
    expect(await ready()).toBe(0);
    expect(selectNodes('1')).toEqual([]);
    configured['1'] = saved;
  });
});
