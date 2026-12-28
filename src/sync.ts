import { createInteractionContext, createLedgerStateQueryClient, InteractionContext } from '@cardano-ogmios/client';
import type { Block, BlockPraos, Point, Tip } from '@cardano-ogmios/schema';
import type { PoolClient } from 'pg';
import { followChain } from './chainsync';
import { SlotClock } from './clock';
import type { Config } from './config';
import {
  AccountDelegation, LedgerEpoch, nodeNonceState, ProposalDeposit, proposalsInSnapshot, proposesMaxTxSize, readLedgerEpoch, readNonceSetup,
  readReturnAccounts, withoutProposalDeposits,
} from './ledger';
import { log } from './log';
import { evolveBlocks, hasKnownWindow, nonceBlock, NonceState, NonceStateJson, nonceStateJson, parseNonceState, sameNonces } from './nonce';
import { buildRows, outsideReferences, Watch } from './rows';
import { EpochParam, StakeEntry, Store } from './store';
import { bestHeight, historicWatchList, mergeWatchLists, newEntries, NodeUnreachableError, readWatchList, StatePrunedError, WatchList } from './watch';

/** The watch list of the stored rows; in a database without blocks, what the first sync starts with. */
export const WATCH_KEY = 'watch_list';
/** Entries the node watches and the stored rows lack; a rebuild adds them to the watch list. */
const WATCH_ADDED_KEY = 'watch_list_added';
// Blocks are held in memory until they are written, and a block can be several MB of JSON.
export const BATCH_SIZE = 16 * 1024 * 1024;
export const START_KEY = 'start_point';
const NONCE_KEY = 'nonce_state';
export const CHECKPOINT_KEY = 'nonce_checkpoint';
/** The newest epoch with a proposal to change maxTxSize. */
const SIZE_PROPOSAL_KEY = 'max_tx_size_proposal_epoch';
/** The first epoch whose blocks were all checked for such proposals. */
const CHECKED_KEY = 'proposals_checked_from';
const WATCH_RECHECK_MS = 10 * 60_000;
const MAX_ROLLBACK_BLOCKS = 3000;
// Cardano makes a block about every 20 seconds, so 10 minutes without one means a dead connection or query.
const STALL_MS = 10 * 60_000;

/** Healthy while the newest stored block is at most `maxLagMinutes` old. */
export function tipHealth(tipTime: Date | undefined, now: Date, maxLagMinutes: number): { healthy: boolean; lagMinutes: number | undefined } {
  if (!tipTime) return { healthy: false, lagMinutes: undefined };
  const lagMinutes = Math.round((now.getTime() - tipTime.getTime()) / 60_000);
  return { healthy: lagMinutes <= maxLagMinutes, lagMinutes };
}

/** The start point from the environment, else the one saved by an earlier run. */
export function startPoint(fromEnv: Point | undefined, saved: string | undefined): Point | undefined {
  if (fromEnv) return fromEnv;
  return saved ? (JSON.parse(saved) as Point) : undefined;
}

// Empties the chain tables for a sync from the start point again. Epoch parameters, stake and watch list stay.
// The start point is saved first, so the next sync finds it without the environment.
export async function rebuild(store: Store, fromEnv: Point | undefined): Promise<Point> {
  const start = startPoint(fromEnv, await store.getState(START_KEY));
  if (!start) throw new Error('no start point saved; set NIGHTSYNC_START_SLOT and NIGHTSYNC_START_HASH');
  await store.inTransaction(async (c) => {
    await store.setState(START_KEY, JSON.stringify(start), c);
    const [saved, added] = [await store.getState(WATCH_KEY), await store.getState(WATCH_ADDED_KEY)];
    if (saved && added) await store.setState(WATCH_KEY, JSON.stringify(mergeWatchLists([JSON.parse(saved), JSON.parse(added)])), c);
    await store.clearChain(c);
  });
  return start;
}

