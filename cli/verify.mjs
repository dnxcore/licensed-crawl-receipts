// Checks the claims in the README against the live Testnet, using only public data. No keys.
//
//   npm run verify
import { readFile } from 'node:fs/promises';
import { Address, Horizon, xdr } from '@stellar/stellar-sdk';
import { codeKey, connect, instanceKey } from '../src/chain.mjs';
import { checkDataset, parseDataset } from '../src/check.mjs';
import { sha256Hex, toHex } from '../src/hash.mjs';
import { HORIZON_URL, explorer } from '../src/network.mjs';
import { scAddress, scBytes } from '../src/registry.mjs';
import { loadSite, listingFor } from '../publisher/site.mjs';
import { PUBLISHED, file, readJson, registryFor, siteFile } from './common.mjs';

let failures = 0;
const check = (ok, what) => {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${what}`);
  if (!ok) failures += 1;
};

const deployment = await readJson(file(PUBLISHED));
const server = await connect();
const horizon = new Horizon.Server(HORIZON_URL);
const registry = registryFor(deployment, server);
console.log(`registry ${deployment.registry}\n${explorer.contract(deployment.registry)}\n`);

for (const [name, path, hash] of [['registry', 'contracts/wasm/receipts_registry.wasm', deployment.registryWasmHash],
  ['payment slot', 'contracts/wasm/payment_slot.wasm', deployment.slotWasmHash]]) {
  check(await sha256Hex(await readFile(file(path))) === hash, `${name}: the WASM in the repository has the deployed hash ${hash.slice(0, 16)}…`);
}
const entries = await server.getLedgerEntries(instanceKey(deployment.registry),
  codeKey(deployment.registryWasmHash), codeKey(deployment.slotWasmHash));
check(entries.entries.length === 3, 'registry instance and both code entries are live on Testnet');
if (entries.entries.length) {
  const lowest = Math.min(...entries.entries.map((e) => e.liveUntilLedgerSeq));
  const days = Math.floor(((lowest - entries.latestLedger) * 5) / 86_400);
  check(days > 7, `they stay live for about ${days} more days`);
}
const instance = entries.entries.find((e) => e.val.type === 'contractData')?.val.contractData.val;
const running = instance?.value?.executable?.wasmHash?.value;
check(Boolean(running) && toHex(running) === deployment.registryWasmHash,
  'the registry runs exactly that code');

const site = await loadSite(siteFile, { publisher: deployment.publisher, authors: deployment.authors });
for (const page of site.pages) {
  for (const offer of page.offers) {
    const onChain = await registry.getListing(offer.listing);
    const local = listingFor(site, page, offer);
    check(JSON.stringify(onChain) === JSON.stringify(local),
      `listing for ${page.slug} #${offer.license} matches the page, RSL file and author shares in this repository`);
  }
}

const onChainSales = await registry.getSales(deployment.publisher);
check(onChainSales.length >= deployment.sales.length, `the registry records ${onChainSales.length} sales`);
for (const sale of deployment.sales) {
  check(onChainSales.some((r) => r.listing === sale.listing && r.paymentAddress === sale.paymentAddress),
    `${sale.page}: receipt on chain for the recorded payment address`);
  for (const [kind, hash] of [['x402 payment', sale.paymentTx], ['split and receipt', sale.receiptTx]]) {
    const tx = await horizon.transactions().transaction(hash).call().catch(() => null);
    check(Boolean(tx?.successful), `${sale.page}: ${kind} transaction succeeded ${hash.slice(0, 16)}…`);
  }
}

// The evidence receipts were extended so that they outlast judging.
for (const sale of deployment.sales) {
  const { content } = deployment.listings.find((l) => l.listing === sale.listing);
  const key = xdr.LedgerKey.contractData(new xdr.LedgerKeyContractData({
    contract: new Address(deployment.registry).toScAddress(),
    key: xdr.ScVal.scvVec([xdr.ScVal.scvSymbol('Receipts'), scAddress(deployment.publisher),
      scAddress(deployment.crawler), scBytes(content)]),
    durability: xdr.ContractDataDurability.persistent,
  }));
  const { entries: found, latestLedger } = await server.getLedgerEntries(key);
  const days = found.length ? Math.floor(((found[0].liveUntilLedgerSeq - latestLedger) * 5) / 86_400) : 0;
  check(days > 7, `${sale.page}: the receipt stays live for about ${days} more days`);
}

const rows = parseDataset(await readFile(file('examples/dataset.jsonl'), 'utf8'));
const expected = await readJson(file('examples/expected.json'));
const results = await checkDataset(rows, { publishers: [deployment.publisher], getReceipts: registry.getReceipts });
for (const { id, status } of results) check(status === expected[id], `example dataset: ${id} is ${status}`);

console.log(failures === 0 ? '\nEverything checked out.' : `\n${failures} check(s) failed. If Testnet was reset, run: npm run demo -- --fresh`);
process.exitCode = failures === 0 ? 0 : 1;
