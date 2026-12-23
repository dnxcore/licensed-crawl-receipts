// Stellar Testnet only. These are fixed: there is no mainnet switch.
export const NETWORK = 'stellar:testnet';
export const PASSPHRASE = 'Test SDF Network ; September 2015';
export const RPC_URL = 'https://soroban-testnet.stellar.org';
export const HORIZON_URL = 'https://horizon-testnet.stellar.org';
export const FRIENDBOT_URL = 'https://friendbot.stellar.org';
export const USDC_ISSUER = 'GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5';
/** The Stellar Asset Contract of Testnet USDC (the x402 default asset on Stellar). */
export const USDC_SAC = 'CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA';
export const DECIMALS = 7;

export const explorer = {
  tx: (hash) => `https://stellar.expert/explorer/testnet/tx/${hash}`,
  contract: (id) => `https://stellar.expert/explorer/testnet/contract/${id}`,
  account: (id) => `https://stellar.expert/explorer/testnet/account/${id}`,
};

/** Base units to a USDC string, for example 100000n -> "0.01". */
export function formatUsdc(units) {
  const value = BigInt(units);
  const whole = value / 10n ** BigInt(DECIMALS);
  const fraction = (value % 10n ** BigInt(DECIMALS)).toString().padStart(DECIMALS, '0').replace(/0+$/, '');
  return fraction ? `${whole}.${fraction}` : `${whole}`;
}
