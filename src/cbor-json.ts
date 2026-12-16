import {
  Cbor, CborArray, CborBytes, CborMap, CborNegInt, CborObj, CborTag, CborText, CborUInt,
} from '@harmoniclabs/cbor';
import { Json, jsonText } from './json';

const hex = (b: Uint8Array) => Buffer.from(b).toString('hex');

function int(o: CborObj): bigint | undefined {
  if (o instanceof CborUInt || o instanceof CborNegInt) return o.num;
  return undefined;
}

/** Plutus data in db-sync's detailed schema, as `datum.value` holds it. Throws on CBOR that is not Plutus data. */
export function plutusDataJson(cbor: Uint8Array): Json {
  return plutus(Cbor.parse(cbor));
}

function plutus(o: CborObj): Json {
  const n = int(o);
  if (n !== undefined) return { int: n };
  if (o instanceof CborBytes) return { bytes: hex(o.bytes) };
  if (o instanceof CborArray) return { list: o.array.map(plutus) };
  if (o instanceof CborMap) return { map: o.map.map(({ k, v }) => ({ k: plutus(k), v: plutus(v) })) };
  if (o instanceof CborTag) {
    const tag = Number(o.tag);
    const fields = (x: CborObj) => {
      if (!(x instanceof CborArray)) throw new Error('constructor fields are not a list');
      return x.array.map(plutus);
    };
    if (tag >= 121 && tag <= 127) return { constructor: BigInt(tag - 121), fields: fields(o.data) };
    if (tag >= 1280 && tag <= 1400) return { constructor: BigInt(tag - 1280 + 7), fields: fields(o.data) };
    if (tag === 102 && o.data instanceof CborArray && o.data.array.length === 2) {
      const [c, f] = o.data.array as [CborObj, CborObj];
      const alt = int(c);
      if (alt === undefined) throw new Error('constructor index is not an integer');
      return { constructor: alt, fields: fields(f) };
    }
    throw new Error(`CBOR tag ${tag} is not Plutus data`);
  }
  throw new Error('CBOR value is not Plutus data');
}

/** One transaction metadatum in db-sync's no-schema JSON, as `tx_metadata.json` holds it. */
export function metadatumJson(cbor: Uint8Array): Json {
  return metadatum(Cbor.parse(cbor));
}

function metadatum(o: CborObj): Json {
  const n = int(o);
  if (n !== undefined) return n;
  if (o instanceof CborText) return o.text;
  if (o instanceof CborBytes) return `0x${hex(o.bytes)}`;
  if (o instanceof CborArray) return o.array.map(metadatum);
  // fromEntries keeps a key named __proto__ as an ordinary key
  if (o instanceof CborMap) return Object.fromEntries(o.map.map(({ k, v }) => [metadataKey(k), metadatum(v)]));
  throw new Error('CBOR value is not transaction metadata');
}

// Minimal CBOR of a metadatum Ogmios sent as no-schema JSON, made of integers, text, lists and text-keyed maps.
// The original encoding may differ. An integer map key, for instance, arrives as text.
export function metadatumCbor(v: Json): Uint8Array {
  return Cbor.encode(toCbor(v));
}

function toCbor(v: Json): CborObj {
  if (typeof v === 'bigint') return v < 0n ? new CborNegInt(v) : new CborUInt(v);
  if (typeof v === 'string') return new CborText(v);
  if (Array.isArray(v)) return new CborArray(v.map(toCbor));
  if (v !== null && typeof v === 'object') return new CborMap(Object.entries(v).map(([k, x]) => ({ k: new CborText(k), v: toCbor(x) })));
  throw new Error(`${String(v)} is not a metadatum`);
}

function metadataKey(k: CborObj): string {
  const n = int(k);
  if (n !== undefined) return n.toString();
  if (k instanceof CborText) return k.text;
  if (k instanceof CborBytes) return `0x${hex(k.bytes)}`;
  return jsonText(metadatum(k));
}
