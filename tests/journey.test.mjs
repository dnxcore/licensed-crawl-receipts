import assert from 'node:assert/strict';
import { test } from 'node:test';
import { decodePaymentRequiredHeader, encodePaymentSignatureHeader } from '@x402/core/http';
import { datasetRows } from '../crawler/crawler.mjs';
import { reconcileSales } from '../publisher/reconcile.mjs';
import { STATUS, checkDataset, summarize } from '../src/check.mjs';
import { USE } from '../src/rsl.mjs';
import { world } from './fake-ledger.mjs';

const statuses = (outcomes) => outcomes.map((o) => o.status);
const trains = (w) => w.receipts.map((r) => Boolean(r.uses & USE['ai-train']));

test('a page is refused with HTTP 402 and an offer payable to the crawler’s own address', async (t) => {
  const w = await world();
  t.after(w.close);
  const url = `${w.origin}/pages/tide-pools?crawler=${w.keypair.publicKey()}`;
  const response = await fetch(url);
  assert.equal(response.status, 402);
  assert.match(response.headers.get('link'), /tide-pools\.xml>; rel="license"/);
  const { accepts } = decodePaymentRequiredHeader(response.headers.get('payment-required'));
  assert.deepEqual(accepts.map((a) => a.amount), ['100000', '300000']);
  assert.equal(accepts[0].payTo, w.address(w.site.pages[0].offers[0].listing, w.keypair.publicKey()));
  assert.doesNotMatch(await response.text(), /Barnacles/);
  assert.equal((await fetch(`${w.origin}/pages/tide-pools`)).status, 400);
});

test('the crawler buys every page once and the dataset check tells them apart', async (t) => {
  const w = await world({ crawler: { prefer: 'training' } });
  t.after(w.close);
  assert.deepEqual(statuses(await w.crawler.crawl(w.origin)), ['bought', 'bought', 'bought', 'bought']);
  assert.deepEqual(trains(w), [true, false, true, false]);
  assert.deepEqual(statuses(await w.crawler.crawl(w.origin)), ['held', 'held', 'held', 'held']);
  assert.equal(w.payments.length, 4);

  const rows = datasetRows(w.crawlerJournal, w.keypair.publicKey());
  const tampered = { ...rows[0], id: 'tampered', content: `${rows[0].content} ` };
  const unpaid = { ...rows[0], id: 'unpaid', content: 'never bought' };
  const otherTerms = { ...rows[1], id: 'other-terms', rsl: rows[1].rsl.replace('ai-train', 'search') };
  const results = await checkDataset([...rows, tampered, unpaid, otherTerms, { id: 'broken' }, null],
    { publishers: [w.publisher], getReceipts: w.registry.getReceipts });
  assert.deepEqual(results.map((r) => r.status), [STATUS.LICENSED, STATUS.CRAWL_ONLY, STATUS.LICENSED,
    STATUS.CRAWL_ONLY, STATUS.NO_RECEIPT, STATUS.NO_RECEIPT, STATUS.TERMS_MISMATCH,
    STATUS.INVALID_ROW, STATUS.INVALID_ROW]);
  assert.equal(summarize(results).CRAWL_ONLY, 2);
});

test('receipts from a publisher the auditor does not trust count for nothing', async (t) => {
  const w = await world();
  t.after(w.close);
  await w.crawler.crawl(w.origin);
  const stranger = `G${'B'.repeat(55)}`;
  const results = await checkDataset(datasetRows(w.crawlerJournal, w.keypair.publicKey()),
    { publishers: [stranger], getReceipts: w.registry.getReceipts });
  assert.deepEqual(new Set(results.map((r) => r.status)), new Set([STATUS.NO_RECEIPT]));
});

test('a ledger that cannot be read is UNAVAILABLE, never "no receipt"', async () => {
  const [result] = await checkDataset([{ content: 'x', licensee: `G${'A'.repeat(55)}` }],
    { publishers: ['p'], getReceipts: async () => { throw new Error('timeout'); } });
  assert.equal(result.status, STATUS.UNAVAILABLE);
});

test('a lost reply is reconciled without paying again', async (t) => {
  const w = await world();
  t.after(w.close);
  const lossy = w.makeCrawler({ dropReply: (url) => url.endsWith('/sourdough') });
  assert.deepEqual(statuses(await lossy.crawl(w.origin)), ['bought', 'pending', 'bought', 'bought']);
  assert.equal(datasetRows(w.crawlerJournal, w.keypair.publicKey()).length, 3);
  assert.deepEqual(statuses(await w.crawler.crawl(w.origin)), ['held', 'collected', 'held', 'held']);
  assert.equal(w.payments.length, 4);
});

