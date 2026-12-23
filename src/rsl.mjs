// Reads RSL 1.0 documents (https://rslstandard.org/rsl) and turns the licences that apply to a page
// into what the registry stores: a set of permitted uses and a price.
//
// The spec says to treat anything that cannot be evaluated as unlicensed, so every unsupported or
// malformed construct here either drops that licence or rejects the whole document.
import { DOMParser } from '@xmldom/xmldom';
import { DECIMALS } from './network.mjs';

export const RSL_NAMESPACE = 'https://rslstandard.org/rsl';

export const USE = Object.freeze({ search: 1, 'ai-train': 2, 'ai-input': 4, 'ai-index': 8 });
const ALL_USES = 15;
const TOKENS = {
  all: ALL_USES,
  'ai-all': USE['ai-train'] | USE['ai-input'] | USE['ai-index'],
  ...USE,
};

/** Elements RSL 1.0 defines. Anything else in the RSL namespace makes a document non-conformant. */
const ELEMENTS = new Set(['rsl', 'content', 'license', 'permits', 'prohibits', 'payment', 'standard',
  'custom', 'amount', 'accepts', 'reporting', 'legal', 'schema', 'alternate', 'copyright', 'terms']);

/** Payment types that a single x402 payment at crawl time can satisfy. */
const PAYABLE = new Set(['crawl', 'purchase']);

export const useNames = (uses) => Object.keys(USE).filter((name) => uses & USE[name]);

const elements = (node) => Array.from(node.childNodes)
  .filter((child) => child.nodeType === 1 && child.namespaceURI === RSL_NAMESPACE);
const named = (node, name) => elements(node).filter((child) => child.localName === name);

function parseXml(text) {
  if (/<!DOCTYPE/i.test(text)) throw new Error('RSL document must not declare a DOCTYPE');
  const fail = (level, message) => {
    if (level !== 'warning') throw new Error(`RSL document is not well-formed XML: ${message}`);
  };
  const document = new DOMParser({ onError: fail }).parseFromString(text, 'application/xml');
  const root = document.documentElement;
  if (!root || root.localName !== 'rsl' || root.namespaceURI !== RSL_NAMESPACE) {
    throw new Error(`not an RSL document: the root must be <rsl xmlns="${RSL_NAMESPACE}">`);
  }
  const walk = (node) => {
    if (!ELEMENTS.has(node.localName)) throw new Error(`unknown RSL element <${node.localName}>`);
    elements(node).forEach(walk);
  };
  walk(root);
  return root;
}

/** RFC 9309 path matching: a prefix, where `*` is any run of characters and a final `$` anchors. */
function matches(pattern, path) {
  const anchored = pattern.endsWith('$');
  const source = (anchored ? pattern.slice(0, -1) : pattern).split('*')
    .map((part) => part.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*');
  return new RegExp(`^${source}${anchored ? '$' : ''}`).test(path);
}

const pathOf = (url) => (/^https?:\/\//i.test(url) ? new URL(url).pathname : url);

/** "0.015" USD -> 150000 base units (USDC is taken at par). */
function baseUnits(amount) {
  const found = /^(\d{1,12})(?:\.(\d+))?$/.exec(amount.trim());
  if (!found || (found[2] ?? '').replace(/0+$/, '').length > DECIMALS) return null;
  const units = BigInt(found[1]) * 10n ** BigInt(DECIMALS)
    + BigInt((found[2] ?? '').slice(0, DECIMALS).padEnd(DECIMALS, '0'));
  return units > 0n ? units.toString() : null;
}

function tokens(license, name) {
  const found = { usage: null, other: false };
  for (const element of named(license, name)) {
    const type = element.getAttribute('type');
    if (type !== 'usage') found.other = true;
    else if (found.usage !== null) throw new Error(`<${name} type="usage"> appears twice in one licence`);
    else found.usage = (element.textContent ?? '').split(/\s+/).filter(Boolean);
  }
  return found;
}

function readLicense(license, index) {
  const unsupported = (reason) => ({ index, supported: false, reason });
  const permits = tokens(license, 'permits');
  const prohibits = tokens(license, 'prohibits');
  if (permits.other || prohibits.other) return unsupported('user or geo restrictions cannot be checked here');
  const unknown = [...(permits.usage ?? []), ...(prohibits.usage ?? [])].find((t) => !Object.hasOwn(TOKENS, t));
  if (unknown !== undefined) return unsupported(`unknown usage "${unknown}"`);
  const bits = (list) => (list ?? []).reduce((set, token) => set | TOKENS[token], 0);
  // Without <permits> a licence covers every use (RSL 1.0 §3.1.3). Prohibitions always win.
  const uses = (permits.usage === null ? ALL_USES : bits(permits.usage)) & ~bits(prohibits.usage);
  if (uses === 0) return unsupported('no use is permitted');

  const [payment] = named(license, 'payment');
  if (!payment) return unsupported('no <payment>: the licence is free');
  const type = payment.getAttribute('type');
  if (!PAYABLE.has(type)) return unsupported(`payment type "${type}" cannot be paid per crawl`);
  const [amount] = named(payment, 'amount');
  if (!amount || amount.getAttribute('currency') !== 'USD') return unsupported('needs an <amount currency="USD">');
  const price = baseUnits(amount.textContent ?? '');
  if (price === null) return unsupported('amount is not a positive USD value');
  const [standard] = named(payment, 'standard');
  return { index, supported: true, uses, price, paymentType: type, standard: standard?.textContent?.trim() };
}

/**
 * The licences of `text` that apply to `path`. The most specific <content> wins; two equally
 * specific ones leave the page unlicensed (RSL 1.0 §3.1.1).
 */
export function licensesFor(text, path) {
  const root = parseXml(text);
  const applicable = named(root, 'content')
    .map((content) => ({ content, url: pathOf(content.getAttribute('url') ?? '') }))
    .filter(({ url }) => url !== '' && matches(url, path))
    .sort((a, b) => b.url.length - a.url.length);
  if (applicable.length === 0) return [];
  if (applicable[1]?.url.length === applicable[0].url.length) return [];
  return named(applicable[0].content, 'license').map(readLicense);
}
