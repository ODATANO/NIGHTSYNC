import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Point } from '@cardano-ogmios/schema';
import { NonceStateJson, parseNonceState } from './nonce';
import type { EpochParam } from './store';
import type { WatchList } from './watch';

/** What a network needs to start without db-sync: start point, watch list, Mithril aggregator, the epoch nonces and a nonce state. */
export interface NetworkFile {
  network: string;
  start: Point;
  watch: WatchList & { midnightHeight: number };
  mithril: { aggregator: string; genesisVerificationKey: string };
  /** The node's nonce state after a block in the last epoch; sync computes the later epochs from it. */
  nonces: NonceStateJson;
  epochs: { epoch: number; maxTxSize: number; nonce: string }[];
}

export const NETWORKS_DIR = join(__dirname, '..', 'networks');

const HEX32 = /^[0-9a-f]{64}$/;
const HEX28 = /^[0-9a-f]{56}$/;
const ADDRESS = /^addr(_test)?1[02-9ac-hj-np-z]+$/;

/** Checks the layout and that the epochs follow each other without a gap. */
export function parseNetworkFile(text: string): NetworkFile {
  const f = JSON.parse(text) as NetworkFile;
  const fail = (what: string): never => { throw new Error(`network file ${f?.network ?? '?'}: ${what}`); };
  if (typeof f.network !== 'string' || !f.network) fail('no network name');
  if (!Number.isSafeInteger(f.start?.slot) || !HEX32.test(f.start?.id ?? '')) fail('start needs slot and a 32-byte hex id');
  if (!Number.isSafeInteger(f.watch?.midnightHeight)) fail('watch has no midnightHeight');
  if (!f.watch.addresses?.length || !f.watch.addresses.every((a) => ADDRESS.test(a))) fail('watch.addresses are not bech32 addresses');
  if (!f.watch.policies?.length || !f.watch.policies.every((p) => HEX28.test(p))) fail('watch.policies are not 28-byte hex ids');
  if (!/^https:\/\//.test(f.mithril?.aggregator ?? '')) fail('mithril.aggregator is not an https URL');
  if (!/^[0-9a-f]+$/.test(f.mithril?.genesisVerificationKey ?? '')) fail('mithril.genesisVerificationKey is not hex');
  if (!Array.isArray(f.epochs) || !f.epochs.length) fail('no epochs');
  f.epochs.forEach((e, i) => {
    if (!Number.isSafeInteger(e.epoch) || (i > 0 && e.epoch !== f.epochs[i - 1]!.epoch + 1)) fail(`epoch ${e.epoch} does not follow ${f.epochs[i - 1]?.epoch}`);
    if (!Number.isSafeInteger(e.maxTxSize) || e.maxTxSize <= 0) fail(`epoch ${e.epoch} has no maxTxSize`);
    if (!HEX32.test(e.nonce)) fail(`epoch ${e.epoch} has no 32-byte hex nonce`);
  });
  parseNonceState(f.nonces);
  const last = f.epochs.at(-1)!;
  if (f.nonces.epoch !== last.epoch || f.nonces.epochNonce !== last.nonce) fail(`nonces must be from the last epoch ${last.epoch} and carry its nonce`);
  if (f.nonces.slot <= f.start.slot) fail('nonces must be from a block after the start point');
  return f;
}

/** The network file shipped as networks/<name>.json. */
export function readNetworkFile(name: string): NetworkFile {
  const known = readdirSync(NETWORKS_DIR).filter((n) => n.endsWith('.json')).map((n) => n.slice(0, -5));
  if (!known.includes(name)) throw new Error(`no network file for ${name}; there are: ${known.join(', ')}`);
  const f = parseNetworkFile(readFileSync(join(NETWORKS_DIR, `${name}.json`), 'utf8'));
  if (f.network !== name) throw new Error(`networks/${name}.json names the network ${f.network}`);
  return f;
}

export const epochParams = (f: NetworkFile): EpochParam[] =>
  f.epochs.map((e) => ({ epoch: e.epoch, maxTxSize: e.maxTxSize, nonce: Buffer.from(e.nonce, 'hex') }));

/** Throws when a stored epoch has another nonce or maxTxSize than the file. */
export function checkStoredEpochs(f: NetworkFile, stored: EpochParam[]): void {
  const byEpoch = new Map(stored.map((p) => [p.epoch, p]));
  for (const e of f.epochs) {
    const p = byEpoch.get(e.epoch);
    if (p && (p.maxTxSize !== e.maxTxSize || p.nonce.toString('hex') !== e.nonce)) {
      throw new Error(`epoch ${e.epoch} in the database differs from networks/${f.network}.json`);
    }
  }
}

/** The file with a newer nonce state, and the stored epochs that follow its last one up to the state's epoch. */
export function withEpochs(f: NetworkFile, stored: EpochParam[], nonces: NonceStateJson): NetworkFile {
  checkStoredEpochs(f, stored);
  const byEpoch = new Map(stored.map((p) => [p.epoch, p]));
  const epochs = [...f.epochs];
  for (let p = byEpoch.get(epochs.at(-1)!.epoch + 1); p && p.epoch <= nonces.epoch; p = byEpoch.get(p.epoch + 1)) {
    epochs.push({ epoch: p.epoch, maxTxSize: p.maxTxSize, nonce: p.nonce.toString('hex') });
  }
  return { ...f, nonces, epochs };
}

/** The file as written to networks/: one line per epoch. */
export function networkFileText(f: NetworkFile): string {
  const head = JSON.stringify({ network: f.network, start: f.start, watch: f.watch, mithril: f.mithril, nonces: f.nonces }, null, 2).slice(0, -2);
  const lines = f.epochs.map((e) => `    { "epoch": ${e.epoch}, "maxTxSize": ${e.maxTxSize}, "nonce": "${e.nonce}" }`);
  return `${head},\n  "epochs": [\n${lines.join(',\n')}\n  ]\n}\n`;
}
