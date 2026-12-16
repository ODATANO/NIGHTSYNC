import type { Point } from '@cardano-ogmios/schema';

export interface Config {
  ogmiosUrl: string;
  ogmios: { host: string; port: number; tls: boolean };
  databaseUrl: string;
  midnightRpc: string;
  /** The block before the first one to keep; unset once the database holds blocks. */
  start: Point | undefined;
  batchBlocks: number;
  /** Midnight blocks between two readings of the watch list on an empty database. */
  watchStep: number;
}

/** Host, port and TLS of an Ogmios URL, as the Ogmios client takes them. */
export function ogmiosConnection(url: string): { host: string; port: number; tls: boolean } {
  const u = new URL(url);
  return { host: u.hostname, port: Number(u.port || (u.protocol === 'wss:' ? 443 : 80)), tls: u.protocol === 'wss:' };
}

function env(name: string): string {
  const v = process.env[name];
  if (!v) throw new Error(`${name} is not set`);
  return v;
}

export function readConfig(): Config {
  const ogmios = env('NIGHTSYNC_OGMIOS_URL');
  const slot = process.env.NIGHTSYNC_START_SLOT || undefined;
  const hash = process.env.NIGHTSYNC_START_HASH || undefined;
  if ((slot === undefined) !== (hash === undefined)) throw new Error('set both NIGHTSYNC_START_SLOT and NIGHTSYNC_START_HASH, or neither');
  return {
    ogmiosUrl: new URL(ogmios).toString(),
    ogmios: ogmiosConnection(ogmios),
    databaseUrl: env('NIGHTSYNC_DATABASE_URL'),
    midnightRpc: env('NIGHTSYNC_MIDNIGHT_RPC'),
    start: slot && hash ? { slot: Number(slot), id: hash } : undefined,
    batchBlocks: Number(process.env.NIGHTSYNC_BATCH_BLOCKS ?? 1000),
    watchStep: Number(process.env.NIGHTSYNC_WATCH_STEP ?? 2000),
  };
}
