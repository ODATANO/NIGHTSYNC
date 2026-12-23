import type { Point, TransactionOutputReference } from '@cardano-ogmios/schema';
import { Pool, PoolClient } from 'pg';
import { lastMaId, lastOutId, lastTxId } from './ids';
import { log } from './log';
import type { Known, Rows } from './rows';

export interface StakeEntry { pool: Buffer; amount: bigint }
export interface EpochParam { epoch: number; maxTxSize: number; nonce: Buffer }

const s = (xs: bigint[]) => xs.map(String);

/** The db-sync shaped Postgres. Every write of one batch runs in one transaction. */
export class Store {
  constructor(readonly pool: Pool) {}

  async tip(): Promise<{ height: number; slot: number; epoch: number } | undefined> {
    const r = await this.pool.query('SELECT block_no, slot_no, epoch_no FROM block ORDER BY id DESC LIMIT 1');
    const row = r.rows[0];
    return row ? { height: Number(row.block_no), slot: Number(row.slot_no), epoch: Number(row.epoch_no) } : undefined;
  }

  /** The newest blocks as intersection candidates, newest first. */
  async recentPoints(n: number): Promise<Point[]> {
    const r = await this.pool.query("SELECT slot_no, encode(hash, 'hex') AS block_hash FROM block ORDER BY block.id DESC LIMIT $1", [n]);
    return r.rows.map((x) => ({ slot: Number(x.slot_no), id: x.block_hash as string }));
  }

  async lastPointOfEpoch(epoch: number): Promise<Point | undefined> {
    const r = await this.pool.query("SELECT slot_no, encode(hash, 'hex') AS block_hash FROM block WHERE epoch_no = $1 ORDER BY id DESC LIMIT 1", [epoch]);
    const row = r.rows[0];
    return row ? { slot: Number(row.slot_no), id: row.block_hash as string } : undefined;
  }

  /** The stored block `depth` blocks below the newest, with its epoch and the hash of the block before it. */
  async blockAtDepth(depth: number): Promise<{ point: Point; epoch: number; ancestor: string } | undefined> {
    const r = await this.pool.query(
      `SELECT b.slot_no, encode(b.hash, 'hex') AS block_hash, b.epoch_no, encode(a.hash, 'hex') AS ancestor
       FROM (SELECT * FROM block ORDER BY id DESC OFFSET $1 LIMIT 1) b JOIN block a ON a.id = b.id - 1`,
      [depth],
    );
    const x = r.rows[0];
    return x ? { point: { slot: Number(x.slot_no), id: x.block_hash as string }, epoch: Number(x.epoch_no), ancestor: x.ancestor as string } : undefined;
  }

  /** Hash of the stored block at a height; block ids are heights. */
  async blockHashAt(height: number): Promise<string | undefined> {
    const r = await this.pool.query("SELECT encode(hash, 'hex') AS block_hash FROM block WHERE id = $1", [height]);
    return r.rows[0]?.block_hash as string | undefined;
  }

  async heightOf(hash: string): Promise<number | undefined> {
    const r = await this.pool.query('SELECT block_no FROM block WHERE hash = $1', [Buffer.from(hash, 'hex')]);
    return r.rows[0] ? Number(r.rows[0].block_no) : undefined;
  }

  async getState(key: string): Promise<string | undefined> {
    const r = await this.pool.query('SELECT value FROM nightsync_state WHERE key = $1', [key]);
    return r.rows[0]?.value;
  }

  async setState(key: string, value: string, c: Pool | PoolClient = this.pool): Promise<void> {
    await c.query('INSERT INTO nightsync_state (key, value) VALUES ($1, $2) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value', [key, value]);
  }

  async deleteState(key: string, c: Pool | PoolClient = this.pool): Promise<void> {
    await c.query('DELETE FROM nightsync_state WHERE key = $1', [key]);
  }

