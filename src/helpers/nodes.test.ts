import db from './db';
import { getNodes } from './nodes';

jest.mock('./db', () => ({ query: jest.fn() }));

const query = db.query as jest.Mock;

function mockRows(rows: Record<string, unknown>[]) {
  query.mockImplementation(async (sql: string) =>
    sql.includes('providers') ? [{ name: 'key', api_key: 'secret' }] : rows
  );
}

describe('getNodes', () => {
  it('works before the public column exists', async () => {
    mockRows([
      { network: '1', url: 'https://goldsky/${KEY}', main: 2 },
      { network: '1', url: 'https://drpc', main: 1 }
    ]);

    expect(await getNodes()).toEqual({
      nodes: { '1': 'https://goldsky/secret' },
      publicNodes: {}
    });
  });

  it('keeps free nodes out of the main node choice, biggest budget first', async () => {
    // Ordered like the query: network, then main descending
    mockRows([
      { network: '1', url: 'https://free-a', main: 9, public: 5 },
      { network: '1', url: 'https://goldsky', main: 2, public: 0 },
      { network: '1', url: 'https://free-b', main: 0, public: 15 },
      { network: '2', url: 'https://only-free', main: 0, public: 3 }
    ]);

    expect(await getNodes()).toEqual({
      nodes: { '1': 'https://goldsky' },
      publicNodes: {
        '1': [
          { url: 'https://free-b', rps: 15 },
          { url: 'https://free-a', rps: 5 }
        ],
        '2': [{ url: 'https://only-free', rps: 3 }]
      }
    });
  });
});
