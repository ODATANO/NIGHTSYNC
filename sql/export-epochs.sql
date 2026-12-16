-- Run against a cardano-db-sync database with: psql -At -v from_epoch=<epoch> -f export-epochs.sql > epochs.jsonl
-- One JSON line per epoch parameter row and per pool stake; `nightsync import-epochs epochs.jsonl` reads it.
SELECT json_build_object('epoch', epoch_no, 'maxTxSize', max_tx_size, 'nonce', encode(nonce, 'hex'))
  FROM epoch_param WHERE epoch_no >= :from_epoch AND nonce IS NOT NULL ORDER BY epoch_no;
SELECT json_build_object('epoch', es.epoch_no, 'pool', encode(ph.hash_raw, 'hex'), 'amount', sum(es.amount)::text)
  FROM epoch_stake es JOIN pool_hash ph ON ph.id = es.pool_id
 WHERE es.epoch_no >= :from_epoch GROUP BY es.epoch_no, ph.hash_raw ORDER BY es.epoch_no, ph.hash_raw;
