# NIGHTSYNC

A Midnight node reads Cardano through SQL on a cardano-db-sync database. NIGHTSYNC fills a Postgres with the
same tables, but only with the rows the node reads, straight from Ogmios. The node runs unchanged and points
`DB_SYNC_POSTGRES_CONNECTION_STRING` at this database.

## Status

Tested with NIGHTSYNC 0.1.0 to 0.2.0 and midnight-node 2.1.101 and 2.1.300 in December 2026. Since 17 December
the nodes on preview and preprod read Cardano only from NIGHTSYNC, since 18 December a node on mainnet too.

- **Mainnet:** an empty database caught up from its start point, block 12,517,624 of October 2025, to the tip
  in about 6.5 hours on 14 cores: 1.83 million blocks.
  The node started from a copy of a node on db-sync and follows the tip with the same block hashes.
- **Epoch change on mainnet:** NIGHTSYNC was at the tip when epoch 675 began on 20 December. The epoch's
  nonce and `max_tx_size` are the same as in db-sync, and the node followed into the epoch with the same
  block hashes as the node on db-sync. NIGHTSYNC stored the epoch's first block about 2.5 minutes after it
  was made, together with the epoch's parameters and the next stake snapshot.
- **From genesis:** on preprod a node on NIGHTSYNC alone synced 3.69 million blocks in 64 hours on 8 cores,
  with the block hashes of a node on db-sync.
- **Own stake:** preprod epoch 330 is the first with stake that NIGHTSYNC recorded at the tip. The node
  followed into it with the same block hashes as the node on db-sync.

`scripts/compare-dbsync.sh` compares what the node reads with a db-sync database of the same network:

| | preview | preprod | mainnet |
|---|---|---|---|
| Cardano blocks | 1,052,638 | 1,246,114 | 1,827,115 |
| transactions | 1,007,735 | 2,517,634 | 13,507,319 |
| outputs with a watched token | 8,694 | 1,165 | 3,143,672 |
| outputs at a watched address | 3,740 | 88 | 5,615 |
| datums | 3,610 | 133 | 1,220,961 |
| epochs with parameters | 350 | 71 | 87 |
| epochs with stake | 351 | 72 | 88 |
| differences | none | none | none |

It compares blocks, transactions, outputs, inputs, datums, metadata, epoch parameters and stake above 0.

NIGHTSYNC starts at the first watched output, db-sync holds the whole chain:

| | preview | preprod | mainnet |
|---|---|---|---|
| NIGHTSYNC database | 0.5 GB | 0.8 GB | 9.0 GB |
| db-sync database | 38 GB | 38 GB | 590 GB |
| NIGHTSYNC process memory | 50 MB | 45 MB | 37 MB |
| db-sync process memory | 3.6 GB | 8.1 GB | 13.6 GB |

## What it writes

The tables and columns of db-sync 13.7 that midnight-node 2.1.101 queries (`sql/schema.sql`):

- every block and every transaction from the start point on
- outputs at a watched address or carrying a token of a watched policy, with all their assets and datums
- inputs that spend those outputs, and the full input list of each transaction that creates one
- metadata of transactions that create or spend those outputs
- per epoch: nonce, `max_tx_size` and the stake of each pool

Row ids follow chain order, as the node bounds some queries by id ranges. Unwatched outputs spent by a
transaction whose input list is kept are present with an empty address. As these rows share one address, the
index on `tx_out.address` is a btree; the hash index of db-sync slows down with every duplicate.

Two tables are NIGHTSYNC's own: `nightsync_state` and `nightsync_watched_utxo`, the unspent watched outputs
that new blocks are matched against. `sync` and `rebuild` bring a database of an earlier release to this
layout when they start; on mainnet that takes about two and a half minutes.

The watched addresses and policies come from the node itself, through the runtime APIs it uses for its own
queries (`nightsync watch-list`). An empty database needs an archive node, as the list is read across the
node's whole history. At the tip NIGHTSYNC reads the list every ten minutes and stops when the node watches
something new; the database then needs a rebuild. While the node cannot be reached, it uses the stored list.

## Sources

- **Ogmios:** blocks, and at the tip the current epoch's nonce, `maxTransactionSize` and the stake snapshot
  that db-sync records as the next epoch's stake. Ogmios must run with `--include-metadata-cbor`: its JSON
  form of metadata leaves out fields whose value is bytes, so NIGHTSYNC takes metadata only from the CBOR.
- **The blocks:** the nonces of the epochs that pass while catching up.
- **Once, for the epochs before the tip:** `nightsync bootstrap` takes start point, nonces and `maxTxSize`
  from `networks/<network>.json` and the stake per pool from Mithril. It verifies the certificate chain up to
  the Mithril genesis key, so any aggregator will do. Mithril's stake at the end of epoch E is db-sync's stake
  of epoch E + 2. A network without such a file takes these from a db-sync export.

## Setting up a network

On mainnet, preprod and preview, `nightsync bootstrap <network>` replaces steps 2 and 3. Checking the Mithril
certificates takes most of its time: about 3.5 minutes on preprod, 50 on mainnet. After a stop it can run
again. The network file holds the nonces up to the release's epoch; sync computes the later ones itself.

