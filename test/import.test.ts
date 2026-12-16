import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { importEpochs } from '../src/import';
import type { EpochParam, StakeEntry, Store } from '../src/store';

function fakeStore() {
  const params: EpochParam[] = [];
  const stake = new Map<number, StakeEntry[]>();
  const store = {
    pool: {},
    insertEpochParams: async (_c: unknown, p: EpochParam[]) => { params.push(...p); },
    inTransaction: async <T>(fn: (c: unknown) => Promise<T>) => fn({}),
    replaceStake: async (_c: unknown, epoch: number, entries: StakeEntry[]) => { stake.set(epoch, entries); },
  };
  return { store: store as unknown as Store, params, stake };
}

describe('epoch import from a db-sync export', () => {
  it('stores parameters and stake per epoch from the lines sql/export-epochs.sql writes', async () => {
    const file = join(mkdtempSync(join(tmpdir(), 'nightsync-')), 'epochs.jsonl');
    writeFileSync(file, [
      { epoch: 259, maxTxSize: 16384, nonce: 'ab'.repeat(32) },
      { epoch: 260, maxTxSize: 16384, nonce: 'cd'.repeat(32) },
      { epoch: 260, pool: '11'.repeat(28), amount: '5000000' },
      { epoch: 260, pool: '22'.repeat(28), amount: '7' },
    ].map((l) => JSON.stringify(l)).join('\n') + '\n\n');
    const { store, params, stake } = fakeStore();
    await importEpochs(store, file);

    expect(params.map((p) => [p.epoch, p.maxTxSize, p.nonce.toString('hex')])).toEqual([[259, 16384, 'ab'.repeat(32)], [260, 16384, 'cd'.repeat(32)]]);
    expect([...stake.keys()]).toEqual([260]);
    expect(stake.get(260)?.map((e) => [e.pool.toString('hex'), e.amount])).toEqual([['11'.repeat(28), 5000000n], ['22'.repeat(28), 7n]]);
  });
});
