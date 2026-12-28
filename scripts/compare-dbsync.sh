#!/usr/bin/env bash
# Compares a NIGHTSYNC database with a cardano-db-sync database row by row, for what the Midnight node reads.
# NIGHTSYNC_PSQL and DBSYNC_PSQL are commands that run SQL from stdin, e.g. "psql -At postgres://...".
# Read-only on both sides. Output in out/compare-<time>/, then one summary line per section.
set -euo pipefail
: "${NIGHTSYNC_PSQL:?}" "${DBSYNC_PSQL:?}"
D="out/compare-$(date -u +%Y%m%dT%H%M%SZ)"; mkdir -p "$D"
# FETCH_COUNT makes psql read rows in batches; a whole mainnet result does not fit in memory.
ours() { bash -c "$NIGHTSYNC_PSQL -At -v ON_ERROR_STOP=1 -v FETCH_COUNT=10000"; }
theirs() { bash -c "$DBSYNC_PSQL -At -v ON_ERROR_STOP=1 -v FETCH_COUNT=10000"; }

# Bounds and the watch list come from NIGHTSYNC; db-sync is asked the same questions.
read -r LO OUR_HI <<<"$(echo "select min(block_no)||' '||max(block_no) from block" | ours)"
THEIR_HI=$(echo "select max(block_no) from block" | theirs)
HI=$(( (OUR_HI < THEIR_HI ? OUR_HI : THEIR_HI) - ${MARGIN:-1000} ))
WATCH="(select value::jsonb from nightsync_state where key = 'watch_list')"
POLICIES=$(echo "select string_agg(quote_literal('\\x' || p) || '::bytea', ',') from jsonb_array_elements_text($WATCH->'policies') p" | ours)
ADDRS=$(echo "select string_agg(quote_literal(a), ',') from jsonb_array_elements_text($WATCH->'addresses') a" | ours)
echo "block_no $LO..$HI, $(echo "$POLICIES" | tr ',' '\n' | wc -l) policies, $(echo "$ADDRS" | tr ',' '\n' | wc -l) addresses"

cat > "$D/q.sql" <<EOF
-- outputs carrying a token of a watched policy, with their spends
select 'asset', encode(t.hash,'hex'), o.index, o.address, encode(m.policy,'hex'), encode(m.name,'hex'), ma.quantity,
       coalesce(encode(o.data_hash,'hex'),''), b.block_no, t.block_index,
       coalesce((select string_agg(encode(st.hash,'hex'), ' ' order by st.hash) from tx_in i join tx st on st.id = i.tx_in_id
                 join block sb on sb.id = st.block_id where i.tx_out_id = o.tx_id and i.tx_out_index = o.index and sb.block_no <= $HI), '')
from ma_tx_out ma join multi_asset m on m.id = ma.ident join tx_out o on o.id = ma.tx_out_id join tx t on t.id = o.tx_id join block b on b.id = t.block_id
where m.policy in ($POLICIES) and b.block_no between $LO and $HI
order by 2, 3, 5, 6;
-- outputs at watched addresses, with every asset and their spends
select 'addr', encode(t.hash,'hex'), o.index, o.address, coalesce(encode(o.data_hash,'hex'),''), b.block_no, t.block_index,
       coalesce((select string_agg(encode(m.policy,'hex')||'.'||encode(m.name,'hex')||'='||ma.quantity, ' ' order by m.policy, m.name)
                 from ma_tx_out ma join multi_asset m on m.id = ma.ident where ma.tx_out_id = o.id), ''),
       coalesce((select string_agg(encode(st.hash,'hex'), ' ' order by st.hash) from tx_in i join tx st on st.id = i.tx_in_id
                 join block sb on sb.id = st.block_id where i.tx_out_id = o.tx_id and i.tx_out_index = o.index and sb.block_no <= $HI), '')
