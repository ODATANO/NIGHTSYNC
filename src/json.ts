export type Json = null | boolean | bigint | string | Json[] | { [key: string]: Json };

// Escapes as Aeson in db-sync does, which writes backspace and form feed as \u0008 and \u000c.
const quote = (s: string): string =>
  JSON.stringify(s).replace(/\\([\\bf])/g, (m, c: string) => (c === 'b' ? '\\u0008' : c === 'f' ? '\\u000c' : m));

/** JSON text with integers written exactly, so values above 2^53 keep every digit. */
export function jsonText(v: Json): string {
  if (v === null) return 'null';
  if (typeof v === 'bigint') return v.toString();
  if (typeof v === 'boolean') return String(v);
  if (typeof v === 'string') return quote(v);
  if (Array.isArray(v)) return `[${v.map(jsonText).join(',')}]`;
  return `{${Object.entries(v).map(([k, x]) => `${quote(k)}:${jsonText(x)}`).join(',')}}`;
}

// db-sync 13.8 stores null for JSON nested deeper than this. db-sync 13.7 stores it as far as Postgres accepts the depth.
const JSONB_MAX_NESTING = 2000;

/** JSON text for a jsonb column, or null where db-sync stores null: the text holds \u000, or deep nesting. */
export function jsonbText(v: Json): string | null {
  const text = jsonText(v);
  return text.includes('\\u000') || nestingExceeded(text) ? null : text;
}

function nestingExceeded(text: string): boolean {
  let level = 0;
  let inString = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (inString) {
      if (c === '\\') i++;
      else if (c === '"') inString = false;
    } else if (c === '"') inString = true;
    else if (c === '[' || c === '{') {
      if (++level > JSONB_MAX_NESTING) return true;
    } else if (c === ']' || c === '}') level--;
  }
  return false;
}

/** Parses JSON text with every integer as a bigint. */
export function parseJson(text: string): Json {
  return JSON.parse(text, (_key, value, context?: { source?: string }) =>
    typeof value === 'number' && context?.source !== undefined && /^-?\d+$/.test(context.source)
      ? BigInt(context.source)
      : value,
  ) as Json;
}
