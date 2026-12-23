import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';

const read = (path) => readFile(new URL(`../${path}`, import.meta.url), 'utf8');

test('every npm command in the README exists', async () => {
  const { scripts } = JSON.parse(await read('package.json'));
  const used = [...(await read('README.md')).matchAll(/npm run ([a-z][a-z:]*)/g)].map(([, name]) => name);
  assert.ok(used.includes('demo'));
  assert.deepEqual(used.filter((name) => !scripts[name]), []);
});

test('the README names the published registry', async () => {
  const { registry } = JSON.parse(await read('deployments/testnet.json'));
  assert.match(await read('README.md'), new RegExp(registry));
});
