import { createReadStream } from 'node:fs';
import { createInterface } from 'node:readline';
import { log } from './log';
import { EpochParam, StakeEntry, Store } from './store';
import { WatchList } from './watch';

type Line = { epoch: number; maxTxSize: number; nonce: string } | { epoch: number; pool: string; amount: string };

// Reads epoch nonces, maxTxSize and per-pool stake written by sql/export-epochs.sql.
// Ogmios only knows the current epoch, so older epochs come from an export once.
export async function importEpochs(store: Store, file: string): Promise<void> {
  const lines: Line[] = [];
  for await (const text of createInterface({ input: createReadStream(file) })) {
    if (text.trim()) lines.push(JSON.parse(text) as Line);
  }
  await storeEpochs(store, lines);
}

async function storeEpochs(store: Store, lines: Line[]): Promise<void> {
  const params: EpochParam[] = [];
  const stake = new Map<number, StakeEntry[]>();
  for (const l of lines) {
    if ('nonce' in l) params.push({ epoch: l.epoch, maxTxSize: l.maxTxSize, nonce: Buffer.from(l.nonce, 'hex') });
    else {
      const list = stake.get(l.epoch) ?? [];
      list.push({ pool: Buffer.from(l.pool, 'hex'), amount: BigInt(l.amount) });
      stake.set(l.epoch, list);
    }
  }
  await store.insertEpochParams(store.pool, params);
  for (const [epoch, entries] of stake) await store.inTransaction((c) => store.replaceStake(c, epoch, entries));
  log.info('epochs imported', {
    params: params.length, firstParam: params[0]?.epoch, lastParam: params.at(-1)?.epoch, stakeEpochs: stake.size,
  });
}

const lit = (s: string) => `'${s.replace(/'/g, "''")}'`;

/** SQL for a db-sync database that prints the start point: the block before the first watched output. */
export function startQuery(watch: WatchList): string {
  const addresses = watch.addresses.map(lit).join(', ') || 'NULL';
  const policies = watch.policies.map((p) => `'\\x${p}'::bytea`).join(', ') || 'NULL';
  return `WITH first AS (
  SELECT min(b.block_no) AS block_no FROM (
    SELECT o.tx_id FROM tx_out o WHERE o.address IN (${addresses})
    UNION ALL
    SELECT o.tx_id FROM ma_tx_out ma JOIN multi_asset m ON m.id = ma.ident JOIN tx_out o ON o.id = ma.tx_out_id
     WHERE m.policy IN (${policies})
  ) w JOIN tx t ON t.id = w.tx_id JOIN block b ON b.id = t.block_id)
SELECT 'NIGHTSYNC_START_SLOT=' || b.slot_no || E'\\nNIGHTSYNC_START_HASH=' || encode(b.hash, 'hex')
       || E'\\n# block ' || b.block_no || ', epoch ' || b.epoch_no
  FROM block b, first WHERE b.block_no = first.block_no - 1;
`;
}
