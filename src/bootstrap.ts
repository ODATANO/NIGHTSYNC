import type { Point } from '@cardano-ogmios/schema';
import { log } from './log';
import { MithrilApi, mithrilStake, newestMithrilStakeEpoch } from './mithril';
import { checkStoredEpochs, epochParams, NetworkFile } from './network';
import { Store } from './store';
import { CHECKPOINT_KEY, START_KEY, WATCH_KEY } from './sync';
import { mergeWatchLists, WatchList } from './watch';

/** The Store calls bootstrap makes. */
export type BootstrapStore = Pick<Store,
  'getState' | 'setState' | 'tip' | 'epochParams' | 'epochParamEpochs' | 'insertEpochParams' | 'stakeEpochs' | 'inTransaction' | 'replaceStake'>;

/** Epochs from `first` to `last` that `have` lacks. */
export function missingEpochs(first: number, last: number, have: Set<number>): number[] {
  const out: number[] = [];
  for (let e = first; e <= last; e++) if (!have.has(e)) out.push(e);
  return out;
}

/** Epochs without stake, from the epoch of the oldest stored block to the epoch after the newest block. */
export function epochsWithoutStake(span: { first: number; newest: number } | undefined, have: Set<number>): number[] {
  // At the tip, sync stores the next epoch's stake as soon as an epoch begins.
  return span ? missingEpochs(span.first, span.newest + 1, have) : [];
}

/** The start point to save, or undefined when the saved one already equals the file's. */
export function startToSave(saved: string | undefined, hasBlocks: boolean, file: Point): Point | undefined {
  if (saved) {
    const p = JSON.parse(saved) as Point;
    if (p.slot !== file.slot || p.id !== file.id) throw new Error(`the database starts at ${saved}, the network file at ${JSON.stringify(file)}`);
    return undefined;
  }
  // A database with blocks but no saved start point was started from the environment, which stays in charge.
  return hasBlocks ? undefined : file;
}

// Fills the database from a network file and Mithril: start point, watch list, nonces, maxTxSize, a nonce state
// and stake. What is stored stays, and the watch list only goes into a database without blocks. A stored
// nonce or maxTxSize that differs from the file stops it before anything is written.
export async function bootstrap(store: BootstrapStore, net: NetworkFile, mithril: MithrilApi): Promise<{ stakeEpochs: number[] }> {
  const hasBlocks = (await store.tip()) !== undefined;
  const start = startToSave(await store.getState(START_KEY), hasBlocks, net.start);
  checkStoredEpochs(net, await store.epochParams());
  if (start) await store.setState(START_KEY, JSON.stringify(start));
  if (!hasBlocks) {
    const saved = await store.getState(WATCH_KEY);
    await store.setState(WATCH_KEY, JSON.stringify(mergeWatchLists(saved ? [JSON.parse(saved) as WatchList, net.watch] : [net.watch])));
  }
  await store.setState(CHECKPOINT_KEY, JSON.stringify(net.nonces));

  const haveParams = await store.epochParamEpochs();
  const params = epochParams(net).filter((p) => !haveParams.has(p.epoch));
  await store.inTransaction((c) => store.insertEpochParams(c, params));
  const first = net.epochs[0]!.epoch;
  log.info('nonces and maxTxSize stored', { network: net.network, first, last: net.epochs.at(-1)!.epoch, added: params.length });

  const newest = await newestMithrilStakeEpoch(mithril);
  const stakeEpochs = missingEpochs(first, newest, await store.stakeEpochs());
  const range = stakeEpochs.length ? { first: stakeEpochs[0], last: stakeEpochs.at(-1) } : {};
  log.info('stake from Mithril', { epochs: stakeEpochs.length, ...range });
  for (const epoch of stakeEpochs) {
    const stake = await mithrilStake(mithril, epoch);
    await store.inTransaction((c) => store.replaceStake(c, epoch, stake));
    log.info('stake stored', { epoch, pools: stake.length });
  }
  return { stakeEpochs };
}
