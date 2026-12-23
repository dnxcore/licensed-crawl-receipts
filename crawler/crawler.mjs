// A paying crawler. It reads each page's RSL licence, checks the offer against the registry, pays
// once over x402, and keeps what it received. A payment whose outcome is unknown is never repeated:
// it is reconciled against the ledger first.
import { Transaction } from '@stellar/stellar-sdk';
import { decodePaymentRequiredHeader, decodePaymentResponseHeader,
  encodePaymentSignatureHeader } from '@x402/core/http';
import { sha256Hex } from '../src/hash.mjs';
import { NETWORK, PASSPHRASE, USDC_SAC, formatUsdc } from '../src/network.mjs';
import { redeemMessage } from '../src/proof.mjs';
import { listingId } from '../src/registry.mjs';
import { USE, licensesFor, useNames } from '../src/rsl.mjs';

/** The last ledger in which the signed authorization can still be used. */
export function authorizationExpiry(payload) {
  const tx = new Transaction(payload.payload.transaction, PASSPHRASE);
  return Math.max(...tx.operations[0].auth.map((entry) => entry.credentials.value.signatureExpirationLedger));
}

/** The publisher's stated reason for refusing a payment, if it gave one. */
function refusal(response) {
  try {
    const { error } = decodePaymentRequiredHeader(response.headers.get('payment-required'));
    return typeof error === 'string' ? ` (${error.slice(0, 200)})` : '';
  } catch {
    return '';
  }
}

/**
 * @param keypair    the crawler's account: licences are issued to it
 * @param publisher  the publisher address the crawler trusts
 * @param registry   reads from src/registry.mjs
 * @param pay        (paymentRequired) => x402 payment payload
 * @param issue      (listing, crawler) => { hash }, used only to rescue a paid but unreceipted page
 * @param journal    durable record of what has been paid, keyed by page URL
 * @param prefer     'training' buys a training licence where one is offered; 'cheapest' does not
 * @param maxPrice   refuse anything dearer, in USDC base units
 * @param dropReply  fault injection: (url) => true loses the publisher's reply to that payment
 */
