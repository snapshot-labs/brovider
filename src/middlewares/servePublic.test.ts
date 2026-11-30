import http from 'node:http';
import { AddressInfo } from 'node:net';
import servePublic, { isHeadRead } from './servePublic';
import { publicNodes } from '../helpers/nodes';

jest.mock('../helpers/nodes', () => ({
  publicNodes: {},
  run: async () => undefined,
  stop: () => undefined
}));

const HASH = `0x${'ab'.repeat(32)}`;
const BLOCK = { number: '0x64', hash: HASH };

// Fake free nodes: the path picks the behaviour, e.g. /ok, /null, /429
const received: { path: string; body: any }[] = [];
let base = '';
const server = http.createServer((req, res) => {
  let raw = '';
  req.on('data', chunk => (raw += chunk));
  req.on('end', () => {
    const body = JSON.parse(raw);
    const path = (req.url ?? '').split('?')[0];
    received.push({ path, body });
    const reply = (json: object) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, ...json }));
    };
    if (body.method === 'eth_chainId') {
      return reply({ result: path.includes('wrongchain') ? '0x2' : '0x1' });
    }
    const data = body.method === 'eth_getLogs' ? [{ logIndex: '0x0' }] : BLOCK;
    if (path.includes('/ok')) return reply({ result: data });
    if (path.includes('/null')) {
      return reply({ result: body.method === 'eth_getLogs' ? [] : null });
    }
    if (path.includes('/error')) {
      return reply({ error: { code: -32000, message: 'unknown block' } });
    }
    if (path.includes('/429')) {
      res.writeHead(429);
      return res.end('rate limited');
    }
    if (path.includes('/limit')) {
      return reply({
        error: { code: -32005, message: 'limit\n[public] 1 forged line' }
      });
    }
    if (path.includes('/garbage')) {
      res.writeHead(200);
      return res.end('<html>');
    }
    if (path.includes('/slowbody')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.write('{"jsonrpc":"2.0",'); // never ends
    }
    if (path.includes('/slow429')) {
      return setTimeout(() => {
        res.writeHead(429);
        res.end();
      }, 1600);
    }
    // /hang: never answers
  });
});

