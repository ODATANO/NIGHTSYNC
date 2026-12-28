import type { Block, Point, Tip } from '@cardano-ogmios/schema';
import WebSocket from 'ws';
import { parseOgmios } from './ogmios-json';

export interface ChainSyncHandlers {
  /** `size` is the length of the message that carried the block. */
  rollForward(block: Block, tip: Tip | 'origin', size: number): Promise<void>;
  rollBackward(point: Point | 'origin'): Promise<void>;
  failed(error: unknown): void;
}

interface Message {
  method?: string;
  result?: { direction?: 'forward' | 'backward'; block?: Block; point?: Point | 'origin'; tip?: Tip | 'origin'; intersection?: Point | 'origin' };
  error?: { code: number; message: string };
}

// Ogmios chain synchronisation with `inFlight` requests ahead. Messages are handled one after another,
// and each handled block asks for the next one. Resolves with the intersection.
export function followChain(url: string, points: Point[], handlers: ChainSyncHandlers, inFlight = 100): Promise<Point | 'origin'> {
  const ws = new WebSocket(url, { maxPayload: 512 * 1024 * 1024 });
  const send = (method: string, params?: unknown) => ws.send(JSON.stringify({ jsonrpc: '2.0', method, params }));
  let queue = Promise.resolve();
  return new Promise((resolve, reject) => {
    ws.on('open', () => send('findIntersection', { points }));
    ws.on('error', (e) => { reject(e); handlers.failed(e); });
    ws.on('close', (code) => handlers.failed(new Error(`Ogmios closed the chain sync connection (${code})`)));
    ws.on('message', (raw) => {
      let m: Message;
      const text = raw.toString();
      try {
        m = parseOgmios(text) as Message;
      } catch (e) {
        handlers.failed(e);
        return;
      }
      if (m.error) {
        const e = new Error(`Ogmios ${m.method}: ${m.error.message}`);
        reject(e);
        handlers.failed(e);
        return;
      }
      if (m.method === 'findIntersection') {
        resolve(m.result!.intersection!);
        for (let n = 0; n < inFlight; n++) send('nextBlock');
        return;
      }
      const r = m.result!;
      queue = queue
        .then(() => (r.direction === 'forward' ? handlers.rollForward(r.block!, r.tip!, text.length) : handlers.rollBackward(r.point!)))
        .then(() => send('nextBlock'), handlers.failed);
    });
  });
}
