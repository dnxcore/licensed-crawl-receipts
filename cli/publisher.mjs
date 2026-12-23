// Runs the publisher on this computer.
//
//   npm run publisher
//   npm run publisher -- --fault-skip-issue    rehearse a publisher that stops after being paid
import { once } from 'node:events';
import { pathToFileURL } from 'node:url';
import { connect } from '../src/chain.mjs';
import { facilitatorFromEnv, openGateway } from '../src/gateway.mjs';
import { openJournal } from '../src/journal.mjs';
import { createPublisherApp } from '../publisher/server.mjs';
import { loadSite } from '../publisher/site.mjs';
import { issuer, loadKeys, ownDeployment, registryFor, siteFile, statePath } from './common.mjs';

export async function startPublisher({ port = Number(process.env.PORT ?? 4500), faults = {}, log = console.log } = {}) {
  const deployment = await ownDeployment();
  const keys = await loadKeys();
  const server = await connect();
  const registry = registryFor(deployment, server);
  const site = await loadSite(siteFile, { publisher: deployment.publisher, authors: deployment.authors });
  for (const offer of site.pages.flatMap((page) => page.offers)) {
    if (!(await registry.getListing(offer.listing))) {
      throw new Error('a page, licence or author share changed since setup: run `npm run setup` again');
    }
  }
  const facilitator = facilitatorFromEnv(process.env, keys.sponsor.secret());
  const gateway = await openGateway(facilitator);
  const journal = await openJournal(statePath(`${deployment.registry}/publisher.json`));
  const app = createPublisherApp({ site, registry, gateway, journal, faults, log,
    issue: issuer(server, keys.publisher, deployment.registry) });
  const listener = app.listen(port, '127.0.0.1');
  await once(listener, 'listening');
  const url = `http://127.0.0.1:${listener.address().port}`;
  log(`publisher: ${url}/pages  (facilitator: ${facilitator.name})`);
  return { url, close: () => new Promise((resolve) => { listener.closeAllConnections(); listener.close(resolve); }) };
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  await startPublisher({ faults: process.argv.includes('--fault-skip-issue') ? { skipIssue: () => true } : {} });
}
