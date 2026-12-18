import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { blake2b_256 } from '@harmoniclabs/crypto';
import { metadatumJson, plutusDataJson } from '../src/cbor-json';
import { parseJson } from '../src/json';
import { metadataBytes } from '../src/rows';

// Rows read from a real cardano-db-sync 13.7 on preview.
const vectors = JSON.parse(readFileSync(join(__dirname, 'fixtures', 'dbsync-vectors.json'), 'utf8')) as {
  datums: { name: string; hash: string; bytes: string; value: string }[];
  metadata: { key: string; bytes: string; json: string }[];
};

describe('datum JSON', () => {
  for (const d of vectors.datums) {
    it(`matches db-sync for ${d.name} ${d.hash.slice(0, 8)}`, () => {
      const bytes = Buffer.from(d.bytes, 'hex');
      expect(Buffer.from(blake2b_256(bytes)).toString('hex')).toBe(d.hash);
      expect(plutusDataJson(bytes)).toEqual(parseJson(d.value));
    });
  }

  it('keeps map entries with the same key', () => {
    // {1: 2, 1: 3}
    expect(plutusDataJson(Buffer.from('a201020103', 'hex'))).toEqual({
      map: [{ k: { int: 1n }, v: { int: 2n } }, { k: { int: 1n }, v: { int: 3n } }],
    });
  });

  it('rejects CBOR that is not Plutus data', () => {
    expect(() => plutusDataJson(Buffer.from('f5', 'hex'))).toThrow();
  });
});

describe('metadata JSON', () => {
  it('keeps a key named __proto__', () => {
    // {"__proto__": 1, "a": 2}
    const json = metadatumJson(Buffer.from('a2695f5f70726f746f5f5f01616102', 'hex'));
    expect(Object.keys(json as object)).toEqual(['__proto__', 'a']);
  });

  for (const m of vectors.metadata) {
    it(`matches db-sync for label ${m.key}`, () => {
      const row = Buffer.from(m.bytes, 'hex');
      const value = row.subarray(Buffer.from(metadataBytes(BigInt(m.key), new Uint8Array())).length);
      expect(Buffer.from(metadataBytes(BigInt(m.key), value)).toString('hex')).toBe(m.bytes);
      expect(metadatumJson(value)).toEqual(parseJson(m.json));
    });
  }
});
