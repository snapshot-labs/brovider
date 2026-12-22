import { format } from 'util';
import { NextFunction, Request, Response } from 'express';
import { get, set } from '../helpers/aws';
import { fetchWithKeepAlive } from '../helpers/utils';

jest.mock('../helpers/aws', () => ({
  get: jest.fn(),
  set: jest.fn()
}));

jest.mock('../helpers/utils', () => ({
  ...jest.requireActual('../helpers/utils'),
  fetchWithKeepAlive: jest.fn()
}));

const mockGet = jest.mocked(get);
const mockSet = jest.mocked(set);
const mockFetchWithKeepAlive = jest.mocked(fetchWithKeepAlive);
const cachedResponses = new Map<string, any>();
const upstreamResponse = { data: { items: [] } };
const awsRegion = process.env.AWS_REGION;

let processGraphql: (
  req: Request,
  res: Response,
  next: NextFunction
) => Promise<void | Response>;

function response() {
  return {
    ok: true,
    text: async () => JSON.stringify(upstreamResponse)
  } as any;
}

async function execute(query: string, variables: Record<string, unknown> = {}) {
  const json = jest.fn();
  const next = jest.fn();
  const req = {
    body: { query, variables },
    _subgraph_url: { url: 'https://example.com/graphql' }
  } as unknown as Request;
  const res = { json } as unknown as Response;

  await processGraphql(req, res, next as NextFunction);

  expect(next).not.toHaveBeenCalled();
  expect(json).toHaveBeenCalledWith(upstreamResponse);
}

async function expectNoPersistentCache(
  query: string,
  variables: Record<string, unknown> = {}
) {
  await execute(query, variables);
  await execute(query, variables);
  expect(mockFetchWithKeepAlive).toHaveBeenCalledTimes(2);
  expect(mockGet).not.toHaveBeenCalled();
  expect(mockSet).not.toHaveBeenCalled();
}

beforeAll(async () => {
  process.env.AWS_REGION = 'test-region';
  processGraphql = (await import('./processGraphql')).default;
});

afterAll(() => {
  if (awsRegion === undefined) {
    delete process.env.AWS_REGION;
  } else {
    process.env.AWS_REGION = awsRegion;
  }
});

beforeEach(() => {
  cachedResponses.clear();
  jest.clearAllMocks();
  mockGet.mockImplementation(async key => cachedResponses.get(key));
  mockSet.mockImplementation(async (key, value) => {
    cachedResponses.set(key, value);
    return {} as any;
  });
  mockFetchWithKeepAlive.mockResolvedValue(response());
});