export function createCrawler({ keypair, publisher, registry, pay, issue, journal, prefer = 'cheapest',
  maxPrice = 1_000_000n, dropReply = () => false, expiry = authorizationExpiry, fetchImpl = fetch, log = () => {} }) {
  const crawler = keypair.publicKey();
  const pageUrl = (url) => `${url}?crawler=${crawler}`;
  const get = (url, headers = {}) => fetchImpl(url, { headers, redirect: 'error', signal: AbortSignal.timeout(180_000) });

  async function fetchLicense(header) {
    const link = /<([^>]+)>\s*;[^,]*rel="license"/.exec(header ?? '')?.[1];
    if (!link) throw new Error('the publisher did not link an RSL licence');
    const response = await get(link);
    if (!response.ok) throw new Error(`the licence could not be read (HTTP ${response.status})`);
    return response.text();
  }

  /** An offer is payable only if the RSL document and the registry both agree with it. */
  async function vet(offer, url, rsl, licenses) {
    const license = licenses[offer.extra?.license];
    if (offer.scheme !== 'exact' || offer.network !== NETWORK || offer.asset !== USDC_SAC) return null;
    if (!license?.supported || license.price !== offer.amount) return null;
    const listing = await registry.getListing(offer.extra.listing);
    if (!listing || listing.publisher !== publisher || listing.license !== license.index
        || listing.terms !== await sha256Hex(rsl) || listing.uses !== license.uses
        || listing.price !== license.price) return null;
    const id = await listingId(listing);
    if (id !== offer.extra.listing || await registry.paymentAddress(id, crawler) !== offer.payTo) return null;
    return { offer, listing, id, uses: license.uses, price: BigInt(license.price) };
  }

  function choose(candidates) {
    const affordable = candidates.filter((c) => c.price <= maxPrice).sort((a, b) => Number(a.price - b.price));
    if (prefer === 'training') {
      return affordable.find((c) => c.uses & USE['ai-train']) ?? affordable[0];
    }
    return affordable[0];
  }

  async function proofHeaders(url) {
    const { host, pathname } = new URL(url);
    const timestamp = Math.floor(Date.now() / 1000);
    const message = redeemMessage({ host, path: pathname, crawler, timestamp });
    return { 'x-crawler-timestamp': String(timestamp),
      'x-crawler-proof': Buffer.from(keypair.sign(Buffer.from(message))).toString('base64') };
  }

  /** Check what arrived against the ledger, then record it as ours. */
  async function keep(url, entry, response) {
    const body = Buffer.from(await response.arrayBuffer());
    const content = await sha256Hex(body);
    if (content !== entry.content) throw new Error('the publisher sent different bytes from the ones it listed');
    const receipts = await registry.getReceipts(publisher, crawler, content);
    const receipt = receipts.find((r) => r.listing === entry.listing);
    if (!receipt) throw new Error('page delivered without an on-chain receipt');
    const issueTx = response.headers.get('x-licence-issue-tx') ?? entry.issueTx;
    await journal.put(url, { status: 'DONE', body: body.toString('utf8'), receipt, issueTx });
    return { url, status: 'bought', receipt };
  }

  async function redeem(url, entry) {
    const response = await get(pageUrl(url) + `&license=${entry.license}`, await proofHeaders(url));
    if (response.status !== 200) return null;
    return { ...await keep(url, entry, response), status: 'collected' };
  }

  /** Settle what happened to an earlier payment before doing anything else with this page. */
  async function reconcile(url, entry) {
    const receipts = await registry.getReceipts(publisher, crawler, entry.content);
    const receipted = receipts.some((r) => r.listing === entry.listing);
    const funded = !receipted && await registry.tokenBalance(USDC_SAC, entry.payTo) >= BigInt(entry.price);
    if (receipted || funded) {
      log(receipted ? '  already receipted: collecting the page without paying again'
        : '  paid but not receipted: asking the publisher to finish');
      let outcome = await redeem(url, entry).catch(() => null);
      if (!outcome && funded && issue) {
        log('  publisher did not finish: issuing the receipt ourselves');
        const { hash } = await issue(entry.listing, crawler);
        await journal.put(url, { issueTx: hash });
        outcome = await redeem(url, { ...entry, issueTx: hash });
      }
      return outcome ?? { url, status: 'pending', reason: 'paid; the publisher has not delivered yet' };
    }
    if (await registry.latestLedger() <= entry.expirationLedger) {
      return { url, status: 'pending',
        reason: `the signed payment can still land until ledger ${entry.expirationLedger}; not paying again yet` };
    }
    log('  the earlier payment expired without reaching the ledger: safe to buy again');
    await journal.remove(url);
    return null;
  }

  async function buyPage(url) {
    const earlier = journal.get(url);
    if (earlier?.status === 'DONE') return { url, status: 'held', receipt: earlier.receipt };
    if (earlier) {
      const outcome = await reconcile(url, earlier);
      if (outcome) return outcome;
    }

    const probe = await get(pageUrl(url));
    const header = probe.headers.get('payment-required');
    if (probe.status !== 402 || !header) throw new Error(`expected HTTP 402, got ${probe.status}`);
    const paymentRequired = decodePaymentRequiredHeader(header);
    const rsl = await fetchLicense(probe.headers.get('link'));
    const licenses = licensesFor(rsl, new URL(url).pathname);
    const vetted = [];
    for (const offer of paymentRequired.accepts) {
      const checked = await vet(offer, url, rsl, licenses);
      if (checked) vetted.push(checked);
    }
    const chosen = choose(vetted);
    if (!chosen) return { url, status: 'skipped', reason: 'no offer passed the licence, registry and price checks' };
    const entry = { listing: chosen.id, license: chosen.listing.license, content: chosen.listing.content,
      payTo: chosen.offer.payTo, price: chosen.listing.price, uses: chosen.uses, rsl };

    if ((await registry.getReceipts(publisher, crawler, entry.content)).some((r) => r.listing === entry.listing)) {
      await journal.put(url, { ...entry, status: 'PAID' });
      return await redeem(url, entry) ?? { url, status: 'pending', reason: 'licence held but not delivered' };
    }

    log(`  402: ${formatUsdc(chosen.price)} USDC for ${useNames(chosen.uses).join(', ')}`);
    const payload = await pay({ ...paymentRequired, accepts: [chosen.offer] });
    // Written before the payment leaves, so a crash cannot lose track of it.
    await journal.put(url, { ...entry, status: 'SENDING', expirationLedger: expiry(payload) });
    let response;
    try {
      response = await get(pageUrl(url) + `&license=${entry.license}`,
        { 'payment-signature': encodePaymentSignatureHeader(payload) });
      if (dropReply(url)) throw new Error('fault injection: the reply to the payment was lost');
    } catch (error) {
      return { url, status: 'pending', reason: `${error.message}; run again to reconcile` };
    }
    const settled = response.headers.get('payment-response');
    if (settled) await journal.put(url, { paymentTx: decodePaymentResponseHeader(settled).transaction });
    if (response.status !== 200) {
      return { url, status: 'pending', reason: `HTTP ${response.status}${refusal(response)}; run again to reconcile` };
    }
    return keep(url, journal.get(url), response);
  }

  return {
    async crawl(origin) {
      const index = await (await get(`${origin}/pages`)).json();
      const outcomes = [];
      for (const { url } of index.pages) {
        log(url);
        try {
          const outcome = await buyPage(url);
          log(`  ${outcome.status}${outcome.reason ? `: ${outcome.reason}` : ''}`);
          outcomes.push(outcome);
        } catch (error) {
          log(`  failed: ${error.message}`);
          outcomes.push({ url, status: 'failed', reason: error.message });
        }
      }
      return outcomes;
    },
    buyPage,
  };
}

/**
 * The dataset this crawler holds: one row per licence, with what proves it. The same licence can be
 * journalled under more than one URL (the publisher moved), so the latest copy wins.
 */
export function datasetRows(journal, crawler) {
  const rows = new Map();
  for (const [url, entry] of journal.all()) {
    if (entry.status !== 'DONE') continue;
    const earlier = rows.get(entry.listing);
    rows.set(entry.listing, { id: new URL(url).pathname, url, content: entry.body, licensee: crawler,
      rsl: entry.rsl, payment_tx: entry.paymentTx ?? earlier?.payment_tx,
      receipt_tx: entry.issueTx ?? earlier?.receipt_tx });
  }
  return [...rows.values()];
}
