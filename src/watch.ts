import { decodeBech32 } from '@harmoniclabs/crypto';
import { Bytes, Struct, Tuple } from 'scale-ts';

/** Cardano addresses and minting policies whose outputs the Midnight node reads. */
export interface WatchList {
  /** The list holds everything watched from Midnight genesis to this block; unset when it is from one block only. */
  midnightHeight?: number;
  addresses: string[]; // bech32, sorted
  policies: string[]; // hex, sorted
}

const text = (b: Uint8Array) => Buffer.from(b).toString('utf8');
const hex = (b: Uint8Array) => Buffer.from(b).toString('hex');

const candidateScripts = Struct({ address: Bytes(), dParameterPolicy: Bytes(28), permissionedCandidatesPolicy: Bytes(28) });
const bridgeHead = Struct({ tokenPolicy: Bytes(28), tokenName: Bytes(), icsAddress: Bytes() });

/** Bridge scripts; older runtimes end after the ICS address and have no reserve address. */
export function decodeBridgeScripts(hexValue: string): { tokenPolicy: Uint8Array; addresses: string[] } | undefined {
  const bytes = Buffer.from(hexValue.replace(/^0x/, ''), 'hex');
  if (bytes[0] === 0) return undefined;
  if (bytes[0] !== 1) throw new Error('bridge scripts are not an Option');
  // scale-ts reads the whole buffer behind a view, so every slice is copied.
  const rest = Uint8Array.from(bytes.subarray(1));
  const head = bridgeHead.dec(rest);
  const used = bridgeHead.enc(head).length;
  const addresses = [text(head.icsAddress)];
  if (rest.length > used) addresses.push(text(Bytes().dec(Uint8Array.from(rest.subarray(used)))));
  return { tokenPolicy: head.tokenPolicy, addresses };
}

const RPC_TIMEOUT_MS = 60_000;

/** The Midnight node did not answer: no connection, no answer in time, an HTTP error or a body that is not JSON. */
export class NodeUnreachableError extends Error {}

/** The Midnight node has pruned the old block, or its state, that a list was asked for. */
export class StatePrunedError extends Error {}

interface RpcBody<T> { result?: T; error?: { message: string } }

async function rpc<T>(rpcUrl: string, method: string, params: unknown[]): Promise<RpcBody<T>> {
  try {
    const res = await fetch(rpcUrl, {
      method: 'POST',
      signal: AbortSignal.timeout(RPC_TIMEOUT_MS),
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return (await res.json()) as RpcBody<T>;
  } catch (e) {
    throw new NodeUnreachableError(`Midnight node ${method}: ${e instanceof Error ? e.message : String(e)}`);
  }
}

async function stateCall(rpcUrl: string, method: string, at: string | undefined): Promise<string | undefined> {
  const body = await rpc<string>(rpcUrl, 'state_call', at ? [method, '0x', at] : [method, '0x']);
  if (body.error) {
    // A runtime without this API answers with "not found"; that part of the list is then empty.
    if (/not found/i.test(body.error.message)) return undefined;
    if (/state already discarded/i.test(body.error.message)) {
      throw new StatePrunedError(`${method}: the Midnight node has dropped the state of an old block`);
    }
    throw new Error(`${method}: ${body.error.message}`);
  }
  return body.result;
}

/** Payment script hash of an enterprise script address. */
export function scriptHashOf(address: string): string {
  const [, bytes] = decodeBech32(address);
  const header = bytes[0]!;
  if (bytes.length !== 29 || (header >> 4) !== 0b0111) throw new Error(`${address} is not an enterprise script address`);
  return hex(Uint8Array.from(bytes.slice(1)));
}

/** The watch list as the node's runtime reports it at one Midnight block, or at its best block when `at` is unset. */
export async function readWatchList(rpcUrl: string, at?: string): Promise<WatchList> {
  const addresses = new Set<string>();
  const policies = new Set<string>();
  const call = (m: string) => stateCall(rpcUrl, m, at);
  const addPolicy = (b: Uint8Array) => {
    if (b.some((x) => x !== 0)) policies.add(hex(b));
  };

  const mapping = await call('CNightObservationApi_get_mapping_validator_address');
  if (mapping) {
    const address = text(Bytes().dec(mapping));
    addresses.add(address);
    policies.add(scriptHashOf(address));
  }
  const cnight = await call('CNightObservationApi_get_cnight_token_identifier');
  if (cnight) addPolicy(Tuple(Bytes(), Bytes()).dec(cnight)[0]);

  for (const body of ['council', 'technical_committee']) {
    const address = await call(`FederatedAuthorityObservationApi_get_${body}_address`);
    if (address) addresses.add(text(Bytes().dec(address)));
    const policy = await call(`FederatedAuthorityObservationApi_get_${body}_policy_id`);
    if (policy) addPolicy(Bytes(28).dec(policy));
  }

  const candidates = await call('SessionValidatorManagementApi_get_main_chain_scripts');
  if (candidates) {
    const s = candidateScripts.dec(candidates);
    addresses.add(text(s.address));
    addPolicy(s.dParameterPolicy);
    addPolicy(s.permissionedCandidatesPolicy);
  }

  const bridge = await call('TokenBridgeIDPRuntimeApi_get_main_chain_scripts');
  const b = bridge ? decodeBridgeScripts(bridge) : undefined;
  if (b) {
    addPolicy(b.tokenPolicy);
    for (const a of b.addresses) addresses.add(a);
  }

  return { addresses: [...addresses].sort(), policies: [...policies].sort() };
}

export async function midnightBlockHash(rpcUrl: string, height: number): Promise<string> {
  const body = await rpc<string | null>(rpcUrl, 'chain_getBlockHash', [height]);
  if (!body.result) throw new StatePrunedError(`the Midnight node has no block ${height}`);
  return body.result;
}

export async function bestHeight(rpcUrl: string): Promise<number> {
  const body = await rpc<{ number: string }>(rpcUrl, 'chain_getHeader', []);
  if (!body.result) throw new Error(`chain_getHeader: ${body.error?.message ?? 'no result'}`);
  return Number.parseInt(body.result.number, 16);
}

// Union of `known`, the lists every `step` blocks after it, or from Midnight genesis on, and the best block's.
// The node asks about old entries when it syncs old blocks. A change undone within `step` blocks is missed.
export async function historicWatchList(rpcUrl: string, step: number, known?: WatchList): Promise<WatchList> {
  const best = await bestHeight(rpcUrl);
  const lists: WatchList[] = known ? [known] : [];
  for (let h = known?.midnightHeight ?? 0; h < best; h += step) lists.push(await readWatchList(rpcUrl, await midnightBlockHash(rpcUrl, h)));
  lists.push({ ...(await readWatchList(rpcUrl)), midnightHeight: best });
  return mergeWatchLists(lists);
}

/** All entries of the lists, up to the greatest height one of them reaches. */
export function mergeWatchLists(lists: WatchList[]): WatchList {
  const heights = lists.flatMap((l) => l.midnightHeight ?? []);
  return {
    ...(heights.length ? { midnightHeight: Math.max(...heights) } : {}),
    addresses: [...new Set(lists.flatMap((l) => l.addresses))].sort(),
    policies: [...new Set(lists.flatMap((l) => l.policies))].sort(),
  };
}

/** Entries of `next` that `known` lacks. */
export function newEntries(known: WatchList, next: WatchList): WatchList {
  return {
    addresses: next.addresses.filter((a) => !known.addresses.includes(a)),
    policies: next.policies.filter((p) => !known.policies.includes(p)),
  };
}
