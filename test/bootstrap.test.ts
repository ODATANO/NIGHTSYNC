import type { PoolClient } from 'pg';
import { bootstrap, BootstrapStore, epochsWithoutStake, missingEpochs, startToSave } from '../src/bootstrap';
import type { MithrilApi } from '../src/mithril';
import { epochParams, readNetworkFile } from '../src/network';
import type { EpochParam, StakeEntry } from '../src/store';
import { CHECKPOINT_KEY, START_KEY, WATCH_KEY } from '../src/sync';

const POOL = 'pool107k26e3wrqxwghju2py40ngngx2qcu48ppeg7lk0cm35jl2aenx';

// The rows bootstrap writes, in memory.
class MemoryStore implements BootstrapStore {
  state = new Map<string, string>();
  params = new Map<number, EpochParam>();
  stake = new Map<number, StakeEntry[]>();
  writes: string[] = [];
  constructor(readonly hasBlocks = false) {}
  getState = async (key: string) => this.state.get(key);
  setState = async (key: string, value: string) => { this.writes.push(`state ${key}`); this.state.set(key, value); };
  tip = async () => (this.hasBlocks ? { height: 1, slot: 1, epoch: 1 } : undefined);
  epochParams = async () => [...this.params.values()];
  epochParamEpochs = async () => new Set(this.params.keys());
  insertEpochParams = async (_c: unknown, ps: EpochParam[]) => { this.writes.push(`params ${ps.length}`); for (const p of ps) this.params.set(p.epoch, p); };
  stakeEpochs = async () => new Set(this.stake.keys());
  inTransaction = async <T>(fn: (c: PoolClient) => Promise<T>) => fn({} as PoolClient);
  replaceStake = async (_c: unknown, epoch: number, entries: StakeEntry[]) => { this.writes.push(`stake ${epoch}`); this.stake.set(epoch, entries); };
}

// A Mithril aggregator whose newest distribution is for the end of `newest`; every check passes.
function mithril(newest: number): MithrilApi {
  return {
    list_cardano_stake_distributions: async () => [{ epoch: BigInt(newest) }],
    get_cardano_stake_distribution_by_epoch: async (e) => ({ epoch: e, certificate_hash: `c${e}`, stake_distribution: { [POOL]: Number(e) } }),
    verify_certificate_chain: async (h) => ({ hash: h }),
    compute_cardano_stake_distribution_message: async () => ({}),
    verify_message_match_certificate: async () => true,
  };
}

const net = readNetworkFile('preprod');
const first = net.epochs[0]!.epoch;
const last = net.epochs.at(-1)!.epoch;

describe('bootstrap', () => {
  it('fills an empty database: start point, watch list, every nonce, the nonce state, stake up to the newest Mithril epoch', async () => {
    const store = new MemoryStore();
    const r = await bootstrap(store, net, mithril(last - 1));
    expect(JSON.parse(store.state.get(START_KEY)!)).toEqual(net.start);
    expect(JSON.parse(store.state.get(WATCH_KEY)!)).toEqual(net.watch);
    expect(JSON.parse(store.state.get(CHECKPOINT_KEY)!)).toEqual(net.nonces);
    expect(store.params.size).toBe(net.epochs.length);
    expect(r.stakeEpochs).toEqual(missingEpochs(first, last + 1, new Set()));
    expect(store.stake.get(last + 1)).toEqual([{ pool: Buffer.from('7facad662e180ce45e5c504957cd1341940c72a708728f7ecfc6e349', 'hex'), amount: BigInt(last - 1) }]);
  });

  it('fills only what an interrupted run left out', async () => {
    const store = new MemoryStore();
    for (let e = first; e < first + 10; e++) store.stake.set(e, []);
    const r = await bootstrap(store, net, mithril(last - 1));
    expect(r.stakeEpochs[0]).toBe(first + 10);
    const again = await bootstrap(store, net, mithril(last - 1));
    expect(again.stakeEpochs).toEqual([]);
    expect(store.writes.filter((w) => w.startsWith('params'))).toEqual([`params ${net.epochs.length}`, 'params 0']);
  });

  it('writes nothing when the database disagrees with the file', async () => {
    const wrongNonce = new MemoryStore();
    const p = epochParams(net)[3]!;
    wrongNonce.params.set(p.epoch, { ...p, nonce: Buffer.alloc(32) });
    await expect(bootstrap(wrongNonce, net, mithril(last))).rejects.toThrow('differs from networks/preprod.json');
    expect(wrongNonce.writes).toEqual([]);

    const otherStart = new MemoryStore(true);
    otherStart.state.set(START_KEY, JSON.stringify({ slot: 1, id: 'aa' }));
    await expect(bootstrap(otherStart, net, mithril(last))).rejects.toThrow('the database starts at');
    expect(otherStart.writes).toEqual([]);
  });

  it('adds the file to a watch list stored before the first block', async () => {
    const store = new MemoryStore();
    store.state.set(WATCH_KEY, JSON.stringify({ addresses: ['addr_test1x'], policies: [] }));
    await bootstrap(store, net, mithril(last - 1));
    expect(JSON.parse(store.state.get(WATCH_KEY)!)).toEqual({ ...net.watch, addresses: [...net.watch.addresses, 'addr_test1x'].sort() });
  });

  it('keeps the start point and the watch list of a database that already holds blocks', async () => {
    const store = new MemoryStore(true);
    await bootstrap(store, net, mithril(last - 1));
    expect(store.state.has(START_KEY)).toBe(false);
    expect(store.state.has(WATCH_KEY)).toBe(false);
    expect(store.state.has(CHECKPOINT_KEY)).toBe(true);
  });
});

describe('bootstrap helpers', () => {
  it('fills only the epochs the database lacks', () => {
    expect(missingEpochs(259, 263, new Set([260, 262]))).toEqual([259, 261, 263]);
  });

  it('asks for stake from the first block epoch through the epoch after the newest', () => {
    const span = { first: 330, newest: 332 };
    expect(epochsWithoutStake(span, new Set([330, 331, 332, 333]))).toEqual([]);
    expect(epochsWithoutStake(span, new Set([330, 331, 332]))).toEqual([333]);
    expect(epochsWithoutStake(span, new Set([330, 332, 333]))).toEqual([331]);
    expect(epochsWithoutStake(undefined, new Set())).toEqual([]);
  });

  it('saves the start point only on an empty database', () => {
    const p = { slot: 5, id: 'aa' };
    expect(startToSave(undefined, false, p)).toEqual(p);
    expect(startToSave(undefined, true, p)).toBeUndefined();
    expect(startToSave(JSON.stringify(p), true, p)).toBeUndefined();
    expect(() => startToSave(JSON.stringify({ slot: 6, id: 'aa' }), false, p)).toThrow('the database starts at');
  });
});
