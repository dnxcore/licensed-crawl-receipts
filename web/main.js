import published from '../deployments/testnet.json';
import example from '../examples/dataset.jsonl?raw';
import site from '../publisher/site.json';
import { checkDataset, parseDataset, summarize } from '../src/check.mjs';
import { explorer, formatUsdc } from '../src/network.mjs';
import { openRegistry } from '../src/registry.mjs';
import { useNames } from '../src/rsl.mjs';

/* global __LOCAL_DEPLOYMENT__ */
const local = __LOCAL_DEPLOYMENT__;
const $ = (id) => document.getElementById(id);

const deployment = new URLSearchParams(location.search).has('local') && local ? local : published;
$('registry').value = deployment.registry;
$('publisher').value = deployment.publisher;
$('source-note').append(deployment === local
  ? 'Showing the deployment made on this computer. '
  : 'Showing the deployment published in the repository. ');
if (local) {
  const link = document.createElement('a');
  link.href = deployment === local ? `./${location.hash}` : `?local${location.hash}`;
  link.textContent = deployment === local ? 'Show the published one' : 'Show yours';
  $('source-note').append(link);
}

const registry = () => openRegistry($('registry').value.trim());

/** Text from datasets and the ledger is only ever set as text, never as markup. */
function element(tag, content, attributes = {}) {
  const node = document.createElement(tag);
  Object.assign(node, attributes);
  node.append(...[content].flat());
  return node;
}
const link = (href, text) => element('a', text, { href, target: '_blank', rel: 'noreferrer' });
const short = (value) => `${value.slice(0, 6)}…${value.slice(-4)}`;
const addressLink = (address) => link(address.startsWith('C')
  ? explorer.contract(address) : explorer.account(address), short(address));
const licenceFor = (uses) => element('span', useNames(uses).join(', '));
const badge = (status) => element('span', status, { className: `badge ${status}` });
const stat = (label, value) => element('div', [element('strong', String(value)), element('span', label)], { className: 'stat' });

function show(tab) {
  const auditor = tab !== '#publisher';
  $('auditor').hidden = !auditor;
  $('publisher-view').hidden = auditor;
  for (const a of document.querySelectorAll('nav a')) {
    a.setAttribute('aria-current', String(a.dataset.tab === (auditor ? 'auditor' : 'publisher')));
  }
  if (!auditor && $('sales').hidden) loadSales();
}
addEventListener('hashchange', () => show(location.hash));

$('file').addEventListener('change', async (event) => {
  const [chosen] = event.target.files;
  if (!chosen) return;
  $('dataset').value = await chosen.text();
  runCheck();
});
$('example').addEventListener('click', () => { $('dataset').value = example; runCheck(); });
$('check').addEventListener('click', () => runCheck());

async function runCheck() {
  const status = $('audit-status');
  $('results').hidden = true;
  $('summary').replaceChildren();
  try {
    const rows = parseDataset($('dataset').value);
    if (!rows.length) { status.textContent = 'Add a dataset first.'; return; }
    status.textContent = `Checking ${rows.length} rows against the ledger…`;
    const results = await checkDataset(rows, {
      publishers: [$('publisher').value.trim()], getReceipts: registry().getReceipts });
    $('results').tBodies[0].replaceChildren(...results.map((r) => element('tr', [
      element('td', r.id),
      element('td', badge(r.status)),
      element('td', r.detail),
      element('td', element('code', r.sha256 ? `${r.sha256.slice(0, 16)}…` : '')),
      element('td', (r.receipts ?? []).map((receipt) => element('div', [
        addressLink(receipt.paymentAddress), ` ledger ${receipt.ledger}`]))),
    ])));
    $('summary').replaceChildren(...Object.entries(summarize(results)).map(([name, n]) => stat(name, n)));
    $('results').hidden = false;
    status.textContent = results.some((r) => r.status === 'UNAVAILABLE')
      ? 'Some rows could not be read from the ledger. Testnet may have been reset.'
      : `Checked ${results.length} rows.`;
  } catch (error) {
    status.textContent = `Could not check: ${error.message}`;
  }
}

const titles = new Map((deployment.listings ?? []).map((l) => [l.content,
  site.pages.find((page) => page.slug === l.page)?.title ?? l.page]));
const authorNames = new Map(Object.entries(deployment.authors ?? {}).map(([name, address]) => [address, name]));

async function loadSales() {
  const status = $('sales-status');
  $('sales').hidden = true;
  $('totals').replaceChildren();
  status.textContent = 'Reading sales from the ledger…';
  try {
    const reader = registry();
    const sales = await reader.getSales($('publisher').value.trim());
    const listings = new Map();
    const earned = new Map();
    const rows = [];
    for (const sale of sales.reverse()) {
      if (!listings.has(sale.listing)) listings.set(sale.listing, await reader.getListing(sale.listing));
      let left = BigInt(sale.price);
      const { shares } = listings.get(sale.listing);
      const split = shares.map(({ author, bps }, index) => {
        // The contract gives the rounding remainder to the last author.
        const amount = index === shares.length - 1 ? left : (BigInt(sale.price) * BigInt(bps)) / 10_000n;
        left -= amount;
        earned.set(author, (earned.get(author) ?? 0n) + amount);
        return element('div', [`${authorNames.get(author) ?? ''} `, addressLink(author), ` ${formatUsdc(amount)}`]);
      });
      rows.push(element('tr', [
        element('td', new Date(sale.issuedAt * 1000).toISOString().replace('T', ' ').slice(0, 16)),
        element('td', titles.get(sale.content) ?? element('code', `${sale.content.slice(0, 16)}…`)),
        element('td', licenceFor(sale.uses)),
        element('td', `${formatUsdc(sale.price)} USDC`),
        element('td', addressLink(sale.crawler)),
        element('td', split),
        element('td', addressLink(sale.paymentAddress)),
      ]));
    }
    $('sales').tBodies[0].replaceChildren(...rows);
    const total = sales.reduce((sum, s) => sum + BigInt(s.price), 0n);
    $('totals').replaceChildren(stat('receipts', sales.length), stat('USDC sold', formatUsdc(total)),
      ...[...earned].sort(([a], [b]) => String(authorNames.get(a)).localeCompare(String(authorNames.get(b)))).map(([author, amount]) => stat(`to ${authorNames.get(author) ?? short(author)}`, formatUsdc(amount))));
    $('sales').hidden = sales.length === 0;
    status.textContent = sales.length ? '' : 'No sales recorded for this publisher.';
  } catch (error) {
    status.textContent = `Could not read sales: ${error.message}`;
  }
}
$('refresh').addEventListener('click', () => loadSales());

show(location.hash);
