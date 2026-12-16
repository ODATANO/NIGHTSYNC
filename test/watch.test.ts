import { decodeBridgeScripts } from '../src/watch';

// Answers of TokenBridgeIDPRuntimeApi_get_main_chain_scripts on preview.
const OLD_LAYOUT =
  '0x01d2dbff622e509dda256fedbd31ef6e9fd98ed49ad91d5c0e07f68af100fc616464725f7465737431777a67613967347477363974776676706a796e797664797a7670663566306538387636686e75396568397167646e7161773636786b';

describe('bridge scripts', () => {
  it('reads the layout without a reserve address', () => {
    const b = decodeBridgeScripts(OLD_LAYOUT)!;
    expect(Buffer.from(b.tokenPolicy).toString('hex')).toBe('d2dbff622e509dda256fedbd31ef6e9fd98ed49ad91d5c0e07f68af1');
    expect(b.addresses).toEqual(['addr_test1wzga9g4tw69twfvpjynyvdyzvpf5f0e88v6hnu9eh9qgdnqaw66xk']);
  });

  it('reads the layout with a reserve address', () => {
    const reserve = Buffer.from('addr_test1wzy47zdsq22pg9l48c5v0f835ljdjzkz47sa5za9cehcejcw28k2d');
    const value = OLD_LAYOUT + 'fc' + reserve.toString('hex');
    expect(decodeBridgeScripts(value)!.addresses).toEqual([
      'addr_test1wzga9g4tw69twfvpjynyvdyzvpf5f0e88v6hnu9eh9qgdnqaw66xk',
      reserve.toString(),
    ]);
  });

  it('reads no bridge', () => {
    expect(decodeBridgeScripts('0x00')).toBeUndefined();
  });
});
