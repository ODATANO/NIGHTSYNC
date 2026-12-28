import type { BlockPraos } from '@cardano-ogmios/schema';
import { blake2b_256 } from '@harmoniclabs/crypto';

/** A Praos nonce; null is the neutral nonce. */
export type Nonce = Buffer | null;

/** The Praos nonce state after one block, as the Cardano node keeps it. */
export interface NonceState {
  epoch: number;
  slot: number;
  id: string;
  /** Hash of the block before `id`. */
  ancestor: string;
  epochNonce: Nonce;
  candidate: Nonce;
  evolving: Nonce;
  /** The ancestor hash at the last epoch change, which goes into the next epoch nonce. */
  lastEpochLastAncestor: Nonce;
}

/** The state as JSON, in the network file and in nightsync_state. Nonces are hex or "neutral". */
export interface NonceStateJson {
  epoch: number;
  slot: number;
  id: string;
  ancestor: string;
  epochNonce: string;
  candidateNonce: string;
  evolvingNonce: string;
  lastEpochLastAncestor: string;
}

/** What one block adds to the nonce state. */
export interface NonceBlock { era: string; slot: number; id: string; ancestor: string; vrfOutput?: string }

/** The epoch of a slot and the first slot of an epoch. */
export interface EpochMap {
  epoch(slot: number): number;
  firstSlot(epoch: number): number;
}

const HEX32 = /^[0-9a-f]{64}$/;
const hash = (b: Uint8Array): Buffer => Buffer.from(blake2b_256(b));

export const combine = (a: Nonce, b: Nonce): Nonce => (a === null ? b : b === null ? a : hash(Buffer.concat([a, b])));

/** A block's contribution: its VRF output hashed with the prefix "N", and that hash hashed again. */
export const blockNonce = (vrfOutput: string): Buffer => hash(hash(Buffer.concat([Buffer.from('N'), Buffer.from(vrfOutput, 'hex')])));

/** Slots before the next epoch from which the candidate nonce stays fixed: 4k/f, rounded up, since Conway. */
export function randomnessWindow(securityParameter: number | bigint, activeSlotsCoefficient: string): number {
  const m = /^(\d+)\/(\d+)$/.exec(activeSlotsCoefficient);
  if (!m || BigInt(m[1]!) === 0n) throw new Error(`active slots coefficient ${activeSlotsCoefficient} is not a ratio`);
  const top = 4n * BigInt(securityParameter) * BigInt(m[2]!);
  const bottom = BigInt(m[1]!);
  return Number((top + bottom - 1n) / bottom);
}

export const nonceBlock = (b: BlockPraos): NonceBlock =>
  ({ era: b.era, slot: b.slot, id: b.id, ancestor: b.ancestor === 'genesis' ? '' : b.ancestor, vrfOutput: b.issuer.leaderValue.output });

/** Applies one block. `opened` is the epoch nonce of a new epoch that the block starts. */
export function applyBlock(s: NonceState, b: NonceBlock, clock: EpochMap, window: number): { state: NonceState; opened?: { epoch: number; nonce: Buffer } } {
  if (b.ancestor !== s.id) throw new Error(`nonce: block ${b.id} does not follow ${s.id}`);
  if (!b.vrfOutput) throw new Error(`nonce: block ${b.id} has no VRF output`);
  const epoch = clock.epoch(b.slot);
  let { epochNonce, lastEpochLastAncestor } = s;
  let opened: { epoch: number; nonce: Buffer } | undefined;
  if (epoch > s.epoch) {
    epochNonce = combine(s.candidate, s.lastEpochLastAncestor);
    lastEpochLastAncestor = Buffer.from(s.ancestor, 'hex');
    if (epochNonce === null) throw new Error(`nonce: epoch ${epoch} would get the neutral nonce`);
    opened = { epoch, nonce: epochNonce };
  }
  const evolving = combine(s.evolving, blockNonce(b.vrfOutput));
  const candidate = b.slot + window < clock.firstSlot(epoch + 1) ? evolving : s.candidate;
  return { state: { epoch, slot: b.slot, id: b.id, ancestor: b.ancestor, epochNonce, candidate, evolving, lastEpochLastAncestor }, opened };
}

const same = (a: Nonce, b: Nonce): boolean => (a === null ? b === null : b !== null && a.equals(b));

export const sameNonces = (a: NonceState, b: NonceState): boolean =>
  a.id === b.id && same(a.epochNonce, b.epochNonce) && same(a.candidate, b.candidate)
  && same(a.evolving, b.evolving) && same(a.lastEpochLastAncestor, b.lastEpochLastAncestor);

/** The eras in which the candidate nonce stays fixed for 4k/f slots. */
const WINDOW_ERAS = new Set(['conway', 'dijkstra']);
export const hasKnownWindow = (era: string): boolean => WINDOW_ERAS.has(era);

// Runs the blocks through the state. `checkpoint` is the nonce state from the network file.
// Without a state, evolution starts after its block. With one, both must agree there.
// A block of an era without a known window drops the state.
export function evolveBlocks(state: NonceState | undefined, checkpoint: NonceState | undefined, blocks: NonceBlock[], clock: EpochMap, window: number):
  { state: NonceState | undefined; opened: { epoch: number; nonce: Buffer }[] } {
  const opened: { epoch: number; nonce: Buffer }[] = [];
  for (const b of blocks) {
    if (!state) {
      if (b.id === checkpoint?.id) state = checkpoint;
      continue;
    }
    if (!hasKnownWindow(b.era)) {
      state = undefined;
      continue;
    }
    const r = applyBlock(state, b, clock, window);
    state = r.state;
    if (r.opened) opened.push(r.opened);
    if (b.id === checkpoint?.id && !sameNonces(state, checkpoint)) throw new Error(`nonce: the state after block ${b.id} differs from the network file`);
  }
  return { state, opened };
}

const nonceText = (n: Nonce): string => (n === null ? 'neutral' : n.toString('hex'));

export function nonceStateJson(s: NonceState): NonceStateJson {
  return {
    epoch: s.epoch, slot: s.slot, id: s.id, ancestor: s.ancestor,
    epochNonce: nonceText(s.epochNonce), candidateNonce: nonceText(s.candidate),
    evolvingNonce: nonceText(s.evolving), lastEpochLastAncestor: nonceText(s.lastEpochLastAncestor),
  };
}

export function parseNonceState(j: NonceStateJson): NonceState {
  const fail = (what: string): never => { throw new Error(`nonce state: ${what}`); };
  if (!Number.isSafeInteger(j?.epoch) || !Number.isSafeInteger(j.slot)) fail('epoch and slot must be integers');
  if (!HEX32.test(j.id) || !HEX32.test(j.ancestor)) fail('id and ancestor must be 32-byte hex');
  const nonce = (name: keyof NonceStateJson): Nonce => {
    const v = j[name];
    if (v === 'neutral') return null;
    if (typeof v !== 'string' || !HEX32.test(v)) fail(`${name} must be 32-byte hex or "neutral"`);
    return Buffer.from(v as string, 'hex');
  };
  return {
    epoch: j.epoch, slot: j.slot, id: j.id, ancestor: j.ancestor,
    epochNonce: nonce('epochNonce'), candidate: nonce('candidateNonce'),
    evolving: nonce('evolvingNonce'), lastEpochLastAncestor: nonce('lastEpochLastAncestor'),
  };
}
