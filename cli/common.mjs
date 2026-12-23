// Shared by the command line programs. Secret keys live only in .testnet/ (ignored by git).
import { readFile, mkdir, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { Keypair } from '@stellar/stellar-sdk';
import { invoke } from '../src/chain.mjs';
import { openRegistry, scAddress, scBytes } from '../src/registry.mjs';

export const root = new URL('../', import.meta.url);
export const file = (path) => new URL(path, root);
export const stateDir = () => process.env.CRAWL_STATE_DIR ?? fileURLToPath(file('.testnet'));
export const statePath = (name) => `${stateDir()}/${name}`;
export const PUBLISHED = 'deployments/testnet.json';
export const siteFile = file('publisher/site.json');

try { process.loadEnvFile(fileURLToPath(file('.env'))); } catch { /* .env is optional */ }

export async function readJson(path) {
  try {
    return JSON.parse(await readFile(path, 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

export async function writeJson(path, value, mode = 0o644) {
  await mkdir(new URL('./', path), { recursive: true });
  await writeFile(path, `${JSON.stringify(value, null, 2)}\n`, { mode });
}

const local = () => new URL(`file://${statePath('deployment.json')}`);

/** Your own deployment if `npm run setup` has made one, else the one published in the repository. */
export async function loadDeployment(explicit) {
  if (explicit) return { ...(await readJson(file(explicit))), source: explicit };
  const own = await readJson(local());
  if (own) return { ...own, source: statePath('deployment.json') };
  return { ...(await readJson(file(PUBLISHED))), source: PUBLISHED };
}

export async function loadKeys() {
  const secrets = await readJson(new URL(`file://${statePath('keys.json')}`));
  if (!secrets) throw new Error('no local keys: run `npm run setup` first');
  return Object.fromEntries(Object.entries(secrets).map(([role, secret]) => [role, Keypair.fromSecret(secret)]));
}

/** For programs that sell or buy: they need a deployment made with keys held here. */
export async function ownDeployment() {
  const deployment = await readJson(local());
  if (!deployment) throw new Error('no local deployment: run `npm run setup` first');
  return deployment;
}

/** `issue` signed (and its fee paid) by `signer`. */
export const issuer = (server, signer, registryId) => (listing, crawler) =>
  invoke(server, signer, registryId, 'issue', [scBytes(listing), scAddress(crawler)]);

export const registryFor = (deployment, server) => openRegistry(deployment.registry, server);