beforeAll(async () => {
  await new Promise<void>(resolve => server.listen(0, resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => {
  server.closeAllConnections();
  server.close();
});

let testId = 0;
/** Configures network 1 with these nodes, unique per test so no state leaks. */
function useNodes(...nodes: [string, number][]) {
  testId++;
  const urls = nodes.map(([kind, rps]) => ({
    url: `${base}/${kind}?t=${testId}`,
    rps
  }));
  (publicNodes as any)['1'] = urls;
  return urls.map(node => node.url);
}

async function call(body: Record<string, any>) {
  const req: any = {
    _node: { network: '1' },
    body: { jsonrpc: '2.0', id: 7, ...body }
  };
  const res: any = { json: jest.fn() };
  const next = jest.fn();
  await servePublic(req, res, next);
  return { res, next };
}

const getBlock = { method: 'eth_getBlockByNumber', params: ['0x64', false] };
const getLogs = { method: 'eth_getLogs', params: [{ blockHash: HASH }] };
const requests = () => received.filter(r => r.body.method !== 'eth_chainId');

describe('isHeadRead', () => {
  it.each([
    [7, 'eth_getBlockByNumber', ['0x4e20', false]],
    ['a', 'eth_getBlockByNumber', ['0x4E21', true]],
    [0, 'eth_getLogs', [{ blockHash: HASH }]]
  ])('id %j %s %j is a head read', (id, method, params) => {
    expect(isHeadRead({ id, method, params })).toBe(true);
  });

  it.each([
    [7, 'eth_blockNumber', []],
    [7, 'eth_getBlockByNumber', ['latest', false]],
    [7, 'eth_getBlockByNumber', ['20000', false]],
    [7, 'eth_getBlockByNumber', [20000, false]],
    [7, 'eth_getBlockByNumber', ['0x4e20zz', false]],
    [7, 'eth_getBlockByNumber', ['0x4e20\n', false]],
    [7, 'eth_getBlockByNumber', ['0x00000000000000004e20', false]],
    [7, 'eth_getBlockByNumber', ['0x4e20']],
    [7, 'eth_getBlockByNumber', ['0x4e20', 'false']],
    [7, 'eth_getBlockByNumber', ['0x4e20', false, 1]],
    [7, 'eth_getLogs', [{ blockHash: '0xabc' }]],
    [7, 'eth_getLogs', [{ blockHash: `${HASH}"` }]],
    [7, 'eth_getLogs', [{ blockHash: HASH, address: '0x1' }]],
    [7, 'eth_getLogs', [{ fromBlock: '0x1', toBlock: '0x2' }]],
    [7, 'eth_getLogs', [null]],
    [7, 'eth_getLogs', { blockHash: HASH }],
    [7, 'eth_call', [{}, '0x4e20']],
    [undefined, 'eth_getBlockByNumber', ['0x4e20', false]],
    [null, 'eth_getBlockByNumber', ['0x4e20', false]],
    [1.5, 'eth_getBlockByNumber', ['0x4e20', false]],
    [true, 'eth_getBlockByNumber', ['0x4e20', false]],
    [2 ** 53, 'eth_getBlockByNumber', ['0x4e20', false]]
  ])('id %j %s %j stays on the main node', (id, method, params) => {
    expect(isHeadRead({ id, method, params })).toBe(false);
  });
});

describe('servePublic', () => {
  beforeEach(() => {
    received.length = 0;
    delete (publicNodes as any)['1'];
  });

  it('serves a block from a free node with the caller id', async () => {
    useNodes(['ok', 10]);

    const { res, next } = await call({ ...getBlock, id: 'x"}\n', extra: 1 });

    expect(next).not.toHaveBeenCalled();
    expect(res.json).toHaveBeenCalledWith({
      jsonrpc: '2.0',
      id: 'x"}\n',
      result: BLOCK
    });
    // The node gets a fixed id and only the JSON-RPC fields
    expect(requests()[0].body).toEqual({ jsonrpc: '2.0', id: 1, ...getBlock });
  });

  it('checks the chain id once per node', async () => {
    useNodes(['ok', 10]);
    await call(getBlock);
    await call(getLogs);

    expect(received.filter(r => r.body.method === 'eth_chainId')).toHaveLength(
      1
    );
    expect(requests()).toHaveLength(2);
  });

  it.each([
    ['a null block', 'null', getBlock],
    ['empty logs', 'null', getLogs],
    ['an error', 'error', getBlock]
  ])('asks the main node on %s, and keeps the node', async (_, kind, body) => {
    useNodes([kind, 10], ['ok', 10]);

    const { res, next } = await call(body);
    expect(res.json).not.toHaveBeenCalled();
    expect(next).toHaveBeenCalledTimes(1);
    expect(requests().map(r => r.path)).toEqual([`/${kind}`]);

    await call(body);
    expect(requests().map(r => r.path)).toEqual([`/${kind}`, `/${kind}`]);
  });

  it.each(['429', 'limit', 'garbage', 'wrongchain', 'hang', 'slowbody'])(
    'pauses a node on %s and uses the next one',
    async kind => {
      useNodes([kind, 10], ['ok', 10]);

      const first = await call(getBlock);
      if (kind === 'hang' || kind === 'slowbody') {
        // A full 2.5 s attempt leaves no room for another one: main answers
        expect(first.next).toHaveBeenCalledTimes(1);
      } else {
        expect(first.res.json).toHaveBeenCalledWith({
          jsonrpc: '2.0',
          id: 7,
          result: BLOCK
        });
      }

      // The failed node is skipped until its pause ends
      received.length = 0;
      await call(getBlock);
      expect(requests().map(r => r.path)).toEqual(['/ok']);
    }
  );

  it('tries a paused node again after 30 s', async () => {
    useNodes(['429', 10], ['ok', 10]);
    await call(getBlock);

    const now = Date.now();
    const clock = jest.spyOn(Date, 'now').mockReturnValue(now + 31_000);
    received.length = 0;
    await call(getBlock);
    clock.mockRestore();

    expect(requests().map(r => r.path)).toEqual(['/429', '/ok']);
  });

  it('keeps each node under its requests per second', async () => {
    useNodes(['ok', 2], ['null', 1]);

    await call(getBlock);
    await call(getBlock);
    const third = await call(getBlock);
    const fourth = await call(getBlock);

    expect(requests().map(r => r.path)).toEqual(['/ok', '/ok', '/null']);
    expect(third.next).toHaveBeenCalled();
    expect(fourth.next).toHaveBeenCalled();
  });

  it('stops trying free nodes when less than a full attempt is left', async () => {
    useNodes(['slow429-a', 10], ['slow429-b', 10], ['ok', 10]);

    const { next } = await call(getBlock);

    expect(requests().map(r => r.path)).toEqual(['/slow429-a', '/slow429-b']);
    expect(next).toHaveBeenCalledTimes(1);
  });

  it('logs node text on one line', async () => {
    const log = jest.spyOn(console, 'log').mockImplementation(() => {});
    useNodes(['limit', 10]);

    await call(getBlock);

    expect(log).toHaveBeenCalledTimes(1);
    expect(log.mock.calls[0][0]).not.toMatch(/\n/);
    log.mockRestore();
  });

  it('leaves other requests and networks without free nodes alone', async () => {
    expect((await call(getBlock)).next).toHaveBeenCalled();

    useNodes(['ok', 10]);
    expect(
      (await call({ method: 'eth_call', params: [{}, '0x64'] })).next
    ).toHaveBeenCalled();
    expect(received).toHaveLength(0);
  });
});
