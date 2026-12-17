import { afterAll, beforeAll } from 'bun:test';
import db from '../src/helpers/db';
import { nodes, run, stop } from '../src/helpers/nodes';
import { sleep } from '../src/helpers/utils';

const NODES = [
  { network: '1', url: 'https://ethereum-rpc.publicnode.com' },
  { network: '10', url: 'https://mainnet.optimism.io' },
  { network: '56', url: 'https://bsc-dataseed.binance.org' },
  { network: '137', url: 'https://polygon-rpc.com' },
  { network: '8453', url: 'https://mainnet.base.org' },
  { network: '42161', url: 'https://arb1.arbitrum.io/rpc' },
  { network: '11001100', url: 'invalid-url' }
];

// Preloaded by `bun test --isolate`: runs before and after every test file
beforeAll(async () => {
  const { name } = await db.one('SELECT current_database() AS name');
  if (name !== 'brovider_test') {
    throw new Error(
      `Expected test database 'brovider_test', but connected to '${name}'`
    );
  }

  await db.none('DROP TABLE IF EXISTS nodes, providers CASCADE');
  await db.none(
    await Bun.file(`${import.meta.dir}/../src/helpers/schema.sql`).text()
  );
  for (const { network, url } of NODES) {
    await db.none('INSERT INTO nodes (network, url, main) VALUES ($1, $2, 1)', [
      network,
      url
    ]);
  }

  run();
  while (!Object.keys(nodes).length) await sleep(10);
});

afterAll(stop);