/** An Ogmios connection whose failure or close ends the process. */
async function ogmiosContext(connection: Config['ogmios'], name: string): Promise<InteractionContext> {
  return createInteractionContext(
    (err) => { log.error(`Ogmios ${name} connection failed`, { error: err.message }); process.exit(1); },
    (code, reason) => { log.error(`Ogmios ${name} connection closed`, { code, reason }); process.exit(1); },
    { connection },
  );
}

async function slotClock(ctx: InteractionContext): Promise<SlotClock> {
  const q = await createLedgerStateQueryClient(ctx);
  const start = await q.networkStartTime();
  return new SlotClock(new Date(start).getTime(), await q.eraSummaries());
}

/** The Store calls the watch list needs. */
export type WatchStore = Pick<Store, 'getState' | 'setState'>;

/** The stored watch list. An empty database first adds what the node watched since; one with blocks refuses to go on when the node watches more. */
export async function settleWatchList(store: WatchStore, rpc: string, empty: boolean, step: number): Promise<WatchList> {
  const saved = await store.getState(WATCH_KEY);
  const known = saved ? (JSON.parse(saved) as WatchList) : undefined;
  if (empty) {
    const list = await firstWatchList(known, rpc, step);
    await store.setState(WATCH_KEY, JSON.stringify(list));
    return list;
  }
  if (!known) throw new Error('the database holds blocks but no watch list; run nightsync rebuild');
  return checkWatchList(store, known, rpc, step);
}

/** `known` and what the node watched after it. Without `known` it needs an archive node; with it, the node may be pruned or not run yet. */
async function firstWatchList(known: WatchList | undefined, rpc: string, step: number): Promise<WatchList> {
  if (known) {
    try {
      await bestHeight(rpc);
    } catch (e) {
      if (!(e instanceof NodeUnreachableError)) throw e;
      log.warn('watch list not read, starting with the stored one', { midnightHeight: known.midnightHeight, error: e.message });
      return known;
    }
  }
  // A node that answered once is running, so a failure from here on ends the process and the next start tries again.
  try {
    return await historicWatchList(rpc, step, known);
  } catch (e) {
    if (known && e instanceof StatePrunedError) {
      log.warn('watch list read at the newest block only, the Midnight node has no older state', { listHeight: known.midnightHeight });
      return mergeWatchLists([known, await readWatchList(rpc)]);
    }
    if (e instanceof StatePrunedError) throw new Error(`${e.message}; run nightsync bootstrap first, or use an archive node`);
    throw e;
  }
}

/** `known` and what the node watched after it, or only what it watches now when it has no older state. */
async function laterWatchList(known: WatchList, rpc: string, step: number): Promise<WatchList> {
  if (known.midnightHeight !== undefined) {
    try {
      return await historicWatchList(rpc, step, known);
    } catch (e) {
      if (!(e instanceof StatePrunedError)) throw e;
    }
  }
  return mergeWatchLists([known, await readWatchList(rpc)]);
}

// Returns `known` with the height it now reaches. Throws when the node watched more, and again on every later
// check until a rebuild. An unreachable node only gives a warning; the next check starts at the same height.
export async function checkWatchList(store: WatchStore, known: WatchList, rpc: string, step: number): Promise<WatchList> {
  let next = known;
  try {
    next = await laterWatchList(known, rpc, step);
  } catch (e) {
    if (!(e instanceof NodeUnreachableError)) throw e;
    log.warn('watch list not read, the next check tries again', { error: e.message });
  }
  const before = await store.getState(WATCH_ADDED_KEY);
  const added = mergeWatchLists([newEntries(known, next), ...(before ? [JSON.parse(before) as WatchList] : [])]);
  if (added.addresses.length || added.policies.length) {
    // Rows of the new entries reach back to before the current tip; only a rebuild from the start has them.
    await store.setState(WATCH_ADDED_KEY, JSON.stringify(added));
    throw new Error(`the Midnight node now watches more than this database holds; run nightsync rebuild: ${JSON.stringify(added)}`);
  }
  if (next.midnightHeight !== known.midnightHeight) await store.setState(WATCH_KEY, JSON.stringify(next));
  return next;
}

