import express from 'express';
import proxy from 'express-http-proxy';
import { REQUEST_TIMEOUT } from './constants';
import checkApiKey from './middlewares/checkApiKey';
import processGraphql from './middlewares/processGraphql';
import serveLight from './middlewares/serveLight';
import setGraphqlUrl from './middlewares/setGraphqlUrl';
import setNode from './middlewares/setNode';
import subgraphErrorHandler from './middlewares/subgraphErrorHandler';
import validateJsonRpc from './middlewares/validateJsonRpc';
import withCachedChainId from './middlewares/withCachedChainId';

const router = express.Router();

router.post(
  ['/delegation/:network', '/subgraph/:network/:subgraph'],
  setGraphqlUrl,
  processGraphql,
  subgraphErrorHandler
);

router.use(
  /^\/([^\/]+)$/,
  validateJsonRpc,
  checkApiKey,
  withCachedChainId,
  setNode,
  serveLight,
  proxy((req: any) => req._node.url, {
    timeout: REQUEST_TIMEOUT,
    memoizeHost: false,
    proxyReqPathResolver: (req: any) => req._node.path,
    proxyReqOptDecorator: (proxyReqOpts: any, srcReq: any) => {
      // The caller's key is for brovider only, never for a provider
      delete proxyReqOpts.headers['x-api-key'];
      return {
        ...proxyReqOpts,
        headers: { ...proxyReqOpts.headers, ...srcReq._node.headers }
      };
    }
  })
);

export default router;
