import db from './db';
import { getNodes } from './nodes';

// Empty tables until a test sets them: the refresh loop of the test setup reads them too
jest.mock('./db', () => ({
  __esModule: true,
  default: { query: jest.fn(async () => []) }
}));

function mockTables(nodes: object[], providers: object[] = []) {
  (db.query as jest.Mock).mockImplementation(async (sql: string) =>
    sql.includes('providers') ? providers : nodes
  );
}

describe('getNodes', () => {
  it('keeps the highest main node per network, as before', async () => {
    // The query orders by network, main DESC
    mockTables([
      { network: '1', url: 'https://a', main: 2 },
      { network: '1', url: 'https://b', main: 1 },
      { network: '10', url: 'https://c', main: 0 }
    ]);

    expect(await getNodes()).toEqual({
      nodes: { '1': 'https://a', '10': 'https://c' },
      lightNodes: {}
    });
  });

  it('never uses a light node as the main node, whatever its main value', async () => {
    mockTables([
      { network: '8453', url: 'https://light', main: 9, light: 1 },
      { network: '8453', url: 'https://main', main: 2, light: 0 },
      { network: '84532', url: 'https://only-light', main: 1, light: 2 }
    ]);

    expect(await getNodes()).toEqual({
      nodes: { '8453': 'https://main' },
      lightNodes: {
        '8453': { url: 'https://light', hasEvents: false },
        '84532': { url: 'https://only-light', hasEvents: true }
      }
    });
  });

  it('takes a network named like something every object has', async () => {
    mockTables([
      { network: 'constructor', url: 'https://main', main: 1 },
      { network: 'toString', url: 'https://light', light: 1 }
    ]);

    const { nodes, lightNodes } = await getNodes();
    expect(nodes.constructor).toBe('https://main');
    expect(lightNodes.toString).toEqual({
      url: 'https://light',
      hasEvents: false
    });
  });

  it('puts provider keys into the light node address too', async () => {
    mockTables(
      [{ network: '8453', url: 'https://p2p/8453?key=${P2P}', light: 1 }],
      [{ name: 'p2p', api_key: 'abc' }]
    );

    expect((await getNodes()).lightNodes).toEqual({
      '8453': { url: 'https://p2p/8453?key=abc', hasEvents: false }
    });
  });
});
