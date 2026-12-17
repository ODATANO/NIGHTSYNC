# NIGHTSYNC

A Midnight node reads Cardano through SQL on a cardano-db-sync database. NIGHTSYNC fills a Postgres
with the same tables, but only with the rows the node reads, straight from Ogmios. The node runs unchanged
and points `DB_SYNC_POSTGRES_CONNECTION_STRING` at this database.

On preview the database is about 0.5 GB and the process uses about 50 MB of memory; the db-sync database is
38 GB there and its process uses 3.6 GB.

## Status

Tested with NIGHTSYNC 0.1.0 and midnight-node 2.1.101 on preview and preprod in December 2026. Not yet run on
mainnet.

**A node from genesis.** On preprod, a midnight-node whose only Cardano source is a NIGHTSYNC database synced
from genesis to the tip: 3.69 million blocks in 64 hours on a VPS with 8 cores, without a panic. Its block
hashes equal those of a node on db-sync at five heights between block 1,000,000 and the tip.

**A node at the tip.** On preview, a second node on NIGHTSYNC has followed the tip since 25 November, next to
a node on db-sync and with the same block hashes.

**An epoch on NIGHTSYNC's own stake.** Preprod epoch 330 is the first whose stake NIGHTSYNC recorded at the
tip, without the 55 pools that have no stake. The node from genesis followed the tip into that epoch without a
panic and with the same block hashes as the node on db-sync.

**Rows.** `scripts/compare-dbsync.sh` compares what the node reads with a db-sync database of the same network:

| | preview | preprod |
|---|---|---|
| Cardano blocks | 1,052,638 | 1,246,114 |
| transactions | 1,007,735 | 2,517,634 |
| outputs with a watched token | 8,694 | 1,165 |
| outputs at a watched address | 3,740 | 88 |
| datums | 3,610 | 133 |
| epochs with parameters | 350 | 71 |
| epochs with stake | 351 | 72 |
| differences | none | none |

