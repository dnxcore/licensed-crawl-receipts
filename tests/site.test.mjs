import assert from 'node:assert/strict';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { Keypair } from '@stellar/stellar-sdk';
import { loadSite } from '../publisher/site.mjs';
import { listingId } from '../src/registry.mjs';

async function siteWith(authors, accounts = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'crawl-site-'));
  await mkdir(join(dir, 'c'));
  await writeFile(join(dir, 'c/page.md'), 'hello');
  await writeFile(join(dir, 'c/page.xml'), '<rsl xmlns="https://rslstandard.org/rsl"><content url="/pages/p">'
    + '<license><payment type="crawl"><amount currency="USD">0.01</amount></payment></license></content></rsl>');
  await writeFile(join(dir, 'site.json'), JSON.stringify({ name: 'n', accounts,
    pages: [{ slug: 'p', title: 't', content: 'c/page.md', license: 'c/page.xml', authors }] }));
  return pathToFileURL(join(dir, 'site.json'));
}

test('authors and shares come from the publisher’s configuration', async () => {
  const [a, b] = [Keypair.random().publicKey(), Keypair.random().publicKey()];
  const site = await loadSite(await siteWith({ ann: 87.5, bo: 12.5 }, { ann: a, bo: b }), { publisher: a });
  assert.deepEqual(site.pages[0].authors.map(({ author, bps }) => [author, bps]), [[a, 8750], [b, 1250]]);
});

test('shares must be positive and add up to 100', async () => {
  const account = Keypair.random().publicKey();
  const accounts = { ann: account, bo: Keypair.random().publicKey() };
  for (const authors of [{ ann: 60, bo: 30 }, { ann: 100, bo: 0 }, { ann: 99.999, bo: 0.001 }, { cy: 100 }]) {
    await assert.rejects(loadSite(await siteWith(authors, accounts), { publisher: account }), Error);
  }
});

test('the listing id matches the value the contract derives', async () => {
  // Read from the deployed registry's `listing_id` for these inputs.
  const id = await listingId({ publisher: 'GBT3NVJXNGIMLMZR5QGL7YMEVAKBJJ272PGFGIC4FPCVOH3LFS7KVCNQ',
    content: '11'.repeat(32), terms: '22'.repeat(32), license: 1 });
  assert.equal(id, '0937f57d0f25e3cfa02a4f015c43460225616ca76ce8b2c394e199b71718fbb9');
});
