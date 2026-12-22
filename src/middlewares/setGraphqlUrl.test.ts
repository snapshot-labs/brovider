import { NextFunction, Request, Response } from 'express';
import setGraphqlUrl from './setGraphqlUrl';

function run(network: string, subgraph?: string) {
  const next = jest.fn();
  const req = { params: { network, subgraph } } as unknown as Request<{
    network: string;
    subgraph?: string;
  }>;

  setGraphqlUrl(req, {} as Response, next as NextFunction);
  expect(next).toHaveBeenCalledTimes(1);

  return { url: (req as any)._subgraph_url?.url, error: next.mock.calls[0][0] };
}

describe('setGraphqlUrl', () => {
  it('builds the address of a subgraph from its id', () => {
    const { url, error } = run('mainnet', 'Qm-abc_123');

    expect(error).toBeUndefined();
    expect(url).toMatch(/\/subgraphs\/id\/Qm-abc_123$/);
  });

  it('builds the address of the delegation subgraph', () => {
    const { url, error } = run('1');

    expect(error).toBeUndefined();
    expect(url).toMatch(/\/subgraphs\/id\/[A-Za-z0-9]+$/);
  });

  it.each(['2', 'toString', '__proto__'])('refuses the network %s', network => {
    for (const subgraph of [undefined, 'abc']) {
      const { url, error } = run(network, subgraph);

      expect(url).toBeUndefined();
      expect(error).toMatchObject({
        message: 'Invalid network',
        statusCode: 400
      });
    }
  });

  it.each(['a/b', 'x/../../nope', '..', 'a?b', 'a#b', 'a b', 'a%2Fb', 'é'])(
    'refuses the id %s, which would change the gateway path',
    subgraph => {
      const { url, error } = run('mainnet', subgraph);

      expect(url).toBeUndefined();
      expect(error).toMatchObject({
        message: 'Invalid subgraph',
        statusCode: 400
      });
    }
  );
});
