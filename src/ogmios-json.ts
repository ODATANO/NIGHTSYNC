// Ogmios sends integers beyond 2^53 and metadata nested thousands of levels deep. A recursive parser
// overflows on the depth and the native one loses digits, so one flat pass turns long integers into
// strings that start with MARK. A string that already starts with a NUL character gets TEXT in front.
const MARK = '\u0000int:';
const TEXT = '\u0000str:';
const SAFE_DIGITS = 15;

const isNumberChar = (c: number) => (c >= 0x30 && c <= 0x39) || c === 0x2e || c === 0x65 || c === 0x45 || c === 0x2b || c === 0x2d;

export function parseOgmios(text: string): unknown {
  const out: string[] = [];
  let from = 0;
  let inString = false;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (inString) {
      if (c === 0x5c) i++; // backslash: skip the escaped character
      else if (c === 0x22) inString = false;
      continue;
    }
    if (c === 0x22) {
      inString = true;
      if (text.startsWith('\\u0000', i + 1)) {
        out.push(text.slice(from, i + 1), '\\u0000str:');
        from = i + 1;
      }
      continue;
    }
    if (c === 0x2d || (c >= 0x30 && c <= 0x39)) {
      let j = i + 1;
      while (j < text.length && isNumberChar(text.charCodeAt(j))) j++;
      const token = text.slice(i, j);
      if (/^-?\d+$/.test(token) && token.replace('-', '').length > SAFE_DIGITS) {
        out.push(text.slice(from, i), `"\\u0000int:${token}"`);
        from = j;
      }
      i = j - 1;
    }
  }
  out.push(text.slice(from));
  return JSON.parse(out.join(''));
}

/** An integer from an Ogmios message, whatever form it took. */
export function ogmiosInt(v: unknown): bigint {
  if (typeof v === 'bigint') return v;
  if (typeof v === 'number' && Number.isSafeInteger(v)) return BigInt(v);
  if (typeof v === 'string' && v.startsWith(MARK)) return BigInt(v.slice(MARK.length));
  throw new Error(`${String(v)} is not an integer`);
}

export const isMarkedInt = (v: unknown): v is string => typeof v === 'string' && v.startsWith(MARK);

/** A string from an Ogmios message as Ogmios sent it. */
export const ogmiosText = (v: string): string => (v.startsWith(TEXT) ? v.slice(TEXT.length) : v);