/** The stake without proposal deposits, or nothing and an error line when the deposits do not fit it. */
function stakeOrNothing(epoch: number, stake: StakeEntry[], proposals: ProposalDeposit[], accounts: AccountDelegation[]): StakeEntry[] | undefined {
  try {
    return withoutProposalDeposits(stake, proposals, accounts);
  } catch (e) {
    log.error('stake not stored; load it with bootstrap or import-epochs', { epoch, error: e instanceof Error ? e.message : String(e) });
    return undefined;
  }
}

/** What decides whether maxTxSize can be carried into a computed epoch. */
export interface SizeHistory {
  /** Epochs a governance action stays open. */
  lifetime: number;
  /** The first epoch whose blocks were all checked for proposals. */
  checkedFrom: number;
  /** The newest epoch with a proposal to change maxTxSize. */
  sizeProposal: number | undefined;
}

// Parameters for the epochs that have none: the node's for its current epoch, computed ones for the rest.
// A computed epoch carries maxTxSize over from the epoch before it.
export function newEpochParams(missing: number[], computed: Map<number, Buffer>, node: EpochParam | undefined,
  stored: (epoch: number) => EpochParam | undefined, h: SizeHistory): EpochParam[] {
  const params: EpochParam[] = [];
  const unknown: number[] = [];
  for (const epoch of missing) {
    const nonce = computed.get(epoch);
    if (node?.epoch === epoch) {
      if (nonce && !nonce.equals(node.nonce)) throw new Error(`the computed nonce of epoch ${epoch} differs from the node's`);
      params.push(node);
    } else if (nonce) {
      const before = params.find((p) => p.epoch === epoch - 1) ?? stored(epoch - 1);
      params.push({ epoch, nonce, maxTxSize: carriedMaxTxSize(epoch, before, h) });
    } else unknown.push(epoch);
  }
  if (unknown.length) throw new Error(`no nonce and maxTxSize for epochs ${unknown.join(', ')}; run bootstrap with a newer network file, or import-epochs`);
  return params;
}

/** Why maxTxSize cannot be carried into `epoch`, or nothing when it can. */
export function carryProblem(epoch: number, h: SizeHistory): string | undefined {
  // A proposal can take effect until two epochs after its lifetime ends.
  const reach = h.lifetime + 2;
  if (h.sizeProposal !== undefined && epoch <= h.sizeProposal + reach) return `a proposal from epoch ${h.sizeProposal} may change it`;
  if (epoch - reach < h.checkedFrom) return 'a proposal from blocks not checked may change it';
  return undefined;
}

export function carriedMaxTxSize(epoch: number, before: EpochParam | undefined, h: SizeHistory): number {
  const problem = carryProblem(epoch, h) ?? (before ? undefined : `epoch ${epoch - 1} has no parameters`);
  if (problem) throw new Error(`maxTxSize of epoch ${epoch} is unknown: ${problem}; run bootstrap with a newer network file, or import-epochs`);
  return before!.maxTxSize;
}

export class Sync {
  private buffer: BlockPraos[] = [];
  private bufferSize = 0;
  private params = new Map<number, EpochParam>();
  private stake = new Set<number>();
  private ledgerCtx!: InteractionContext;
  private clock!: SlotClock;
  private watch!: Watch;
  private watchList!: WatchList;
  private lastWatchCheck = 0;
  private start: Point | undefined;
  private stakeTriedEpoch = -1;
  /** Nonce state after the newest stored block; unset until the block of `checkpoint` or the tip. */
  private nonce: NonceState | undefined;
  /** The nonce state from the network file. */
  private checkpoint: NonceState | undefined;
  private window!: number;
  private lifetime!: number;
  private sizeProposal: number | undefined;
  private checkedFrom!: number;
  private nonceCheckedEpoch = -1;
  private progress = { at: Date.now(), blocks: 0 };
  private lastHandled = Date.now();

  constructor(private readonly cfg: Config, private readonly store: Store) {}

