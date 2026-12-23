// The publisher: pages behind x402, paid per page into the registry's payment addresses, with the
// receipt written before the page is handed over.
import { Keypair, StrKey } from '@stellar/stellar-sdk';
import { decodePaymentSignatureHeader, encodePaymentRequiredHeader,
  encodePaymentResponseHeader } from '@x402/core/http';
import express from 'express';
import { USDC_SAC } from '../src/network.mjs';
import { redeemMessage } from '../src/proof.mjs';
import { useNames } from '../src/rsl.mjs';

const PROOF_WINDOW_SECONDS = 300;

function proofIsValid(req, crawler, now) {
  const signature = req.get('x-crawler-proof');
  const timestamp = Number(req.get('x-crawler-timestamp'));
  if (!signature || !Number.isInteger(timestamp)) return false;
  if (Math.abs(now() / 1000 - timestamp) > PROOF_WINDOW_SECONDS) return false;
  const message = redeemMessage({ host: req.get('host'), path: req.path, crawler, timestamp });
  try {
    return Keypair.fromPublicKey(crawler).verify(Buffer.from(message), Buffer.from(signature, 'base64'));
  } catch {
    return false;
  }
}

/**
 * @param site      from loadSite()
 * @param registry  reads: getReceipts, paymentAddress, tokenBalance
 * @param gateway   x402: requirements(), verify(), settle()
 * @param issue     (listing, crawler) => { hash }: writes the receipt on-chain
 * @param journal   a durable record of accepted payments
 * @param faults    { skipIssue: (slug) => true } rehearses a publisher that stops after being paid
 */
