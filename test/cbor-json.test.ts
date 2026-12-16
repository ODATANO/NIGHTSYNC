import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { blake2b_256 } from '@harmoniclabs/crypto';
import { metadatumCbor, metadatumJson, plutusDataJson } from '../src/cbor-json';
import { parseJson } from '../src/json';
import { metadataBytes, metadatumFromJson, noSchemaJson } from '../src/rows';
import { parseOgmios } from '../src/ogmios-json';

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

describe('metadata Ogmios sends as JSON', () => {
  // Label 6862 of preview transaction 40e6e627..., as Ogmios sends it and as db-sync stores it.
  const ogmios = { pools: [{ id: 'f17362628bd02232e1121a0a1f271b1331743d2cb572df9bce4dfbbb', weight: 50 }, { id: 'b4fa12dfed65dce7a640cb95a81ac990651c1d613f392f4a3e517e20', weight: 50 }] };
  const dbsyncBytes = 'a1191acea165706f6f6c7382a262696478386631373336323632386264303232333265313132316130613166323731623133333137343364326362353732646639626365346466626262667765696768741832a262696478386234666131326466656436356463653761363430636239356138316163393930363531633164363133663339326634613365353137653230667765696768741832';

  it('gives the bytes and JSON db-sync stores', () => {
    const json = noSchemaJson(ogmios);
    expect(Buffer.from(metadataBytes(6862n, metadatumCbor(json))).toString('hex')).toBe(dbsyncBytes);
    expect(metadatumJson(metadatumCbor(json))).toEqual(json);
  });

  it('stores null json for text with a NUL character, as db-sync does', () => {
    const row = metadatumFromJson(1n, parseOgmios('{"a":"x\\u0000y"}'));
    expect(row.json).toBeNull();
    expect(metadatumJson(row.bytes.subarray(2))).toEqual({ a: 'x\u0000y' });
  });

  it('stores null json wherever db-sync writes \\u000, and keeps tab, newline and return', () => {
    const json = (t: string) => metadatumFromJson(1n, [t]).json;
    for (const c of ['\u0001', '\b', '\f', '\u000b', '\u000f', '\\u0001']) expect(json(`a${c}`)).toBeNull();
    expect(json('a\tb\nc\rd\u0010')).toBe('["a\\tb\\nc\\rd\\u0010"]');
    expect(json('\\b\\f')).toBe('["\\\\b\\\\f"]');
  });

  it('keeps a key that starts with a NUL character in the bytes', () => {
    const row = metadatumFromJson(1n, parseOgmios('{"\\u0000k":1}'));
    expect(row.json).toBeNull();
    expect(metadatumJson(row.bytes.subarray(2))).toEqual({ '\u0000k': 1n });
  });

  it('keeps text that starts like a marked integer as text', () => {
    const row = metadatumFromJson(1n, parseOgmios('["\\u0000int:5"]'));
    expect(row.json).toBeNull();
    expect(metadatumJson(row.bytes.subarray(2))).toEqual(['\u0000int:5']);
  });

  it('stores null json beyond 2000 levels of nesting, as db-sync does', () => {
    const nested = (depth: number) => metadatumFromJson(1n, parseOgmios('['.repeat(depth) + '1' + ']'.repeat(depth)));
    expect(nested(2000).json).toBe('['.repeat(2000) + '1' + ']'.repeat(2000));
    const deeper = nested(2001);
    expect(deeper.json).toBeNull();
    expect(deeper.bytes.length).toBe(2 + 2001 + 1);
  });

  it('stores null json and no bytes for metadata nested too deep to convert', () => {
    const depth = 100_000;
    const row = metadatumFromJson(1n, parseOgmios('['.repeat(depth) + '1' + ']'.repeat(depth)));
    expect(row).toEqual({ json: null, bytes: Buffer.alloc(0) });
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
