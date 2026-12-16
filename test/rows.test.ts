import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { BlockPraos } from '@cardano-ogmios/schema';
import { SlotClock } from '../src/clock';
import { inId, maId, outId, txId } from '../src/ids';
import { buildRows, Known, outsideReferences, Watch } from '../src/rows';
import { scriptHashOf } from '../src/watch';

const block = (h: number) => JSON.parse(readFileSync(join(__dirname, 'fixtures', `preview-block-${h}.json`), 'utf8')) as BlockPraos;

// Preview: system start 2022-10-25, one era with one-second slots and one-day epochs.
const clock = new SlotClock(Date.UTC(2022, 9, 25), [
  { start: { time: { seconds: 0n }, slot: 0, epoch: 0 }, parameters: { epochLength: 86400, slotLength: { milliseconds: 1000n }, safeZone: 25920 } },
]);
const MAPPING = 'addr_test1wplxjzranravtp574s2wz00md7vz9rzpucu252je68u9a8qzjheng';
const CNIGHT = 'd2dbff622e509dda256fedbd31ef6e9fd98ed49ad91d5c0e07f68af1';

function knownFor(blocks: BlockPraos[], w: Watch): Known {
  const { refs, fullListProducers } = outsideReferences(blocks, w);
  const txIds = new Map<string, bigint>();
  [...new Set([...refs.map((r) => r.transaction.id), ...fullListProducers])].forEach((h, i) => txIds.set(h, txId(1000, i)));
  return { txIds, watchedOuts: new Set(), datumWanted: new Set() };
}

describe('rows of a block with a cNIGHT registration', () => {
  const b = block(4871629);
  const w: Watch = { addresses: new Set([MAPPING]), policies: new Set([scriptHashOf(MAPPING), CNIGHT]) };
  const rows = buildRows([b], clock, w, knownFor([b], w));

  it('derives the auth token policy from the mapping validator address', () => {
    expect(scriptHashOf(MAPPING)).toBe('7e69087d98fac5869eac14e13dfb6f98228c41e638aa2a59d1f85e9c');
  });

  it('writes the block as db-sync does', () => {
    expect(rows.blocks).toEqual([{
      id: 4871629n, hash: Buffer.from(b.id, 'hex'), epoch: 1486, slot: 128414224, height: 4871629, time: '2026-11-19 06:37:04', txCount: 4,
    }]);
    expect(rows.txs.map((t) => [t.id, t.blockIndex])).toEqual([0, 1, 2, 3].map((i) => [txId(4871629, i), i]));
  });

  it('keeps only the watched outputs, with every asset and the inline datum', () => {
    const tx = txId(4871629, 2);
    expect(rows.outs.map((o) => [o.id, o.index, o.address])).toEqual([
      [outId(tx, 0), 0, MAPPING],
      [outId(tx, 1), 1, 'addr_test1qrmmcmn473xk9nyh0jf3lrs0f8unm5y8d53z7ue3ua95whyy79t7xjdhpnphskh49pkch49vklmxa4tye7cqwuufveds94vyza'],
    ]);
    expect(rows.assets.map((a) => [a.id, a.policy.toString('hex'), a.quantity])).toEqual([
      [maId(outId(tx, 0), 0), '7e69087d98fac5869eac14e13dfb6f98228c41e638aa2a59d1f85e9c', 1n],
      [maId(outId(tx, 1), 0), CNIGHT, 1000000000n],
    ]);
    expect(rows.datums.map((d) => d.hash.toString('hex'))).toEqual(['67a3a460c38b40c90eb24b544a08712aa350bf54a6db73ca6d1f96ca17ceec41']);
    expect(rows.outs[0]!.dataHash?.toString('hex')).toBe('67a3a460c38b40c90eb24b544a08712aa350bf54a6db73ca6d1f96ca17ceec41');
  });

  it('keeps the whole input list of the transaction that creates watched outputs', () => {
    const tx = txId(4871629, 2);
    expect(rows.txIns.map((i) => [i.id, i.spender, i.index])).toEqual([[inId(tx, 0), tx, 0], [inId(tx, 1), tx, 0]]);
    expect(rows.placeholders).toHaveLength(2);
    expect(rows.placeholders.every((p) => p.address === '')).toBe(true);
  });
});

describe('rows of a transaction whose scripts failed', () => {
  const b = block(4741489);
  const ret = 'addr_test1vqqmp5gwv5ur8lmm8xmhrjwyt2wzw5c5qmhmcuqsxzr45qqgatjw2';
  const w: Watch = { addresses: new Set([ret]), policies: new Set() };
  const rows = buildRows([b], clock, w, knownFor([b], w));

  it('records the collateral return after the regular outputs and the collateral inputs', () => {
    const tx = txId(4741489, 0);
    expect(rows.outs.map((o) => [o.index, o.address])).toEqual([[2, ret]]);
    expect(rows.txIns.map((i) => [i.id, i.index])).toEqual([[inId(tx, 0), 0]]);
  });
});

describe('spends across batches', () => {
  it('records a spend of a stored watched output and marks the transaction for its metadata', () => {
    const b = block(4741489);
    const tx = b.transactions![0]!;
    const spent = tx.collaterals![0]!;
    const w: Watch = { addresses: new Set(), policies: new Set() };
    const known: Known = { txIds: new Map([[spent.transaction.id, 77n]]), watchedOuts: new Set([`${spent.transaction.id}#${spent.index}`]), datumWanted: new Set() };
    const rows = buildRows([b], clock, w, known);
    expect(rows.txIns).toEqual([{ id: inId(txId(4741489, 0), 0), spender: txId(4741489, 0), producer: 77n, index: 0 }]);
    expect(rows.placeholders).toEqual([]);
  });
});
