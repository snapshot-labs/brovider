import { Server } from 'http';
import { AddressInfo } from 'net';
import express from 'express';
import request from 'supertest';
import { pausedUntil } from './serveLight';
import { lightNodeRequestCount } from '../helpers/metrics';
import { lightNodes, nodes, stop } from '../helpers/nodes';
import mountMiddleware from '../mountMiddleware';
import rpc from '../rpc';

const NETWORK = '8453';
const HASH = `0x${'ab'.repeat(32)}`;
const CONTRACT = '0x940181a94A35A4569E4529A3CDfB74e38FD98631';

type Handler = (body: any) => { status?: number; body: unknown } | 'hang';

/** A JSON-RPC node on localhost that records what it gets. */
async function node(handler: () => Handler) {
  const bodies: any[] = [];
  const app = express();
  app.use(express.json());
  app.post('/', (req, res) => {
    bodies.push(req.body);
    const answer = handler()(req.body);
    if (answer === 'hang') return;
    res.status(answer.status ?? 200);
    if (typeof answer.body === 'string') res.send(answer.body);
    else res.json(answer.body);
  });
  const server: Server = await new Promise(resolve => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const { port } = server.address() as AddressInfo;
  return { url: `http://127.0.0.1:${port}/?key=secret`, bodies, server };
}

const result = (value: unknown) => (body: any) => ({
  body: { jsonrpc: '2.0', id: body.id, result: value }
});
const error = (code: number) => (body: any) => ({
  body: { jsonrpc: '2.0', id: body.id, error: { code, message: 'no' } }
});

describe('serveLight', () => {
  const app = express();
  let light: Awaited<ReturnType<typeof node>>;
  let main: Awaited<ReturnType<typeof node>>;
  let onLight: Handler;
  let onMain: Handler;
  let now: jest.SpyInstance | undefined;

  const send = (body: object, client: string | null = 'api') =>
    request(app)
      .post(`/${NETWORK}${client === null ? '' : `?client=${client}`}`)
      .send({ jsonrpc: '2.0', id: 7, ...body });
  /** Moves the clock forward. */
  const later = (ms: number) => {
    const from = Date.now();
    now = jest.spyOn(Date, 'now').mockImplementation(() => from + ms);
  };
  const outcomes = async () => {
    const { values } = await lightNodeRequestCount.get();
    return Object.fromEntries(values.map(v => [v.labels.outcome, v.value]));
  };

  beforeAll(async () => {
    stop();
    mountMiddleware(app);
    app.use('/', rpc);
    light = await node(() => onLight);
    main = await node(() => onMain);
    (nodes as Record<string, string>)[NETWORK] = main.url;
  });

  beforeEach(() => {
    lightNodes[NETWORK] = { url: light.url, hasEvents: false };
    light.bodies.length = 0;
    main.bodies.length = 0;
    onLight = result('from-light');
    onMain = result('from-main');
    lightNodeRequestCount.reset();
    pausedUntil.clear();
    now?.mockRestore();
  });

  afterAll(async () => {
    now?.mockRestore();
    delete (nodes as Record<string, string>)[NETWORK];
    delete lightNodes[NETWORK];
    light.server.closeAllConnections();
    main.server.closeAllConnections();
    await Promise.all(
      [light, main].map(n => new Promise(r => n.server.close(r)))
    );
  });

  describe('head reads of a light node client', () => {
    it.each([
      ['eth_blockNumber', []],
      ['eth_blockNumber', undefined],
      ['eth_getBlockByNumber', ['0x442dbe5', false]],
      ['eth_getBlockByNumber', ['latest', false]],
      ['eth_getBlockByHash', [HASH, false]]
    ])('%s %j is answered by the light node', async (method, params) => {
      const response = await send({ method, params }).expect(200);

      expect(response.body).toEqual({
        jsonrpc: '2.0',
        id: 7,
        result: 'from-light'
      });
      // Only the JSON-RPC fields, with a fixed id
      expect(light.bodies).toEqual([
        { jsonrpc: '2.0', id: 1, method, params: params ?? [] }
      ]);
      expect(main.bodies).toHaveLength(0);
      expect(await outcomes()).toEqual({ light: 1 });
    });

    it('keeps a string id and uses a null result (a block above the head)', async () => {
      onLight = result(null);
      const response = await send({
        id: 'abc',
        method: 'eth_getBlockByNumber',
        params: ['0xffffffff', false]
      }).expect(200);

      expect(response.body).toEqual({
        jsonrpc: '2.0',
        id: 'abc',
        result: null
      });
      expect(main.bodies).toHaveLength(0);
    });

    it('never shows the light node address or key to the caller', async () => {
      const response = await send({ method: 'eth_blockNumber' });

      expect(JSON.stringify([response.body, response.headers])).not.toMatch(
        /secret|127\.0\.0\.1/
      );
    });
  });

  it.each(['api', 'schnaps-api'])(
    'answers the indexer %s from the light node',
    async client => {
      const response = await send({ method: 'eth_blockNumber' }, client);

      expect(response.body.result).toBe('from-light');
      expect(main.bodies).toHaveLength(0);
    }
  );

  describe('what stays on the main node', () => {
    it.each([
      ['another client', 'ui'],
      ['no client', null],
      ['an inherited key as client', 'constructor'],
      ['a client named twice', 'api&client=schnaps-api']
    ])('%s never reaches the light node', async (_, client) => {
      const response = await send({ method: 'eth_blockNumber' }, client);

      expect(response.body.result).toBe('from-main');
      expect(light.bodies).toHaveLength(0);
      expect(await outcomes()).toEqual({});
    });

    it('a request that is not a POST is proxied as it is', async () => {
      const response = await request(app)
        .put(`/${NETWORK}?client=api`)
        .send({ jsonrpc: '2.0', id: 7, method: 'eth_blockNumber' });

      // The test node only takes POST: the answer is its own
      expect(response.status).toBe(404);
      expect(light.bodies).toHaveLength(0);
      expect(await outcomes()).toEqual({});
    });

    it('a network without a light node is untouched', async () => {
      (nodes as Record<string, string>)['84532'] = main.url;
      const response = await request(app)
        .post('/84532?client=api')
        .send({ jsonrpc: '2.0', id: 7, method: 'eth_blockNumber' });
      delete (nodes as Record<string, string>)['84532'];

      expect(response.body.result).toBe('from-main');
      expect(light.bodies).toHaveLength(0);
    });

    it.each([
      ['eth_call', [{ to: CONTRACT, data: '0x18160ddd' }, '0x442dbe5']],
      ['eth_getBalance', [CONTRACT, 'latest']],
      ['eth_getTransactionReceipt', [HASH]],
      ['eth_getBlockReceipts', [HASH]],
      // Events, with or without an address: the light node holds blocks only
      [
        'eth_getLogs',
        [{ address: CONTRACT, fromBlock: '0x1', toBlock: '0x2' }]
      ],
      ['eth_getLogs', [{ address: [CONTRACT], blockHash: HASH, topics: [] }]],
      ['eth_getLogs', [{ fromBlock: '0x1', toBlock: '0x2' }]],
      ['eth_getLogs', [{ blockHash: HASH }]],
      ['eth_getLogs', [{ address: [], blockHash: HASH }]],
      ['eth_getLogs', [{ address: '', blockHash: HASH }]],
      ['eth_getLogs', [{ address: 1, blockHash: HASH }]],
      ['eth_getLogs', []],
      ['eth_getLogs', null],
      ['eth_getLogs', { address: CONTRACT }]
    ])('%s %j goes to the main node only', async (method, params) => {
      const response = await send({ method, params });

      expect(response.body.result).toBe('from-main');
      expect(light.bodies).toHaveLength(0);
      expect(main.bodies).toEqual([{ jsonrpc: '2.0', id: 7, method, params }]);
      expect(await outcomes()).toEqual({});
    });

    it('a batch never reaches the light node', async () => {
      const batch = [{ jsonrpc: '2.0', id: 7, method: 'eth_blockNumber' }];
      await request(app).post(`/${NETWORK}?client=api`).send(batch);

      expect(light.bodies).toHaveLength(0);
      expect(await outcomes()).toEqual({});
    });
  });

  describe('events of a light node that serves them (light = 2)', () => {
    const LOGS = [
      { address: [CONTRACT], blockHash: HASH, topics: [] },
      { address: CONTRACT, fromBlock: '0x442dbe0', toBlock: '0x442dbe5' },
      { fromBlock: 'latest' }
    ];

    beforeEach(() => {
      lightNodes[NETWORK].hasEvents = true;
    });

    it.each(LOGS)(
      'eth_getLogs %j is answered by the light node',
      async filter => {
        const params = [filter];
        onLight = result([{ logIndex: '0x0' }]);
        const response = await send({ method: 'eth_getLogs', params });

        expect(response.body).toEqual({
          jsonrpc: '2.0',
          id: 7,
          result: [{ logIndex: '0x0' }]
        });
        expect(light.bodies).toEqual([
          { jsonrpc: '2.0', id: 1, method: 'eth_getLogs', params }
        ]);
        expect(main.bodies).toHaveLength(0);
        expect(await outcomes()).toEqual({ light: 1 });
      }
    );

    it('an empty list is a result: no events in those blocks', async () => {
      onLight = result([]);
      const response = await send({ method: 'eth_getLogs', params: [LOGS[0]] });

      expect(response.body.result).toEqual([]);
      expect(main.bodies).toHaveLength(0);
    });

    it.each([
      [-32001, 'a block hash it does not hold'],
      [-32002, 'events not proven yet, or not following'],
      [-32005, 'too many blocks or events'],
      [4444, 'blocks older than its window']
    ])(
      'its error %d (%s) is never shown: the main node answers and the light node stays in use',
      async code => {
        onLight = error(code);
        const response = await send({
          method: 'eth_getLogs',
          params: [LOGS[1]]
        });

        expect(response.body.result).toBe('from-main');
        expect(main.bodies).toEqual([
          { jsonrpc: '2.0', id: 7, method: 'eth_getLogs', params: [LOGS[1]] }
        ]);
        expect(await outcomes()).toEqual({ refused: 1 });
        expect(pausedUntil.size).toBe(0);
      }
    );

    it.each([
      ['another client', 'ui'],
      ['no client', null]
    ])('%s stays on the main node', async (_, client) => {
      const response = await send(
        { method: 'eth_getLogs', params: [LOGS[0]] },
        client
      );

      expect(response.body.result).toBe('from-main');
      expect(light.bodies).toHaveLength(0);
    });

    it.each([
      ['eth_call', [{ to: CONTRACT, data: '0x18160ddd' }, '0x442dbe5']],
      ['eth_getTransactionReceipt', [HASH]],
      ['eth_getBlockReceipts', [HASH]]
    ])('%s still goes to the main node only', async (method, params) => {
      const response = await send({ method, params });

      expect(response.body.result).toBe('from-main');
      expect(light.bodies).toHaveLength(0);
    });

    it('a batch of events never reaches the light node', async () => {
      const batch = [
        { jsonrpc: '2.0', id: 7, method: 'eth_getLogs', params: [LOGS[0]] }
      ];
      await request(app).post(`/${NETWORK}?client=api`).send(batch);

      expect(light.bodies).toHaveLength(0);
    });

    it.each([null, {}, '0x', 0])(
      'events that are not a list (%j) are a bad answer: the main node answers and the light node is paused',
      async value => {
        const log = jest.spyOn(console, 'log').mockImplementation(() => {});
        onLight = result(value);
        const response = await send({
          method: 'eth_getLogs',
          params: [LOGS[0]]
        });
        log.mockRestore();

        expect(response.body.result).toBe('from-main');
        expect(await outcomes()).toEqual({ failed: 1 });
        expect(pausedUntil.size).toBe(1);
      }
    );

    it('a light node that fails on events is left alone for block reads too', async () => {
      const log = jest.spyOn(console, 'log').mockImplementation(() => {});
      onLight = () => ({ status: 500, body: 'boom' });
      await send({ method: 'eth_getLogs', params: [LOGS[0]] }).expect(200);
      const block = await send({ method: 'eth_blockNumber' }).expect(200);
      log.mockRestore();

      expect(block.body.result).toBe('from-main');
      expect(light.bodies).toHaveLength(1);
      expect(await outcomes()).toEqual({ failed: 1, paused: 1 });
    });
  });

  describe('when the light node cannot answer', () => {
    it.each([4444, -32601, -32001, -32002, -32004, -32005, -32602])(
      'its error %d is never shown: the main node answers',
      async code => {
        onLight = error(code);
        const response = await send({ method: 'eth_blockNumber' }).expect(200);

        expect(response.body).toEqual({
          jsonrpc: '2.0',
          id: 7,
          result: 'from-main'
        });
        expect(light.bodies).toHaveLength(1);
        expect(await outcomes()).toEqual({ refused: 1 });

        // A refusal is an answer: the light node is asked again next time
        onLight = result('from-light');
        expect((await send({ method: 'eth_blockNumber' })).body.result).toBe(
          'from-light'
        );
      }
    );

    it.each(['safe', 'finalized'])(
      'a %s block, which the light node refuses, is answered by the main node',
      async tag => {
        onLight = error(-32004);
        const response = await send({
          method: 'eth_getBlockByNumber',
          params: [tag, false]
        }).expect(200);
        expect(response.body.result).toBe('from-main');
        expect(await outcomes()).toEqual({ refused: 1 });
      }
    );

    it('a request too large for the light node is not a failed node: it stays in use', async () => {
      onLight = () => ({ status: 413, body: { error: 'too large' } });
      const response = await send({ method: 'eth_blockNumber' }).expect(200);
      expect(response.body.result).toBe('from-main');
      expect(await outcomes()).toEqual({ refused: 1 });

      onLight = result('from-light');
      expect((await send({ method: 'eth_blockNumber' })).body.result).toBe(
        'from-light'
      );
    });

    it.each([
      ['a server error', () => ({ status: 500, body: 'boom' })],
      ['a 404 (wrong key)', () => ({ status: 404, body: { error: 'no' } })],
      ['text that is not JSON', () => ({ body: '<html>' })],
      ['JSON without a result', () => ({ body: { jsonrpc: '2.0', id: 1 } })],
      [
        'a result next to an error',
        () => ({ body: { result: '0x1', error: { code: 1 } } })
      ],
      ['JSON null', () => ({ body: 'null' })]
    ] as [string, Handler][])(
      '%s is not used and the light node is left alone for a while',
      async (_, handler) => {
        onLight = handler;
        const first = await send({ method: 'eth_blockNumber' }).expect(200);
        const second = await send({ method: 'eth_blockNumber' }).expect(200);

        expect(first.body.result).toBe('from-main');
        expect(second.body.result).toBe('from-main');
        // The second request did not try the light node
        expect(light.bodies).toHaveLength(1);
        const seen = await outcomes();
        expect(seen.light).toBeUndefined();
        expect(seen.paused).toBe(1);
      }
    );

    it('a light node that points elsewhere is not followed', async () => {
      onLight = () => ({ status: 307, body: 'elsewhere' });
      const elsewhere = jest.fn();
      light.server.once('request', (_, res) =>
        res.setHeader('Location', `${main.url}&from=light`)
      );
      const seen = (req: { url?: string }) =>
        req.url?.includes('from=light') && elsewhere();
      main.server.on('request', seen);

      const response = await send({ method: 'eth_blockNumber' });
      main.server.off('request', seen);

      expect(response.body.result).toBe('from-main');
      expect(elsewhere).not.toHaveBeenCalled();
      expect(await outcomes()).toEqual({ failed: 1 });
    });

    it('an answer over 32 MB is not read to the end', async () => {
      onLight = result('x'.repeat(33 << 20));
      const response = await send({ method: 'eth_blockNumber' }).expect(200);

      expect(response.body.result).toBe('from-main');
      expect(await outcomes()).toEqual({ failed: 1 });
    });

    it('a light node that does not answer in 2 s gives way to the main node', async () => {
      onLight = () => 'hang';
      const started = performance.now();
      const response = await send({ method: 'eth_blockNumber' }).expect(200);
      const elapsed = performance.now() - started;

      expect(response.body.result).toBe('from-main');
      expect(elapsed).toBeGreaterThan(1900);
      expect(elapsed).toBeLessThan(3000);
      expect(await outcomes()).toEqual({ failed: 1 });
    });

    it('no caller waits again for a light node that failed: a request of our own tells when it is back', async () => {
      const log = jest.spyOn(console, 'log').mockImplementation(() => {});
      onLight = () => 'hang';
      await send({ method: 'eth_blockNumber' }).expect(200);
      expect(await outcomes()).toEqual({ failed: 1 });

      // The pause is over: a request the light node never gets does not check on it
      later(11e3);
      await send({
        method: 'eth_getLogs',
        params: [{ blockHash: HASH }]
      }).expect(200);
      expect(light.bodies).toHaveLength(1);

      // The light node still does not answer
      const started = performance.now();
      const second = await send({
        method: 'eth_getBlockByHash',
        params: [HASH, false]
      }).expect(200);
      expect(second.body.result).toBe('from-main');
      expect(performance.now() - started).toBeLessThan(1000);
      // It got our own small request, not the caller's
      expect(light.bodies.map(b => b.method)).toEqual([
        'eth_blockNumber',
        'eth_blockNumber'
      ]);

      // It is up again but does not follow the chain yet (an error): callers stay on the main node
      onLight = error(-32002);
      later(11e3);
      await send({ method: 'eth_blockNumber' }).expect(200);
      await new Promise(r => setTimeout(r, 200));
      const still = await send({ method: 'eth_blockNumber' }).expect(200);
      expect(still.body.result).toBe('from-main');
      expect(light.bodies).toHaveLength(3);

      // It answers with a result: after the next check, callers are back on it
      onLight = result('from-light');
      later(11e3);
      const third = await send({ method: 'eth_blockNumber' }).expect(200);
      expect(third.body.result).toBe('from-main');
      await new Promise(r => setTimeout(r, 200));
      const fourth = await send({ method: 'eth_blockNumber' }).expect(200);
      expect(fourth.body.result).toBe('from-light');
      expect(await outcomes()).toEqual({ failed: 1, paused: 4, light: 1 });
      log.mockRestore();
    }, 15e3);

    it('a light node that is down gives way to the main node, and its key stays out of the log', async () => {
      const log = jest.spyOn(console, 'log').mockImplementation(() => {});
      lightNodes[NETWORK] = {
        url: 'http://127.0.0.1:9/?key=secret',
        hasEvents: false
      };
      const response = await send({ method: 'eth_blockNumber' }).expect(200);
      const logged = JSON.stringify(log.mock.calls);
      log.mockRestore();

      expect(response.body.result).toBe('from-main');
      expect(await outcomes()).toEqual({ failed: 1 });
      expect(logged).toContain('ECONNREFUSED');
      expect(logged).not.toMatch(/secret|127\.0\.0\.1/);
    });
  });

  describe('the main node', () => {
    it('answers through the regular proxy, with its status and body as they are', async () => {
      onLight = error(-32002);
      onMain = () => ({ status: 429, body: { error: 'slow down' } });
      const response = await send({ method: 'eth_blockNumber' }).expect(429);

      expect(response.body).toEqual({ error: 'slow down' });
      expect(main.bodies).toEqual([
        { jsonrpc: '2.0', id: 7, method: 'eth_blockNumber' }
      ]);
    });

    it('that is down ends like it does without a light node', async () => {
      onLight = error(-32002);
      (nodes as Record<string, string>)[NETWORK] = 'http://127.0.0.1:9/';
      const withLight = await send({ method: 'eth_blockNumber' });
      const without = await send({ method: 'eth_blockNumber' }, 'ui');
      (nodes as Record<string, string>)[NETWORK] = main.url;

      expect(withLight.status).toBe(without.status);
      expect(withLight.status).toBeGreaterThanOrEqual(500);
    });
  });
});
