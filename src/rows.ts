import type { BlockPraos, SubTransaction, Transaction, TransactionOutput, TransactionOutputReference } from '@cardano-ogmios/schema';
import { blake2b_256 } from '@harmoniclabs/crypto';
import { metadatumJson, plutusDataJson } from './cbor-json';
import { dbsyncTime, SlotClock } from './clock';
import { blockId, inId, maId, outId, txId } from './ids';
import { Json, jsonbText } from './json';
import { ogmiosInt } from './ogmios-json';

export interface BlockRow { id: bigint; hash: Buffer; epoch: number; slot: number; height: number; time: string; txCount: number }
export interface TxRow { id: bigint; hash: Buffer; blockId: bigint; blockIndex: number }
export interface OutRow { id: bigint; txId: bigint; index: number; address: string; dataHash: Buffer | null }
export interface AssetRow { id: bigint; outId: bigint; policy: Buffer; name: Buffer; quantity: bigint }
export interface TxInRow { id: bigint; spender: bigint; producer: bigint; index: number }
export interface DatumRow { hash: Buffer; txId: bigint; value: string | null; bytes: Buffer }
export interface MetaRow { key: bigint; json: string | null; bytes: Buffer; txId: bigint }
export interface UtxoRow { hash: Buffer; index: number; txId: bigint }

export interface Rows {
  blocks: BlockRow[];
  txs: TxRow[];
  outs: OutRow[];
  /** Outputs spent by a transaction whose input list is kept; only their position is known. */
  placeholders: OutRow[];
  assets: AssetRow[];
  txIns: TxInRow[];
  datums: DatumRow[];
  metas: MetaRow[];
  /** Watched outputs the batch creates and leaves unspent. */
  utxoAdded: UtxoRow[];
  /** Stored watched outputs the batch spends. */
  utxoSpent: Omit<UtxoRow, 'txId'>[];
}

export interface Watch { addresses: Set<string>; policies: Set<string> }

/** What the database already holds, for references that point outside the batch. */
export interface Known {
  txIds: Map<string, bigint>; // transaction hash to id, including placeholders for transactions before the sync start
  watchedOuts: Set<string>; // "hash#index" of stored watched outputs that are unspent
  datumWanted: Set<string>; // datum hashes of stored outputs that have no datum row yet
}

export const refKey = (r: TransactionOutputReference) => `${r.transaction.id}#${r.index}`;
const buf = (hex: string) => Buffer.from(hex, 'hex');
const fromKey = (key: string) => {
  const [hash, index] = key.split('#');
  return { hash: buf(hash!), index: Number(index) };
};

type AnyTransaction = Transaction | SubTransaction;

/** A nested transaction has no collateral of its own, so only a top-level one can fail. */
const failed = (tx: AnyTransaction): tx is Transaction & { spends: 'collaterals' } => 'spends' in tx && tx.spends === 'collaterals';

// The transactions of a block in row order. Nested ones follow the transaction around them and share its
// block index. When its scripts failed, the ledger applied none of them.
export function appliedTransactions(b: BlockPraos): { tx: AnyTransaction; blockIndex: number }[] {
  return (b.transactions ?? []).flatMap((tx, blockIndex) =>
    [tx, ...(failed(tx) ? [] : (tx.subTransactions ?? []))].map((t) => ({ tx: t, blockIndex })));
}

/** Inputs as db-sync records them: collateral inputs for a transaction whose scripts failed. */
export function spentInputs(tx: AnyTransaction): TransactionOutputReference[] {
  return failed(tx) ? (tx.collaterals ?? []) : tx.inputs;
}

/** Outputs with their index; a failed transaction only creates its collateral return, after the regular outputs. */
export function createdOutputs(tx: AnyTransaction): [number, TransactionOutput][] {
  const outs = tx.outputs ?? [];
  if (failed(tx)) return tx.collateralReturn ? [[outs.length, tx.collateralReturn]] : [];
  return outs.map((o, i) => [i, o]);
}

export function isWatched(o: TransactionOutput, w: Watch): boolean {
  if (w.addresses.has(o.address)) return true;
  return Object.keys(o.value).some((p) => p !== 'ada' && w.policies.has(p));
}

/** Transactions that create a watched output keep their whole input list, as registration lookups read it. */
function createsWatched(tx: AnyTransaction, w: Watch): boolean {
  return createdOutputs(tx).some(([, o]) => isWatched(o, w));
}

/** References the batch needs answered by the database before rows can be built. */
export function outsideReferences(blocks: BlockPraos[], w: Watch): { refs: TransactionOutputReference[]; fullListProducers: string[]; witnessDatums: string[] } {
  const inBatch = new Set<string>();
  const refs = new Map<string, TransactionOutputReference>();
  const fullListProducers = new Set<string>();
  const witnessDatums = new Set<string>();
  for (const b of blocks) {
    for (const { tx } of appliedTransactions(b)) {
      const full = createsWatched(tx, w);
      for (const r of spentInputs(tx)) {
        if (inBatch.has(r.transaction.id)) continue;
        refs.set(refKey(r), r);
        if (full) fullListProducers.add(r.transaction.id);
      }
      for (const h of Object.keys(tx.datums ?? {})) witnessDatums.add(h);
      inBatch.add(tx.id);
    }
  }
  return { refs: [...refs.values()], fullListProducers: [...fullListProducers], witnessDatums: [...witnessDatums] };
}

/** CBOR of the one-entry map db-sync keeps in `tx_metadata.bytes`. */
export function metadataBytes(label: bigint, value: Uint8Array): Uint8Array {
  return Buffer.concat([Buffer.from([0xa1]), cborUint(label), value]);
}

