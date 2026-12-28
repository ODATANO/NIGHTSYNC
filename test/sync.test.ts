import { createServer, Server, ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Block, Tip } from '@cardano-ogmios/schema';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { PoolClient } from 'pg';
import type { Config } from '../src/config';
import type { EpochParam, Store } from '../src/store';
import { BATCH_SIZE, carriedMaxTxSize, carryProblem, checkWatchList, newEpochParams, rebuild, settleWatchList, SizeHistory, startPoint, START_KEY, Sync, tipHealth, WATCH_KEY } from '../src/sync';
import type { WatchList } from '../src/watch';

describe('tip health', () => {
  const now = new Date('2026-11-30T12:00:00Z');

  it('is healthy within the allowed lag', () => {
    expect(tipHealth(new Date('2026-11-30T11:35:00Z'), now, 30)).toEqual({ healthy: true, lagMinutes: 25 });
  });

  it('is unhealthy beyond it', () => {
    expect(tipHealth(new Date('2026-11-30T11:00:00Z'), now, 30)).toEqual({ healthy: false, lagMinutes: 60 });
  });

  it('is unhealthy without blocks', () => {
    expect(tipHealth(undefined, now, 30)).toEqual({ healthy: false, lagMinutes: undefined });
  });
});

describe('start point', () => {
  const env = { slot: 110334390, id: 'aa'.repeat(32) };
  const saved = { slot: 100, id: 'bb'.repeat(32) };

  it('takes the environment over the saved point', () => {
    expect(startPoint(env, JSON.stringify(saved))).toEqual(env);
  });

  it('falls back to the saved point', () => {
    expect(startPoint(undefined, JSON.stringify(saved))).toEqual(saved);
  });

  it('has none without either', () => {
    expect(startPoint(undefined, undefined)).toBeUndefined();
  });
});

// The state rows of the database, in memory.
class MemoryState {
  state = new Map<string, string>();
  getState = async (key: string) => this.state.get(key);
  setState = async (key: string, value: string) => { this.state.set(key, value); };
  list = () => JSON.parse(this.state.get(WATCH_KEY)!) as WatchList;
}

