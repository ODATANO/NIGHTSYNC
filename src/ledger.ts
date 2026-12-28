import { createLedgerStateQueryClient, InteractionContext, JSONRPCError, LedgerStateQuery, Method, Schema } from '@cardano-ogmios/client';
import type { BlockPraos, Point } from '@cardano-ogmios/schema';
import { decodeBech32 } from '@harmoniclabs/crypto';
import { NonceState, parseNonceState, randomnessWindow } from './nonce';
import type { EpochParam, StakeEntry } from './store';

export interface LedgerEpoch {
  epoch: number;
  param: EpochParam;
  /** The stake snapshot taken at the start of `epoch`, which db-sync records as the stake of `epoch + 1`. */
  nextStake: StakeEntry[];
  /** The governance proposals open in the same ledger state. */
  proposals: OpenProposal[];
}

const poolHash = (id: string) => Buffer.from(decodeBech32(id)[1]);

export interface ProposalDeposit { deposit: bigint; returnAccount: string }
export interface OpenProposal extends ProposalDeposit { sinceEpoch: number }
export interface AccountDelegation { script: boolean; credential: string; pool?: string }

/** A reward address as its credential: header bit 4 set means a script. */
export function rewardCredential(account: string): { script: boolean; credential: string } {
  const raw = Buffer.from(decodeBech32(account)[1]);
  return { script: (raw[0]! & 0x10) !== 0, credential: raw.subarray(1).toString('hex') };
}

// The ledger counts the deposit of an open governance proposal toward the pool its return account delegates to.
// db-sync leaves it out of epoch_stake, and the Midnight node reads db-sync's numbers, so it comes off here.
export function withoutProposalDeposits(stake: StakeEntry[], proposals: ProposalDeposit[], accounts: AccountDelegation[]): StakeEntry[] {
  const poolOf = new Map(accounts.filter((a) => a.pool).map((a) => [`${a.script}:${a.credential}`, a.pool!]));
  const off = new Map<string, bigint>();
  for (const p of proposals) {
    const c = rewardCredential(p.returnAccount);
    const pool = poolOf.get(`${c.script}:${c.credential}`);
    if (pool) off.set(pool, (off.get(pool) ?? 0n) + p.deposit);
  }
  if (!off.size) return stake;
  const out: StakeEntry[] = [];
  for (const e of stake) {
    const hex = e.pool.toString('hex');
    const amount = e.amount - (off.get(hex) ?? 0n);
    off.delete(hex);
    if (amount < 0n) throw new Error(`pool ${hex} holds less stake than the proposal deposits counted for it`);
    if (amount > 0n) out.push({ pool: e.pool, amount });
  }
  if (off.size) throw new Error(`proposal deposits counted for ${off.size} pool(s) without stake`);
  return out;
}

// The proposals whose deposits are in the stake snapshot taken at the start of `epoch`, which are those open
// in that epoch and made before it. A proposal that ended at the boundary has its deposit back in the return account.
export function proposalsInSnapshot(open: OpenProposal[], epoch: number): ProposalDeposit[] {
  return open.filter((p) => p.sinceEpoch < epoch);
}

// The pool each return account delegates to at `point`, the last block before the stake snapshot.
// When that block is out of reach it reads the tip and answers `atBoundary: false`.
export async function readReturnAccounts(
  context: InteractionContext, proposals: ProposalDeposit[], point: Point | undefined,
): Promise<{ accounts: AccountDelegation[]; atBoundary: boolean }> {
  if (!proposals.length) return { accounts: [], atBoundary: true };
  const client: LedgerStateQuery.LedgerStateQueryClient = await createLedgerStateQueryClient(context);
  let atBoundary = false;
  if (point) {
    try {
      await client.acquireLedgerState(point);
      atBoundary = true;
    } catch {
      atBoundary = false;
    }
  }
  if (!atBoundary) await client.acquireLedgerState(await client.ledgerTip());
  try {
    const creds = proposals.map((p) => ({ ...rewardCredential(p.returnAccount), account: p.returnAccount }));
    const keys = [...new Set(creds.filter((c) => !c.script).map((c) => c.account))];
    const scripts = [...new Set(creds.filter((c) => c.script).map((c) => c.account))];
    const summaries = await client.rewardAccountSummaries({ keys, scripts });
    const accounts = summaries.map((s) => ({
      script: s.from === 'script', credential: s.credential, pool: s.stakePool ? poolHash(s.stakePool.id).toString('hex') : undefined,
    }));
    return { accounts, atBoundary };
  } finally {
    await client.releaseLedgerState();
  }
}

type NoncesReply = Omit<Schema.QueryLedgerStateNoncesResponse, 'id'> | Omit<Schema.QueryLedgerStateAcquiredExpired, 'id'>
  | Omit<Schema.QueryLedgerStateEraMismatch, 'id'> | Omit<Schema.QueryLedgerStateUnavailableInCurrentEra, 'id'>;