Blocks, transactions, outputs, inputs, datums, metadata, epoch parameters and stake are equal on both networks.
The script compares stake above 0 only; see [Limits](#limits).

**Size.** The NIGHTSYNC database starts at the first watched output, db-sync holds the whole chain.

| | NIGHTSYNC | db-sync |
|---|---|---|
| database on preview | 0.5 GB | 38 GB |
| database on preprod | 0.8 GB | 38 GB |
| process memory on preview | 50 MB | 3.6 GB |
| process memory on preprod | 45 MB | 8.1 GB |

## What it writes

The tables and columns of db-sync 13.7 that midnight-node 2.1.101 queries (`sql/schema.sql`):

- every block and every transaction from the start point on
- outputs at a watched address or carrying a token of a watched policy, with all their assets and datums
- inputs that spend those outputs, and the full input list of each transaction that creates one
- metadata of transactions that create or spend those outputs
- per epoch: nonce, `max_tx_size` and the stake of each pool

Row ids follow chain order, as the node bounds some queries by id ranges. Outputs spent by a transaction
whose input list is kept, but which are not watched themselves, are present with an empty address.

The watched addresses and policies come from the Midnight node itself, through the runtime APIs it uses to
configure its own queries (`nightsync watch-list`). On an empty database they are read across the node's
whole history, which needs an archive node. While following the tip, the list is read again every ten
minutes; if the node watches something new, NIGHTSYNC stops, because the new entry's history is missing and
the database has to be rebuilt. When the node cannot be reached, NIGHTSYNC goes on with the stored list and
reads it again ten minutes later.

## Sources

- **Ogmios** for blocks, and at the tip for the current epoch's nonce, `maxTransactionSize` and the stake
  snapshot that db-sync records as the next epoch's stake.
- **The blocks themselves** for the nonces of the epochs that pass while catching up (see Epoch nonces).
- **The epochs before NIGHTSYNC follows the tip, once**: Ogmios only knows the current ledger state.
  - On mainnet, preprod and preview, `nightsync bootstrap` takes start point, nonces and `maxTxSize` from
    `networks/<network>.json` and the stake per pool from Mithril. Mithril's certified stake distribution
    at the end of epoch E is db-sync's stake of epoch E + 2. NIGHTSYNC verifies its certificate chain up
    to the Mithril genesis key, so any aggregator will do.
  - On a network without such a file they come once from a db-sync export.

## Setting up a network

On a network with a file in `networks/`, step 2 and 3 are one command, `nightsync bootstrap <network>`.
Most of its time goes to checking Mithril certificates: about 3.5 minutes on preprod, 50 on mainnet.
After a stop it can run again and fills what is missing.
The file holds the nonces up to the epoch of the NIGHTSYNC release, and the node's nonce state after one
block of that epoch. From that block on, sync computes the nonces of later epochs itself.

1. Create the database with `sql/schema.sql`; the writer role owns the tables, the node gets a read-only role.
   The node insists on TLS. `docker/compose.example.yml` does this: on its first start the database runs
   `docker/initdb/10-nightsync.sh`, which creates the roles `nightsync` and `node`. `docker/make-cert.sh`,
   run as root, writes the self-signed certificate. The node connects as `node` with `sslmode=require`.
2. `nightsync start-query`, then run its SQL against a db-sync database of the same network: it prints
   `NIGHTSYNC_START_SLOT` and `NIGHTSYNC_START_HASH`, the block before the first watched output.
3. Load the epochs from the start point's epoch on. Run
   `psql -At -v from_epoch=<epoch> -f sql/export-epochs.sql > epochs.jsonl` against that db-sync, then
   `nightsync import-epochs epochs.jsonl`.
4. `nightsync sync`. The first run saves the start point in the database. The process exits on any error
   and when no block arrives for 10 minutes, so run it with a restart policy, as the example compose does.
5. `nightsync health` is the healthcheck. It fails when the newest block is older than
   `NIGHTSYNC_MAX_LAG_MINUTES`, or when an epoch from the first stored block to the one after the newest has
   no stake.

## Epoch nonces

The node reads each epoch's nonce from `epoch_param`. Ogmios only gives the nonce of the current epoch, so
NIGHTSYNC computes the others from the blocks, as the Cardano node does in the Conway era. Each block mixes
its VRF output into the nonce state, and each new epoch takes its nonce from that state. Sync starts from
the nonce state in the network file, or from the node's state once it reaches the tip. The state is stored
with the blocks, so after a stop of any length sync computes on.

- At the tip, once per epoch, sync compares its nonce state and the stored `epoch_param` row with the node.
  On a difference it stops.
- A computed epoch takes `maxTxSize` from the epoch before. When a governance proposal to change it could
  take effect in that epoch, sync stops. Load such epochs with `import-epochs`, or run `bootstrap` of a newer
  release whose network file holds them.
- A block of another era than Conway drops the state; the node's state at the tip replaces it.

## Updating a network file

`nightsync network-file <network>` prints the file with the nonces of the newer epochs in its database
and the node's nonce state 50 blocks below its newest block. It needs `NIGHTSYNC_OGMIOS_URL` and a
database at the tip, because the node keeps that state only for its newest blocks. Write it to
`networks/<network>.json` before a release.

## Rebuilding

The sync stops when the Midnight node starts watching an address or policy the database does not hold.
Stop the sync and the node, run `nightsync rebuild`, then start both again. The rebuild empties the chain
tables and keeps the epoch parameters and stake, which Ogmios cannot give again for past epochs. The sync
then starts again from the saved start point. `NIGHTSYNC_START_SLOT` and `NIGHTSYNC_START_HASH` replace it
when a new entry has outputs before that point.

## Configuration

| Variable | Meaning |
|---|---|
| `NIGHTSYNC_OGMIOS_URL` | `ws://host:port` of Ogmios 7 |
| `NIGHTSYNC_DATABASE_URL` | Postgres connection string of the writer role |
| `NIGHTSYNC_MIDNIGHT_RPC` | `http://host:port` of a Midnight node RPC, an archive node for an empty database |
| `NIGHTSYNC_START_SLOT`, `NIGHTSYNC_START_HASH` | start point, only read while the database is empty |
| `NIGHTSYNC_BATCH_BLOCKS` | blocks per write while catching up, default 1000 |
| `NIGHTSYNC_WATCH_STEP` | Midnight blocks between two readings of the watch list, default 2000 |
| `NIGHTSYNC_MITHRIL_AGGREGATOR` | optional; another Mithril aggregator for `bootstrap` than the network file's |
| `NIGHTSYNC_MAX_LAG_MINUTES` | `health` fails when the newest block is older, default 30 |

## Limits

- A datum hash of a watched output whose datum appeared in a transaction before that output is not resolved.
- A watch list entry that exists only between two readings `NIGHTSYNC_WATCH_STEP` blocks apart is missed.
- NIGHTSYNC must run at least once per epoch at the tip; otherwise that epoch's stake snapshot is lost and
  `health` fails. `bootstrap` loads it again from Mithril, `import-epochs` from a db-sync export.
- Metadata that Ogmios sends as JSON is stored with minimal CBOR in `bytes`; the original encoding may differ.
  The node reads only `json`.
- Metadata with a control character other than tab, newline and return in its text gets `json` null, as in
  db-sync 13.7. Metadata nested deeper than 2000 levels gets `json` null too, as in db-sync 13.8; db-sync 13.7
  stores it. Metadata that Ogmios sends as JSON and that is too deep to convert at all also gets empty `bytes`.
- It starts after the Byron era.
- NIGHTSYNC leaves out every pool with 0 stake, as Mithril and db-sync from 13.7.0.3 on do. Older db-sync keeps
  a stake row of 0 for a pool whose delegators all hold 0 ADA, and epochs imported from it keep those rows.
  midnight-node 2.1.101 gives a pool that is missing from an epoch's stake a stake of 0, so it selects the same
  committee either way.

## Image

Releases publish `ghcr.io/odatano/nightsync:<version>`. To build locally:

```
docker build -t nightsync:local .
docker run --rm --env-file nightsync.env nightsync:local sync
```

The image runs `nightsync sync` by default and carries `sql/` for the database setup.

## Development

```
npm ci
npm run typecheck
npm run test:unit
npm run release:check
```

The lockfile was written with npm 11; npm 10 cannot resolve vitest's peer dependencies from scratch but
installs from the lockfile.
