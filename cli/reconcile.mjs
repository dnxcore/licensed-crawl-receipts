// Publisher side: write the missing receipts for sales that were interrupted after payment.
import { connect } from '../src/chain.mjs';
import { openJournal } from '../src/journal.mjs';
import { reconcileSales } from '../publisher/reconcile.mjs';
import { loadSite } from '../publisher/site.mjs';
import { issuer, loadKeys, ownDeployment, registryFor, siteFile, statePath } from './common.mjs';

const deployment = await ownDeployment();
const keys = await loadKeys();
const server = await connect();
const results = await reconcileSales({
  registry: registryFor(deployment, server),
  journal: await openJournal(statePath(`${deployment.registry}/publisher.json`)),
  site: await loadSite(siteFile, { publisher: deployment.publisher, authors: deployment.authors }),
  issue: issuer(server, keys.publisher, deployment.registry),
});
if (results.length === 0) console.log('every sale has its receipt');
for (const { page, crawler, outcome } of results) console.log(`${page}  ${crawler}  ${outcome}`);
