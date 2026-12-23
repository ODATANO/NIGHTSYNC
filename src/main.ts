import { createInteractionContext, InteractionContext } from '@cardano-ogmios/client';
import { Pool } from 'pg';
import { ogmiosConnection, readConfig } from './config';
import { bootstrap, epochsWithoutStake } from './bootstrap';
import { importEpochs, startQuery } from './import';
import { log } from './log';
import { openMithril } from './mithril';
import { nodeNonceState } from './ledger';
import { networkFileText, parseNetworkFile, readNetworkFile, withEpochs } from './network';
import { NonceState, nonceStateJson } from './nonce';
import { Store } from './store';
import { rebuild, Sync, tipHealth } from './sync';
import { historicWatchList } from './watch';

const USAGE = `usage:
  nightsync sync                                  follow the chain into the database
  nightsync bootstrap <network>    load start point, watch list and nonces from networks/<network>.json and stake from Mithril
  nightsync network-file <network> print networks/<network>.json with the newer epochs of this database, the node's nonce
                                   state 50 blocks below its newest and the watch list up to the Midnight node's best block;
                                   needs NIGHTSYNC_OGMIOS_URL and NIGHTSYNC_MIDNIGHT_RPC
  nightsync watch-list        print what the Midnight node watched over its history
  nightsync start-query       print SQL that finds the start point in a db-sync database
  nightsync import-epochs <file>   load nonces, maxTxSize and stake written by sql/export-epochs.sql
  nightsync rebuild           empty the chain tables and keep the epoch data; stop sync and the node first
  nightsync health            exit 0 while the newest block is at most NIGHTSYNC_MAX_LAG_MINUTES old (30)
                              and every epoch up to the next one has stake`;

async function main(argv: string[]): Promise<void> {
  const [cmd, ...args] = argv;
  if (cmd === 'watch-list') {
    console.log(JSON.stringify(await historicWatchList(requireEnv('NIGHTSYNC_MIDNIGHT_RPC'), Number(process.env.NIGHTSYNC_WATCH_STEP ?? 2000)), null, 2));
    return;
  }
  if (cmd === 'start-query') {
    console.log(startQuery(await historicWatchList(requireEnv('NIGHTSYNC_MIDNIGHT_RPC'), Number(process.env.NIGHTSYNC_WATCH_STEP ?? 2000))));
    return;
  }
  if (cmd === 'bootstrap' && args[0]) {
    const net = readNetworkFile(args[0]);
    const mithril = await openMithril(process.env.NIGHTSYNC_MITHRIL_AGGREGATOR || net.mithril.aggregator, net.mithril.genesisVerificationKey);
    const store = new Store(new Pool({ connectionString: requireEnv('NIGHTSYNC_DATABASE_URL') }));
    await bootstrap(store, net, mithril);
    await store.pool.end();
    return;
  }
  if (cmd === 'network-file' && args[0]) {
    const net = readNetworkFile(args[0]);
    const store = new Store(new Pool({ connectionString: requireEnv('NIGHTSYNC_DATABASE_URL'), max: 1 }));
    const context = await createInteractionContext(
      (err) => { log.error('Ogmios connection failed', { error: err.message }); process.exit(1); },
      () => {},
      { connection: ogmiosConnection(requireEnv('NIGHTSYNC_OGMIOS_URL')) },
    );
    const nonces = await nonceStateNearTip(store, context);
    const watch = await historicWatchList(requireEnv('NIGHTSYNC_MIDNIGHT_RPC'), Number(process.env.NIGHTSYNC_WATCH_STEP ?? 2000), net.watch);
    const text = networkFileText({ ...withEpochs(net, await store.epochParams(), nonceStateJson(nonces)), watch: { ...net.watch, ...watch } });
    parseNetworkFile(text);
    process.stdout.write(text);
    context.socket.close();
    await store.pool.end();
    return;
  }
  if (cmd === 'import-epochs' && args[0]) {
    const store = new Store(new Pool({ connectionString: requireEnv('NIGHTSYNC_DATABASE_URL') }));
    await importEpochs(store, args[0]);
    await store.pool.end();
    return;
  }
  if (cmd === 'health') {
    const store = new Store(new Pool({ connectionString: requireEnv('NIGHTSYNC_DATABASE_URL'), max: 1 }));
    const h = tipHealth(await store.tipTime(), new Date(), Number(process.env.NIGHTSYNC_MAX_LAG_MINUTES ?? 30));
    const noStake = epochsWithoutStake(await store.epochSpan(), await store.stakeEpochs());
    await store.pool.end();
    console.log(h.healthy ? `at the tip, ${h.lagMinutes} min behind` : `behind the tip: ${h.lagMinutes ?? 'no blocks'} min`);
    if (noStake.length) console.log(`no stake for epochs ${noStake.join(', ')}; load it with bootstrap or import-epochs`);
    process.exit(h.healthy && !noStake.length ? 0 : 1);
  }
  if (cmd === 'rebuild') {
    const cfg = readConfig();
    const store = new Store(new Pool({ connectionString: cfg.databaseUrl }));
    await store.upgrade();
    const start = await rebuild(store, cfg.start);
    await store.pool.end();
    log.info('chain tables emptied, epoch data kept; the next sync starts here', { start });
    return;
  }
  if (cmd === 'sync') {
    const cfg = readConfig();
    const store = new Store(new Pool({ connectionString: cfg.databaseUrl, max: 4 }));
    await store.upgrade();
    await new Sync(cfg, store).run();
    return;
  }
  console.error(USAGE);
  process.exit(2);
}

// The node's nonce state after a block 50 below the newest stored one, deep enough to stay on the
// chain. The node holds it only for its newest k blocks, so the database must be at the tip.
async function nonceStateNearTip(store: Store, context: InteractionContext): Promise<NonceState> {
  const b = await store.blockAtDepth(50);
  if (!b) throw new Error('the database holds too few blocks');
  const state = await nodeNonceState(context, b.point, b.ancestor, b.epoch);
  if (!state) throw new Error(`the node no longer holds the ledger state of block ${b.point.id}; run network-file on a database at the tip`);
  return state.nonce;
}

function requireEnv(name: string): string {
  const v = process.env[name];
  if (!v) throw new Error(`${name} is not set`);
  return v;
}

main(process.argv.slice(2)).catch((e: unknown) => {
  log.error('failed', { error: e instanceof Error ? e.message : String(e) });
  process.exit(1);
});
