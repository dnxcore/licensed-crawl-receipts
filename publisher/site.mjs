// Loads the publisher's configuration: which pages are for sale, under which RSL licences, and how
// each price is split between the authors.
import { readFile } from 'node:fs/promises';
import { sha256Hex } from '../src/hash.mjs';
import { listingId } from '../src/registry.mjs';
import { licensesFor } from '../src/rsl.mjs';

const ADDRESS = /^[GC][A-Z2-7]{55}$/;

/** Author percentages (up to two decimals) to the contract's basis points. */
function shares(page, accounts) {
  const list = Object.entries(page.authors ?? {}).map(([name, percent]) => {
    const author = accounts[name];
    if (!ADDRESS.test(author ?? '')) throw new Error(`${page.slug}: no Stellar address for author "${name}"`);
    const bps = Math.round(percent * 100);
    if (!(percent > 0) || Math.abs(bps - percent * 100) > 1e-6) {
      throw new Error(`${page.slug}: share of "${name}" must be a positive percentage, two decimals at most`);
    }
    return { name, author, bps };
  });
  if (list.reduce((sum, { bps }) => sum + bps, 0) !== 10_000) {
    throw new Error(`${page.slug}: author shares must add up to 100`);
  }
  return list;
}

export async function loadSite(siteFile, { publisher, authors = {} }) {
  const config = JSON.parse(await readFile(siteFile, 'utf8'));
  const accounts = { ...authors, ...config.accounts };
  const pages = [];
  for (const page of config.pages) {
    const path = `/pages/${page.slug}`;
    const body = await readFile(new URL(page.content, siteFile));
    const rsl = await readFile(new URL(page.license, siteFile), 'utf8');
    const content = await sha256Hex(body);
    const terms = await sha256Hex(rsl);
    const licenses = licensesFor(rsl, path);
    const offers = [];
    for (const license of licenses.filter((l) => l.supported)) {
      offers.push({
        license: license.index, uses: license.uses, price: license.price,
        listing: await listingId({ publisher, content, terms, license: license.index }),
      });
    }
    if (offers.length === 0) {
      const why = licenses.map((l) => l.reason).filter(Boolean).join('; ') || 'no <content> matches';
      throw new Error(`${page.slug}: nothing can be sold under ${page.license}: ${why}`);
    }
    pages.push({ slug: page.slug, title: page.title, path, body, rsl, content, terms,
      authors: shares(page, accounts), offers });
  }
  return { name: config.name, publisher, pages };
}

/** The `Listing` struct the registry stores for one offer of one page. */
export const listingFor = (site, page, offer) => ({
  publisher: site.publisher,
  content: page.content,
  terms: page.terms,
  license: offer.license,
  uses: offer.uses,
  price: offer.price,
  shares: page.authors.map(({ author, bps }) => ({ author, bps })),
});
