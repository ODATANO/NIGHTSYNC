import { decodeBech32 } from '@harmoniclabs/crypto';
import type { StakeEntry } from './store';

// db-sync's epoch_stake of epoch E is the distribution Mithril certifies for the end of epoch E - 2.
export const MITHRIL_EPOCH_OFFSET = 2;

/** The calls NIGHTSYNC makes on the Mithril client, whose own types are `any`. */
export interface MithrilApi {
  list_cardano_stake_distributions(): Promise<unknown>;
  get_cardano_stake_distribution_by_epoch(epoch: bigint): Promise<unknown>;
  verify_certificate_chain(hash: string): Promise<unknown>;
  compute_cardano_stake_distribution_message(certificate: unknown, distribution: unknown): Promise<unknown>;
  verify_message_match_certificate(message: unknown, certificate: unknown): Promise<unknown>;
}

/** A Mithril client for one aggregator; it verifies certificates up to the genesis key. */
export async function openMithril(aggregator: string, genesisVerificationKey: string): Promise<MithrilApi> {
  const { MithrilClient } = await import('@mithril-dev/mithril-client-wasm');
  return new MithrilClient(aggregator, genesisVerificationKey, undefined);
}

type Lovelace = number | bigint;

interface StakeDistribution {
  epoch: number;
  certificateHash: string;
  stake: [pool: string, amount: Lovelace][];
}

const isLovelace = (v: unknown): v is Lovelace => typeof v === 'bigint' || typeof v === 'number';

/** Reads a stake distribution as the client or the aggregator gives it; the client may give a Map and bigints. */
export function readStakeDistribution(v: unknown): StakeDistribution {
  const o = (v ?? {}) as { epoch?: unknown; certificate_hash?: unknown; stake_distribution?: unknown };
  const d = o.stake_distribution;
  const stake = d instanceof Map ? [...d.entries()] : d !== null && typeof d === 'object' ? Object.entries(d) : undefined;
  if (!isLovelace(o.epoch) || typeof o.certificate_hash !== 'string' || !stake?.every(([p, a]) => typeof p === 'string' && isLovelace(a))) {
    throw new Error('Mithril answered with something that is not a Cardano stake distribution');
  }
  return { epoch: Number(o.epoch), certificateHash: o.certificate_hash, stake: stake as [string, Lovelace][] };
}

/** One row per pool, keyed by the pool's 28-byte hash as db-sync keeps it. */
export function stakeEntries(stake: [pool: string, amount: Lovelace][]): StakeEntry[] {
  return stake.map(([poolId, amount]) => {
    const [prefix, bytes] = decodeBech32(poolId);
    if (prefix !== 'pool' || bytes.length !== 28) throw new Error(`${poolId} is not a pool id`);
    if (typeof amount === 'number' && (!Number.isSafeInteger(amount) || amount < 0)) throw new Error(`stake of ${poolId} is not exact: ${amount}`);
    return { pool: Buffer.from(bytes), amount: BigInt(amount) };
  });
}

/** db-sync's stake of `epoch`, taken from Mithril only after its certificate chain and signed message check out. */
export async function mithrilStake(api: MithrilApi, epoch: number): Promise<StakeEntry[]> {
  const at = epoch - MITHRIL_EPOCH_OFFSET;
  const raw = await api.get_cardano_stake_distribution_by_epoch(BigInt(at));
  if (raw === undefined || raw === null) throw new Error(`Mithril has no stake distribution for the end of epoch ${at}`);
  const d = readStakeDistribution(raw);
  if (d.epoch !== at) throw new Error(`Mithril answered epoch ${d.epoch} for epoch ${at}`);
  const certificate = await api.verify_certificate_chain(d.certificateHash);
  const message = await api.compute_cardano_stake_distribution_message(certificate, raw);
  if ((await api.verify_message_match_certificate(message, certificate)) !== true) {
    throw new Error(`the stake distribution of epoch ${at} does not match its Mithril certificate`);
  }
  return stakeEntries(d.stake);
}

/** The newest epoch whose db-sync stake Mithril can give. */
export async function newestMithrilStakeEpoch(api: MithrilApi): Promise<number> {
  const list = await api.list_cardano_stake_distributions();
  const epochs = Array.isArray(list) ? list.map((x: unknown) => (x as { epoch?: unknown } | null)?.epoch) : [];
  if (!epochs.length || !epochs.every(isLovelace)) throw new Error('Mithril lists no Cardano stake distributions');
  return Math.max(...epochs.map(Number)) + MITHRIL_EPOCH_OFFSET;
}