function cborUint(n: bigint): Buffer {
  if (n < 24n) return Buffer.from([Number(n)]);
  if (n < 0x100n) return Buffer.from([0x18, Number(n)]);
  if (n < 0x10000n) { const b = Buffer.alloc(3); b[0] = 0x19; b.writeUInt16BE(Number(n), 1); return b; }
  if (n < 0x100000000n) { const b = Buffer.alloc(5); b[0] = 0x1a; b.writeUInt32BE(Number(n), 1); return b; }
  const b = Buffer.alloc(9); b[0] = 0x1b; b.writeBigUInt64BE(n, 1); return b;
}

function jsonOrNull(convert: (b: Uint8Array) => Json, bytes: Uint8Array): string | null {
  try {
    return jsonbText(convert(bytes));
  } catch {
    return null;
  }
}

/** Rows for a batch of consecutive blocks, in the layout of cardano-db-sync 13.7. */
export function buildRows(blocks: BlockPraos[], clock: SlotClock, w: Watch, known: Known): Rows {
  const rows: Rows = { blocks: [], txs: [], outs: [], placeholders: [], assets: [], txIns: [], datums: [], metas: [], utxoAdded: [], utxoSpent: [] };
  const txIds = new Map(known.txIds);
  const watched = new Set(known.watchedOuts);
  const created = new Map<string, bigint>();
  const datumWanted = new Set(known.datumWanted);
  const datumDone = new Set<string>();
  const placeholderDone = new Set<string>();

  const addDatum = (hash: string, bytes: Buffer, tx: bigint) => {
    if (datumDone.has(hash)) return;
    datumDone.add(hash);
    datumWanted.delete(hash);
    rows.datums.push({ hash: buf(hash), txId: tx, value: jsonOrNull(plutusDataJson, bytes), bytes });
  };

  for (const b of blocks) {
    rows.blocks.push({
      id: blockId(b.height), hash: buf(b.id), epoch: clock.epoch(b.slot), slot: b.slot, height: b.height,
      time: dbsyncTime(clock.timeMs(b.slot)), txCount: (b.transactions ?? []).length,
    });
    appliedTransactions(b).forEach(({ tx, blockIndex }, position) => {
      const id = txId(b.height, position);
      rows.txs.push({ id, hash: buf(tx.id), blockId: blockId(b.height), blockIndex });
      const full = createsWatched(tx, w);
      let relevant = full;

      spentInputs(tx).forEach((r, ordinal) => {
        const key = refKey(r);
        const spendsWatched = watched.has(key);
        if (!full && !spendsWatched) return;
        const producer = txIds.get(r.transaction.id);
        if (producer === undefined) throw new Error(`transaction ${r.transaction.id} spent by ${tx.id} is unknown`);
        rows.txIns.push({ id: inId(id, ordinal), spender: id, producer, index: r.index });
        if (spendsWatched) {
          relevant = true;
          watched.delete(key);
        } else if (!placeholderDone.has(key)) {
          placeholderDone.add(key);
          rows.placeholders.push({ id: outId(producer, r.index), txId: producer, index: r.index, address: '', dataHash: null });
        }
      });

      const witness = tx.datums ?? {};
      for (const [index, o] of createdOutputs(tx)) {
        if (!isWatched(o, w)) continue;
        const oid = outId(id, index);
        let dataHash: string | null = o.datumHash ?? null;
        if (o.datum) {
          const bytes = buf(o.datum);
          dataHash = Buffer.from(blake2b_256(bytes)).toString('hex');
          addDatum(dataHash, bytes, id);
        } else if (dataHash) {
          const revealed = witness[dataHash];
          if (revealed) addDatum(dataHash, buf(revealed), id);
          else if (!datumDone.has(dataHash)) datumWanted.add(dataHash);
        }
        rows.outs.push({ id: oid, txId: id, index, address: o.address, dataHash: dataHash ? buf(dataHash) : null });
        const assets = Object.entries(o.value)
          .filter(([p]) => p !== 'ada')
          .flatMap(([policy, names]) => Object.entries(names).map(([name, q]) => ({ policy, name, quantity: ogmiosInt(q) })))
          .sort((x, y) => (x.policy === y.policy ? cmp(x.name, y.name) : cmp(x.policy, y.policy)));
        assets.forEach((a, k) => rows.assets.push({ id: maId(oid, k), outId: oid, policy: buf(a.policy), name: buf(a.name), quantity: a.quantity }));
        watched.add(`${tx.id}#${index}`);
        created.set(`${tx.id}#${index}`, id);
      }
      // A datum hash of a watched output can be resolved by any later transaction's witnesses.
      for (const [hash, cbor] of Object.entries(witness)) if (datumWanted.has(hash)) addDatum(hash, buf(cbor), id);

      if (relevant && tx.metadata) {
        for (const [label, m] of Object.entries(tx.metadata.labels)) {
          // Ogmios' JSON form of a metadatum leaves out fields whose value is bytes; only the CBOR is complete.
          if (m.cbor === undefined) throw new Error(`metadata label ${label} of ${tx.id} came without CBOR; run Ogmios with --include-metadata-cbor`);
          const key = BigInt(label);
          const value = buf(m.cbor);
          rows.metas.push({ key, json: jsonOrNull(metadatumJson, value), bytes: Buffer.from(metadataBytes(key, value)), txId: id });
        }
      }
      txIds.set(tx.id, id);
    });
  }
  for (const key of known.watchedOuts) if (!watched.has(key)) rows.utxoSpent.push(fromKey(key));
  for (const [key, tx] of created) if (watched.has(key)) rows.utxoAdded.push({ ...fromKey(key), txId: tx });
  return rows;
}

const cmp = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