  async run(): Promise<void> {
    const tip = await this.store.tip();
    this.watchList = await settleWatchList(this.store, this.cfg.midnightRpc, tip === undefined, this.cfg.watchStep);
    this.watch = { addresses: new Set(this.watchList.addresses), policies: new Set(this.watchList.policies) };
    this.lastWatchCheck = Date.now();
    log.info('watch list', { addresses: this.watchList.addresses.length, policies: this.watchList.policies.length });

    this.ledgerCtx = await ogmiosContext(this.cfg.ogmios, 'ledger');
    this.clock = await slotClock(this.ledgerCtx);
    this.params = await this.storedParams();
    this.stake = await this.store.stakeEpochs();
    ({ window: this.window, lifetime: this.lifetime } = await readNonceSetup(this.ledgerCtx));
    this.nonce = await this.savedNonces(NONCE_KEY);
    this.checkpoint = await this.savedNonces(CHECKPOINT_KEY);
    const proposal = await this.store.getState(SIZE_PROPOSAL_KEY);
    this.sizeProposal = proposal === undefined ? undefined : Number(proposal);

    let points: Point[];
    if (tip) points = await this.store.recentPoints(200);
    else {
      this.start = startPoint(this.cfg.start, await this.store.getState(START_KEY));
      if (!this.start) throw new Error('the database is empty; set NIGHTSYNC_START_SLOT and NIGHTSYNC_START_HASH');
      await this.store.setState(START_KEY, JSON.stringify(this.start));
      points = [this.start];
    }
    const checked = tip ? await this.store.getState(CHECKED_KEY) : undefined;
    if (checked !== undefined) this.checkedFrom = Number(checked);
    else {
      // Blocks stored before were not checked, nor the blocks of the start epoch before the start point.
      this.checkedFrom = (tip ? tip.epoch : this.clock.epoch(this.start!.slot)) + 1;
      await this.store.setState(CHECKED_KEY, String(this.checkedFrom));
    }
    // The state is saved with each batch, so it belongs to the newest block unless blocks were written without it.
    if (this.nonce && this.nonce.id !== (tip ? points[0]!.id : undefined)) {
      log.warn('nonce state dropped, it does not belong to the newest stored block', { block: this.nonce.id });
      this.nonce = undefined;
      await this.store.deleteState(NONCE_KEY);
    }

    // Any failure ends the process; it starts again from the database tip.
    this.lastHandled = Date.now();
    setInterval(() => {
      if (Date.now() - this.lastHandled < STALL_MS) return;
      log.error('no block handled for 10 minutes, exiting');
      process.exit(1);
    }, 60_000).unref();
    const intersection = await followChain(this.cfg.ogmiosUrl, points, {
      rollForward: async (block, t, size) => { await this.forward(block, t, size); this.lastHandled = Date.now(); },
      rollBackward: async (point) => { await this.backward(point); this.lastHandled = Date.now(); },
      failed: (e) => { log.error('sync failed', { error: e instanceof Error ? e.message : String(e) }); process.exit(1); },
    });
    log.info('chain sync started', { intersection });
  }

  private async forward(block: Block, tip: Tip | 'origin', size: number): Promise<void> {
    if (block.type !== 'praos') throw new Error(`block ${block.id} is a ${block.type} block; start after the Byron era`);
    this.buffer.push(block);
    this.bufferSize += size;
    const nearTip = tip !== 'origin' && tip.height - block.height <= 2;
    if (nearTip || this.buffer.length >= this.cfg.batchBlocks || this.bufferSize >= BATCH_SIZE) await this.flush(nearTip);
  }

