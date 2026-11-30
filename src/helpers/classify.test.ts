import { isLiveRequest } from './classify';

const HEAD = 20000;
const HASH = `0x${'ab'.repeat(32)}`;

describe('isLiveRequest', () => {
  it.each([
    ['eth_getBlockByNumber', ['0x4e20', false]],
    ['eth_getBlockByNumber', ['0x4E21', true]],
    ['eth_getBlockByNumber', ['0x4a38', false]],
    ['eth_getBlockByNumber', ['0x5208', false]],
    ['eth_getLogs', [{ blockHash: HASH }]]
  ])('routes %s %j to public nodes', (method, params) => {
    expect(isLiveRequest({ id: 1, method, params }, HEAD)).toBe(true);
  });

  it.each([
    ['eth_blockNumber', []],
    ['eth_getBlockByNumber', ['latest', false]],
    ['eth_getBlockByNumber', ['finalized', false]],
    ['eth_getBlockByNumber', ['0x4a37', false]],
    ['eth_getBlockByNumber', ['0x5209', false]],
    ['eth_getBlockByNumber', ['20000', false]],
    ['eth_getBlockByNumber', [20000, false]],
    ['eth_getBlockByNumber', ['0x4e20zz', false]],
    ['eth_getBlockByNumber', ['0x4e20\n', false]],
    ['eth_getBlockByNumber', ['0x00000000000000004e20', false]],
    ['eth_getBlockByNumber', ['0x4e20']],
    ['eth_getBlockByNumber', ['0x4e20', 'false']],
    ['eth_getBlockByNumber', ['0x4e20', false, 1]],
    ['eth_getLogs', [{ blockHash: '0xabc' }]],
    ['eth_getLogs', [{ blockHash: `${HASH}"` }]],
    ['eth_getLogs', [{ blockHash: HASH, address: '0x1' }]],
    ['eth_getLogs', [{ blockHash: HASH }, 1]],
    ['eth_getLogs', [{ fromBlock: '0x4e1e', toBlock: '0x4e20' }]],
    ['eth_getLogs', [{ fromBlock: '0x4e1e' }]],
    ['eth_getLogs', []],
    ['eth_getLogs', [null]],
    ['eth_call', [{}, '0x4e20']],
    ['eth_getBalance', ['0xabc', '0x4e20']]
  ])('keeps %s %j on the main node', (method, params) => {
    expect(isLiveRequest({ id: 1, method, params }, HEAD)).toBe(false);
  });

  it('keeps notifications and object params on the main node', () => {
    const params = ['0x4e20', false];
    expect(
      isLiveRequest({ method: 'eth_getBlockByNumber', params }, HEAD)
    ).toBe(false);
    expect(
      isLiveRequest({ id: null, method: 'eth_getBlockByNumber', params }, HEAD)
    ).toBe(false);
    for (const id of [1.5, true, {}, [], 2 ** 53]) {
      expect(
        isLiveRequest({ id, method: 'eth_getBlockByNumber', params }, HEAD)
      ).toBe(false);
    }
    expect(
      isLiveRequest({ id: 'a', method: 'eth_getBlockByNumber', params }, HEAD)
    ).toBe(true);
    expect(
      isLiveRequest(
        { id: 1, method: 'eth_getLogs', params: { blockHash: HASH } },
        HEAD
      )
    ).toBe(false);
  });
});
