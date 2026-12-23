import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { USE, licensesFor, useNames } from '../src/rsl.mjs';

const rsl = (body, url = '/pages/a') =>
  `<rsl xmlns="https://rslstandard.org/rsl"><content url="${url}">${body}</content></rsl>`;
const pay = (amount = '0.01', type = 'crawl') =>
  `<payment type="${type}"><amount currency="USD">${amount}</amount></payment>`;
const one = (body) => licensesFor(rsl(`<license>${body}</license>`), '/pages/a')[0];

test('prohibiting ai-train leaves the other uses', () => {
  const license = one(`<prohibits type="usage">ai-train</prohibits>${pay()}`);
  assert.deepEqual(useNames(license.uses), ['search', 'ai-input', 'ai-index']);
  assert.equal(license.price, '100000');
});

test('permits limits a licence to what it lists, and prohibition wins', () => {
  assert.equal(one(`<permits type="usage">ai-train</permits>${pay()}`).uses, USE['ai-train']);
  assert.equal(one(`<permits type="usage">ai-all</permits><prohibits type="usage">ai-train</prohibits>${pay()}`).uses,
    USE['ai-input'] | USE['ai-index']);
  assert.equal(one(`<permits type="usage">ai-train</permits><prohibits type="usage">all</prohibits>${pay()}`).supported, false);
});

test('a licence without usage elements permits every use (RSL 3.1.3)', () => {
  assert.deepEqual(useNames(one(pay()).uses), ['search', 'ai-train', 'ai-input', 'ai-index']);
});

test('several licences are alternatives', () => {
  const licenses = licensesFor(rsl(`<license><prohibits type="usage">ai-train</prohibits>${pay('0.01')}</license>
    <license><permits type="usage">ai-train</permits>${pay('0.5')}</license>`), '/pages/a');
  assert.deepEqual(licenses.map((l) => [l.index, l.price]), [[0, '100000'], [1, '5000000']]);
});

test('anything that cannot be evaluated is not sold', () => {
  for (const body of [
    '<permits type="geo">US</permits>' + pay(),
    '<prohibits type="user">commercial</prohibits>' + pay(),
    '<permits type="usage">ai-teleport</permits>' + pay(),
    '',
    pay('0.01', 'training'),
    '<payment type="crawl"><amount currency="EUR">1</amount></payment>',
    pay('0'),
    pay('0.00000001'),
    pay('-1'),
  ]) assert.equal(one(body).supported, false, body);
});

test('a non-conformant document is rejected as a whole', () => {
  assert.throws(() => one(`<surprise/>${pay()}`), /unknown RSL element/);
  assert.throws(() => licensesFor('<rsl><content url="/"/></rsl>', '/'), /not an RSL document/);
  assert.throws(() => licensesFor('<rsl xmlns="https://rslstandard.org/rsl">', '/'), /well-formed/);
  assert.throws(() => licensesFor('<!DOCTYPE rsl><rsl xmlns="https://rslstandard.org/rsl"/>', '/'), /DOCTYPE/);
});

test('elements from other namespaces are ignored', () => {
  assert.equal(one(`<x:note xmlns:x="urn:x">hi</x:note>${pay()}`).supported, true);
});

test('the most specific content wins and a tie is unlicensed', () => {
  const content = (url, amount) => `<content url="${url}"><license>${pay(amount)}</license></content>`;
  const doc = (...parts) => `<rsl xmlns="https://rslstandard.org/rsl">${parts.join('')}</rsl>`;
  assert.equal(licensesFor(doc(content('/', '1'), content('/pages/', '2')), '/pages/a')[0].price, '20000000');
  assert.equal(licensesFor(doc(content('https://x.example/pages/a$', '3')), '/pages/a')[0].price, '30000000');
  assert.deepEqual(licensesFor(doc(content('/pages/a', '1'), content('/pages/*', '2')), '/pages/a'), []);
  assert.deepEqual(licensesFor(doc(content('/other', '1')), '/pages/a'), []);
});

test('the publisher licences in this repository are all sellable', async () => {
  for (const [slug, offers] of [['tide-pools', 2], ['sourdough', 1], ['river-gauge', 2], ['city-bees', 1]]) {
    const text = await readFile(new URL(`../publisher/licenses/${slug}.xml`, import.meta.url), 'utf8');
    assert.equal(licensesFor(text, `/pages/${slug}`).filter((l) => l.supported).length, offers, slug);
  }
});
