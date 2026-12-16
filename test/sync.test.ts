import { createServer, Server, ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { EpochParam } from '../src/store';
import { carriedMaxTxSize, carryProblem, checkWatchList, newEpochParams, SizeHistory, startPoint, tipHealth } from '../src/sync';

describe('tip health', () => {
  const now = new Date('2026-11-30T12:00:00Z');

  it('is healthy within the allowed lag', () => {
    expect(tipHealth(new Date('2026-11-30T11:35:00Z'), now, 30)).toEqual({ healthy: true, lagMinutes: 25 });
  });

  it('is unhealthy beyond it', () => {
    expect(tipHealth(new Date('2026-11-30T11:00:00Z'), now, 30)).toEqual({ healthy: false, lagMinutes: 60 });
  });

  it('is unhealthy without blocks', () => {
    expect(tipHealth(undefined, now, 30)).toEqual({ healthy: false, lagMinutes: undefined });
  });
});

describe('start point', () => {
  const env = { slot: 110334390, id: 'aa'.repeat(32) };
  const saved = { slot: 100, id: 'bb'.repeat(32) };

  it('takes the environment over the saved point', () => {
    expect(startPoint(env, JSON.stringify(saved))).toEqual(env);
  });

  it('falls back to the saved point', () => {
    expect(startPoint(undefined, JSON.stringify(saved))).toEqual(saved);
  });

  it('has none without either', () => {
    expect(startPoint(undefined, undefined)).toBeUndefined();
  });
});

describe('watch list check', () => {
  const known = { addresses: [], policies: [] };
  let server: Server;
  let url = '';
  let answer: (res: ServerResponse) => void = () => {};

  beforeAll(async () => {
    server = createServer((_req, res) => answer(res));
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(() => new Promise<void>((done) => server.close(() => done())));

  const rpcError = (message: string) => (res: ServerResponse) =>
    res.end(JSON.stringify({ jsonrpc: '2.0', id: 1, error: { code: 1, message } }));

  it('goes on when the node answers with an HTTP error', async () => {
    answer = (res) => { res.statusCode = 503; res.end('busy'); };
    await expect(checkWatchList(known, url)).resolves.toBeUndefined();
  });

  it('goes on when nothing listens', async () => {
    await expect(checkWatchList(known, 'http://127.0.0.1:1')).resolves.toBeUndefined();
  });

  it('goes on when the runtime lacks the APIs', async () => {
    answer = rpcError('Method not found');
    await expect(checkWatchList(known, url)).resolves.toBeUndefined();
  });

  it('stops on any other error of the node', async () => {
    answer = rpcError('Execution failed');
    await expect(checkWatchList(known, url)).rejects.toThrow('Execution failed');
  });
});

describe('parameters of new epochs', () => {
  const nonce = (b: number) => Buffer.alloc(32, b);
  const param = (epoch: number, maxTxSize = 16384): EpochParam => ({ epoch, maxTxSize, nonce: nonce(epoch % 256) });
  const stored = new Map([[330, param(330, 16000)]]);
  const history: SizeHistory = { lifetime: 6, checkedFrom: 259, sizeProposal: undefined };

  it('carries maxTxSize into computed epochs and takes the node\'s current epoch', () => {
    const computed = new Map([[331, nonce(1)], [332, nonce(2)]]);
    const node = { epoch: 333, maxTxSize: 20000, nonce: nonce(3) };
    const params = newEpochParams([331, 332, 333], computed, node, (e) => stored.get(e), history);
    expect(params).toEqual([{ epoch: 331, maxTxSize: 16000, nonce: nonce(1) }, { epoch: 332, maxTxSize: 16000, nonce: nonce(2) }, node]);
  });

  it('refuses a computed nonce the node does not share', () => {
    expect(() => newEpochParams([331], new Map([[331, nonce(1)]]), param(331), (e) => stored.get(e), history)).toThrow('differs from the node');
  });

  it('names the epochs it has no nonce for', () => {
    expect(() => newEpochParams([331, 332], new Map(), undefined, (e) => stored.get(e), history)).toThrow('no nonce and maxTxSize for epochs 331, 332');
  });

  it('stops while a proposal to change maxTxSize may take effect', () => {
    const before = param(340);
    expect(() => carriedMaxTxSize(341, before, { ...history, sizeProposal: 333 })).toThrow('a proposal from epoch 333 may change it');
    expect(carriedMaxTxSize(342, param(341), { ...history, sizeProposal: 333 })).toBe(16384);
    expect(() => carriedMaxTxSize(266, param(265), history)).toThrow('blocks not checked');
    expect(carriedMaxTxSize(267, param(266), history)).toBe(16384);
    expect(() => carriedMaxTxSize(300, undefined, history)).toThrow('epoch 299 has no parameters');
  });

  it('takes the node\'s row where maxTxSize cannot be carried', () => {
    const h = { ...history, sizeProposal: 329 };
    expect(carryProblem(331, h)).toMatch('a proposal from epoch 329');
    const node = { epoch: 331, maxTxSize: 20000, nonce: nonce(1) };
    expect(newEpochParams([331], new Map([[331, nonce(1)]]), node, (e) => stored.get(e), h)).toEqual([node]);
  });
});
