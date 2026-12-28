import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { BlockPraos, MetadataLabels } from '@cardano-ogmios/schema';
import { Cbor, CborArray, CborText } from '@harmoniclabs/cbor';
import { SlotClock } from '../src/clock';
import { inId, maId, outId, txId } from '../src/ids';
import { parseJson } from '../src/json';
import { buildRows, Known, outsideReferences, Watch } from '../src/rows';
import { scriptHashOf } from '../src/watch';

const fixture = (name: string) => JSON.parse(readFileSync(join(__dirname, 'fixtures', name), 'utf8')) as BlockPraos;
const block = (h: number) => fixture(`preview-block-${h}.json`);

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

  it('lists the watched outputs it creates as unspent', () => {
    const hashOf = new Map(rows.txs.map((t) => [t.id, t.hash.toString('hex')]));
    expect(rows.utxoAdded.map((u) => [u.hash.toString('hex'), u.index, u.txId])).toEqual(rows.outs.map((o) => [hashOf.get(o.txId), o.index, o.txId]));
    expect(rows.utxoSpent).toEqual([]);
  });

  it('leaves out a watched output that is created and spent in the same batch', () => {
    const [first, ...others] = rows.utxoAdded;
    const next = block(4741489);
    next.height = b.height + 1;
    next.transactions![0]!.collaterals = [{ transaction: { id: first!.hash.toString('hex') }, index: first!.index }];
    const both = buildRows([b, next], clock, w, knownFor([b, next], w));
    expect(both.txIns.at(-1)).toMatchObject({ spender: txId(next.height, 0), producer: first!.txId, index: first!.index });
    expect(both.utxoAdded).toEqual(others);
    expect(both.utxoSpent).toEqual([]);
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

describe('rows of a block with a nested transaction', () => {
  // One transaction with one nested in it, from a Dijkstra test network; both create outputs with tokens of POLICY.
  const POLICY = '09169bb6f5ff5b246d65d65935b2222cc53b5e677d7ed22771878972';
  const w: Watch = { addresses: new Set(), policies: new Set([POLICY]) };
  const read = () => fixture('dijkstra-block-3736.json');
  const outer = read().transactions![0]!;
  const nested = outer.subTransactions![0]!;
  const [first, second] = [txId(3736, 0), txId(3736, 1)];

  it('writes the nested transaction after the one around it, with the same block index', () => {
    const b = read();
    b.transactions!.push({ ...outer, id: 'ab'.repeat(32), subTransactions: undefined });
    const rows = buildRows([b], clock, w, knownFor([b], w));
    expect(rows.txs.map((t) => [t.id, t.hash.toString('hex'), t.blockIndex])).toEqual([
      [first, outer.id, 0], [second, nested.id, 0], [txId(3736, 2), 'ab'.repeat(32), 1],
    ]);
    expect(rows.blocks[0]!.txCount).toBe(2);
  });

  it('keeps its watched outputs and its input list', () => {
    const b = read();
    expect(outsideReferences([b], w).refs.map((r) => r.transaction.id)).toContain(nested.inputs[0]!.transaction.id);
    const rows = buildRows([b], clock, w, knownFor([b], w));
    expect(rows.outs.filter((o) => o.txId === second).map((o) => [o.id, o.index, o.address])).toEqual([[outId(second, 0), 0, nested.outputs![0]!.address]]);
    expect(rows.txIns.filter((i) => i.spender === second).map((i) => [i.id, i.index])).toEqual([[inId(second, 0), 0]]);
    expect(rows.utxoAdded.map((u) => [u.hash.toString('hex'), u.txId])).toContainEqual([nested.id, second]);
  });

  it('records a watched output that it spends', () => {
    const spent = nested.inputs[0]!;
    const known = knownFor([read()], w);
    known.watchedOuts.add(`${spent.transaction.id}#${spent.index}`);
    expect(buildRows([read()], clock, w, known).utxoSpent).toEqual([{ hash: Buffer.from(spent.transaction.id, 'hex'), index: spent.index }]);
  });

  it('leaves it out when the scripts of the transaction around it failed', () => {
    const b = read();
    b.transactions![0]!.spends = 'collaterals';
    const rows = buildRows([b], clock, w, knownFor([b], w));
    expect(rows.txs.map((t) => t.hash.toString('hex'))).toEqual([outer.id]);
    expect(rows.txIns.every((i) => i.spender === first)).toBe(true);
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
    expect(rows.utxoSpent).toEqual([{ hash: Buffer.from(spent.transaction.id, 'hex'), index: spent.index }]);
  });
});

describe('metadata of a watched transaction', () => {
  // Label 1 of mainnet transaction 005014b4...; Ogmios' JSON form of it lacks the bytes field uniqueId.
  const UNIQUE_ID = 'af2094f10d168388e3a0685bf934b48df9828f572c46f1182bc9dafb94de0fdd';
  const LABEL_1 = `a36b746f6b656e5061697249441904d864747970650268756e6971756549645820${UNIQUE_ID}`;
  const w: Watch = { addresses: new Set([MAPPING]), policies: new Set([scriptHashOf(MAPPING), CNIGHT]) };
  const metas = (labels: MetadataLabels) => {
    const b = block(4871629);
    b.transactions![2]!.metadata = { hash: '00'.repeat(32), labels };
    return buildRows([b], clock, w, knownFor([b], w)).metas;
  };
  const textCbor = (t: string) => Buffer.from(Cbor.encode(new CborArray([new CborText(t)]))).toString('hex');

  it('stores the original CBOR and the JSON db-sync stores, with bytes as 0x text', () => {
    const [m] = metas({ 1: { cbor: LABEL_1, json: { tokenPairID: 1240n, type: 2n } } });
    expect(m!.key).toBe(1n);
    expect(m!.bytes.toString('hex')).toBe(`a101${LABEL_1}`);
    expect(parseJson(m!.json!)).toEqual({ tokenPairID: 1240n, type: 2n, uniqueId: `0x${UNIQUE_ID}` });
  });

  it('refuses metadata that came without CBOR', () => {
    expect(() => metas({ 1: { json: { tokenPairID: 1240n, type: 2n } } })).toThrow(/--include-metadata-cbor/);
  });

  it('stores null json wherever db-sync writes \\u000, and keeps tab, newline and return', () => {
    const json = (t: string) => metas({ 1: { cbor: textCbor(t) } })[0]!.json;
    for (const c of ['\u0000', '\u0001', '\b', '\f', '\u000b', '\u000f', '\\u0001']) expect(json(`a${c}`)).toBeNull();
    expect(json('a\tb\nc\rd\u0010')).toBe('["a\\tb\\nc\\rd\\u0010"]');
    expect(json('\\b\\f')).toBe('["\\\\b\\\\f"]');
  });

  it('stores null json beyond 2000 levels of nesting and keeps the bytes', () => {
    const nested = (depth: number) => '81'.repeat(depth) + '01';
    expect(metas({ 1: { cbor: nested(2000) } })[0]!.json).toBe('['.repeat(2000) + '1' + ']'.repeat(2000));
    for (const depth of [2001, 100_000]) {
      const [m] = metas({ 1: { cbor: nested(depth) } });
      expect(m!.json).toBeNull();
      expect(m!.bytes.toString('hex')).toBe(`a101${nested(depth)}`);
    }
  });
});
