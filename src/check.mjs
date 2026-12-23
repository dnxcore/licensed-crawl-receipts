// The dataset provenance check: for every row, does the licensee hold an on-chain receipt for these
// exact bytes from a publisher the auditor trusts, and does that licence cover AI training?
import { sha256Hex } from './hash.mjs';
import { USE, licensesFor } from './rsl.mjs';

export const STATUS = Object.freeze({
  LICENSED: 'LICENSED',
  CRAWL_ONLY: 'CRAWL_ONLY',
  NO_RECEIPT: 'NO_RECEIPT',
  TERMS_MISMATCH: 'TERMS_MISMATCH',
  UNAVAILABLE: 'UNAVAILABLE',
  INVALID_ROW: 'INVALID_ROW',
});

/** A dataset is JSON Lines (one row per line) or a JSON array of rows. */
export function parseDataset(text) {
  const trimmed = text.trim();
  if (!trimmed) return [];
  if (trimmed.startsWith('[')) return JSON.parse(trimmed);
  return trimmed.split('\n').filter((line) => line.trim()).map((line) => {
    try { return JSON.parse(line); } catch { return null; }
  });
}

function contentBytes(row) {
  if (typeof row.content === 'string') return new TextEncoder().encode(row.content);
  if (typeof row.content_base64 === 'string') {
    return Uint8Array.from(atob(row.content_base64), (char) => char.charCodeAt(0));
  }
  return null;
}

const ACCOUNT = /^[GC][A-Z2-7]{55}$/;

/** Does the RSL text the dataset carries say what the receipt says was bought? */
async function termsAgree(row, receipt) {
  if (await sha256Hex(row.rsl) !== receipt.terms) return false;
  try {
    const path = new URL(row.url, 'http://dataset.invalid').pathname;
    const license = licensesFor(row.rsl, path)[receipt.license];
    return Boolean(license?.supported && license.uses === receipt.uses && license.price === receipt.price);
  } catch {
    return false;
  }
}

async function checkRow(row, index, publishers, getReceipts) {
  const id = String(row?.id ?? row?.url ?? `row ${index + 1}`);
  const bytes = row && contentBytes(row);
  if (!bytes || !ACCOUNT.test(row.licensee ?? '')) {
    return { id, status: STATUS.INVALID_ROW, detail: 'needs "content" (or "content_base64") and "licensee"' };
  }
  const sha256 = await sha256Hex(bytes);
  let receipts;
  try {
    receipts = (await Promise.all(publishers.map((p) => getReceipts(p, row.licensee, sha256)))).flat();
  } catch (error) {
    return { id, sha256, status: STATUS.UNAVAILABLE, detail: `the ledger could not be read: ${error.message}` };
  }
  if (receipts.length === 0) {
    return { id, sha256, status: STATUS.NO_RECEIPT,
      detail: 'no receipt for these exact bytes: never paid, or changed since it was' };
  }

  let usable = receipts;
  if (typeof row.rsl === 'string') {
    const agreed = await Promise.all(receipts.map((receipt) => termsAgree(row, receipt)));
    usable = receipts.filter((_, i) => agreed[i]);
    if (usable.length === 0) {
      return { id, sha256, receipts, status: STATUS.TERMS_MISMATCH,
        detail: 'the RSL document in this row is not the one the receipt was issued under' };
    }
  }
  const training = usable.some((receipt) => receipt.uses & USE['ai-train']);
  return {
    id, sha256, receipts: usable,
    status: training ? STATUS.LICENSED : STATUS.CRAWL_ONLY,
    detail: training ? 'paid, and the licence permits AI training'
      : 'paid to crawl, but the licence does not permit AI training',
  };
}

/**
 * `publishers` are the addresses the auditor trusts. They come from the auditor, never from the
 * dataset: anyone can list any content hash, so a receipt is only as good as who sold it.
 */
export async function checkDataset(rows, { publishers, getReceipts }) {
  if (!publishers?.length) throw new Error('name at least one trusted publisher');
  const results = [];
  for (const [index, row] of rows.entries()) {
    results.push(await checkRow(row, index, publishers, getReceipts));
  }
  return results;
}

export const summarize = (results) => results.reduce((totals, { status }) => (
  { ...totals, [status]: (totals[status] ?? 0) + 1 }), {});
