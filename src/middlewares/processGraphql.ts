import { NextFunction, Request, Response } from 'express';
import { Kind, parse, print } from 'graphql';
import { REQUEST_TIMEOUT } from '../constants';
import { SubgraphError } from '../errors/SubgraphError';
import { get, set } from '../helpers/aws';
import serve from '../helpers/requestDeduplicator';
import { fetchWithKeepAlive, sha256 } from '../helpers/utils';

const isCacheConfigured = !!process.env.AWS_REGION;

/**
 * The gateway address holds our API key, the errors of `fetch` name the address
 * they asked, and the gateway can write it back. The key is taken out of every
 * error and of every answer, before a caller, a log line or the cache gets it.
 */
function withoutKeys(text: string) {
  const keys = [
    process.env.SUBGRAPH_KEY,
    process.env.NON_RESTRICTED_SUBGRAPH_KEY
  ]
    // No key when a URL would keep nothing of it: it drops tabs and line breaks
    .filter((key): key is string => !!key?.replace(/[\t\n\r]/g, ''))
    // As it is set, and as an address has it
    .flatMap(key => [key, key.replace(/[\t\n\r]/g, '')]);
  // Each key once. A key that holds the other one is taken out first
  return [...new Set(keys)]
    .sort((a, b) => b.length - a.length)
    .reduce((out, key) => out.replaceAll(key, '<key>'), text);
}

export async function graphqlQuery(url: string, query: string, variables = {}) {
  try {
    return await askGateway(url, query, variables);
  } catch (err: any) {
    throw new Error(withoutKeys(String(err?.message ?? err)));
  }
}

async function askGateway(url: string, query: string, variables = {}) {
  const res = await fetchWithKeepAlive(url, {
    method: 'POST',
    headers: {
      Accept: 'application/json',
      'Content-Type': 'application/json'
    },
    timeout: REQUEST_TIMEOUT,
    body: JSON.stringify({ query, variables })
  });
  let responseData: any = withoutKeys(await res.text());
  try {
    responseData = JSON.parse(responseData);
  } catch {
    if (!res.ok) {
      throw new Error(`Unable to connect to ${url}, code: ${res.status}`);
    } else {
      throw new Error(`Text response: ${responseData}`);
    }
  }
  return responseData;
}

async function getCachedData(key: string) {
  return await get(key).catch(() => undefined);
}

async function setCachedData(key: string, data: any) {
  if (data?.data) {
    set(key, data).catch(() => {});
  }
}

export async function getData(
  url: string,
  query: string,
  variables = {},
  key: string,
  isCacheEnabled: boolean
) {
  if (isCacheEnabled) {
    const cachedData = await getCachedData(key);
    if (cachedData !== undefined) {
      return cachedData;
    }
  }

  const result = await graphqlQuery(url, query, variables);

  if (isCacheEnabled) {
    await setCachedData(key, result);
  }

  return result;
}

export default async function processGraphql(
  req: Request,
  res: Response,
  next: NextFunction
) {
  const subgraphUrl = (req as any)._subgraph_url.url;

  if (!req.body) {
    return next(new SubgraphError('No query provided', 400));
  }

  const { query, variables = {} } = req.body;

  let parsedQuery: any;
  try {
    parsedQuery = parse(query);
  } catch (err: any) {
    return next(new SubgraphError(`Query parse error: ${err.message}`, 400));
  }

  const normalizedQuery = print(parsedQuery);
  const cacheKey =
    variables && Object.keys(variables).length > 0
      ? sha256(`${subgraphUrl}:${normalizedQuery}:${JSON.stringify(variables)}`)
      : sha256(`${subgraphUrl}:${normalizedQuery}`);

  const operations = parsedQuery.definitions.filter(
    definition => definition.kind === Kind.OPERATION_DEFINITION
  );
  const operation = operations.length === 1 ? operations[0] : undefined;
  const getVariable = name =>
    variables !== null &&
    typeof variables === 'object' &&
    Object.hasOwn(variables, name)
      ? variables[name]
      : undefined;
  const hasValue = value =>
    value.kind === Kind.VARIABLE
      ? getVariable(value.name.value) != null
      : value.kind !== Kind.NULL;
  const isPinnedBlock = value => {
    if (value.kind === Kind.VARIABLE) {
      const block = getVariable(value.name.value);
      return (
        block !== null &&
        typeof block === 'object' &&
        (block.number != null || block.hash != null)
      );
    }
    return (
      value.kind === Kind.OBJECT &&
      value.fields.some(
        field =>
          (field.name.value === 'number' || field.name.value === 'hash') &&
          hasValue(field.value)
      )
    );
  };
  const shouldCache =
    isCacheConfigured &&
    !!operation &&
    operation.selectionSet.selections.every(
      selection =>
        selection.kind === Kind.FIELD &&
        selection.arguments.some(
          argument =>
            argument.name.value === 'block' && isPinnedBlock(argument.value)
        )
    );
  try {
    const result: any = await serve(cacheKey, getData, [
      subgraphUrl,
      normalizedQuery,
      variables,
      cacheKey,
      shouldCache
    ]);
    if (result.errors) {
      return next(SubgraphError.fromGraphQLResult(result, 400));
    }
    return res.json(result);
  } catch (err: any) {
    return next(err);
  }
}
