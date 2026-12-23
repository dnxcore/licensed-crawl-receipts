// Signing and sending Testnet transactions, for the command line programs.
import { Address, BASE_FEE, Contract, Keypair, Operation, SorobanDataBuilder, TransactionBuilder, rpc,
  xdr } from '@stellar/stellar-sdk';
import { FRIENDBOT_URL, PASSPHRASE, RPC_URL } from './network.mjs';

export async function connect() {
  const server = new rpc.Server(RPC_URL);
  const { passphrase } = await server.getNetwork();
  if (passphrase !== PASSPHRASE) throw new Error('refusing to run: the RPC endpoint is not Stellar Testnet');
  return server;
}

export async function fundWithFriendbot(address) {
  const response = await fetch(`${FRIENDBOT_URL}?addr=${address}`, { signal: AbortSignal.timeout(60_000) });
  if (!response.ok) throw new Error(`friendbot could not fund ${address} (HTTP ${response.status})`);
}

async function wait(server, hash, label) {
  for (let attempt = 0; attempt < 60; attempt += 1) {
    const result = await server.getTransaction(hash);
    if (result.status === 'SUCCESS') return result;
    if (result.status === 'FAILED') throw new Error(`${label}: transaction ${hash} failed`);
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
  throw new Error(`${label}: transaction ${hash} was not confirmed in time`);
}

/** Build, (for contract operations) simulate, sign, send and confirm one transaction. */
export async function send(server, { source, operations, signers = [], label, sorobanData, contract = false }) {
  const account = await server.getAccount(source.publicKey());
  const builder = new TransactionBuilder(account, { fee: String(Number(BASE_FEE) * 100), networkPassphrase: PASSPHRASE });
  for (const operation of operations) builder.addOperation(operation);
  if (sorobanData) builder.setSorobanData(sorobanData);
  let tx = builder.setTimeout(120).build();
  if (contract) tx = await server.prepareTransaction(tx);
  tx.sign(source, ...signers);
  const sent = await server.sendTransaction(tx);
  if (sent.status !== 'PENDING' && sent.status !== 'DUPLICATE') {
    throw new Error(`${label}: submission was not accepted (${sent.status})`);
  }
  const result = await wait(server, sent.hash, label);
  return { hash: sent.hash, returnValue: result.returnValue, ledger: result.ledger };
}

export const invoke = (server, source, contractId, method, args, label = method) => send(server, {
  source, label, contract: true, operations: [new Contract(contractId).call(method, ...args)],
});

/** Keep the given ledger entries (contract instances, code) alive for `ledgers` more ledgers. */
export async function extendTtl(server, source, keys, ledgers, label) {
  const account = await server.getAccount(source.publicKey());
  const tx = new TransactionBuilder(account, { fee: String(Number(BASE_FEE) * 100), networkPassphrase: PASSPHRASE })
    .addOperation(Operation.extendFootprintTtl({ extendTo: ledgers }))
    .setSorobanData(new SorobanDataBuilder().setReadOnly(keys).build())
    .setTimeout(120).build();
  const prepared = await server.prepareTransaction(tx);
  prepared.sign(source);
  const sent = await server.sendTransaction(prepared);
  if (sent.status !== 'PENDING') throw new Error(`${label}: submission was not accepted (${sent.status})`);
  await wait(server, sent.hash, label);
  return { hash: sent.hash };
}

export const codeKey = (wasmHash) => xdr.LedgerKey.contractCode(
  new xdr.LedgerKeyContractCode({ hash: Buffer.from(wasmHash, 'hex') }));

export const instanceKey = (contractId) => new Contract(contractId).getFootprint();

export const keypair = (secret) => Keypair.fromSecret(secret);
export const addressOf = (scValue) => Address.fromScVal(scValue).toString();