  /** Chain time of the newest stored block. */
  async tipTime(): Promise<Date | undefined> {
    // extract(epoch) reads the zoneless column as UTC, as db-sync writes it.
    const r = await this.pool.query('SELECT extract(epoch FROM "time")::float8 AS t FROM block ORDER BY id DESC LIMIT 1');
    return r.rows[0] ? new Date(Number(r.rows[0].t) * 1000) : undefined;
  }

  /** Epochs of the oldest and the newest stored block. */
  async epochSpan(): Promise<{ first: number; newest: number } | undefined> {
    const r = await this.pool.query(
      'SELECT (SELECT epoch_no FROM block ORDER BY id LIMIT 1) AS first, (SELECT epoch_no FROM block ORDER BY id DESC LIMIT 1) AS newest',
    );
    const x = r.rows[0];
    return x.first === null ? undefined : { first: Number(x.first), newest: Number(x.newest) };
  }

  /** Brings a database created by an earlier release to the layout of sql/schema.sql. */
  async upgrade(): Promise<void> {
    await this.inTransaction(async (c) => {
      const utxo = await c.query("SELECT to_regclass('nightsync_watched_utxo') IS NULL AS missing");
      if (!utxo.rows[0].missing) return;
      log.info('creating nightsync_watched_utxo from the stored outputs');
      await c.query(
        `CREATE TABLE nightsync_watched_utxo (
           hash hash32type NOT NULL, index txindex NOT NULL, tx_id bigint NOT NULL, PRIMARY KEY (hash, index))`,
      );
      await c.query(
        `INSERT INTO nightsync_watched_utxo (hash, index, tx_id)
         SELECT t.hash, o.index, o.tx_id FROM tx_out o JOIN tx t ON t.id = o.tx_id
          WHERE o.address <> '' AND NOT EXISTS (SELECT 1 FROM tx_in i WHERE i.tx_out_id = o.tx_id AND i.tx_out_index = o.index)`,
      );
    });
    // The old index goes last, so the node waits for its lock only for the commit.
    await this.inTransaction(async (c) => {
      const hash = await c.query("SELECT 1 FROM pg_indexes WHERE indexname = 'idx_tx_out_address' AND indexdef LIKE '% USING hash %'");
      if (!hash.rowCount) return;
      log.info('replacing the hash index on tx_out.address with a btree');
      await c.query('CREATE INDEX idx_tx_out_address_btree ON tx_out (address)');
      await c.query('DROP INDEX idx_tx_out_address');
      await c.query('ALTER INDEX idx_tx_out_address_btree RENAME TO idx_tx_out_address');
    });
  }

  /** Empties the chain tables and forgets what was read from them. Epoch parameters, stake and watch list stay. */
  async clearChain(c: PoolClient): Promise<void> {
    await c.query('TRUNCATE block, tx, tx_out, tx_in, multi_asset, ma_tx_out, datum, tx_metadata, nightsync_watched_utxo RESTART IDENTITY');
    await c.query("DELETE FROM nightsync_state WHERE key IN ('watch_list_added', 'nonce_state', 'proposals_checked_from')");
  }

  async inTransaction<T>(fn: (c: PoolClient) => Promise<T>): Promise<T> {
    const c = await this.pool.connect();
    try {
      await c.query('BEGIN');
      const out = await fn(c);
      await c.query('COMMIT');
      return out;
    } catch (e) {
      await c.query('ROLLBACK');
      throw e;
    } finally {
      c.release();
    }
  }

