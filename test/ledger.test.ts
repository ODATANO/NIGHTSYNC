import { encodeBech32 } from '@harmoniclabs/crypto';
import { EventEmitter } from 'node:events';
import type { InteractionContext } from '@cardano-ogmios/client';
import type { BlockPraos } from '@cardano-ogmios/schema';
import { nodeNonceState, proposalsInSnapshot, proposesMaxTxSize, rewardCredential, withoutProposalDeposits } from '../src/ledger';
import { nonceStateJson } from '../src/nonce';

const cred = (n: number) => Buffer.alloc(28, n).toString('hex');
const account = (n: number, script = false) => encodeBech32('stake_test', Buffer.concat([Buffer.from([script ? 0xf0 : 0xe0]), Buffer.alloc(28, n)]));
const pool = (n: number) => Buffer.alloc(28, 0x40 + n);
const ada = (n: number) => BigInt(n) * 1_000_000n;

describe('reward credential', () => {
  it('reads a key and a script account', () => {
    expect(rewardCredential(account(1))).toEqual({ script: false, credential: cred(1) });
    expect(rewardCredential(account(2, true))).toEqual({ script: true, credential: cred(2) });
  });
});

describe('proposals in the stake snapshot', () => {
  const open = [
    { deposit: ada(1_000), returnAccount: account(1), sinceEpoch: 1492 },
    { deposit: ada(1_000), returnAccount: account(1), sinceEpoch: 1492 },
    { deposit: ada(1_000), returnAccount: account(2), sinceEpoch: 1499 },
  ];

  it('leaves out a proposal made in the epoch of the snapshot', () => {
    expect(proposalsInSnapshot(open, 1499)).toEqual(open.slice(0, 2));
    expect(proposalsInSnapshot(open, 1500)).toEqual(open);
  });

  it('gives the stake db-sync has when another proposal of the account ended at the boundary', () => {
    // Preview epoch 1500: the ledger state after the boundary lists two proposals, the ended one is ordinary stake.
    const stake = [{ pool: pool(1), amount: 11_340_904_489_821n }];
    const accounts = [{ script: false, credential: cred(1), pool: pool(1).toString('hex') }];
    expect(withoutProposalDeposits(stake, proposalsInSnapshot(open, 1499), accounts)).toEqual([{ pool: pool(1), amount: 11_338_904_489_821n }]);
  });
});

describe('stake without proposal deposits', () => {
  const stake = [{ pool: pool(1), amount: ada(10_000) }, { pool: pool(2), amount: ada(5_000) }];

  it('takes the deposit off the pool the return account delegates to', () => {
    const out = withoutProposalDeposits(
      stake,
      [{ deposit: ada(1_000), returnAccount: account(1) }, { deposit: ada(1_000), returnAccount: account(1) }],
      [{ script: false, credential: cred(1), pool: pool(1).toString('hex') }],
    );
    expect(out).toEqual([{ pool: pool(1), amount: ada(8_000) }, { pool: pool(2), amount: ada(5_000) }]);
  });

  it('leaves the stake alone when the return account is unregistered or undelegated', () => {
    const out = withoutProposalDeposits(
      stake,
      [{ deposit: ada(1_000), returnAccount: account(3) }, { deposit: ada(1_000), returnAccount: account(4) }],
      [{ script: false, credential: cred(4) }],
    );
    expect(out).toBe(stake);
  });

  it('keeps key and script accounts with the same credential apart', () => {
    const out = withoutProposalDeposits(
      stake,
      [{ deposit: ada(1_000), returnAccount: account(5, true) }],
      [{ script: false, credential: cred(5), pool: pool(1).toString('hex') }, { script: true, credential: cred(5), pool: pool(2).toString('hex') }],
    );
    expect(out).toEqual([{ pool: pool(1), amount: ada(10_000) }, { pool: pool(2), amount: ada(4_000) }]);
  });

  it('drops a pool whose whole stake was deposits, like db-sync', () => {
    const out = withoutProposalDeposits(
      [{ pool: pool(1), amount: ada(1_000) }],
      [{ deposit: ada(1_000), returnAccount: account(1) }],
      [{ script: false, credential: cred(1), pool: pool(1).toString('hex') }],
    );
    expect(out).toEqual([]);
  });

  it('refuses deposits above the stake or for a pool without stake', () => {
    const accounts = [{ script: false, credential: cred(1), pool: pool(1).toString('hex') }];
    expect(() => withoutProposalDeposits([{ pool: pool(1), amount: ada(500) }], [{ deposit: ada(1_000), returnAccount: account(1) }], accounts))
      .toThrow(/less stake/);
    expect(() => withoutProposalDeposits([{ pool: pool(2), amount: ada(500) }], [{ deposit: ada(1_000), returnAccount: account(1) }], accounts))
      .toThrow(/without stake/);
  });
});

