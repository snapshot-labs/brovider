import { NextFunction, Request, Response } from 'express';
import { subgraphs } from '../constants';
import { SubgraphError } from '../errors/SubgraphError';

export default function setGraphqlUrl(
  req: Request<{ network: string; subgraph?: string }>,
  _res: Response,
  next: NextFunction
) {
  const network = req.params.network;
  const subgraph = req.params.subgraph;

  const isDelegation = !subgraph;
  const type = isDelegation ? 'delegation' : 'subgraph';

  const url = Object.hasOwn(subgraphs[type], network)
    ? subgraphs[type][network]
    : undefined;
  if (!url) {
    return next(new SubgraphError('Invalid network', 400));
  }
  // The id becomes a part of the gateway path, next to our API key
  if (subgraph && !/^[A-Za-z0-9_-]+$/.test(subgraph)) {
    return next(new SubgraphError('Invalid subgraph', 400));
  }

  (req as any)._subgraph_url = { url: isDelegation ? url : url + subgraph };

  next();
}
