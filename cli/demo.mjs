// The whole thing on Stellar Testnet in one command: deploy, sell four pages over x402 with two
// interrupted settlements, reconcile them, and check the resulting dataset.
//
//   npm run demo                         use your deployment, or make one
//   npm run demo -- --fresh              start from a new registry
//   npm run demo -- --fresh --publish    maintainer: also rewrite deployments/ and examples/
import { mkdir, writeFile } from 'node:fs/promises';
import { parseArgs } from 'node:util';
import { connect, invoke } from '../src/chain.mjs';
import { checkDataset, summarize } from '../src/check.mjs';
import { openJournal } from '../src/journal.mjs';
import { explorer } from '../src/network.mjs';
import { scAddress, scBytes } from '../src/registry.mjs';
import { PUBLISHED, file, loadKeys, ownDeployment, readJson, registryFor, statePath, writeJson } from './common.mjs';
import { runCrawl } from './crawl.mjs';
import { startPublisher } from './publisher.mjs';
import { setup } from './setup.mjs';

const { values } = parseArgs({ options: { fresh: { type: 'boolean' }, publish: { type: 'boolean' } } });
const step = (title) => console.log(`\n== ${title}`);

step('1. Contracts, accounts and page offers');
await setup({ fresh: values.fresh, publish: values.publish });
const deployment = await ownDeployment();

step('2. The publisher starts. For one page it will take the money and stop before the receipt');
const publisher = await startPublisher({ port: 0, faults: { skipIssue: (slug) => slug === 'sourdough' } });
try {
  const probe = await fetch(`${publisher.url}/pages/tide-pools?crawler=${deployment.crawler}`);
  console.log(`GET /pages/tide-pools -> HTTP ${probe.status}, offers: ${(await probe.json()).accepts
    .map((o) => `${o.amount} units to ${o.payTo.slice(0, 8)}… (${o.extra.uses.join(' ')})`).join(' | ')}`);

  step('3. The crawler buys every page over x402 (the reply for city-bees gets lost on the way)');
  await runCrawl({ url: publisher.url, train: true, dropReply: 'city-bees' });

  step('4. Run the crawler again: it reconciles on the ledger and pays nothing twice');
  const { rows } = await runCrawl({ url: publisher.url, train: true });

  step('5. Check a dataset: the crawl output, one altered page and one page nobody paid for');
  const altered = { ...rows.find((r) => r.id === '/pages/tide-pools'), id: 'tide-pools-altered' };
  altered.content = altered.content.replace('Twice a day', 'Once a day');
  const unpaid = { id: 'scraped-elsewhere', content: 'A page that was copied without paying.\n',
    licensee: deployment.crawler };
  const dataset = [...rows, altered, unpaid];
  const registry = registryFor(deployment, await connect());
  const results = await checkDataset(dataset, { publishers: [deployment.publisher], getReceipts: registry.getReceipts });
  for (const { id, status } of results) console.log(`  ${status.padEnd(14)} ${id}`);
  console.log(`  ${JSON.stringify(summarize(results))}`);
  const expected = { LICENSED: 2, CRAWL_ONLY: 2, NO_RECEIPT: 2 };
  if (Object.entries(expected).some(([status, n]) => summarize(results)[status] !== n)) {
    throw new Error(`expected ${JSON.stringify(expected)}`);
  }
  const text = dataset.map((row) => `${JSON.stringify(row)}\n`).join('');
  await mkdir(statePath(''), { recursive: true });
  await writeFile(statePath('demo-dataset.jsonl'), text);

  step('6. What happened on the ledger');
  const sold = await openJournal(statePath(`${deployment.registry}/publisher.json`));
  const bought = await openJournal(statePath(`${deployment.registry}/crawler.json`));
  const sales = sold.all().map(([, sale]) => {
    const own = bought.get(`${publisher.url}/pages/${sale.page}`);
    return { page: sale.page, listing: sale.listing, paymentAddress: sale.payTo, price: sale.price,
      paymentTx: sale.paymentTx, receiptTx: sale.issueTx ?? own?.issueTx,
      issuedBy: sale.page === 'sourdough' ? 'crawler' : 'publisher' };
  });
  for (const sale of sales) {
    console.log(`  ${sale.page}\n    payment ${explorer.tx(sale.paymentTx)}\n    receipt ${explorer.tx(sale.receiptTx)}`);
  }
  if (values.publish) {
    // The published evidence should outlast the judging period.
    const signer = (await loadKeys()).publisher;
    for (const sale of sales) {
      await invoke(await connect(), signer, deployment.registry, 'extend',
        [scBytes(sale.listing), scAddress(deployment.crawler)], `extend ${sale.page}`);
    }
    await writeFile(file('examples/dataset.jsonl'), text);
    await writeJson(file('examples/expected.json'), Object.fromEntries(results.map((r) => [r.id, r.status])));
    await writeJson(file(PUBLISHED), { ...(await readJson(file(PUBLISHED))), sales });
    console.log('\nWrote deployments/testnet.json and examples/.');
  }
  console.log(`\nDone. Registry ${explorer.contract(deployment.registry)}\nDataset: ${statePath('demo-dataset.jsonl')}`);
} finally {
  await publisher.close();
}
