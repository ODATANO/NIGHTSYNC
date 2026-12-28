# Changelog

## 0.4.0

- Dijkstra blocks: a nested transaction gets its own row in `tx`, after the transaction around it and with its block index, with its outputs, inputs, datums and metadata. It gets none when the scripts of the outer one failed.
- The nonce state goes on through Dijkstra blocks, so epoch nonces are computed there too.
- A nested transaction that proposes a new `maxTransactionSize` is found as well.
- While catching up, a write also starts once the collected blocks reach 16 MB of JSON. A block with a Leios endorser block can have several MB.
- `scripts/compare-dbsync.sh` sorts transactions with the same block index by hash.
- Dijkstra needs an Ogmios that reads the blocks of cardano-node 12. Ogmios 7.0.0 stops at them.

## 0.3.0

- The network files carry the watch list, and `bootstrap` stores it. An empty database no longer needs a synced Midnight archive node: the node can be new, pruned or not running yet.
- The first sync adds what the node watched after `midnightHeight` of the stored list.
- `network-file` extends the watch list to the Midnight node's best block and needs `NIGHTSYNC_MIDNIGHT_RPC`.
- The check at the tip reads the watch list across all Midnight blocks since the last check, not only at the newest one.
- A sync that stopped on a new watch list entry stays stopped until `rebuild`, which keeps the watch list and adds the new entries.
- Network files with the epochs up to mainnet 675, preprod 333 and preview 1520.
- README: why the btree on `tx_out.address` cannot be built on a full db-sync database.

## 0.2.0

- Catching up is about seven times faster on mainnet. Inputs are matched against the new table `nightsync_watched_utxo` of unspent watched outputs, not each looked up in `tx`.
- `idx_tx_out_address` is a btree. Placeholder rows share the empty address, and the hash index of db-sync slows down with every duplicate.
- `sync` and `rebuild` bring a database of an earlier release to this layout when they start; on mainnet that takes about two and a half minutes.

## 0.1.3

- Metadata comes only from the CBOR that Ogmios sends with `--include-metadata-cbor`. Ogmios' JSON form leaves out fields whose value is bytes. Without the CBOR, `sync` stops and names the option.
- A database synced with an earlier release may lack such fields; `nightsync rebuild` fills them.
- `scripts/compare-dbsync.sh` reads rows in batches, so a mainnet comparison fits in memory.

## 0.1.2

- Image on Node.js 26.15.1. It fixes CVE-2026-143945 in `JSON.parse()`: a malformed, deeply nested document can crash the process or run code.

## 0.1.1

- `health` also fails when an epoch from the first stored block to the one after the newest has no stake, and names those epochs.
- `scripts/compare-dbsync.sh` compares stake above 0 only, as db-sync before 13.7.0.3 also keeps rows of 0.
- Image on Node.js 26.15.0. Tests run on Node.js 22, 24 and 26.

## 0.1.0

First release. NIGHTSYNC fills a Postgres database in the cardano-db-sync schema with the rows a Midnight node reads, from Ogmios.

- `bootstrap <network>`: start point, nonces, `maxTxSize` and a nonce state from `networks/<network>.json`, stake per pool from Mithril after verifying its certificates. Files for mainnet, preprod and preview.
- `network-file <network>`: prints that file with the newer epochs of a database and the node's nonce state 50 blocks below its newest block added.
- `sync`: follows the chain through Ogmios. It writes blocks, transactions and outputs at watched addresses or with watched policies, assets, datums, metadata, epoch nonce, `maxTxSize` and stake per pool. Rollbacks up to 3000 blocks are followed. It exits when no block arrives for 10 minutes.
- Epoch nonces computed from the blocks while catching up, checked against the node once per epoch at the tip. `maxTxSize` is carried over; sync stops when a governance proposal could change it.
- `watch-list`: reads the addresses and policies the Midnight node watched over its history from a Midnight node RPC.
- `start-query`: prints SQL for a db-sync database that finds the start point.
- `import-epochs <file>`: loads older epochs from a db-sync export written by `sql/export-epochs.sql`.
- `rebuild`: empties the chain tables and keeps the epoch data. The start point is saved in the database.
- `health`: exits 0 while the newest block is at most `NIGHTSYNC_MAX_LAG_MINUTES` old (default 30); used as the image healthcheck in `docker/compose.example.yml`.
- Docker image, example compose with a TLS database and the roles `nightsync` and `node`, `scripts/compare-dbsync.sh` for a row comparison with db-sync.
