// Read-only access to the licensed crawl registry. Reads are simulations: no key, no fee.
// Used by the publisher, the crawler, the command line and the web page.
import { Account, Address, BASE_FEE, Contract, TransactionBuilder, nativeToScVal, rpc, scValToNative,
  xdr } from '@stellar/stellar-sdk';
import { fromHex, sha256Hex, toHex } from './hash.mjs';
import { PASSPHRASE, RPC_URL } from './network.mjs';

// The all-zero account: valid as the source of a simulation, never signs anything.
const NOBODY = 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF';

export const scAddress = (value) => new Address(value).toScVal();
export const scBytes = (hex) => xdr.ScVal.scvBytes(fromHex(hex));
export const scU32 = (value) => nativeToScVal(value, { type: 'u32' });

export const receiptFromNative = (value) => ({
  publisher: value.publisher,
  crawler: value.crawler,
  content: toHex(value.content),
  terms: toHex(value.terms),
  license: value.license,
  uses: value.uses,
  price: value.price.toString(),
  listing: toHex(value.listing),
  paymentAddress: value.payment_address,
  ledger: value.ledger,
  issuedAt: Number(value.issued_at),
});

export const listingFromNative = (value) => value && ({
  publisher: value.publisher,
  content: toHex(value.content),
  terms: toHex(value.terms),
  license: value.license,
  uses: value.uses,
  price: value.price.toString(),
  shares: value.shares.map(({ author, bps }) => ({ author, bps })),
});

/** The id the contract derives for an offer: SHA-256 of the XDR of the four values. */
export function listingId({ publisher, content, terms, license }) {
  const key = xdr.ScVal.scvVec([scAddress(publisher), scBytes(content), scBytes(terms), scU32(license)]);
  return sha256Hex(key.toXDR());
}

export function openRegistry(contractId, server = new rpc.Server(RPC_URL)) {
  const contract = new Contract(contractId);

  async function read(method, ...args) {
    const tx = new TransactionBuilder(new Account(NOBODY, '0'), { fee: BASE_FEE, networkPassphrase: PASSPHRASE })
      .addOperation(contract.call(method, ...args)).setTimeout(30).build();
    const simulation = await server.simulateTransaction(tx);
    // A failed read is not evidence that something is missing.
    if (!rpc.Api.isSimulationSuccess(simulation) || !simulation.result) {
      throw new Error(`registry read ${method} failed: ${simulation.error ?? 'no result'}`);
    }
    return scValToNative(simulation.result.retval);
  }

  return {
    contractId,
    server,
    getListing: async (listing) => listingFromNative(await read('get_listing', scBytes(listing))) ?? null,
    paymentAddress: (listing, crawler) => read('payment_address', scBytes(listing), scAddress(crawler)),
    getReceipts: async (publisher, crawler, content) => (await read('get_receipts',
      scAddress(publisher), scAddress(crawler), scBytes(content))).map(receiptFromNative),
    async getSales(publisher) {
      const count = await read('sales_count', scAddress(publisher));
      const sales = [];
      for (let start = 0; start < count; start += 20) {
        const page = await read('get_sales', scAddress(publisher), scU32(start), scU32(20));
        sales.push(...page.map(receiptFromNative));
      }
      return sales;
    },
    tokenBalance: async (token, owner) => {
      const call = new Contract(token).call('balance', scAddress(owner));
      const tx = new TransactionBuilder(new Account(NOBODY, '0'), { fee: BASE_FEE, networkPassphrase: PASSPHRASE })
        .addOperation(call).setTimeout(30).build();
      const simulation = await server.simulateTransaction(tx);
      if (!rpc.Api.isSimulationSuccess(simulation)) throw new Error('token balance read failed');
      return BigInt(scValToNative(simulation.result.retval));
    },
    latestLedger: async () => (await server.getLatestLedger()).sequence,
  };
}