// The client has no wrapper for this query; its generic request helper sends it on the same connection.
// An error reply is rejected, so the client turns it into a JSONRPCError.
function queryNonces(context: InteractionContext): Promise<Schema.Nonces> {
  return Method<Schema.QueryLedgerStateNonces, NoncesReply, Schema.Nonces>(
    { method: 'queryLedgerState/nonces' },
    { handler: (r, resolve, reject) => ('result' in r ? resolve(r.result) : reject(r)) },
    context,
  );
}

/** The node's nonce state and maxTxSize after the block at `point`, or nothing when the node no longer holds that block. */
export async function nodeNonceState(context: InteractionContext, point: Point, ancestor: string, epoch: number): Promise<{ nonce: NonceState; maxTxSize: number } | undefined> {
  const client: LedgerStateQuery.LedgerStateQueryClient = await createLedgerStateQueryClient(context);
  try {
    await client.acquireLedgerState(point);
  } catch (e) {
    // The node keeps ledger states only for its newest k blocks.
    if (e instanceof JSONRPCError && e.code === 2000) return undefined;
    throw e;
  }
  try {
    const n = await queryNonces(context);
    const maxTxSize = (await client.protocolParameters()).maxTransactionSize?.bytes;
    if (maxTxSize === undefined) throw new Error(`epoch ${epoch} has no maxTransactionSize`);
    const nonce = parseNonceState({
      epoch, slot: point.slot, id: point.id, ancestor,
      epochNonce: n.epochNonce, candidateNonce: n.candidateNonce, evolvingNonce: n.evolvingNonce, lastEpochLastAncestor: n.lastEpochLastAncestor,
    });
    return { nonce, maxTxSize: Number(maxTxSize) };
  } finally {
    await client.releaseLedgerState();
  }
}

/** True when a transaction in the block, nested ones included, proposes a new maxTransactionSize. */
export const proposesMaxTxSize = (b: BlockPraos): boolean =>
  (b.transactions ?? []).flatMap((t) => [t, ...(t.subTransactions ?? [])]).some((t) => (t.proposals ?? []).some((p) => p.action.type === 'protocolParametersUpdate' && p.action.parameters.maxTransactionSize !== undefined));

/** The candidate nonce window from the Shelley genesis, and the current lifetime of a governance action in epochs. */
export async function readNonceSetup(context: InteractionContext): Promise<{ window: number; lifetime: number }> {
  const client: LedgerStateQuery.LedgerStateQueryClient = await createLedgerStateQueryClient(context);
  const genesis = await client.genesisConfiguration('shelley');
  const lifetime = (await client.protocolParameters()).governanceActionLifetime;
  if (lifetime === undefined) throw new Error('the protocol parameters have no governanceActionLifetime');
  return { window: randomnessWindow(genesis.securityParameter, genesis.activeSlotsCoefficient), lifetime: Number(lifetime) };
}

/** Reads one ledger state, so epoch, nonce, parameters, stake and open proposals belong together. */
export async function readLedgerEpoch(context: InteractionContext): Promise<LedgerEpoch> {
  const client: LedgerStateQuery.LedgerStateQueryClient = await createLedgerStateQueryClient(context);
  const tip = await client.ledgerTip();
  if (tip === 'origin') throw new Error('ledger is at origin');
  await client.acquireLedgerState(tip);
  try {
    const epoch = Number(await client.epoch());
    const nonces = await queryNonces(context);
    if (nonces.epochNonce === 'neutral') throw new Error(`epoch ${epoch} has a neutral nonce`);
    const params = await client.protocolParameters();
    const maxTxSize = params.maxTransactionSize?.bytes;
    if (maxTxSize === undefined) throw new Error(`epoch ${epoch} has no maxTransactionSize`);
    const pools = await client.stakePools(undefined, true);
    const nextStake: StakeEntry[] = [];
    for (const [id, p] of Object.entries(pools)) {
      const amount = BigInt((p as { stake?: { ada: { lovelace: bigint | number } } }).stake?.ada.lovelace ?? 0);
      // db-sync records only pools with stake.
      if (amount > 0n) nextStake.push({ pool: poolHash(id), amount });
    }
    const proposals = (await client.governanceProposals()).map((p) => ({
      deposit: BigInt(p.deposit.ada.lovelace), returnAccount: p.returnAccount, sinceEpoch: p.since.epoch,
    }));
    return { epoch, param: { epoch, maxTxSize: Number(maxTxSize), nonce: Buffer.from(nonces.epochNonce, 'hex') }, nextStake, proposals };
  } finally {
    await client.releaseLedgerState();
  }
}