describe('processGraphql caching', () => {
  it('caches queries pinned to an inline block number or hash', async () => {
    const queries = [
      '{ items(block: { number: 123 }) { id } }',
      '{ items(block: { hash: "0x123" }) { id } }'
    ];

    for (const query of queries) {
      await execute(query);
      await execute(query);
    }

    expect(mockFetchWithKeepAlive).toHaveBeenCalledTimes(2);
    expect(mockSet).toHaveBeenCalledTimes(2);
  });

  it('caches queries pinned by block variables', async () => {
    const query =
      'query Items($block: Block_height) { items(block: $block) { id } }';
    const variableSets = [
      { block: { number: 123 } },
      { block: { hash: '0x123' } }
    ];

    for (const variables of variableSets) {
      await execute(query, variables);
      await execute(query, variables);
    }

    expect(mockFetchWithKeepAlive).toHaveBeenCalledTimes(2);
    expect(mockSet).toHaveBeenCalledTimes(2);
  });

  it('caches queries pinned by variables inside block objects', async () => {
    const query =
      'query Items($number: Int) { items(block: { number: $number }) { id } }';
    const variables = { number: 123 };

    await execute(query, variables);
    await execute(query, variables);

    expect(mockFetchWithKeepAlive).toHaveBeenCalledTimes(1);
    expect(mockSet).toHaveBeenCalledTimes(1);
  });

  it('bypasses persistent caching when an inline block pin variable is unresolved', async () => {
    const query = `
      query Items($number: Int, $minimum: Int!) {
        items(block: { number: $number, number_gte: $minimum }) { id }
      }
    `;

    await expectNoPersistentCache(query, { minimum: 123 });
  });

  it('ignores inherited names when resolving inline block variables', async () => {
    const query = `
      query Items($toString: Int, $minimum: Int!) {
        items(block: { number: $toString, number_gte: $minimum }) { id }
      }
    `;

    await expectNoPersistentCache(query, { minimum: 123 });
  });

  it('bypasses persistent caching for unpinned block variables', async () => {
    const query =
      'query Items($block: Block_height) { items(block: $block) { id } }';
    const variableSets = [
      { block: { number_gte: 123 } },
      { block: { number: null } },
      { block: { hash: null } },
      { block: null },
      {}
    ];

    for (const variables of variableSets) {
      await execute(query, variables);
      await execute(query, variables);
    }

    expect(mockFetchWithKeepAlive).toHaveBeenCalledTimes(
      variableSets.length * 2
    );
    expect(mockGet).not.toHaveBeenCalled();
    expect(mockSet).not.toHaveBeenCalled();
  });

  it('bypasses persistent caching for block number_gte while deduplicating in-flight requests', async () => {
    const query = '{ items(block: { number_gte: 123 }) { id } }';

    await expectNoPersistentCache(query);

    let resolveFetch: ((value: any) => void) | undefined;
    mockFetchWithKeepAlive.mockImplementationOnce(
      () =>
        new Promise(resolve => {
          resolveFetch = resolve;
        })
    );

    const firstRequest = execute(query);
    const secondRequest = execute(query);

    expect(mockFetchWithKeepAlive).toHaveBeenCalledTimes(3);
    resolveFetch?.(response());
    await Promise.all([firstRequest, secondRequest]);

    expect(mockFetchWithKeepAlive).toHaveBeenCalledTimes(3);
  });

  it('uses an operation definition that follows a fragment definition', async () => {
    const query = `
      fragment ItemFields on Item {
        id
      }
      query Items {
        items(block: { number: 123 }) {
          ...ItemFields
        }
      }
    `;

    await execute(query);
    await execute(query);

    expect(mockFetchWithKeepAlive).toHaveBeenCalledTimes(1);
    expect(mockSet).toHaveBeenCalledTimes(1);
  });

  it.each([
    [
      'a fragment spread',
      `
        query Items {
          items(block: { number: 123 }) { id }
          ...MoreItems
        }
        fragment MoreItems on Query {
          moreItems(block: { number: 123 }) { id }
        }
      `
    ],
    [
      'an inline fragment',
      `
        query Items {
          items(block: { number: 123 }) { id }
          ... on Query {
            moreItems(block: { number: 123 }) { id }
          }
        }
      `
    ],
    [
      'a second operation definition',
      `
        query Pinned {
          items(block: { number: 123 }) { id }
        }
        query Latest {
          items(block: { number_gte: 123 }) { id }
        }
      `
    ]
  ])('does not persist documents with %s', async (_selection, query) => {
    await expectNoPersistentCache(query);
  });

  it('falls through to upstream when the cache read fails', async () => {
    const query = '{ items(block: { number: 123 }) { id } }';
    mockGet.mockRejectedValueOnce(new Error('cache read failed'));

    await execute(query);

    expect(mockFetchWithKeepAlive).toHaveBeenCalledTimes(1);
  });

  it('does not reject the request when the cache write fails', async () => {
    const query = '{ items(block: { number: 456 }) { id } }';
    mockSet.mockRejectedValueOnce(new Error('write failed'));

    await execute(query);
    await new Promise(resolve => setImmediate(resolve));
  });

  it('serves a stored falsy value from cache instead of refetching upstream', async () => {
    const query = '{ items(block: { number: 789 }) { id } }';
    mockGet.mockResolvedValueOnce(0);

    const json = jest.fn();
    const next = jest.fn();
    const req = {
      body: { query, variables: {} },
      _subgraph_url: { url: 'https://example.com/graphql' }
    } as unknown as Request;
    const res = { json } as unknown as Response;

    await processGraphql(req, res, next as NextFunction);

    expect(next).not.toHaveBeenCalled();
    expect(mockFetchWithKeepAlive).not.toHaveBeenCalled();
    expect(json).toHaveBeenCalledWith(0);
  });
});

