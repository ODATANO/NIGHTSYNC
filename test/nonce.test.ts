import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { applyBlock, EpochMap, evolveBlocks, NonceBlock, NonceState, NonceStateJson, nonceStateJson, parseNonceState, randomnessWindow } from '../src/nonce';

interface Fixture {
  securityParameter: number;
  activeSlotsCoefficient: string;
  start: { slot: number; id: string; ancestor: string; nonces: Omit<NonceStateJson, 'epoch' | 'slot' | 'id' | 'ancestor'> };
  blocks: NonceBlock[];
  end: { slot: number; id: string; nonces: Omit<NonceStateJson, 'epoch' | 'slot' | 'id' | 'ancestor'> };
}
const fixture = (name: string) => JSON.parse(readFileSync(join(__dirname, 'fixtures', name), 'utf8')) as Fixture;

// Preprod: Byron until slot 86400, then epochs of 432000 slots from epoch 4.
const preprod: EpochMap = { epoch: (s) => 4 + Math.floor((s - 86400) / 432000), firstSlot: (e) => 86400 + (e - 4) * 432000 };

function run(f: Fixture, clock: EpochMap, window: number): { state: NonceState; opened: { epoch: number; nonce: Buffer }[] } {
  let state = parseNonceState({ epoch: clock.epoch(f.start.slot), slot: f.start.slot, id: f.start.id, ancestor: f.start.ancestor, ...f.start.nonces });
  const opened: { epoch: number; nonce: Buffer }[] = [];
  for (const b of f.blocks) {
    const r = applyBlock(state, b, clock, window);
    state = r.state;
    if (r.opened) opened.push(r.opened);
  }
  return { state, opened };
}

describe('nonce evolution on preprod blocks recorded from Ogmios', () => {
  const f = fixture('nonce-preprod-331.json');
  const window = randomnessWindow(f.securityParameter, f.activeSlotsCoefficient);

  it('uses 4k/f as the window', () => {
    expect(window).toBe(172800);
    expect(randomnessWindow(432, '1/20')).toBe(34560);
  });

  it('ends with the nonces Ogmios reports after the last block', () => {
    const { state } = run(f, preprod, window);
    expect(state.id).toBe(f.end.id);
    const j = nonceStateJson(state);
    expect({ epochNonce: j.epochNonce, candidateNonce: j.candidateNonce, evolvingNonce: j.evolvingNonce, lastEpochLastAncestor: j.lastEpochLastAncestor }).toEqual(f.end.nonces);
  });

  it('misses the candidate with the pre-Conway window of 3k/f', () => {
    // The blocks start between the two freeze points, so only 4k/f keeps the candidate fixed.
    const { state } = run(f, preprod, 129600);
    expect(nonceStateJson(state).candidateNonce).not.toBe(f.end.nonces.candidateNonce);
  });

  const start = () => parseNonceState({ epoch: 331, slot: f.start.slot, id: f.start.id, ancestor: f.start.ancestor, ...f.start.nonces });

  it('refuses a block that does not follow the state', () => {
    expect(() => applyBlock(start(), f.blocks[1]!, preprod, window)).toThrow(/does not follow/);
    expect(() => applyBlock(start(), { ...f.blocks[0]!, vrfOutput: undefined }, preprod, window)).toThrow(/no VRF output/);
  });

  it('begins after the checkpoint block when it has no state', () => {
    const atBlock = (n: number) => evolveBlocks(start(), undefined, f.blocks.slice(0, n), preprod, window).state!;
    const checkpoint = atBlock(200);
    const r = evolveBlocks(undefined, checkpoint, f.blocks, preprod, window);
    expect(nonceStateJson(r.state!)).toEqual(nonceStateJson(run(f, preprod, window).state));
    expect(evolveBlocks(undefined, checkpoint, f.blocks.slice(0, 200), preprod, window).state).toBe(checkpoint);
    expect(evolveBlocks(undefined, checkpoint, f.blocks.slice(0, 199), preprod, window).state).toBeUndefined();
  });

  it('checks its state at the checkpoint block', () => {
    const checkpoint = { ...evolveBlocks(start(), undefined, f.blocks.slice(0, 200), preprod, window).state!, evolving: Buffer.alloc(32) };
    expect(() => evolveBlocks(start(), checkpoint, f.blocks, preprod, window)).toThrow(/differs from the network file/);
  });

  it('drops its state at a block of an era without a known window', () => {
    const blocks = [...f.blocks.slice(0, 10), { ...f.blocks[10]!, era: 'babbage' }, ...f.blocks.slice(11)];
    expect(evolveBlocks(start(), undefined, blocks, preprod, window).state).toBeUndefined();
  });

  it('round-trips the JSON form', () => {
    const j: NonceStateJson = { epoch: 331, slot: f.start.slot, id: f.start.id, ancestor: f.start.ancestor, ...f.start.nonces };
    expect(nonceStateJson(parseNonceState(j))).toEqual(j);
    expect(() => parseNonceState({ ...j, evolvingNonce: 'xyz' })).toThrow(/evolvingNonce/);
  });
});

