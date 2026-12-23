// Finishes sales that were interrupted between payment and receipt.
import { USDC_SAC } from '../src/network.mjs';

export async function reconcileSales({ registry, journal, site, issue }) {
  const results = [];
  for (const [key, entry] of journal.all()) {
    if (entry.status === 'ISSUED') continue;
    const page = site.pages.find((p) => p.slug === entry.page);
    if (!page) {
      results.push({ key, outcome: 'UNKNOWN_PAGE' });
      continue;
    }
    const receipted = async () => (await registry.getReceipts(site.publisher, entry.crawler, page.content))
      .some((receipt) => receipt.listing === entry.listing);
    let outcome;
    try {
      if (await receipted()) {
        outcome = 'ALREADY_RECEIPTED';
      } else if (await registry.tokenBalance(USDC_SAC, entry.payTo) >= BigInt(entry.price)) {
        const { hash } = await issue(entry.listing, entry.crawler);
        await journal.put(key, { issueTx: hash });
        outcome = 'ISSUED_NOW';
      } else {
        outcome = 'NOT_PAID';
      }
      if (outcome !== 'NOT_PAID') await journal.put(key, { status: 'ISSUED' });
    } catch (error) {
      outcome = `FAILED: ${error.message}`;
    }
    results.push({ key, page: entry.page, crawler: entry.crawler, outcome });
  }
  return results;
}
