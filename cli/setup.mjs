// One command from nothing to a working Testnet deployment: throwaway accounts, test USDC, both
// contracts, and every page offer listed. Run it again after a Testnet reset.
//
//   npm run setup               reuse what still exists, create what does not
//   npm run setup -- --fresh    deploy a new registry even if the old one is alive
//   npm run setup -- --publish  also write deployments/testnet.json (the maintainer's evidence)
import { randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { Address, Asset, Horizon, Keypair, Operation, contract } from '@stellar/stellar-sdk';
import { codeKey, connect, extendTtl, fundWithFriendbot, instanceKey, invoke, send, addressOf } from '../src/chain.mjs';
import { sha256Hex } from '../src/hash.mjs';
import { HORIZON_URL, USDC_ISSUER, USDC_SAC, NETWORK, explorer, formatUsdc } from '../src/network.mjs';
import { openRegistry } from '../src/registry.mjs';
import { useNames } from '../src/rsl.mjs';
import { listingFor, loadSite } from '../publisher/site.mjs';
import { PUBLISHED, file, loadKeys, readJson, siteFile, statePath, writeJson } from './common.mjs';

const TTL_DAYS = 120;
const TTL_LEDGERS = TTL_DAYS * 17_280;
const CRAWLER_USDC = '0.5000000';
const USDC = new Asset('USDC', USDC_ISSUER);

export async function setup({ fresh = false, publish = false, log = console.log } = {}) {
  const server = await connect();
  const horizon = new Horizon.Server(HORIZON_URL);
  const transactions = [];
  const note = (step, { hash }) => {
    transactions.push({ step, hash });
    log(`  ${step}: ${explorer.tx(hash)}`);
  };

  const keyFile = pathToFileURL(statePath('keys.json'));
  const config = JSON.parse(await readFile(siteFile, 'utf8'));
  const authorNames = [...new Set(config.pages.flatMap((page) => Object.keys(page.authors)))];
  const generated = authorNames.filter((name) => !config.accounts?.[name]);
  const secrets = (await readJson(keyFile)) ?? {};
  for (const role of ['publisher', 'sponsor', 'crawler', ...generated]) secrets[role] ??= Keypair.random().secret();
  await writeJson(keyFile, secrets, 0o600);
  const keys = await loadKeys();

  log('Accounts (Friendbot-funded Testnet throwaways)');
  for (const [role, key] of Object.entries(keys)) {
    const exists = await server.getAccount(key.publicKey()).then(() => true, () => false);
    if (!exists) await fundWithFriendbot(key.publicKey());
    log(`  ${role.padEnd(10)} ${key.publicKey()}`);
  }
  const usdcBalance = async (key) => (await horizon.loadAccount(key.publicKey())).balances
    .find((b) => b.asset_code === 'USDC' && b.asset_issuer === USDC_ISSUER);
  const holders = [keys.crawler, ...generated.map((name) => keys[name])];
  const untrusted = [];
  for (const key of holders) if (!(await usdcBalance(key))) untrusted.push(key);
  if (untrusted.length) {
    note('USDC trustlines', await send(server, { source: untrusted[0], signers: untrusted.slice(1), label: 'trustlines',
      operations: untrusted.map((key) => Operation.changeTrust({ asset: USDC, source: key.publicKey() })) }));
  }
  const held = Number((await usdcBalance(keys.crawler)).balance);
  if (held < Number(CRAWLER_USDC) / 2) {
    const paths = await horizon.strictReceivePaths([Asset.native()], USDC, CRAWLER_USDC).call();
    if (paths.records.length === 0) {
      throw new Error(`the Testnet DEX has no XLM/USDC offer right now: send test USDC to ${keys.crawler.publicKey()} from https://faucet.circle.com and run setup again`);
    }
    note('crawler buys test USDC', await send(server, { source: keys.crawler, label: 'buy USDC',
      operations: [Operation.pathPaymentStrictReceive({ sendAsset: Asset.native(), sendMax: '5000',
        destination: keys.crawler.publicKey(), destAsset: USDC, destAmount: CRAWLER_USDC, path: [] })] }));
  }

  const registryWasm = await readFile(file('contracts/wasm/receipts_registry.wasm'));
  const slotWasm = await readFile(file('contracts/wasm/payment_slot.wasm'));
  const registryWasmHash = await sha256Hex(registryWasm);
  const slotWasmHash = await sha256Hex(slotWasm);
  const publisher = keys.publisher.publicKey();

  const previous = await readJson(pathToFileURL(statePath('deployment.json')));
  let registryId = !fresh && previous?.registryWasmHash === registryWasmHash
    && previous.publisher === publisher ? previous.registry : null;
  if (registryId) {
    const alive = await server.getLedgerEntries(instanceKey(registryId));
    if (alive.entries.length === 0) registryId = null;
  }
  if (registryId) {
    log(`Registry already deployed: ${registryId}`);
    transactions.push(...previous.transactions);
  } else {
    log('Deploying the contracts');
    for (const [name, wasm] of [['payment slot', slotWasm], ['registry', registryWasm]]) {
      note(`upload ${name} code`, await send(server, { source: keys.publisher, contract: true,
        label: `upload ${name}`, operations: [Operation.uploadContractWasm({ wasm })] }));
    }
    const spec = contract.Spec.fromWasm(registryWasm);
    const deployed = await send(server, { source: keys.publisher, contract: true, label: 'deploy registry',
      operations: [Operation.createCustomContract({
        address: Address.fromString(publisher), wasmHash: Buffer.from(registryWasmHash, 'hex'), salt: randomBytes(32),
        constructorArgs: spec.funcArgsToScVals('__constructor', { asset: USDC_SAC, slot_wasm: Buffer.from(slotWasmHash, 'hex') }),
      })] });
    registryId = addressOf(deployed.returnValue);
    note('deploy registry', deployed);
  }
  log(`  registry ${registryId}\n  ${explorer.contract(registryId)}`);

  note(`keep code and registry alive for ${TTL_DAYS} days`, await extendTtl(server, keys.publisher,
    [codeKey(registryWasmHash), codeKey(slotWasmHash), instanceKey(registryId)], TTL_LEDGERS, 'extend TTL'));

  const authors = Object.fromEntries(generated.map((name) => [name, keys[name].publicKey()]));
  const site = await loadSite(siteFile, { publisher, authors });
  const registry = openRegistry(registryId, server);
  const spec = contract.Spec.fromWasm(registryWasm);
  const listings = [];
  log('Listing the page offers');
  for (const page of site.pages) {
    for (const offer of page.offers) {
      let tx = previous?.registry === registryId
        ? previous.listings.find((l) => l.listing === offer.listing)?.tx : undefined;
      if (!(await registry.getListing(offer.listing))) {
        const value = listingFor(site, page, offer);
        const args = spec.funcArgsToScVals('list', { listing: { ...value, price: BigInt(value.price),
          content: Buffer.from(value.content, 'hex'), terms: Buffer.from(value.terms, 'hex') } });
        const listed = await invoke(server, keys.publisher, registryId, 'list', args, `list ${page.slug}`);
        tx = listed.hash;
        log(`  ${page.slug} #${offer.license} ${formatUsdc(offer.price)} USDC (${useNames(offer.uses).join(', ')}): ${explorer.tx(tx)}`);
      }
      listings.push({ page: page.slug, license: offer.license, price: offer.price, uses: offer.uses,
        content: page.content, terms: page.terms, listing: offer.listing, tx });
    }
  }

  const deployment = {
    network: NETWORK, asset: USDC_SAC, registry: registryId, registryWasmHash, slotWasmHash,
    publisher, crawler: keys.crawler.publicKey(), authors: { ...authors, ...config.accounts },
    deployedAt: previous?.registry === registryId ? previous.deployedAt : new Date().toISOString(),
    listings, transactions,
  };
  await writeJson(pathToFileURL(statePath('deployment.json')), deployment);
  if (publish) await writeJson(file(PUBLISHED), deployment);
  log(`Done. Start the publisher with \`npm run publisher\`, then \`npm run crawl\`.`);
  return deployment;
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = process.argv.slice(2);
  await setup({ fresh: args.includes('--fresh'), publish: args.includes('--publish') });
}