1. Create the database with `sql/schema.sql`. The writer role owns the tables, the node gets a read-only role
   and insists on TLS. `docker/compose.example.yml` does this: `docker/initdb/10-nightsync.sh` creates the
   roles `nightsync` and `node`, and `docker/make-cert.sh`, run as root, writes a self-signed certificate.
   The node connects as `node` with `sslmode=require`.
2. Run the SQL of `nightsync start-query` against a db-sync database of the same network. It prints
   `NIGHTSYNC_START_SLOT` and `NIGHTSYNC_START_HASH`, the block before the first watched output.
3. Load the epochs from the start point's epoch on. Run
   `psql -At -v from_epoch=<epoch> -f sql/export-epochs.sql > epochs.jsonl` against that db-sync, then
   `nightsync import-epochs epochs.jsonl`.
4. `nightsync sync`. The first run saves the start point. The process exits on any error and when no block
   arrives for 10 minutes, so run it with a restart policy, as the example compose does.
5. `nightsync health` is the healthcheck. It fails when the newest block is older than
   `NIGHTSYNC_MAX_LAG_MINUTES`, or when an epoch from the first stored block to the one after the newest has
   no stake.

## Epoch nonces

The node reads each epoch's nonce from `epoch_param`. Ogmios only gives the current one, so NIGHTSYNC computes
the others from the blocks, as the Cardano node does in the Conway era: each block mixes its VRF output into
the nonce state, and each new epoch takes its nonce from that state. The state is stored with the blocks, so
sync goes on after a stop of any length.

- At the tip, once per epoch, sync compares its nonce state and `epoch_param` row with the node and stops on a
  difference.
- A computed epoch takes `maxTxSize` from the epoch before. Sync stops when a governance proposal could change
  it; load such epochs with `import-epochs` or the `bootstrap` of a newer release.
- A block of another era than Conway drops the state; the node's state at the tip replaces it.

`nightsync network-file <network>` prints the network file with the newer nonces of the database and the
node's nonce state 50 blocks below its newest block, read through `NIGHTSYNC_OGMIOS_URL`. The node keeps that
state only for its newest blocks, so the database must be at the tip. Write the file to
`networks/<network>.json` before a release.

## Rebuilding

When the node starts watching an address or policy the database does not hold, stop the sync and the node,
run `nightsync rebuild` and start both again. The rebuild empties the chain tables, keeps epoch parameters and
stake, and syncs again from the saved start point. `NIGHTSYNC_START_SLOT` and `NIGHTSYNC_START_HASH` replace
that point when a new entry has outputs before it.

## Configuration

| Variable | Meaning |
|---|---|
| `NIGHTSYNC_OGMIOS_URL` | `ws://host:port` of Ogmios 7, run with `--include-metadata-cbor` |
| `NIGHTSYNC_DATABASE_URL` | Postgres connection string of the writer role |
| `NIGHTSYNC_MIDNIGHT_RPC` | `http://host:port` of a Midnight node RPC, an archive node for an empty database |
| `NIGHTSYNC_START_SLOT`, `NIGHTSYNC_START_HASH` | start point, only read while the database is empty |
| `NIGHTSYNC_BATCH_BLOCKS` | blocks per write while catching up, default 1000 |
| `NIGHTSYNC_WATCH_STEP` | Midnight blocks between two readings of the watch list, default 2000 |
| `NIGHTSYNC_MITHRIL_AGGREGATOR` | optional; another Mithril aggregator for `bootstrap` than the network file's |
| `NIGHTSYNC_MAX_LAG_MINUTES` | `health` fails when the newest block is older, default 30 |

## Limits

- It starts after the Byron era.
- A datum hash of a watched output whose datum appeared in a transaction before that output is not resolved.
- A watch list entry that exists only between two readings `NIGHTSYNC_WATCH_STEP` blocks apart is missed.
- NIGHTSYNC must run at the tip at least once per epoch, or that epoch's stake snapshot is lost and `health`
  fails. `bootstrap` loads it again from Mithril, `import-epochs` from a db-sync export.
- `json` is null for metadata with a control character other than tab, newline and return, as in db-sync 13.7,
  and for metadata nested deeper than 2000 levels, as in db-sync 13.8.
- Pools with 0 stake are left out, as in Mithril and db-sync from 13.7.0.3 on. Epochs imported from older
  db-sync keep their rows of 0. midnight-node 2.1.101 gives a missing pool a stake of 0, so it selects the
  same committee either way.

## Image

Releases publish `ghcr.io/odatano/nightsync:<version>`, which runs `nightsync sync` by default and carries
`sql/` for the database setup. To build locally:

```
docker build -t nightsync:local .
docker run --rm --env-file nightsync.env nightsync:local sync
```

## Development

```
npm ci
npm run typecheck
npm run test:unit
npm run release:check
```

The lockfile was written with npm 11; npm 10 installs from it but cannot resolve vitest's peer dependencies
from scratch.