test('when the publisher stops after being paid, the crawler claims the receipt itself', async (t) => {
  const faults = { skipIssue: () => true };
  const w = await world({ faults });
  t.after(w.close);
  const url = `${w.origin}/pages/sourdough`;
  assert.equal((await w.crawler.buyPage(url)).status, 'pending');
  assert.equal(w.receipts.length, 0);
  assert.equal((await w.crawler.buyPage(url)).status, 'collected');
  assert.equal(w.receipts.length, 1);
  assert.equal(w.payments.length, 1);
});

test('a publisher that moved is collected again for free and appears once in the dataset', async (t) => {
  const w = await world();
  t.after(w.close);
  await w.crawler.crawl(w.origin);
  const moved = w.origin.replace('127.0.0.1', 'localhost');
  assert.deepEqual(statuses(await w.crawler.crawl(moved)), ['collected', 'collected', 'collected', 'collected']);
  assert.equal(w.payments.length, 4);
  assert.equal(datasetRows(w.crawlerJournal, w.keypair.publicKey()).length, 4);
});

test('the publisher’s reconcile writes receipts that are still missing', async (t) => {
  const faults = { skipIssue: () => true };
  const w = await world({ faults });
  t.after(w.close);
  await w.crawler.buyPage(`${w.origin}/pages/sourdough`);
  const results = await reconcileSales({ registry: w.registry, journal: w.journal, site: w.site, issue: w.issue });
  assert.deepEqual(results.map((r) => r.outcome), ['ISSUED_NOW']);
  assert.equal(w.receipts.length, 1);
  assert.deepEqual(await reconcileSales({ registry: w.registry, journal: w.journal, site: w.site, issue: w.issue }), []);
});

test('a payment that might still land is not repeated; an expired one is', async (t) => {
  const w = await world();
  t.after(w.close);
  const url = `${w.origin}/pages/sourdough`;
  let offline = true;
  const flaky = w.makeCrawler({ fetchImpl: (target, options) => (offline && options.headers['payment-signature']
    ? Promise.reject(new Error('connection refused')) : fetch(target, options)) });
  assert.equal((await flaky.buyPage(url)).status, 'pending');
  offline = false;
  const waiting = await flaky.buyPage(url);
  assert.equal(waiting.status, 'pending');
  assert.match(waiting.reason, /can still land/);
  assert.equal(w.payments.length, 0);
  w.state.ledger += 25;
  assert.equal((await flaky.buyPage(url)).status, 'bought');
  assert.equal(w.payments.length, 1);
});

test('the crawler will not pay an address the registry does not derive', async (t) => {
  const w = await world();
  t.after(w.close);
  const honest = w.registry.paymentAddress;
  // The publisher offers some other address; the crawler's own registry read disagrees.
  const crawler = w.makeCrawler({ registry: { ...w.registry,
    paymentAddress: async (listing, who) => honest(listing, `${who}x`) } });
  assert.equal((await crawler.buyPage(`${w.origin}/pages/sourdough`)).status, 'skipped');
  assert.equal(w.payments.length, 0);
});

test('the crawler keeps to its price limit', async (t) => {
  const w = await world({ crawler: { maxPrice: 100_000n } });
  t.after(w.close);
  assert.deepEqual(statuses(await w.crawler.crawl(w.origin)), ['bought', 'skipped', 'bought', 'bought']);
});

test('nobody else can collect a paid page, and a held licence is never charged twice', async (t) => {
  const w = await world();
  t.after(w.close);
  await w.crawler.crawl(w.origin);
  const page = w.site.pages[1];
  const url = `${w.origin}${page.path}?crawler=${w.keypair.publicKey()}`;
  const forged = await fetch(url, { headers: { 'x-crawler-proof': Buffer.alloc(64).toString('base64'),
    'x-crawler-timestamp': String(Math.floor(Date.now() / 1000)) } });
  assert.equal(forged.status, 401);
  assert.equal((await fetch(url)).status, 402);

  const first = decodePaymentRequiredHeader((await fetch(url)).headers.get('payment-required'));
  const again = await fetch(url, { headers: { 'payment-signature': encodePaymentSignatureHeader(
    { x402Version: 2, accepted: first.accepts[0], payload: {} }) } });
  assert.equal(again.status, 409);
  assert.equal(w.payments.length, 4);
});
