import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { MITHRIL_EPOCH_OFFSET } from '../src/mithril';
import { epochParams, NETWORKS_DIR, networkFileText, parseNetworkFile, readNetworkFile, withEpochs } from '../src/network';

describe('network files', () => {
  for (const name of ['mainnet', 'preprod', 'preview']) {
    it(`ships ${name} in the form network-file writes`, () => {
      const text = readFileSync(join(NETWORKS_DIR, `${name}.json`), 'utf8');
      expect(networkFileText(readNetworkFile(name))).toBe(text);
    });
  }

  it('starts preprod at the block before the first watched output', () => {
    const f = readNetworkFile('preprod');
    expect(f.start).toEqual({ slot: 110334390, id: 'e49e3e72e7df7ca83abb3b90264083c396bf56d50a63f2a06becfefe67aa3b4c' });
    expect(f.epochs[0]).toEqual({ epoch: 259, maxTxSize: 16384, nonce: '52ac1eabc84e104980527b75795787ffc553d2e1783800729b1f529cb852439b' });
  });

  it('starts mainnet at the block before the first watched output, in an epoch Mithril serves', () => {
    const f = readNetworkFile('mainnet');
    expect(f.start).toEqual({ slot: 168893366, id: 'efc126ef25c1b660fec29cc66c132a7a5c3e16f7dd19a2de9f5b7ddc6e9c2d60' });
    expect(f.epochs[0]!.epoch).toBe(588);
    // The mainnet aggregator serves stake distributions from epoch 533 on.
    expect(f.epochs[0]!.epoch - MITHRIL_EPOCH_OFFSET).toBeGreaterThanOrEqual(533);
  });

  it('refuses unknown networks and broken files', () => {
    expect(() => readNetworkFile('../package')).toThrow('no network file for ../package');
    const f = JSON.parse(networkFileText(readNetworkFile('preprod'))) as { epochs: { epoch: number }[] };
    f.epochs[5]!.epoch = 999;
    expect(() => parseNetworkFile(JSON.stringify(f))).toThrow('does not follow');
  });

  it('adds the stored epochs after the last one and stops at a gap', () => {
    const f = readNetworkFile('preprod');
    const last = f.epochs.at(-1)!.epoch;
    const nonce = (b: number) => Buffer.alloc(32, b);
    const stored = [...epochParams(f), { epoch: last + 1, maxTxSize: 16384, nonce: nonce(1) }, { epoch: last + 3, maxTxSize: 16384, nonce: nonce(2) }];
    const nonces = { ...f.nonces, epoch: last + 1, slot: f.nonces.slot + 432000, epochNonce: nonce(1).toString('hex') };
    const next = withEpochs(f, stored, nonces);
    expect(next.epochs.at(-1)).toEqual({ epoch: last + 1, maxTxSize: 16384, nonce: nonce(1).toString('hex') });
    expect(next.epochs).toHaveLength(f.epochs.length + 1);
    expect(parseNetworkFile(networkFileText(next)).nonces).toEqual(nonces);
  });

  it('adds stored epochs only up to the epoch of the nonce state', () => {
    const f = readNetworkFile('preprod');
    const stored = [...epochParams(f), { epoch: f.epochs.at(-1)!.epoch + 1, maxTxSize: 16384, nonce: Buffer.alloc(32, 1) }];
    expect(withEpochs(f, stored, f.nonces).epochs).toEqual(f.epochs);
  });

  it('refuses a database that disagrees with the file', () => {
    const f = readNetworkFile('preprod');
    expect(() => withEpochs(f, [{ epoch: 260, maxTxSize: 16384, nonce: Buffer.alloc(32) }], f.nonces)).toThrow('epoch 260 in the database differs');
  });

  it('needs a watch list with addresses, policies and the height it reaches', () => {
    const f = readNetworkFile('preprod');
    const broken = (watch: object) => JSON.stringify({ ...f, watch: { ...f.watch, ...watch } });
    expect(() => parseNetworkFile(JSON.stringify({ ...f, watch: undefined }))).toThrow('watch has no midnightHeight');
    expect(() => parseNetworkFile(broken({ midnightHeight: undefined }))).toThrow('watch has no midnightHeight');
    expect(() => parseNetworkFile(broken({ addresses: [] }))).toThrow('watch.addresses');
    expect(() => parseNetworkFile(broken({ policies: ['ab'] }))).toThrow('watch.policies');
  });

  it('needs the nonce state from the last epoch, with its nonce', () => {
    const f = readNetworkFile('preprod');
    const broken = (nonces: object) => JSON.stringify({ ...f, nonces: { ...f.nonces, ...nonces } });
    expect(() => parseNetworkFile(broken({ epoch: 330 }))).toThrow('nonces must be from the last epoch');
    expect(() => parseNetworkFile(broken({ epochNonce: '00'.repeat(32) }))).toThrow('nonces must be from the last epoch');
    expect(() => parseNetworkFile(broken({ candidateNonce: 'abc' }))).toThrow('candidateNonce');
    expect(() => parseNetworkFile(JSON.stringify({ ...f, nonces: undefined }))).toThrow('nonce state');
  });
});
