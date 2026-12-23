// SHA-256 with Web Crypto, so the same code runs in Node and in the browser.
export async function sha256Hex(bytes) {
  const input = typeof bytes === 'string' ? new TextEncoder().encode(bytes) : bytes;
  const digest = await globalThis.crypto.subtle.digest('SHA-256', input);
  return toHex(new Uint8Array(digest));
}

export const toHex = (bytes) => Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');

export function fromHex(hex) {
  if (!/^(?:[0-9a-f]{2})+$/.test(hex)) throw new Error('expected lowercase hex');
  return Uint8Array.from(hex.match(/../g), (pair) => Number.parseInt(pair, 16));
}
