import { isMarkedInt, ogmiosInt, ogmiosText, parseOgmios } from '../src/ogmios-json';

describe('Ogmios JSON', () => {
  it('keeps every digit of large integers and leaves small ones as numbers', () => {
    const v = parseOgmios('{"a":45000000000000000,"b":-18446744073709551615,"c":42,"d":1.5}') as Record<string, unknown>;
    expect(ogmiosInt(v.a)).toBe(45000000000000000n);
    expect(ogmiosInt(v.b)).toBe(-18446744073709551615n);
    expect(v.c).toBe(42);
    expect(v.d).toBe(1.5);
  });

  it('does not touch digits inside strings', () => {
    const v = parseOgmios('{"s":"x\\":12345678901234567890,","t":"12345678901234567890"}') as Record<string, unknown>;
    expect(v).toEqual({ s: 'x":12345678901234567890,', t: '12345678901234567890' });
  });

  it('parses nesting far deeper than a recursive parser survives', () => {
    const depth = 50_000;
    const v = parseOgmios('['.repeat(depth) + '99999999999999999999' + ']'.repeat(depth));
    let x: unknown = v;
    for (let i = 0; i < depth; i++) x = (x as unknown[])[0];
    expect(ogmiosInt(x)).toBe(99999999999999999999n);
  });

  it('keeps a string that starts like a marked integer a string', () => {
    const v = parseOgmios('{"\\u0000int:7":"\\u0000int:5","n":12345678901234567890}') as Record<string, unknown>;
    const [key] = Object.keys(v);
    expect(ogmiosText(key!)).toBe('\u0000int:7');
    expect(isMarkedInt(v[key!])).toBe(false);
    expect(ogmiosText(v[key!] as string)).toBe('\u0000int:5');
    expect(ogmiosInt(v.n)).toBe(12345678901234567890n);
  });
});