describe('nonce evolution across a preview epoch change recorded from Ogmios', () => {
  const f = fixture('nonce-preview-1513.json');
  const window = randomnessWindow(f.securityParameter, f.activeSlotsCoefficient);
  // Preview: epochs of 86400 slots from slot 0.
  const preview: EpochMap = { epoch: (s) => Math.floor(s / 86400), firstSlot: (e) => e * 86400 };
  const start = () => parseNonceState({ epoch: 1512, slot: f.start.slot, id: f.start.id, ancestor: f.start.ancestor, ...f.start.nonces });

  it('opens epoch 1513 with the nonce Ogmios reports', () => {
    const r = evolveBlocks(start(), undefined, f.blocks, preview, window);
    expect(r.opened.map((o) => ({ epoch: o.epoch, nonce: o.nonce.toString('hex') }))).toEqual([{ epoch: 1513, nonce: f.end.nonces.epochNonce }]);
    expect(r.state!.epoch).toBe(1513);
  });

  it('ends with the nonces Ogmios reports after the last block', () => {
    const j = nonceStateJson(evolveBlocks(start(), undefined, f.blocks, preview, window).state!);
    expect(j.id).toBe(f.end.id);
    expect({ epochNonce: j.epochNonce, candidateNonce: j.candidateNonce, evolvingNonce: j.evolvingNonce, lastEpochLastAncestor: j.lastEpochLastAncestor }).toEqual(f.end.nonces);
  });

  it('opens the new epoch with its first block and not before', () => {
    // Epoch 1513 starts at slot 1513 * 86400.
    const first = f.blocks.findIndex((b) => b.slot >= 130723200);
    expect(first).toBe(100);
    const before = evolveBlocks(start(), undefined, f.blocks.slice(0, first), preview, window);
    expect(before.opened).toEqual([]);
    expect(nonceStateJson(before.state!).epochNonce).toBe(f.start.nonces.epochNonce);
    const at = evolveBlocks(start(), undefined, f.blocks.slice(0, first + 1), preview, window);
    expect(at.opened.map((o) => ({ epoch: o.epoch, nonce: o.nonce.toString('hex') }))).toEqual([{ epoch: 1513, nonce: f.end.nonces.epochNonce }]);
    expect(nonceStateJson(at.state!).lastEpochLastAncestor).toBe(f.end.nonces.lastEpochLastAncestor);
  });
});

describe('nonce evolution across a Dijkstra epoch change recorded from Ogmios', () => {
  const f = fixture('nonce-dijkstra.json');
  const window = randomnessWindow(f.securityParameter, f.activeSlotsCoefficient);
  // A test network that is in Dijkstra from its first block: epochs of 21600 slots.
  const clock: EpochMap = { epoch: (s) => Math.floor(s / 21600), firstSlot: (e) => e * 21600 };
  const start = parseNonceState({ epoch: 7, slot: f.start.slot, id: f.start.id, ancestor: f.start.ancestor, ...f.start.nonces });

  it('opens epoch 8 and ends with the nonces Ogmios reports', () => {
    expect(new Set(f.blocks.map((b) => b.era))).toEqual(new Set(['dijkstra']));
    const r = evolveBlocks(start, undefined, f.blocks, clock, window);
    expect(r.opened.map((o) => ({ epoch: o.epoch, nonce: o.nonce.toString('hex') }))).toEqual([{ epoch: 8, nonce: f.end.nonces.epochNonce }]);
    const j = nonceStateJson(r.state!);
    expect(j.id).toBe(f.end.id);
    expect({ epochNonce: j.epochNonce, candidateNonce: j.candidateNonce, evolvingNonce: j.evolvingNonce, lastEpochLastAncestor: j.lastEpochLastAncestor }).toEqual(f.end.nonces);
  });
});