  private async backward(point: Point | 'origin'): Promise<void> {
    if (point === 'origin') throw new Error('rollback to origin');
    const kept = this.buffer.findIndex((b) => b.id === point.id);
    if (kept >= 0) {
      this.buffer.length = kept + 1;
      return;
    }
    this.buffer = [];
    this.bufferSize = 0;
    const height = await this.store.heightOf(point.id);
    if (height === undefined) {
      // The first message after the intersection names the start point, which the database does not hold.
      if (this.start?.id === point.id && (await this.store.tip()) === undefined) return;
      throw new Error(`rollback to unknown block ${point.id}`);
    }
    const tip = await this.store.tip();
    if (!tip || tip.height === height) return;
    // Cardano rolls back at most its security parameter; anything deeper is a fault here, not a fork.
    if (tip.height - height > MAX_ROLLBACK_BLOCKS) throw new Error(`refusing a rollback of ${tip.height - height} blocks to ${point.id}`);
    log.warn('rollback', { from: tip.height, to: height });
    const nonce = this.nonce && (await this.nodeNoncesAt(point, height));
    if (this.nonce && !nonce) log.warn('nonce state dropped at the rollback; it comes from the node at the tip');
    await this.store.inTransaction(async (c) => {
      await this.store.rollbackTo(c, height, this.clock.epoch(point.slot), tip.epoch);
      await this.saveNonces(nonce, c);
    });
    this.nonce = nonce;
    this.params = await this.storedParams();
    this.stake = await this.store.stakeEpochs();
    // The rollback may have removed the next epoch's stake, so read it again at the tip.
    this.stakeTriedEpoch = -1;
  }

  private async flush(nearTip: boolean): Promise<void> {
    const blocks = this.buffer;
    this.buffer = [];
    this.bufferSize = 0;
    if (!blocks.length) return;

    const evolved = evolveBlocks(this.nonce, this.checkpoint, blocks.map(nonceBlock), this.clock, this.window);
    if (this.nonce && !evolved.state) log.warn('nonce state dropped at a block of an unknown era; it comes from the node at the tip');
    let sizeProposal = this.sizeProposal;
    for (const b of blocks) if (proposesMaxTxSize(b)) sizeProposal = Math.max(sizeProposal ?? 0, this.clock.epoch(b.slot));

    const computed = new Map(evolved.opened.map((o) => [o.epoch, o.nonce]));
    for (const [e, nonce] of computed) {
      if (this.params.has(e) && !this.params.get(e)!.nonce.equals(nonce)) throw new Error(`the computed nonce of epoch ${e} differs from the stored one`);
    }
    const missing = [...new Set(blocks.map((b) => this.clock.epoch(b.slot)))].filter((e) => !this.params.has(e));
    const history: SizeHistory = { lifetime: this.lifetime, checkedFrom: this.checkedFrom, sizeProposal };
    let ledger: LedgerEpoch | undefined;
    if (missing.some((e) => nearTip || !computed.has(e) || carryProblem(e, history))) {
      ledger = await readLedgerEpoch(this.ledgerCtx);
      this.clock = await slotClock(this.ledgerCtx);
    }
    const params = newEpochParams(missing, computed, ledger?.param, (e) => this.params.get(e), history);

    const { refs, fullListProducers, witnessDatums } = outsideReferences(blocks, this.watch);
    await this.store.inTransaction(async (c) => {
      const known = await this.store.known(c, refs, fullListProducers, witnessDatums);
      await this.store.write(c, buildRows(blocks, this.clock, this.watch, known));
      await this.store.insertEpochParams(c, params);
      await this.saveNonces(evolved.state, c);
      if (sizeProposal !== this.sizeProposal) await this.store.setState(SIZE_PROPOSAL_KEY, String(sizeProposal), c);
    });
    for (const p of params) {
      this.params.set(p.epoch, p);
      log.info('epoch parameters stored', { epoch: p.epoch, maxTxSize: p.maxTxSize, from: p === ledger?.param ? 'node' : 'computed' });
    }
    this.nonce = evolved.state;
    if (sizeProposal !== this.sizeProposal) log.warn('a proposal changes maxTxSize; later epochs need the node or an import', { epoch: sizeProposal });
    this.sizeProposal = sizeProposal;

    if (nearTip) await this.atTip(blocks[blocks.length - 1]!, ledger);
    this.report(blocks);
  }

