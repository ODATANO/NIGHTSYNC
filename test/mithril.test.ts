import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { MithrilApi, mithrilStake, newestMithrilStakeEpoch, readStakeDistribution, stakeEntries } from '../src/mithril';

// Preprod, as the aggregator serves it. db-sync holds the same 475 pools and amounts as the stake of epoch 332.
const artifact = JSON.parse(readFileSync(join(__dirname, 'fixtures', 'mithril-preprod-stake-330.json'), 'utf8')) as {
  epoch: number; hash: string; certificate_hash: string; stake_distribution: Record<string, number>;
};
const POOL = 'pool107k26e3wrqxwghju2py40ngngx2qcu48ppeg7lk0cm35jl2aenx';

function total(entries: { amount: bigint }[]): bigint {
  return entries.reduce((s, e) => s + e.amount, 0n);
}

describe('Mithril stake distribution', () => {
  it('gives the pools and amounts db-sync holds two epochs later', () => {
    const entries = stakeEntries(readStakeDistribution(artifact).stake);
    expect(entries).toHaveLength(475);
    expect(total(entries)).toBe(1614518594982509n);
    expect(entries.find((e) => e.pool.toString('hex') === '7facad662e180ce45e5c504957cd1341940c72a708728f7ecfc6e349')?.amount).toBe(7908237970691n);
  });

  it('reads the Map the client gives, with numbers or bigints', () => {
    const fromAggregator = stakeEntries(readStakeDistribution(artifact).stake);
    const asClient = { ...artifact, stake_distribution: new Map(Object.entries(artifact.stake_distribution)) };
    expect(stakeEntries(readStakeDistribution(asClient).stake)).toEqual(fromAggregator);
    const withBigints = { ...artifact, epoch: 330n, stake_distribution: new Map(Object.entries(artifact.stake_distribution).map(([k, v]) => [k, BigInt(v)])) };
    expect(stakeEntries(readStakeDistribution(withBigints).stake)).toEqual(fromAggregator);
  });

  it('refuses ids that are not pools and amounts that lost digits', () => {
    expect(() => stakeEntries([['addr_test1vz2fxv2umyhttkxyxp8x0dlpdt3k6cwng5pxj3jhsydzerspjrlsz', 1]])).toThrow('is not a pool id');
    expect(() => stakeEntries([[POOL, 2 ** 60]])).toThrow('is not exact');
    expect(() => readStakeDistribution({ epoch: 1 })).toThrow('not a Cardano stake distribution');
  });
});

describe('verified stake', () => {
  function api(match: unknown, calls: string[] = []): MithrilApi {
    return {
      list_cardano_stake_distributions: async () => [{ epoch: 329n }, { epoch: 330n }],
      get_cardano_stake_distribution_by_epoch: async (e) => { calls.push(`get ${e}`); return e === 330n ? artifact : undefined; },
      verify_certificate_chain: async (h) => { calls.push(`chain ${h}`); return { hash: h }; },
      compute_cardano_stake_distribution_message: async (cert, d) => { calls.push(`message ${d === artifact}`); return { cert, d }; },
      verify_message_match_certificate: async (m, cert) => {
        const message = m as { cert: unknown; d: unknown };
        calls.push(`match ${message.cert === cert && message.d === artifact}`);
        return match;
      },
    };
  }

  it('reads the epoch two before and checks chain and message before using it', async () => {
    const calls: string[] = [];
    expect(await mithrilStake(api(true, calls), 332)).toHaveLength(475);
    expect(calls).toEqual(['get 330', `chain ${artifact.certificate_hash}`, 'message true', 'match true']);
  });

  it('refuses a distribution that does not match its certificate', async () => {
    await expect(mithrilStake(api(false), 332)).rejects.toThrow('does not match its Mithril certificate');
  });

  it('refuses an epoch Mithril does not have', async () => {
    await expect(mithrilStake(api(true), 333)).rejects.toThrow('no stake distribution for the end of epoch 331');
  });

  it('names the newest epoch it can fill', async () => {
    expect(await newestMithrilStakeEpoch(api(true))).toBe(332);
    await expect(newestMithrilStakeEpoch({ ...api(true), list_cardano_stake_distributions: async () => [] })).rejects.toThrow('lists no');
  });
});
