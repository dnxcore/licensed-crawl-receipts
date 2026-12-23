// Buys every page of a publisher and writes what it received to a dataset file.
//
//   npm run crawl                        cheapest licence of each page
//   npm run crawl -- --train             a training licence where one is offered
//   npm run crawl -- --max 0.02          refuse anything dearer, in USDC
//   npm run crawl -- --drop-reply SLUG   rehearse a lost reply; run again to reconcile
//
// Running it again never pays twice: earlier payments are reconciled on the ledger first.
import { mkdir, writeFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { x402Client } from '@x402/core/client';
import { createEd25519Signer } from '@x402/stellar';
import { ExactStellarScheme } from '@x402/stellar/exact/client';
import { connect } from '../src/chain.mjs';
import { openJournal } from '../src/journal.mjs';
import { DECIMALS, NETWORK, formatUsdc } from '../src/network.mjs';
import { createCrawler, datasetRows } from '../crawler/crawler.mjs';
import { issuer, loadKeys, ownDeployment, registryFor, stateDir, statePath } from './common.mjs';

export async function runCrawl({ url = 'http://127.0.0.1:4500', train = false, max = '0.10', dropReply,
  log = console.log } = {}) {
  const deployment = await ownDeployment();
  const keys = await loadKeys();
  const server = await connect();
  const x402 = new x402Client().register(NETWORK, new ExactStellarScheme(createEd25519Signer(keys.crawler.secret(), NETWORK)));
  const journal = await openJournal(statePath(`${deployment.registry}/crawler.json`));
  const crawler = createCrawler({
    keypair: keys.crawler, publisher: deployment.publisher, registry: registryFor(deployment, server),
    pay: (required) => x402.createPaymentPayload(required),
    issue: issuer(server, keys.crawler, deployment.registry),
    journal, prefer: train ? 'training' : 'cheapest',
    maxPrice: BigInt(Math.round(Number(max) * 10 ** DECIMALS)),
    dropReply: (pageUrl) => Boolean(dropReply) && pageUrl.endsWith(`/${dropReply}`), log,
  });
  const outcomes = await crawler.crawl(url);
  const rows = datasetRows(journal, keys.crawler.publicKey());
  const output = statePath('dataset.jsonl');
  await mkdir(stateDir(), { recursive: true });
  await writeFile(output, rows.map((row) => `${JSON.stringify(row)}\n`).join(''));
  const spent = outcomes.filter((o) => o.status === 'bought').reduce((sum, o) => sum + BigInt(o.receipt.price), 0n);
  log(`\n${rows.length} pages in ${output}; ${formatUsdc(spent)} USDC of pages collected this run`);
  return { outcomes, rows, output };
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { values } = parseArgs({ options: { url: { type: 'string' }, train: { type: 'boolean' },
    max: { type: 'string' }, 'drop-reply': { type: 'string' } } });
  const { outcomes } = await runCrawl({ url: values.url, train: values.train, max: values.max,
    dropReply: values['drop-reply'] });
  if (outcomes.some((o) => o.status === 'failed' || o.status === 'pending')) process.exitCode = 1;
}