  /** Compares the nonce state and the stored epoch parameters with the node, or takes the node's state when there is none. */
  private async checkNonces(last: BlockPraos, epoch: number): Promise<void> {
    if (last.ancestor === 'genesis') return;
    const node = await nodeNonceState(this.ledgerCtx, { slot: last.slot, id: last.id }, last.ancestor, epoch);
    // A rollback took the block away; the next block tries again.
    if (!node) return;
    if (this.nonce && !sameNonces(this.nonce, node.nonce)) throw new Error(`the computed nonce state differs from the node's after block ${last.id}`);
    const stored = this.params.get(epoch);
    if (!stored || !node.nonce.epochNonce?.equals(stored.nonce) || stored.maxTxSize !== node.maxTxSize) {
      throw new Error(`epoch ${epoch} in the database differs from the node`);
    }
    if (!this.nonce) {
      await this.saveNonces(node.nonce);
      this.nonce = node.nonce;
      log.info('nonce state taken from the node', { epoch, block: last.id });
    }
    this.nonceCheckedEpoch = epoch;
  }

  /** The node's nonce state after a stored block, or nothing when the node no longer holds it. */
  private async nodeNoncesAt(point: Point, height: number): Promise<NonceState | undefined> {
    const ancestor = await this.store.blockHashAt(height - 1);
    if (!ancestor) return undefined;
    return (await nodeNonceState(this.ledgerCtx, point, ancestor, this.clock.epoch(point.slot)))?.nonce;
  }

  private async savedNonces(key: string): Promise<NonceState | undefined> {
    const v = await this.store.getState(key);
    return v ? parseNonceState(JSON.parse(v) as NonceStateJson) : undefined;
  }

  private async saveNonces(state: NonceState | undefined, c?: PoolClient): Promise<void> {
    if (state) await this.store.setState(NONCE_KEY, JSON.stringify(nonceStateJson(state)), c);
    else await this.store.deleteState(NONCE_KEY, c);
  }

  private async storedParams(): Promise<Map<number, EpochParam>> {
    return new Map((await this.store.epochParams()).map((p) => [p.epoch, p]));
  }

  /** Work that needs the ledger state at the tip: a check of the nonces, next epoch's stake and a fresh look at the watch list. */
  private async atTip(last: BlockPraos, ledger: LedgerEpoch | undefined): Promise<void> {
    const epoch = this.clock.epoch(last.slot);
    if (this.nonceCheckedEpoch !== epoch && hasKnownWindow(last.era)) await this.checkNonces(last, epoch);
    if (!this.stake.has(epoch + 1) && this.stakeTriedEpoch !== epoch) {
      this.stakeTriedEpoch = epoch;
      const l = ledger ?? (await readLedgerEpoch(this.ledgerCtx));
      if (l.epoch === epoch) {
        const proposals = proposalsInSnapshot(l.proposals, epoch);
        const boundary = await this.store.lastPointOfEpoch(epoch - 1);
        const d = await readReturnAccounts(this.ledgerCtx, proposals, boundary);
        if (!d.atBoundary) log.warn('stake: return accounts read at the tip, the boundary block is out of reach', { epoch: epoch + 1 });
        const stake = stakeOrNothing(epoch + 1, l.nextStake, proposals, d.accounts);
        if (stake) {
          await this.store.inTransaction((c) => this.store.replaceStake(c, epoch + 1, stake));
          this.stake.add(epoch + 1);
          log.info('stake stored', { epoch: epoch + 1, pools: stake.length, proposals: proposals.length });
        }
      }
      if (!this.stake.has(epoch)) log.warn('no stake for the current epoch; load it with bootstrap or import-epochs', { epoch });
    }
    if (Date.now() - this.lastWatchCheck > WATCH_RECHECK_MS) {
      this.lastWatchCheck = Date.now();
      this.watchList = await checkWatchList(this.store, this.watchList, this.cfg.midnightRpc, this.cfg.watchStep);
    }
  }

  private report(blocks: BlockPraos[]): void {
    this.progress.blocks += blocks.length;
    const now = Date.now();
    if (now - this.progress.at < 30_000) return;
    const last = blocks[blocks.length - 1]!;
    log.info('synced', { height: last.height, slot: last.slot, blocksPerSecond: Math.round((this.progress.blocks * 1000) / (now - this.progress.at)) });
    this.progress = { at: now, blocks: 0 };
  }
}
