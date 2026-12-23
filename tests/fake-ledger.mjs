// An in-memory stand-in for the registry and the facilitator, following the contract's rules, so
// the publisher and crawler can be exercised over real HTTP without a network.
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Keypair, StrKey } from '@stellar/stellar-sdk';
import { createCrawler } from '../crawler/crawler.mjs';
import { createPublisherApp } from '../publisher/server.mjs';
import { listingFor, loadSite } from '../publisher/site.mjs';
import { openJournal } from '../src/journal.mjs';
import { NETWORK } from '../src/network.mjs';

export const siteFile = new URL('../publisher/site.json', import.meta.url);

export async function world({ faults = {}, crawler = {}, siteUrl = siteFile } = {}) {
  const publisher = Keypair.random().publicKey();
  const authors = Object.fromEntries(['author-a', 'author-b', 'author-c']
    .map((name) => [name, Keypair.random().publicKey()]));
  const site = await loadSite(siteUrl, { publisher, authors });
  const listings = new Map(site.pages.flatMap((page) => page.offers
    .map((offer) => [offer.listing, listingFor(site, page, offer)])));
  const balances = new Map();
  const receipts = [];
  const payments = [];
  const state = { ledger: 100, settleLost: false };

  const address = (listing, who) => StrKey.encodeContract(createHash('sha256').update(listing + who).digest());
  const registry = {
    getListing: async (id) => listings.get(id) ?? null,
    paymentAddress: async (id, who) => address(id, who),
    getReceipts: async (from, who, content) => receipts.filter((r) => r.publisher === from
      && r.crawler === who && r.content === content),
    tokenBalance: async (_token, who) => balances.get(who) ?? 0n,
    latestLedger: async () => state.ledger,
  };
  const issue = async (id, who) => {
    const listing = listings.get(id);
    const payTo = address(id, who);
    if (receipts.some((r) => r.listing === id && r.crawler === who)) throw new Error('AlreadyLicensed');
    if ((balances.get(payTo) ?? 0n) < BigInt(listing.price)) throw new Error('NotPaid');
    balances.set(payTo, balances.get(payTo) - BigInt(listing.price));
    receipts.push({ ...listing, crawler: who, listing: id, paymentAddress: payTo, ledger: state.ledger });
    return { hash: 'b'.repeat(64) };
  };
  const gateway = {
    requirements: async ({ payTo, price, extra }) => ({ scheme: 'exact', network: NETWORK, payTo,
      amount: price.amount, asset: price.asset, maxTimeoutSeconds: 120, extra }),
    verify: async () => ({ isValid: true }),
    settle: async (_payload, requirements) => {
      payments.push(requirements.payTo);
      balances.set(requirements.payTo, (balances.get(requirements.payTo) ?? 0n) + BigInt(requirements.amount));
      return { success: true, network: NETWORK, transaction: 'a'.repeat(64) };
    },
  };

  const dir = await mkdtemp(join(tmpdir(), 'crawl-test-'));
  const journal = await openJournal(join(dir, 'publisher.json'));
  const app = createPublisherApp({ site, registry, gateway, issue, journal, faults });
  const listener = app.listen(0, '127.0.0.1');
  await once(listener, 'listening');
  const origin = `http://127.0.0.1:${listener.address().port}`;

  const keypair = Keypair.random();
  const crawlerJournal = await openJournal(join(dir, 'crawler.json'));
  const makeCrawler = (options = {}) => createCrawler({
    keypair, publisher, registry, issue, journal: crawlerJournal,
    pay: async (required) => ({ x402Version: 2, accepted: required.accepts[0], payload: { transaction: 'signed' } }),
    expiry: () => state.ledger + 24, ...crawler, ...options,
  });

  return { site, publisher, origin, registry, issue, journal, crawlerJournal, keypair, payments,
    receipts, balances, state, listings, address, crawler: makeCrawler(), makeCrawler,
    close: () => new Promise((resolve) => { listener.closeAllConnections(); listener.close(resolve); }) };
}