describe('watch list check', () => {
  const known = { addresses: [], policies: [] };
  const store = new MemoryState();
  let server: Server;
  let url = '';
  let answer: (res: ServerResponse) => void = () => {};

  beforeAll(async () => {
    server = createServer((_req, res) => answer(res));
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(() => new Promise<void>((done) => server.close(() => done())));

  const rpcError = (message: string) => (res: ServerResponse) =>
    res.end(JSON.stringify({ jsonrpc: '2.0', id: 1, error: { code: 1, message } }));

  it('goes on when the node answers with an HTTP error', async () => {
    answer = (res) => { res.statusCode = 503; res.end('busy'); };
    await expect(checkWatchList(store, known, url, 1000)).resolves.toEqual(known);
  });

  it('goes on when nothing listens', async () => {
    await expect(checkWatchList(store, known, 'http://127.0.0.1:1', 1000)).resolves.toEqual(known);
  });

  it('goes on when the runtime lacks the APIs', async () => {
    answer = rpcError('Method not found');
    await expect(checkWatchList(store, known, url, 1000)).resolves.toEqual(known);
  });

  it('stops on any other error of the node', async () => {
    answer = rpcError('Execution failed');
    await expect(checkWatchList(store, known, url, 1000)).rejects.toThrow('Execution failed');
  });
});

// The answer of midnight-node 2.1.300 with --state-pruning 16.
const PRUNED = 'Client error: UnknownBlock: State already discarded for 0x512241d68584a40d87e3e0e8a89f4591ad195c3a5e2d343c02235092c80cb381';

describe('stored watch list', () => {
  const POLICY = '7e69087d98fac5869eac14e13dfb6f98228c41e638aa2a59d1f85e9c';
  const NEW_POLICY = 'ab'.repeat(28);
  const stored: WatchList = { midnightHeight: 4000, addresses: ['addr1stored'], policies: [POLICY] };
  let server: Server;
  let url = '';
  let best = 0;
  let pruned = false;
  /** The council policy the node reports from a height on. */
  let council: { from: number; policy: string }[] = [];
  let asked: number[] = [];
  /** The height whose state the node fails to answer for. */
  let failsAt: number | undefined;

  beforeAll(async () => {
    server = createServer(async (req, res) => {
      let body = '';
      for await (const chunk of req) body += chunk;
      const { method, params } = JSON.parse(body) as { method: string; params: (string | number)[] };
      const reply = (answer: object) => res.end(JSON.stringify({ jsonrpc: '2.0', id: 1, ...answer }));
      if (method === 'chain_getHeader') return reply({ result: { number: `0x${best.toString(16)}` } });
      if (method === 'chain_getBlockHash') return reply({ result: `0x${params[0]}` });
      if (params[0] !== 'FederatedAuthorityObservationApi_get_council_policy_id') return reply({ error: { code: 1, message: 'Exported method is not found' } });
      const at = params[2] === undefined ? best : Number(String(params[2]).slice(2));
      if (at === failsAt) { res.statusCode = 503; return res.end('busy'); }
      if (pruned && at !== best) return reply({ error: { code: 4003, message: PRUNED } });
      asked.push(at);
      reply({ result: `0x${council.filter((c) => c.from <= at).at(-1)!.policy}` });
    });
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(() => new Promise<void>((done) => server.close(() => done())));

  const node = (n: { best: number; pruned?: boolean; failsAt?: number; council: { from: number; policy: string }[] }) => {
    ({ best, council, failsAt } = n);
    pruned = n.pruned ?? false;
    asked = [];
  };
  const bootstrapped = () => {
    const s = new MemoryState();
    s.state.set(WATCH_KEY, JSON.stringify(stored));
    return s;
  };
  const DOWN = 'http://127.0.0.1:1';
  const settle = (s: MemoryState, rpc = url) => settleWatchList(s, rpc, true, 1000);
  /** The start of sync on a database with blocks. */
  const resume = (s: MemoryState, rpc = url) => settleWatchList(s, rpc, false, 1000);
  const rebuilt = async (s: MemoryState) => {
    s.state.set(START_KEY, JSON.stringify({ slot: 1, id: 'aa' }));
    const store = { ...s, inTransaction: async (fn: (c: PoolClient) => Promise<unknown>) => fn({} as PoolClient), clearChain: async () => { s.state.delete('watch_list_added'); } };
    await rebuild(store as unknown as Store, undefined);
  };

  it('starts with the stored list while no node runs', async () => {
    await expect(settle(bootstrapped(), DOWN)).resolves.toEqual(stored);
  });

  it('does not start with the stored list when a running node fails in between', async () => {
    node({ best: 6500, failsAt: 5000, council: [{ from: 0, policy: POLICY }, { from: 4000, policy: NEW_POLICY }] });
    const s = bootstrapped();
    await expect(settle(s)).rejects.toThrow('HTTP 503');
    expect(s.list()).toEqual(stored);
  });

  it('starts with the stored list while the node is still behind it', async () => {
    node({ best: 0, council: [{ from: 0, policy: POLICY }] });
    await expect(settle(bootstrapped())).resolves.toEqual(stored);
  });

  it('adds what the node watched after the stored list, also what is gone again', async () => {
    node({ best: 6500, council: [{ from: 0, policy: POLICY }, { from: 4500, policy: NEW_POLICY }, { from: 5500, policy: POLICY }] });
    const s = bootstrapped();
    await settle(s);
    expect(s.list()).toEqual({ midnightHeight: 6500, addresses: ['addr1stored'], policies: [POLICY, NEW_POLICY] });
    expect(asked).toEqual([4000, 5000, 6000, 6500]);
  });

  it('reads only the newest block of a node without old state, and keeps the height', async () => {
    node({ best: 6500, pruned: true, council: [{ from: 0, policy: POLICY }, { from: 6500, policy: NEW_POLICY }] });
    await expect(settle(bootstrapped())).resolves.toEqual({ midnightHeight: 4000, addresses: ['addr1stored'], policies: [POLICY, NEW_POLICY] });
  });

  it('needs the whole history without a stored list', async () => {
    node({ best: 2500, council: [{ from: 0, policy: POLICY }] });
    await expect(settle(new MemoryState())).resolves.toEqual({ midnightHeight: 2500, addresses: [], policies: [POLICY] });
    expect(asked).toEqual([0, 1000, 2000, 2500]);
    node({ best: 2500, pruned: true, council: [{ from: 0, policy: POLICY }] });
    await expect(settle(new MemoryState())).rejects.toThrow('run nightsync bootstrap first, or use an archive node');
    await expect(settle(new MemoryState(), DOWN)).rejects.toThrow('Midnight node chain_getHeader');
  });

  it('finds what the node watched between two checks, and saves how far it looked', async () => {
    const s = bootstrapped();
    node({ best: 6500, council: [{ from: 0, policy: POLICY }] });
    await expect(resume(s)).resolves.toEqual({ ...stored, midnightHeight: 6500 });
    expect(s.list().midnightHeight).toBe(6500);
    node({ best: 9000, council: [{ from: 0, policy: POLICY }, { from: 7000, policy: NEW_POLICY }, { from: 8000, policy: POLICY }] });
    await expect(resume(s)).rejects.toThrow(NEW_POLICY);
    expect(asked).toEqual([6500, 7500, 8500, 9000]);
    expect(s.list()).toEqual({ ...stored, midnightHeight: 6500 });
  });

  it('checks again from the same height after the node failed', async () => {
    const s = bootstrapped();
    node({ best: 6500, failsAt: 6000, council: [{ from: 0, policy: POLICY }] });
    await expect(resume(s)).resolves.toEqual(stored);
    expect(s.list()).toEqual(stored);
  });

  it('checks a node without old state, or a list without a height, at the newest block only', async () => {
    node({ best: 6500, pruned: true, council: [{ from: 0, policy: POLICY }] });
    await expect(resume(bootstrapped())).resolves.toEqual(stored);
    node({ best: 6500, council: [{ from: 0, policy: POLICY }] });
    const s = new MemoryState();
    s.state.set(WATCH_KEY, JSON.stringify({ addresses: [], policies: [POLICY] }));
    await expect(resume(s)).resolves.toEqual({ addresses: [], policies: [POLICY] });
    expect(asked).toEqual([6500]);
  });

  it('stays stopped until a rebuild, which adds every entry found by then', async () => {
    const LATER_POLICY = 'cd'.repeat(28);
    const s = bootstrapped();
    node({ best: 6500, pruned: true, council: [{ from: 0, policy: NEW_POLICY }] });
    await expect(resume(s)).rejects.toThrow('run nightsync rebuild');
    node({ best: 7500, pruned: true, council: [{ from: 0, policy: LATER_POLICY }] });
    await expect(resume(s)).rejects.toThrow('run nightsync rebuild');
    node({ best: 8500, pruned: true, council: [{ from: 0, policy: POLICY }] });
    await expect(resume(s)).rejects.toThrow('run nightsync rebuild');
    await expect(resume(s, DOWN)).rejects.toThrow('run nightsync rebuild');
    expect(s.list()).toEqual(stored);
    await rebuilt(s);
    await expect(settle(s, DOWN)).resolves.toEqual({ ...stored, policies: [POLICY, NEW_POLICY, LATER_POLICY] });
    await expect(resume(s, DOWN)).resolves.toMatchObject({ midnightHeight: 4000 });
  });
});

describe('parameters of new epochs', () => {
  const nonce = (b: number) => Buffer.alloc(32, b);
  const param = (epoch: number, maxTxSize = 16384): EpochParam => ({ epoch, maxTxSize, nonce: nonce(epoch % 256) });
  const stored = new Map([[330, param(330, 16000)]]);
  const history: SizeHistory = { lifetime: 6, checkedFrom: 259, sizeProposal: undefined };

  it('carries maxTxSize into computed epochs and takes the node\'s current epoch', () => {
    const computed = new Map([[331, nonce(1)], [332, nonce(2)]]);
    const node = { epoch: 333, maxTxSize: 20000, nonce: nonce(3) };
    const params = newEpochParams([331, 332, 333], computed, node, (e) => stored.get(e), history);
    expect(params).toEqual([{ epoch: 331, maxTxSize: 16000, nonce: nonce(1) }, { epoch: 332, maxTxSize: 16000, nonce: nonce(2) }, node]);
  });

  it('refuses a computed nonce the node does not share', () => {
    expect(() => newEpochParams([331], new Map([[331, nonce(1)]]), param(331), (e) => stored.get(e), history)).toThrow('differs from the node');
  });

  it('names the epochs it has no nonce for', () => {
    expect(() => newEpochParams([331, 332], new Map(), undefined, (e) => stored.get(e), history)).toThrow('no nonce and maxTxSize for epochs 331, 332');
  });

  it('stops while a proposal to change maxTxSize may take effect', () => {
    const before = param(340);
    expect(() => carriedMaxTxSize(341, before, { ...history, sizeProposal: 333 })).toThrow('a proposal from epoch 333 may change it');
    expect(carriedMaxTxSize(342, param(341), { ...history, sizeProposal: 333 })).toBe(16384);
    expect(() => carriedMaxTxSize(266, param(265), history)).toThrow('blocks not checked');
    expect(carriedMaxTxSize(267, param(266), history)).toBe(16384);
    expect(() => carriedMaxTxSize(300, undefined, history)).toThrow('epoch 299 has no parameters');
  });

  it('takes the node\'s row where maxTxSize cannot be carried', () => {
    const h = { ...history, sizeProposal: 329 };
    expect(carryProblem(331, h)).toMatch('a proposal from epoch 329');
    const node = { epoch: 331, maxTxSize: 20000, nonce: nonce(1) };
    expect(newEpochParams([331], new Map([[331, nonce(1)]]), node, (e) => stored.get(e), h)).toEqual([node]);
  });
});

describe('write batches', () => {
  // The private parts a block passes through; `flush` empties the buffer without a database.
  function collector(batchBlocks: number) {
    const sync = new Sync({ batchBlocks } as Config, {} as Store) as unknown as {
      buffer: Block[]; bufferSize: number;
      forward(block: Block, tip: Tip, size: number): Promise<void>;
      flush(nearTip: boolean): Promise<void>;
    };
    const written: number[] = [];
    vi.spyOn(sync, 'flush').mockImplementation(async () => { written.push(sync.buffer.length); sync.buffer = []; sync.bufferSize = 0; });
    const add = (height: number, size: number) => sync.forward({ type: 'praos', height } as Block, { height: 1000 } as Tip, size);
    return { written, add };
  }

  it('writes after the configured number of blocks', async () => {
    const { written, add } = collector(3);
    for (let h = 1; h <= 7; h++) await add(h, 1000);
    expect(written).toEqual([3, 3]);
  });

  it('writes earlier when the collected blocks are large', async () => {
    const { written, add } = collector(1000);
    await add(1, 1000);
    await add(2, BATCH_SIZE / 2);
    await add(3, BATCH_SIZE / 2);
    await add(4, 1000);
    expect(written).toEqual([3]);
  });

  it('writes every block near the tip', async () => {
    const { written, add } = collector(1000);
    await add(998, 1000);
    await add(999, 1000);
    expect(written).toEqual([1, 1]);
  });
});
