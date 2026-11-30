import servePublic from './servePublic';
import { getHead, markFailed, selectNodes, take } from '../helpers/publicNodes';
import { fetchWithKeepAlive } from '../helpers/utils';

jest.mock('../helpers/publicNodes', () => ({
  getHead: jest.fn(),
  markFailed: jest.fn(),
  selectNodes: jest.fn(),
  take: jest.fn()
}));
jest.mock('../helpers/utils', () => ({
  ...jest.requireActual('../helpers/utils'),
  fetchWithKeepAlive: jest.fn()
}));

const fetchMock = fetchWithKeepAlive as jest.Mock;
const BLOCK = { number: '0x64', hash: '0xaa' };

function answer(json: unknown, status = 200) {
  return { ok: status === 200, status, text: JSON.stringify(json) };
}

async function call(body: Record<string, any>) {
  const req: any = { _node: { network: '1' }, body: { id: 7, ...body } };
  const res: any = { json: jest.fn() };
  const next = jest.fn();
  await servePublic(req, res, next);
  return { res, next };
}

const getBlock = { method: 'eth_getBlockByNumber', params: ['0x64', false] };

describe('servePublic', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    (getHead as jest.Mock).mockReturnValue(100);
    (selectNodes as jest.Mock).mockReturnValue(['https://a', 'https://b']);
    (take as jest.Mock).mockReturnValue(true);
  });

  it('serves a block from a public node', async () => {
    const json = { jsonrpc: '2.0', id: 7, result: BLOCK };
    fetchMock.mockResolvedValueOnce(answer(json));

    const { res, next } = await call(getBlock);

    expect(res.json).toHaveBeenCalledWith(json);
    expect(next).not.toHaveBeenCalled();
    expect(fetchMock.mock.calls[0][0]).toBe('https://a');
  });

  it('serves logs from a public node', async () => {
    const json = { jsonrpc: '2.0', id: 7, result: [{ logIndex: '0x0' }] };
    fetchMock.mockResolvedValueOnce(answer(json));

    const { res } = await call({
      method: 'eth_getLogs',
      params: [{ blockHash: '0xaa' }]
    });

    expect(res.json).toHaveBeenCalledWith(json);
  });

  it.each([
    ['a null block', getBlock, { result: null }],
    [
      'empty logs',
      { method: 'eth_getLogs', params: [{ blockHash: '0xaa' }] },
      { result: [] }
    ],
    ['an error', getBlock, { error: { code: -32000, message: 'unknown' } }]
  ])(
    'asks the main node on %s, without dropping the node',
    async (_, body, json) => {
      fetchMock.mockResolvedValueOnce(
        answer({ jsonrpc: '2.0', id: 7, ...json })
      );

      const { res, next } = await call(body);

      expect(res.json).not.toHaveBeenCalled();
      expect(next).toHaveBeenCalledTimes(1);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(markFailed).not.toHaveBeenCalled();
    }
  );

  it.each([
    ['HTTP 429', () => answer({ error: 'rate limited' }, 429)],
    [
      'limit exceeded',
      () => answer({ error: { code: -32005, message: 'limit' } })
    ],
    ['invalid JSON', () => ({ ok: true, status: 200, text: '<html>' })],
    [
      'a timeout',
      () => Promise.reject(new Error('Request timeout after 2500ms'))
    ]
  ])('drops a node on %s and tries the next one', async (_, failure) => {
    const json = { jsonrpc: '2.0', id: 7, result: BLOCK };
    fetchMock
      .mockImplementationOnce(failure)
      .mockResolvedValueOnce(answer(json));

    const { res, next } = await call(getBlock);

    expect(markFailed).toHaveBeenCalledWith('1', 'https://a');
    expect(fetchMock.mock.calls[1][0]).toBe('https://b');
    expect(res.json).toHaveBeenCalledWith(json);
    expect(next).not.toHaveBeenCalled();
  });

  it('asks the main node when every node fails', async () => {
    fetchMock.mockResolvedValue(answer({}, 503));

    const { res, next } = await call(getBlock);

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(res.json).not.toHaveBeenCalled();
    expect(next).toHaveBeenCalledTimes(1);
  });

  it('skips nodes over their per-second budget', async () => {
    (take as jest.Mock).mockImplementation((_, url) => url === 'https://b');
    const json = { jsonrpc: '2.0', id: 7, result: BLOCK };
    fetchMock.mockResolvedValueOnce(answer(json));

    const { res } = await call(getBlock);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0][0]).toBe('https://b');
    expect(res.json).toHaveBeenCalledWith(json);
  });

  it('asks the main node when every node is busy', async () => {
    (take as jest.Mock).mockReturnValue(false);

    const { next } = await call(getBlock);

    expect(fetchMock).not.toHaveBeenCalled();
    expect(next).toHaveBeenCalledTimes(1);
  });

  it('leaves other requests and unready networks to the main node', async () => {
    expect(
      (await call({ method: 'eth_call', params: [{}, '0x64'] })).next
    ).toHaveBeenCalled();

    (getHead as jest.Mock).mockReturnValue(null);
    expect((await call(getBlock)).next).toHaveBeenCalled();

    expect(fetchMock).not.toHaveBeenCalled();
  });
});