from tx_out o join tx t on t.id = o.tx_id join block b on b.id = t.block_id
where o.address in ($ADDRS) and b.block_no between $LO and $HI
order by 2, 3;
-- full input lists of transactions that create an output at a watched address
select 'inputs', encode(t.hash,'hex'), string_agg(encode(p.hash,'hex')||'#'||i.tx_out_index, ' ' order by p.hash, i.tx_out_index)
from tx t join block b on b.id = t.block_id join tx_in i on i.tx_in_id = t.id join tx p on p.id = i.tx_out_id
where b.block_no between $LO and $HI and exists (select 1 from tx_out o where o.tx_id = t.id and o.address in ($ADDRS))
group by t.hash order by 2;
-- datums of those outputs
select 'datum', encode(d.hash,'hex'), encode(d.bytes,'hex'), coalesce(d.value::text, 'NULL')
from datum d where d.hash in (
  select o.data_hash from ma_tx_out ma join multi_asset m on m.id = ma.ident join tx_out o on o.id = ma.tx_out_id
    join tx t on t.id = o.tx_id join block b on b.id = t.block_id
  where m.policy in ($POLICIES) and b.block_no between $LO and $HI
  union
  select o.data_hash from tx_out o join tx t on t.id = o.tx_id join block b on b.id = t.block_id
  where o.address in ($ADDRS) and b.block_no between $LO and $HI)
order by 2;
-- blocks and transactions, one checksum per 10,000 blocks
select 'blocks', block_no / 10000, count(*), md5(string_agg(block_no||':'||encode(hash,'hex')||':'||epoch_no||':'||slot_no||':'||extract(epoch from time)::bigint||':'||tx_count, ',' order by block_no))
from block where block_no between $LO and $HI group by 2 order by 2;
select 'txs', b.block_no / 10000, count(*), md5(string_agg(b.block_no||':'||t.block_index||':'||encode(t.hash,'hex'), ',' order by b.block_no, t.block_index, t.hash))
from tx t join block b on b.id = t.block_id where b.block_no between $LO and $HI group by 2 order by 2;
-- epoch parameters
select 'epoch_param', p.epoch_no, p.max_tx_size, encode(p.nonce,'hex') from epoch_param p
where p.epoch_no between (select epoch_no from block where block_no = $LO) and (select epoch_no from block where block_no = $HI) order by 2;
-- stake per pool; db-sync before 13.7.0.3 also keeps rows of 0
select 'stake', es.epoch_no, count(*), md5(string_agg(pool||':'||amount, ',' order by pool)) from (
  select es.epoch_no, encode(ph.hash_raw,'hex') pool, sum(es.amount) amount from epoch_stake es join pool_hash ph on ph.id = es.pool_id
  where es.amount > 0 and es.epoch_no between (select epoch_no from block where block_no = $LO) and (select epoch_no from block where block_no = $HI) + 1
  group by 1, 2) es group by 2 order by 2;
-- metadata of transactions that create or spend a watched output
select 'meta', encode(t.hash,'hex'), md.key, encode(md.bytes,'hex'), coalesce(md.json::text, 'NULL')
from tx_metadata md join tx t on t.id = md.tx_id join block b on b.id = t.block_id
where b.block_no between $LO and $HI and md.tx_id in (
  select o.tx_id from tx_out o where o.address in ($ADDRS)
  union select o.tx_id from ma_tx_out ma join multi_asset m on m.id = ma.ident join tx_out o on o.id = ma.tx_out_id where m.policy in ($POLICIES))
order by 2, 3;
EOF
ours < "$D/q.sql" > "$D/nightsync.txt"
theirs < "$D/q.sql" > "$D/dbsync.txt"
status=0
for s in asset addr inputs datum blocks txs epoch_param stake meta; do
  a=$(grep -c "^$s|" "$D/nightsync.txt" || true); b=$(grep -c "^$s|" "$D/dbsync.txt" || true)
  d=$(diff <(grep "^$s|" "$D/nightsync.txt") <(grep "^$s|" "$D/dbsync.txt") | grep -c '^[<>]' || true)
  echo "$s: nightsync $a rows, db-sync $b rows, $d differing lines"
  [ "$d" = 0 ] || status=1
done
exit $status
