// The x402 v2 side of the publisher: the `exact` scheme on Stellar, settled by a facilitator.
import { x402Facilitator } from '@x402/core/facilitator';
import { HTTPFacilitatorClient, x402ResourceServer } from '@x402/core/server';
import { createEd25519Signer } from '@x402/stellar';
import { ExactStellarScheme as FacilitatorScheme } from '@x402/stellar/exact/facilitator';
import { ExactStellarScheme as ServerScheme } from '@x402/stellar/exact/server';
import { NETWORK } from './network.mjs';

// The library's default fee ceiling is 50,000 stroops. A transfer to a payment address that does
// not exist yet writes a new balance entry, which costs more than that on Testnet.
export const MAX_SPONSORED_FEE_STROOPS = 2_000_000;

/**
 * Which facilitator verifies and settles payments:
 * - OZ_CHANNELS_API_KEY set: OpenZeppelin Channels on Testnet.
 * - FACILITATOR=x402.org: the public x402.org Testnet facilitator.
 * - otherwise: the same @x402/stellar facilitator library, run inside the publisher process, with
 *   `sponsorSecret` paying the network fees.
 */
export function facilitatorFromEnv(env, sponsorSecret) {
  if (env.OZ_CHANNELS_API_KEY) {
    const headers = { Authorization: `Bearer ${env.OZ_CHANNELS_API_KEY}` };
    const url = 'https://channels.openzeppelin.com/x402/testnet';
    return { name: 'OpenZeppelin Channels (Testnet)', client: new HTTPFacilitatorClient({
      url, createAuthHeaders: async () => ({ verify: headers, settle: headers, supported: headers }) }) };
  }
  if (env.FACILITATOR === 'x402.org') {
    return { name: 'x402.org public Testnet facilitator',
      client: new HTTPFacilitatorClient({ url: 'https://x402.org/facilitator' }) };
  }
  const local = new x402Facilitator().register(NETWORK, new FacilitatorScheme(
    [createEd25519Signer(sponsorSecret, NETWORK)], { maxTransactionFeeStroops: MAX_SPONSORED_FEE_STROOPS }));
  return {
    name: 'self-hosted @x402/stellar facilitator (in the publisher process)',
    client: {
      verify: (payload, requirements) => local.verify(payload, requirements),
      settle: (payload, requirements) => local.settle(payload, requirements),
      getSupported: async () => local.getSupported(),
    },
  };
}

export async function openGateway(facilitator) {
  const server = new x402ResourceServer(facilitator.client).register(NETWORK, new ServerScheme());
  await server.initialize();
  return {
    facilitator: facilitator.name,
    async requirements({ payTo, price, extra }) {
      const [requirements] = await server.buildPaymentRequirements(
        { scheme: 'exact', network: NETWORK, payTo, price, extra, maxTimeoutSeconds: 120 });
      return requirements;
    },
    verify: (payload, requirements) => server.verifyPayment(payload, requirements),
    settle: (payload, requirements) => server.settlePayment(payload, requirements),
  };
}
