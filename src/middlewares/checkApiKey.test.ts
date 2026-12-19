import { IncomingHttpHeaders, Server } from 'http';
import { AddressInfo } from 'net';
import { Keycard } from '@snapshot-labs/keycard';
import express from 'express';
import request from 'supertest';
import { rpcRequestCount } from '../helpers/metrics';
import { nodes, stop } from '../helpers/nodes';
import mountMiddleware from '../mountMiddleware';

const NETWORK = '8453';
const SERVICE_KEY = 'a'.repeat(64);
const OUTSIDE_KEY = 'b'.repeat(64);
const ODD_NAME_KEY = 'c'.repeat(64);
const PUBLIC_KEY = 'd'.repeat(64);
const SECRET = 'keycard-secret';

type Call = { method: string; params: any; secret?: string };

async function listen(app: express.Express) {
  const server: Server = await new Promise(resolve => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  return {
    server,
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  };
}

describe('checkApiKey', () => {
  const app = express();
  const keycardCalls: Call[] = [];
  const nodeCalls: { url: string; headers: IncomingHttpHeaders }[] = [];
  let onKeycard: (call: Call) => { status: number; body: unknown } | 'hang';
  let keycardServer: Server;
  let nodeServer: Server;
  let keycard: Keycard;

  const send = (
    path: string,
    headers: Record<string, string> = {},
    body = {}
  ) =>
    request(app)
      .post(path)
      .set(headers)
      .send({ jsonrpc: '2.0', id: 7, method: 'eth_call', params: [], ...body });
  const reported = async () => {
    keycardCalls.length = 0;
    await keycard.flush();
    return keycardCalls.map(c => c.params.counts);
  };
  const labels = async () =>
    (await rpcRequestCount.get()).values.map(({ labels, value }) => ({
      client: labels.client,
      key: labels.key,
      value
    }));
  const keyList = {
    status: 200,
    body: {
      jsonrpc: '2.0',
      id: 1,
      result: {
        brovider: {
          key_counts: {
            [SERVICE_KEY]: { tier: 0, month: 0, name: 'mana', admin: true },
            [OUTSIDE_KEY]: { tier: 0, month: 0, name: 'mana', admin: false },
            [ODD_NAME_KEY]: { tier: 0, month: 0, name: 'my bot', admin: true }
          },
          limits: {},
          reset: 0
        }
      }
    }
  };

  const withPublicKey = structuredClone(keyList);
  withPublicKey.body.result.brovider.key_counts[PUBLIC_KEY] = {
    tier: 0,
    month: 0,
    name: 'public',
    admin: true
  };

  const refused = {
    status: 401,
    body: { jsonrpc: '2.0', error: { code: 401, data: 'App is not allowed' } }
  };

  beforeAll(async () => {
    stop();
    const fakeKeycard = express();
    fakeKeycard.use(express.json());
    fakeKeycard.post('/', (req, res) => {
      const call = {
        method: req.body.method,
        params: req.body.params,
        secret: req.get('secret')
      };
      keycardCalls.push(call);
      const answer = onKeycard(call);
      if (answer !== 'hang') res.status(answer.status).json(answer.body);
    });
    const fakeNode = express();
    fakeNode.use(express.json());
    fakeNode.post('*path', (req, res) => {
      nodeCalls.push({ url: req.originalUrl, headers: req.headers });
      res.json({ jsonrpc: '2.0', id: req.body.id, result: '0x1' });
    });
    let url: string;
    ({ server: keycardServer, url } = await listen(fakeKeycard));
    process.env.KEYCARD_URL = url;
    process.env.KEYCARD_SECRET = SECRET;
    process.env.PUBLIC_API_KEY = PUBLIC_KEY;
    ({ server: nodeServer, url } = await listen(fakeNode));
    (nodes as Record<string, string>)[NETWORK] = `${url}/rpc?token=node`;

    // Keycard refuses the app until the tests say otherwise
    onKeycard = () => refused;
    ({ keycard } = await import('./checkApiKey'));
    await new Promise(r => setTimeout(r, 100));
    mountMiddleware(app);
    app.use('/', (await import('../rpc')).default);
  });

  beforeEach(() => {
    keycardCalls.length = 0;
    nodeCalls.length = 0;
    rpcRequestCount.reset();
    onKeycard = () => keyList;
  });

  afterEach(async () => {
    onKeycard = () => keyList;
    await keycard.flush().catch(() => {});
  });

  afterAll(async () => {
    delete process.env.KEYCARD_URL;
    delete process.env.KEYCARD_SECRET;
    delete process.env.PUBLIC_API_KEY;
    delete (nodes as Record<string, string>)[NETWORK];
    for (const server of [keycardServer, nodeServer]) {
      server.closeAllConnections();
      await new Promise(r => server.close(r));
    }
  });

  describe('before Keycard answered', () => {
    it('serves any key as unverified, also when Keycard refuses the app', async () => {
      onKeycard = () => refused;
      await expect(keycard.getKeys()).rejects.toThrow('App is not allowed');

      await send(`/${NETWORK}?client=api`, { 'x-api-key': 'anything' }).expect(
        200
      );

      expect(nodeCalls).toHaveLength(1);
      expect(await labels()).toEqual([
        { client: 'api', key: 'unverified', value: 1 }
      ]);
      expect(await reported()).toEqual([]);
    });
  });

  describe('once Keycard answered', () => {
    beforeAll(async () => {
      onKeycard = () => keyList;
      await keycard.getKeys();
      await keycard.flush();
    });

    it('reads the keys of the brovider app with the secret', async () => {
      await keycard.getKeys();

      expect(keycardCalls).toEqual([
        { method: 'get_keys', params: { app: 'brovider' }, secret: SECRET }
      ]);
    });

    it('serves a request without a key as before', async () => {
      await send(`/${NETWORK}?client=ui`).expect(200);

      expect(await labels()).toEqual([{ client: 'ui', key: 'none', value: 1 }]);
      expect(await reported()).toEqual([]);
    });

    it('counts the requests without a key under the public key', async () => {
      onKeycard = () => withPublicKey;
      await keycard.getKeys();

      await send(`/${NETWORK}?client=ui`).expect(200);
      await send(`/${NETWORK}?apiKey=`).expect(200);

      expect(nodeCalls).toHaveLength(2);
      expect(await labels()).toEqual([
        { client: 'ui', key: 'none', value: 1 },
        { client: 'none', key: 'none', value: 1 }
      ]);
      expect(await reported()).toEqual([{ [PUBLIC_KEY]: 2 }]);
      onKeycard = () => keyList;
      await keycard.getKeys();
    });

    it('serves an empty key as no key', async () => {
      await send(`/${NETWORK}?apiKey=`).expect(200);

      expect(await labels()).toEqual([
        { client: 'none', key: 'none', value: 1 }
      ]);
    });

    it.each([
      ['header', `/${NETWORK}?client=ui`, { 'x-api-key': SERVICE_KEY }],
      ['query', `/${NETWORK}?client=ui&apiKey=${SERVICE_KEY}`, {}]
    ])(
      'names a request by its service key (%s), whatever client it says',
      async (_, path, headers) => {
        await send(path, headers).expect(200);
        await send(path, headers).expect(200);

        expect(await labels()).toEqual([
          { client: 'mana', key: 'service', value: 2 }
        ]);
        expect(await reported()).toEqual([{ [SERVICE_KEY]: 2 }]);
      }
    );

    it('labels a service key with a name outside the client list as other', async () => {
      await send(`/${NETWORK}`, { 'x-api-key': ODD_NAME_KEY }).expect(200);

      expect(await labels()).toEqual([
        { client: 'other', key: 'service', value: 1 }
      ]);
    });

    it('never takes the client name of a key that is not ours', async () => {
      await send(`/${NETWORK}?client=ui`, { 'x-api-key': OUTSIDE_KEY }).expect(
        200
      );

      expect(await labels()).toEqual([
        { client: 'ui', key: 'external', value: 1 }
      ]);
      expect(await reported()).toEqual([{ [OUTSIDE_KEY]: 1 }]);
    });

    it.each([
      ['a wrong key', `/${NETWORK}?apiKey=wrong`, {}, {}],
      [
        'a wrong key in the header',
        `/${NETWORK}`,
        { 'x-api-key': 'wrong' },
        {}
      ],
      [
        'a key with line breaks',
        `/${NETWORK}?apiKey=%0A${SERVICE_KEY}%E2%80%A8`,
        {},
        {}
      ],
      [
        'two keys',
        `/${NETWORK}?apiKey=${SERVICE_KEY}&apiKey=${SERVICE_KEY}`,
        {},
        {}
      ],
      [
        'a wrong key on a cached chain id',
        `/${NETWORK}?apiKey=wrong`,
        {},
        { method: 'eth_chainId' }
      ]
    ])(
      'refuses %s with a 401, before any node',
      async (_, path, headers, body) => {
        const response = await send(path, headers, body).expect(401);

        expect(response.body).toEqual({
          jsonrpc: '2.0',
          id: 7,
          error: { code: 401, message: 'Invalid API key' }
        });
        expect(nodeCalls).toHaveLength(0);
        expect(await labels()).toEqual([]);
        expect(await reported()).toEqual([]);
      }
    );

    it('never sends the key to the node', async () => {
      await send(`/${NETWORK}?client=mana&apiKey=${SERVICE_KEY}`).expect(200);
      await send(`/${NETWORK}`, { 'x-api-key': SERVICE_KEY }).expect(200);

      expect(nodeCalls.map(c => c.url)).toEqual([
        '/rpc?token=node',
        '/rpc?token=node'
      ]);
      expect(JSON.stringify(nodeCalls)).not.toContain(SERVICE_KEY);
    });

    it('keeps the last list when Keycard fails', async () => {
      onKeycard = () => ({ status: 500, body: { error: { data: 'down' } } });
      await expect(keycard.getKeys()).rejects.toThrow('get_keys failed: 500');

      await send(`/${NETWORK}`, { 'x-api-key': SERVICE_KEY }).expect(200);
      await send(`/${NETWORK}`, { 'x-api-key': 'wrong' }).expect(401);
    });

    it('stops serving a key deleted in Keycard', async () => {
      onKeycard = () => ({
        status: 200,
        body: { result: { brovider: { key_counts: {}, limits: {}, reset: 0 } } }
      });
      await keycard.getKeys();

      await send(`/${NETWORK}`, { 'x-api-key': SERVICE_KEY }).expect(401);
      onKeycard = () => keyList;
      await keycard.getKeys();
    });
  });

  describe('report', () => {
    it('sends the requests of each key once, then starts again from 0', async () => {
      await send(`/${NETWORK}`, { 'x-api-key': SERVICE_KEY }).expect(200);
      await send(`/${NETWORK}`, { 'x-api-key': SERVICE_KEY }).expect(200);
      await send(`/${NETWORK}`, { 'x-api-key': OUTSIDE_KEY }).expect(200);
      onKeycard = () => ({ status: 200, body: { result: { success: true } } });

      await keycard.flush();
      await keycard.flush();

      expect(keycardCalls).toEqual([
        {
          method: 'log_reqs',
          params: {
            app: 'brovider',
            counts: { [SERVICE_KEY]: 2, [OUTSIDE_KEY]: 1 }
          },
          secret: SECRET
        }
      ]);
    });

    it('drops a batch Keycard did not take, and fails', async () => {
      await send(`/${NETWORK}`, { 'x-api-key': SERVICE_KEY }).expect(200);
      onKeycard = () => ({
        status: 400,
        body: { error: { data: 'Invalid counts' } }
      });

      await expect(keycard.flush()).rejects.toThrow(
        'log_reqs failed: 400 Invalid counts'
      );
      onKeycard = () => keyList;
      expect(await reported()).toEqual([]);
    });

    it('gives up on a Keycard that hangs, and serves keys meanwhile', async () => {
      onKeycard = () => 'hang';
      const started = Date.now();
      const refreshing = keycard.getKeys();

      await send(`/${NETWORK}`, { 'x-api-key': SERVICE_KEY }).expect(200);
      await expect(refreshing).rejects.toThrow(/abort|timeout/i);
      expect(Date.now() - started).toBeGreaterThanOrEqual(4.9e3);
      await send(`/${NETWORK}`, { 'x-api-key': SERVICE_KEY }).expect(200);
    }, 15e3);

    it('fails on an unreachable Keycard and still serves keys', async () => {
      keycardServer.closeAllConnections();
      await new Promise(r => keycardServer.close(r));

      await send(`/${NETWORK}`, { 'x-api-key': SERVICE_KEY }).expect(200);
      await expect(keycard.flush()).rejects.toThrow('fetch failed');
      await expect(keycard.getKeys()).rejects.toThrow('fetch failed');
      await send(`/${NETWORK}`, { 'x-api-key': SERVICE_KEY }).expect(200);
    });
  });
});
