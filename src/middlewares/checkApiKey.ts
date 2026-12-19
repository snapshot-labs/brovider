import { Keycard } from '@snapshot-labs/keycard';
import { NextFunction, Request, Response } from 'express';

export const keycard = new Keycard({
  app: 'brovider',
  secret: process.env.KEYCARD_SECRET,
  URL: process.env.KEYCARD_URL
});

/**
 * Checks the Keycard API key of a request, sent as an `x-api-key` header or an
 * `apiKey` query parameter, and counts it. A request without a key is served
 * as before. A wrong or deleted key gets a 401. Before Keycard answered once,
 * keys are served without a check, so a Keycard outage never stops the RPC.
 *
 * Sets `res.locals.key` (none, unverified, service or external) and, for a
 * key of our own services, `res.locals.client` to the key's name.
 */
export default function checkApiKey(
  req: Request,
  res: Response,
  next: NextFunction
) {
  const value = req.get('x-api-key') ?? req.query.apiKey;
  res.locals.key = 'none';
  if (!value) return next();
  if (!keycard.configured) {
    res.locals.key = 'unverified';
    return next();
  }

  const { valid, name, admin } = keycard.logReq(value as string);
  if (!valid) {
    const { jsonrpc, id } = req.body;
    return res
      .status(401)
      .json({ jsonrpc, id, error: { code: 401, message: 'Invalid API key' } });
  }

  res.locals.key = admin ? 'service' : 'external';
  if (admin) res.locals.client = name;
  next();
}