  /** Answers the references a batch makes outside itself. Unknown producers of kept input lists get placeholder rows. */
  async known(c: PoolClient, refs: TransactionOutputReference[], fullListProducers: string[], witnessDatums: string[]): Promise<Known> {
    const txIds = new Map<string, bigint>();
    const watchedOuts = new Set<string>();
    if (refs.length) {
      const r = await c.query(
        `SELECT encode(w.hash, 'hex') AS h, w.index, w.tx_id FROM unnest($1::bytea[], $2::int[]) AS r(h, i)
           JOIN nightsync_watched_utxo w ON w.hash = r.h AND w.index = r.i`,
        [refs.map((x) => Buffer.from(x.transaction.id, 'hex')), refs.map((x) => x.index)],
      );
      for (const x of r.rows) {
        watchedOuts.add(`${x.h}#${x.index}`);
        txIds.set(x.h, BigInt(x.tx_id));
      }
    }
    const producers = fullListProducers.filter((h) => !txIds.has(h)).map((h) => Buffer.from(h, 'hex'));
    if (producers.length) {
      const r = await c.query("SELECT encode(hash, 'hex') AS h, id FROM tx WHERE hash = ANY($1::bytea[])", [producers]);
      for (const x of r.rows) txIds.set(x.h, BigInt(x.id));
    }
    const missing = fullListProducers.filter((h) => !txIds.has(h)).map((h) => Buffer.from(h, 'hex'));
    if (missing.length) {
      await c.query(
        "INSERT INTO tx (id, hash, block_id, block_index) SELECT -nextval('nightsync_synthetic_tx'), h, -1, 0 FROM unnest($1::bytea[]) h ON CONFLICT (hash) DO NOTHING",
        [missing],
      );
      const r = await c.query("SELECT encode(hash, 'hex') AS h, id FROM tx WHERE hash = ANY($1::bytea[])", [missing]);
      for (const x of r.rows) txIds.set(x.h, BigInt(x.id));
    }
    const datumWanted = new Set<string>();
    if (witnessDatums.length) {
      const r = await c.query(
        `SELECT DISTINCT encode(o.data_hash, 'hex') AS h FROM tx_out o
          WHERE o.data_hash = ANY($1::bytea[]) AND NOT EXISTS (SELECT 1 FROM datum d WHERE d.hash = o.data_hash)`,
        [witnessDatums.map((h) => Buffer.from(h, 'hex'))],
      );
      for (const x of r.rows) datumWanted.add(x.h);
    }
    return { txIds, watchedOuts, datumWanted };
  }