describe('processGraphql and the gateway keys', () => {
  const url = 'https://gateway.example.com/api/secret-key/subgraphs/id/abc';
  const keys = {
    SUBGRAPH_KEY: process.env.SUBGRAPH_KEY,
    NON_RESTRICTED_SUBGRAPH_KEY: process.env.NON_RESTRICTED_SUBGRAPH_KEY
  };

  beforeEach(() => {
    process.env.SUBGRAPH_KEY = 'secret-key';
    process.env.NON_RESTRICTED_SUBGRAPH_KEY = 'other-secret';
  });

  afterAll(() => {
    for (const [name, value] of Object.entries(keys)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });

  // What the caller gets: the answer, or the error passed on to the handler
  async function ask(query = '{ items { id } }') {
    const next = jest.fn();
    const json = jest.fn();
    const req = {
      body: { query },
      _subgraph_url: { url }
    } as unknown as Request;

    await processGraphql(req, { json } as any, next as NextFunction);

    expect(next.mock.calls.length + json.mock.calls.length).toBe(1);
    return { answer: json.mock.calls[0]?.[0], error: next.mock.calls[0]?.[0] };
  }

  function answers(status: number, text: string) {
    mockFetchWithKeepAlive.mockResolvedValueOnce({
      ok: status < 300,
      status,
      text: async () => text
    } as any);
  }

  it.each([
    [
      `request to ${url} failed, reason: connect ECONNREFUSED`,
      'request to https://gateway.example.com/api/<key>/subgraphs/id/abc failed, reason: connect ECONNREFUSED'
    ],
    // An address the gateway redirected to
    [
      'request to https://other.example.com/api/secret-key/x?k=other-secret failed, reason: socket hang up',
      'request to https://other.example.com/api/<key>/x?k=<key> failed, reason: socket hang up'
    ],
    // A redirect that is not an address is written as the gateway sent it
    [
      'uri requested responds with an invalid redirect URL: //[bad/api/secret-key/x',
      'uri requested responds with an invalid redirect URL: //[bad/api/<key>/x'
    ]
  ])(
    'takes the keys out of the error of a request: %s',
    async (thrown, shown) => {
      mockFetchWithKeepAlive.mockRejectedValueOnce(new Error(thrown));

      const { error } = await ask();

      expect(error).toEqual({ errors: [{ message: shown }] });
    }
  );

  it('takes the key out of the address when the gateway refuses', async () => {
    answers(404, 'Not found');

    const { error } = await ask();

    expect(error.errors[0].message).toBe(
      'Unable to connect to https://gateway.example.com/api/<key>/subgraphs/id/abc, code: 404'
    );
  });

  it('takes the keys out of an answer that is not JSON', async () => {
    answers(200, 'Cannot POST /api/secret-key/subgraphs/id/abc (other-secret)');

    const { error } = await ask();

    expect(error.errors[0].message).toBe(
      'Text response: Cannot POST /api/<key>/subgraphs/id/abc (<key>)'
    );
  });

  it('takes the keys out of the errors the gateway answers', async () => {
    answers(
      200,
      JSON.stringify({
        errors: [{ message: 'no /api/secret-key/x', path: ['other-secret'] }]
      })
    );

    const { error } = await ask();

    expect(error).toMatchObject({
      statusCode: 400,
      errors: [{ message: 'no /api/<key>/x', path: ['<key>'] }]
    });
  });

  it('takes the keys out of the data the gateway answers', async () => {
    answers(200, JSON.stringify({ data: { asked: '/api/secret-key/x' } }));

    const { answer } = await ask();

    expect(answer).toEqual({ data: { asked: '/api/<key>/x' } });
  });

  it('keeps the keys out of the cache', async () => {
    answers(200, JSON.stringify({ data: { asked: '/api/secret-key/x' } }));

    await ask('{ items(block: { number: 123 }) { id } }');

    expect(mockSet).toHaveBeenCalledWith(expect.any(String), {
      data: { asked: '/api/<key>/x' }
    });
  });

  it('keeps the keys out of the log, also when the answer stops halfway', async () => {
    // What the console would print: the whole error, with its stack and its cause
    let logged = '';
    const log = jest.spyOn(console, 'log').mockImplementation((...args) => {
      logged += format(...args);
    });
    mockFetchWithKeepAlive.mockResolvedValueOnce({
      ok: true,
      status: 200,
      text: async () => {
        throw new Error(`Invalid response body at ${url} reason: aborted`, {
          cause: new Error(`request to ${url} failed`)
        });
      }
    } as any);

    const { error } = await ask().finally(() => log.mockRestore());

    expect(error.errors[0].message).toBe(
      'Invalid response body at https://gateway.example.com/api/<key>/subgraphs/id/abc reason: aborted'
    );
    expect(logged).toContain('/api/<key>/subgraphs');
    expect(logged).not.toContain('secret-key');
  });

  it('leaves no part of a key that holds the other one', async () => {
    process.env.NON_RESTRICTED_SUBGRAPH_KEY = 'secret-key-2';
    answers(200, 'Cannot POST /api/secret-key-2/x, /api/secret-key/x');

    const { error } = await ask();

    expect(error.errors[0].message).toBe(
      'Text response: Cannot POST /api/<key>/x, /api/<key>/x'
    );
  });

  it('takes out a key written with a line break, which an address drops', async () => {
    process.env.SUBGRAPH_KEY = 'secret-key\n';
    answers(404, 'Not found');

    const { error } = await ask();

    expect(error.errors[0].message).toBe(
      'Unable to connect to https://gateway.example.com/api/<key>/subgraphs/id/abc, code: 404'
    );
  });

  it('takes a key of blanks alone for no key', async () => {
    process.env.NON_RESTRICTED_SUBGRAPH_KEY = '\n';
    answers(200, '{\n  "data": { "asked": "/api/secret-key/x" }\n}');

    const { answer } = await ask();

    expect(answer).toEqual({ data: { asked: '/api/<key>/x' } });
  });

  it('keeps every other text as the gateway wrote it', async () => {
    const text = 'See https://docs.example.org/errors, then retry: secret.';
    answers(200, text);

    const { error } = await ask();

    expect(error.errors[0].message).toBe(`Text response: ${text}`);
  });

  it('changes nothing without keys', async () => {
    delete process.env.SUBGRAPH_KEY;
    delete process.env.NON_RESTRICTED_SUBGRAPH_KEY;
    answers(200, 'undefined secret-key');

    const { error } = await ask();

    expect(error.errors[0].message).toBe('Text response: undefined secret-key');
  });
});
