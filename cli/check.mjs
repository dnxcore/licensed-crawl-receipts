// The dataset provenance check. Read-only: no keys, no fees.
//
//   npm run check                                   the example dataset
//   npm run check -- my-dataset.jsonl               your own
//   npm run check -- data.jsonl --publisher G...    trust a different publisher (repeatable)
//   npm run check -- data.jsonl --strict            exit 1 unless every row is LICENSED
import { readFile } from 'node:fs/promises';
import { parseArgs } from 'node:util';
import { connect } from '../src/chain.mjs';
import { checkDataset, parseDataset, summarize } from '../src/check.mjs';
import { loadDeployment, registryFor, file } from './common.mjs';

const { values, positionals } = parseArgs({ allowPositionals: true, options: {
  publisher: { type: 'string', multiple: true }, deployment: { type: 'string' }, strict: { type: 'boolean' } } });
const path = positionals[0] ?? file('examples/dataset.jsonl');
// The example goes with the published deployment, not with one of your own.
const deployment = await loadDeployment(values.deployment ?? (positionals[0] ? undefined : 'deployments/testnet.json'));
const registry = registryFor(deployment, await connect());
const publishers = values.publisher ?? [deployment.publisher];
const rows = parseDataset(await readFile(path, 'utf8'));
const results = await checkDataset(rows, { publishers, getReceipts: registry.getReceipts });

console.log(`registry ${deployment.registry} (from ${deployment.source})`);
console.log(`trusted publisher(s): ${publishers.join(', ')}\n`);
for (const { id, status, detail } of results) console.log(`${status.padEnd(14)} ${id.padEnd(28)} ${detail}`);
console.log(`\n${Object.entries(summarize(results)).map(([status, n]) => `${n} ${status}`).join(', ')}`);
if (results.some((r) => r.status === 'UNAVAILABLE')) process.exitCode = 2;
else if (values.strict && results.some((r) => r.status !== 'LICENSED')) process.exitCode = 1;