  async write(c: PoolClient, rows: Rows): Promise<void> {
    const { blocks, txs, outs, placeholders, assets, txIns, datums, metas, utxoAdded, utxoSpent } = rows;
    if (blocks.length) {
      await c.query(
        `INSERT INTO block (id, hash, epoch_no, slot_no, block_no, time, tx_count)
         SELECT * FROM unnest($1::bigint[], $2::bytea[], $3::int[], $4::bigint[], $5::int[], $6::timestamp[], $7::bigint[])`,
        [s(blocks.map((b) => b.id)), blocks.map((b) => b.hash), blocks.map((b) => b.epoch), blocks.map((b) => b.slot),
          blocks.map((b) => b.height), blocks.map((b) => b.time), blocks.map((b) => b.txCount)],
      );
    }
    if (txs.length) {
      await c.query(
        'INSERT INTO tx (id, hash, block_id, block_index) SELECT * FROM unnest($1::bigint[], $2::bytea[], $3::bigint[], $4::int[])',
        [s(txs.map((t) => t.id)), txs.map((t) => t.hash), s(txs.map((t) => t.blockId)), txs.map((t) => t.blockIndex)],
      );
    }
    for (const [list, conflict] of [[outs, ''], [placeholders, 'ON CONFLICT (tx_id, index) DO NOTHING']] as const) {
      if (!list.length) continue;
      await c.query(
        `INSERT INTO tx_out (id, tx_id, index, address, data_hash)
         SELECT * FROM unnest($1::bigint[], $2::bigint[], $3::smallint[], $4::varchar[], $5::bytea[]) ${conflict}`,
        [s(list.map((o) => o.id)), s(list.map((o) => o.txId)), list.map((o) => o.index), list.map((o) => o.address), list.map((o) => o.dataHash)],
      );
    }
    if (assets.length) {
      const pairs = new Map<string, [Buffer, Buffer]>();
      for (const a of assets) pairs.set(`${a.policy.toString('hex')}.${a.name.toString('hex')}`, [a.policy, a.name]);
      const policies = [...pairs.values()].map((p) => p[0]);
      const names = [...pairs.values()].map((p) => p[1]);
      // Asset ids never change once given out: the node keeps them in a cache.
      await c.query(
        'INSERT INTO multi_asset (policy, name) SELECT * FROM unnest($1::bytea[], $2::bytea[]) ON CONFLICT (policy, name) DO NOTHING',
        [policies, names],
      );
      const r = await c.query(
        `SELECT m.id, encode(m.policy, 'hex') || '.' || encode(m.name, 'hex') AS k
           FROM unnest($1::bytea[], $2::bytea[]) AS p(policy, name)
           JOIN multi_asset m ON m.policy = p.policy AND m.name = p.name`,
        [policies, names],
      );
      const ident = new Map<string, string>(r.rows.map((x) => [x.k, String(x.id)]));
      await c.query(
        'INSERT INTO ma_tx_out (id, quantity, tx_out_id, ident) SELECT * FROM unnest($1::bigint[], $2::numeric[], $3::bigint[], $4::bigint[])',
        [s(assets.map((a) => a.id)), s(assets.map((a) => a.quantity)), s(assets.map((a) => a.outId)),
          assets.map((a) => ident.get(`${a.policy.toString('hex')}.${a.name.toString('hex')}`)!)],
      );
    }
    if (txIns.length) {
      await c.query(
        'INSERT INTO tx_in (id, tx_in_id, tx_out_id, tx_out_index) SELECT * FROM unnest($1::bigint[], $2::bigint[], $3::bigint[], $4::smallint[])',
        [s(txIns.map((i) => i.id)), s(txIns.map((i) => i.spender)), s(txIns.map((i) => i.producer)), txIns.map((i) => i.index)],
      );
    }
    if (datums.length) {
      await c.query(
        `INSERT INTO datum (hash, tx_id, value, bytes)
         SELECT * FROM unnest($1::bytea[], $2::bigint[], $3::jsonb[], $4::bytea[]) ON CONFLICT (hash) DO NOTHING`,
        [datums.map((d) => d.hash), s(datums.map((d) => d.txId)), datums.map((d) => d.value), datums.map((d) => d.bytes)],
      );
    }
    if (metas.length) {
      await c.query(
        'INSERT INTO tx_metadata (key, json, bytes, tx_id) SELECT * FROM unnest($1::numeric[], $2::jsonb[], $3::bytea[], $4::bigint[])',
        [s(metas.map((m) => m.key)), metas.map((m) => m.json), metas.map((m) => m.bytes), s(metas.map((m) => m.txId))],
      );
    }
    if (utxoSpent.length) {
      await c.query(
        'DELETE FROM nightsync_watched_utxo w USING unnest($1::bytea[], $2::int[]) AS u(hash, index) WHERE w.hash = u.hash AND w.index = u.index',
        [utxoSpent.map((u) => u.hash), utxoSpent.map((u) => u.index)],
      );
    }
    if (utxoAdded.length) {
      await c.query(
        'INSERT INTO nightsync_watched_utxo (hash, index, tx_id) SELECT * FROM unnest($1::bytea[], $2::smallint[], $3::bigint[])',
        [utxoAdded.map((u) => u.hash), utxoAdded.map((u) => u.index), s(utxoAdded.map((u) => u.txId))],
      );
    }
  }

