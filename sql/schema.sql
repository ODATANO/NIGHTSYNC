-- The part of the cardano-db-sync 13.7 schema that midnight-node 2.1.101 reads.
-- Names and types as in db-sync; columns the node never reads are left out.
CREATE DOMAIN hash32type AS bytea;
CREATE DOMAIN hash28type AS bytea;
CREATE DOMAIN asset32type AS bytea;
CREATE DOMAIN word31type AS integer;
CREATE DOMAIN word63type AS bigint;
CREATE DOMAIN word64type AS numeric(20,0);
CREATE DOMAIN lovelace AS numeric(20,0);
CREATE DOMAIN txindex AS smallint;

CREATE TABLE block (
    id bigint PRIMARY KEY,
    hash hash32type NOT NULL CONSTRAINT unique_block UNIQUE,
    epoch_no word31type,
    slot_no word63type,
    block_no word31type,
    "time" timestamp without time zone NOT NULL,
    tx_count bigint NOT NULL
);
CREATE TABLE tx (
    id bigint PRIMARY KEY,
    hash hash32type NOT NULL CONSTRAINT unique_tx UNIQUE,
    block_id bigint NOT NULL,
    block_index word31type NOT NULL
);
CREATE TABLE tx_out (
    id bigint PRIMARY KEY,
    tx_id bigint NOT NULL,
    index txindex NOT NULL,
    address character varying NOT NULL,
    data_hash hash32type,
    -- Kept empty, as db-sync leaves it with its default settings; the node then reads tx_in.
    consumed_by_tx_id bigint,
    CONSTRAINT unique_txout UNIQUE (tx_id, index)
);
CREATE TABLE tx_in (
    id bigint PRIMARY KEY,
    tx_in_id bigint NOT NULL,
    tx_out_id bigint NOT NULL,
    tx_out_index txindex NOT NULL
);
CREATE TABLE multi_asset (
    id bigserial PRIMARY KEY,
    policy hash28type NOT NULL,
    name asset32type NOT NULL,
    CONSTRAINT unique_multi_asset UNIQUE (policy, name)
);
CREATE TABLE ma_tx_out (
    id bigint PRIMARY KEY,
    quantity word64type NOT NULL,
    tx_out_id bigint NOT NULL,
    ident bigint NOT NULL
);
CREATE TABLE datum (
    id bigserial PRIMARY KEY,
    hash hash32type NOT NULL CONSTRAINT unique_datum UNIQUE,
    tx_id bigint NOT NULL,
    value jsonb,
    bytes bytea NOT NULL
);
CREATE TABLE tx_metadata (
    id bigserial PRIMARY KEY,
    key word64type NOT NULL,
    json jsonb,
    bytes bytea NOT NULL,
    tx_id bigint NOT NULL
);
CREATE TABLE pool_hash (
    id bigserial PRIMARY KEY,
    hash_raw hash28type NOT NULL CONSTRAINT unique_pool_hash UNIQUE
);
CREATE TABLE epoch_stake (
    id bigserial PRIMARY KEY,
    pool_id bigint NOT NULL,
    amount lovelace NOT NULL,
    epoch_no word31type NOT NULL,
    CONSTRAINT unique_epoch_stake_pool UNIQUE (epoch_no, pool_id)
);
CREATE TABLE epoch_param (
    id bigserial PRIMARY KEY,
    epoch_no word31type NOT NULL CONSTRAINT unique_epoch_param UNIQUE,
    max_tx_size word31type NOT NULL,
    nonce hash32type NOT NULL
);

-- NIGHTSYNC's own state; the node never reads it.
CREATE TABLE nightsync_state (
    key text PRIMARY KEY,
    value text NOT NULL
);
-- Ids of placeholder rows for transactions from before the sync start, used negated.
CREATE SEQUENCE nightsync_synthetic_tx;
-- Unspent watched outputs by transaction hash, so a batch finds the ones it spends without a lookup in tx.
CREATE TABLE nightsync_watched_utxo (
    hash hash32type NOT NULL,
    index txindex NOT NULL,
    tx_id bigint NOT NULL,
    PRIMARY KEY (hash, index)
);

CREATE INDEX idx_block_block_no ON block (block_no);
CREATE INDEX idx_block_epoch_no ON block (epoch_no);
CREATE INDEX idx_block_slot_no ON block (slot_no);
CREATE INDEX idx_block_time ON block ("time");
CREATE INDEX idx_tx_block_id ON tx (block_id);
CREATE INDEX idx_tx_out_tx_id ON tx_out (tx_id);
-- A btree where db-sync has a hash index: placeholder rows share the empty address, and each duplicate slows
-- a hash index down. Since Shelley the ledger limits the size of an address, so every address fits a btree.
CREATE INDEX idx_tx_out_address ON tx_out (address);
CREATE INDEX idx_tx_out_data_hash ON tx_out (data_hash);
CREATE INDEX idx_tx_out_consumed_by_tx_id ON tx_out (consumed_by_tx_id);
CREATE INDEX idx_tx_in_tx_in_id ON tx_in (tx_in_id);
CREATE INDEX idx_tx_in_tx_out_id ON tx_in (tx_out_id);
CREATE INDEX idx_tx_in_tx_out_id_tx_out_index ON tx_in (tx_out_id, tx_out_index);
CREATE INDEX idx_ma_tx_out_id_ident ON ma_tx_out (tx_out_id, ident);
CREATE INDEX idx_ma_tx_out_ident ON ma_tx_out (ident);
CREATE INDEX idx_ma_tx_out_tx_out_id ON ma_tx_out (tx_out_id);
CREATE INDEX idx_multi_asset_policy_name_hex ON multi_asset ((encode(policy, 'hex')), (encode(name, 'hex')));
CREATE INDEX idx_datum_tx_id ON datum (tx_id);
CREATE INDEX idx_tx_metadata_tx_id ON tx_metadata (tx_id);
CREATE INDEX idx_epoch_stake_epoch_no ON epoch_stake (epoch_no);