export function createPublisherApp({ site, registry, gateway, issue, journal, faults = {},
  now = Date.now, log = () => {} }) {
  const app = express();
  app.disable('x-powered-by');

  // One payment at a time: settlement and issuance each consume an account sequence number.
  let queue = Promise.resolve();
  const exclusively = (task) => {
    const result = queue.then(task);
    queue = result.catch(() => {});
    return result;
  };

  const origin = (req) => `${req.protocol}://${req.get('host')}`;
  const licenseUrl = (req, page) => `${origin(req)}/licenses/${page.slug}.xml`;
  const pageBySlug = (slug) => site.pages.find((page) => page.slug === slug);
  const receiptsFor = (page, crawler) => registry.getReceipts(site.publisher, crawler, page.content);

  app.get('/', (_req, res) => res.redirect('/pages'));
  app.get('/pages', (req, res) => res.json({
    publisher: site.publisher,
    name: site.name,
    pages: site.pages.map((page) => ({
      title: page.title,
      url: `${origin(req)}${page.path}`,
      license: licenseUrl(req, page),
      offers: page.offers.map(({ license, uses, price }) => ({ license, uses: useNames(uses), price })),
    })),
  }));
  app.get('/licenses/:slug.xml', (req, res) => {
    const page = pageBySlug(req.params.slug);
    if (!page) return res.status(404).json({ error: 'no such licence' });
    return res.type('application/rsl+xml').send(page.rsl);
  });

  async function requirementsFor(offers, crawler) {
    const list = [];
    for (const offer of offers) {
      list.push(await gateway.requirements({
        payTo: await registry.paymentAddress(offer.listing, crawler),
        price: { asset: USDC_SAC, amount: offer.price },
        extra: { license: offer.license, uses: useNames(offer.uses), listing: offer.listing },
      }));
    }
    return list;
  }

  function send(res, req, page) {
    res.set('Link', `<${licenseUrl(req, page)}>; rel="license"; type="application/rsl+xml"`);
    return res.type('text/markdown; charset=utf-8').send(page.body);
  }

  function demandPayment(res, req, page, accepts, error) {
    const paymentRequired = {
      x402Version: 2,
      error,
      resource: { url: `${origin(req)}${req.originalUrl}`, description: page.title, mimeType: 'text/markdown' },
      accepts,
    };
    res.set('Link', `<${licenseUrl(req, page)}>; rel="license"; type="application/rsl+xml"`);
    res.set('PAYMENT-REQUIRED', encodePaymentRequiredHeader(paymentRequired));
    return res.status(402).json(paymentRequired);
  }

  /** Write the receipt. Anyone may call issue, so "already written" is also success. */
  async function claim(page, listing, crawler) {
    try {
      if (faults.skipIssue?.(page.slug)) throw new Error('fault injection: publisher stopped before issuing');
      return { ok: true, issueTx: (await issue(listing, crawler)).hash };
    } catch (error) {
      const receipts = await receiptsFor(page, crawler).catch(() => []);
      if (receipts.some((receipt) => receipt.listing === listing)) return { ok: true };
      return { ok: false, error: error.message };
    }
  }

  async function redeem(req, res, page, offers, crawler) {
    const held = (await receiptsFor(page, crawler)).map((receipt) => receipt.listing);
    if (offers.some((offer) => held.includes(offer.listing))) return send(res, req, page);
    // Paid but never receipted (an interrupted settlement): finish it now.
    for (const offer of offers) {
      const payTo = await registry.paymentAddress(offer.listing, crawler);
      if (await registry.tokenBalance(USDC_SAC, payTo) < BigInt(offer.price)) continue;
      const claimed = await exclusively(() => claim(page, offer.listing, crawler));
      if (!claimed.ok) return res.status(503).json({ paid: true, listing: offer.listing, error: claimed.error });
      await journal.put(`${offer.listing}:${crawler}`, { status: 'ISSUED', issueTx: claimed.issueTx });
      if (claimed.issueTx) res.set('X-Licence-Issue-Tx', claimed.issueTx);
      return send(res, req, page);
    }
    return undefined;
  }

  async function sell(req, res, page, accepts, crawler) {
    let payload;
    try {
      payload = decodePaymentSignatureHeader(req.get('payment-signature'));
    } catch {
      return res.status(400).json({ error: 'PAYMENT-SIGNATURE is not a valid x402 payload' });
    }
    const chosen = accepts.find((offer) => offer.payTo === payload?.accepted?.payTo
      && offer.amount === payload.accepted.amount);
    if (!chosen) return demandPayment(res, req, page, accepts, 'the payment does not match an offer for this page');
    const { listing } = chosen.extra;

    return exclusively(async () => {
      // Never take money for a licence the crawler already holds.
      if ((await receiptsFor(page, crawler)).some((receipt) => receipt.listing === listing)) {
        return res.status(409).json({ error: 'licence already held: request again with a crawler proof' });
      }
      const verified = await gateway.verify(payload, chosen);
      if (!verified.isValid) return demandPayment(res, req, page, accepts, verified.invalidReason ?? 'invalid payment');
      const key = `${listing}:${crawler}`;
      // Recorded before money moves, so `reconcile` can find a sale whose outcome was never seen.
      await journal.put(key, { status: 'SETTLING', page: page.slug, listing, crawler,
        payTo: chosen.payTo, price: chosen.amount });
      const settlement = await gateway.settle(payload, chosen);
      if (!settlement.success) {
        return demandPayment(res, req, page, accepts, settlement.errorReason ?? 'settlement failed');
      }
      await journal.put(key, { status: 'PAID', paymentTx: settlement.transaction });
      res.set('PAYMENT-RESPONSE', encodePaymentResponseHeader(settlement));
      const claimed = await claim(page, listing, crawler);
      if (!claimed.ok) {
        log(`receipt pending for ${page.slug}: ${claimed.error}`);
        return res.status(503).json({ paid: true, listing, paymentAddress: chosen.payTo,
          error: 'payment received but the receipt is not written yet; request again with a crawler proof' });
      }
      await journal.put(key, { status: 'ISSUED', issueTx: claimed.issueTx });
      log(`sold ${page.slug} to ${crawler.slice(0, 6)}…`);
      if (claimed.issueTx) res.set('X-Licence-Issue-Tx', claimed.issueTx);
      return send(res, req, page);
    });
  }

  app.get('/pages/:slug', async (req, res) => {
    const page = pageBySlug(req.params.slug);
    if (!page) return res.status(404).json({ error: 'no such page' });
    const { crawler, license } = req.query;
    if (typeof crawler !== 'string' || !StrKey.isValidEd25519PublicKey(crawler)) {
      return res.status(400).json({ error: 'add ?crawler=G… : the Stellar account the licence is for' });
    }
    const offers = license === undefined ? page.offers
      : page.offers.filter((offer) => String(offer.license) === license);
    if (offers.length === 0) return res.status(404).json({ error: 'no such licence for this page' });
    try {
      if (req.get('x-crawler-proof')) {
        if (!proofIsValid(req, crawler, now)) return res.status(401).json({ error: 'bad or expired crawler proof' });
        const redeemed = await redeem(req, res, page, offers, crawler);
        if (redeemed) return redeemed;
      }
      const accepts = await requirementsFor(offers, crawler);
      if (!req.get('payment-signature')) return demandPayment(res, req, page, accepts, 'payment required');
      return await sell(req, res, page, accepts, crawler);
    } catch (error) {
      log(`error on ${page.slug}: ${error.message}`);
      if (res.headersSent) return undefined;
      return res.status(502).json({ error: 'the ledger or facilitator could not be reached; nothing is assumed paid' });
    }
  });

  return app;
}