  // Removes every row above a block. When the rollback leaves `tipEpoch`, its parameters and the stake of
  // `tipEpoch + 1` go too, as both were read from the ledger in it. Older epoch rows stay, imported ones included.
  async rollbackTo(c: PoolClient, height: number, epoch: number, tipEpoch: number): Promise<void> {
    const tx = lastTxId(height);
    // Watched outputs spent by the removed blocks are unspent again.
    await c.query(
      `INSERT INTO nightsync_watched_utxo (hash, index, tx_id)
       SELECT t.hash, o.index, o.tx_id FROM tx_in i
         JOIN tx_out o ON o.tx_id = i.tx_out_id AND o.index = i.tx_out_index
         JOIN tx t ON t.id = o.tx_id
        WHERE i.tx_in_id > $1 AND o.tx_id <= $1 AND o.address <> ''`,
      [String(tx)],
    );
    await c.query('DELETE FROM nightsync_watched_utxo WHERE tx_id > $1', [String(tx)]);
    await c.query('DELETE FROM ma_tx_out WHERE id > $1', [String(lastMaId(lastOutId(tx)))]);
    await c.query('DELETE FROM tx_out WHERE tx_id > $1', [String(tx)]);
    await c.query('DELETE FROM tx_in WHERE tx_in_id > $1', [String(tx)]);
    await c.query('DELETE FROM datum WHERE tx_id > $1', [String(tx)]);
    await c.query('DELETE FROM tx_metadata WHERE tx_id > $1', [String(tx)]);
    await c.query('DELETE FROM tx WHERE id > $1', [String(tx)]);
    await c.query('DELETE FROM block WHERE id > $1', [height]);
    if (epoch < tipEpoch) {
      await c.query('DELETE FROM epoch_param WHERE epoch_no >= $1', [tipEpoch]);
      await c.query('DELETE FROM epoch_stake WHERE epoch_no >= $1', [tipEpoch + 1]);
    }
  }

  async epochParamEpochs(): Promise<Set<number>> {
    const r = await this.pool.query('SELECT epoch_no FROM epoch_param');
    return new Set(r.rows.map((x) => Number(x.epoch_no)));
  }

  async epochParams(): Promise<EpochParam[]> {
    const r = await this.pool.query('SELECT epoch_no, max_tx_size, nonce FROM epoch_param ORDER BY epoch_no');
    return r.rows.map((x) => ({ epoch: Number(x.epoch_no), maxTxSize: Number(x.max_tx_size), nonce: x.nonce as Buffer }));
  }

  async insertEpochParams(c: Pool | PoolClient, params: EpochParam[]): Promise<void> {
    if (!params.length) return;
    await c.query(
      `INSERT INTO epoch_param (epoch_no, max_tx_size, nonce) SELECT * FROM unnest($1::int[], $2::int[], $3::bytea[])
       ON CONFLICT (epoch_no) DO UPDATE SET max_tx_size = EXCLUDED.max_tx_size, nonce = EXCLUDED.nonce`,
      [params.map((p) => p.epoch), params.map((p) => p.maxTxSize), params.map((p) => p.nonce)],
    );
  }

  async stakeEpochs(): Promise<Set<number>> {
    const r = await this.pool.query('SELECT DISTINCT epoch_no FROM epoch_stake');
    return new Set(r.rows.map((x) => Number(x.epoch_no)));
  }

  /** Replaces the stake distribution of one epoch, one row per pool. */
  async replaceStake(c: PoolClient, epoch: number, entries: StakeEntry[]): Promise<void> {
    await c.query('INSERT INTO pool_hash (hash_raw) SELECT * FROM unnest($1::bytea[]) ON CONFLICT (hash_raw) DO NOTHING', [entries.map((e) => e.pool)]);
    await c.query('DELETE FROM epoch_stake WHERE epoch_no = $1', [epoch]);
    await c.query(
      `INSERT INTO epoch_stake (pool_id, amount, epoch_no)
       SELECT ph.id, e.amount, $3 FROM unnest($1::bytea[], $2::numeric[]) AS e(pool, amount) JOIN pool_hash ph ON ph.hash_raw = e.pool`,
      [entries.map((e) => e.pool), s(entries.map((e) => e.amount)), epoch],
    );
  }
}
