// Row ids follow chain order, because the Midnight node bounds its cNIGHT queries by id ranges.
// Each level takes 12 bits: a block holds fewer than 4096 transactions with the nested ones, a transaction
// fewer than 4096 outputs or inputs, an output fewer than 4096 assets.
const BITS = 12n;
const LIMIT = 1 << 12;

function part(n: number, what: string): bigint {
  if (!Number.isInteger(n) || n < 0 || n >= LIMIT) throw new Error(`${what} ${n} does not fit the row id layout`);
  return BigInt(n);
}

export const blockId = (height: number): bigint => BigInt(height);
/** `position` counts all transactions of the block, nested ones included. */
export const txId = (height: number, position: number): bigint => (BigInt(height) << BITS) | part(position, 'transaction position');
/** Highest transaction id a block can have. */
export const lastTxId = (height: number): bigint => (BigInt(height) << BITS) | BigInt(LIMIT - 1);

/** Ids of transactions from before the sync start are negative, so their outputs are too. */
export function outId(tx: bigint, index: number): bigint {
  const i = part(index, 'output index');
  return tx >= 0n ? (tx << BITS) | i : -((-tx << BITS) | i);
}
export const lastOutId = (tx: bigint): bigint => (tx << BITS) | BigInt(LIMIT - 1);
export const maId = (out: bigint, k: number): bigint => (out << BITS) | part(k, 'asset position');
export const lastMaId = (out: bigint): bigint => (out << BITS) | BigInt(LIMIT - 1);
export const inId = (spender: bigint, ordinal: number): bigint => (spender << BITS) | part(ordinal, 'input position');