describe('proposals to change maxTxSize', () => {
  // Only the fields the check reads.
  const block = (...actions: object[]) => ({ transactions: [{ proposals: actions.map((action) => ({ action })) }, {}] }) as unknown as BlockPraos;

  it('finds a parameter update that names maxTransactionSize', () => {
    expect(proposesMaxTxSize(block({ type: 'information' }, { type: 'protocolParametersUpdate', parameters: { maxTransactionSize: { bytes: 20000 } }, guardrails: null }))).toBe(true);
  });

  it('finds one in a nested transaction', () => {
    const update = block({ type: 'protocolParametersUpdate', parameters: { maxTransactionSize: { bytes: 20000 } }, guardrails: null }).transactions![0]!;
    const outer = { ...update, proposals: undefined, subTransactions: [{ id: update.id, inputs: [], signatories: [], proposals: update.proposals }] };
    expect(proposesMaxTxSize({ transactions: [outer] } as unknown as BlockPraos)).toBe(true);
  });

  it('ignores other updates and blocks without proposals', () => {
    expect(proposesMaxTxSize(block({ type: 'protocolParametersUpdate', parameters: { maxBlockBodySize: { bytes: 90000 } }, guardrails: null }))).toBe(false);
    expect(proposesMaxTxSize({} as BlockPraos)).toBe(false);
  });
});

describe('node nonce state', () => {
  // An Ogmios socket that answers each method from a table.
  function context(answers: Record<string, object>): InteractionContext {
    const socket = Object.assign(new EventEmitter(), {
      OPEN: 1,
      readyState: 1,
      send: (raw: string) => {
        const req = JSON.parse(raw) as { method: string; id: unknown };
        setImmediate(() => socket.emit('message', JSON.stringify({ jsonrpc: '2.0', method: req.method, ...answers[req.method], id: req.id })));
      },
    });
    return { socket, connection: {} } as unknown as InteractionContext;
  }
  const point = { slot: 141685857, id: 'c7a7de1a816eff8458aad68cec9f15108b17e7e67e2cb5392b4fdd8e19a69447' };
  const ancestor = '2ac7448dfff2d896d34eb730f123bf89bfff58e24f0dd823df5b8176784979e8';
  const nonces = {
    epochNonce: '09ec301bb1fa85334ad0a28e2064ca808c1c5e11900d2e5fe336d787eb7a9387', candidateNonce: '25d33c31279f55168b981a178db30e1f771e9c585130d4ee8f535ba4ad6ba58b',
    evolvingNonce: '08a180b124104cc13a9d8a1ac75b9cc500218b7876c1811dab53e7a440d44726', lastEpochLastAncestor: 'neutral',
  };
  const acquired = { acquireLedgerState: { result: { acquired: 'ledgerState', point } }, releaseLedgerState: { result: { released: 'ledgerState' } } };

  it('reads nonces and maxTxSize at a block', async () => {
    const ctx = context({ ...acquired, 'queryLedgerState/nonces': { result: nonces }, 'queryLedgerState/protocolParameters': { result: { maxTransactionSize: { bytes: 16384 } } } });
    const r = await nodeNonceState(ctx, point, ancestor, 331);
    expect(r!.maxTxSize).toBe(16384);
    expect(nonceStateJson(r!.nonce)).toEqual({ epoch: 331, ...point, ancestor, ...nonces });
  });

  it('gives nothing when the node no longer holds the block', async () => {
    const ctx = context({ acquireLedgerState: { error: { code: 2000, message: 'Target point is too old.', data: 'pointTooOld' } } });
    expect(await nodeNonceState(ctx, point, ancestor, 331)).toBeUndefined();
  });

  it('passes on an error reply of the nonces query', async () => {
    const ctx = context({ ...acquired, 'queryLedgerState/nonces': { error: { code: 2001, message: 'acquired expired' } } });
    await expect(nodeNonceState(ctx, point, ancestor, 331)).rejects.toThrow('acquired expired');
  });
});
