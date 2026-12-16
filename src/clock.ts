import type { EraSummary } from '@cardano-ogmios/schema';

/** Epoch and wall time of a slot, from the era summaries the node reports. */
export class SlotClock {
  private readonly eras: EraSummary[];

  constructor(private readonly systemStartMs: number, eras: EraSummary[]) {
    if (eras.length === 0) throw new Error('no era summaries');
    this.eras = [...eras].sort((a, b) => a.start.slot - b.start.slot);
  }

  private era(slot: number): EraSummary {
    let found = this.eras[0]!;
    for (const e of this.eras) if (e.start.slot <= slot) found = e;
    return found;
  }

  epoch(slot: number): number {
    const e = this.era(slot);
    return e.start.epoch + Math.floor((slot - e.start.slot) / e.parameters.epochLength);
  }

  firstSlot(epoch: number): number {
    let found = this.eras[0]!;
    for (const e of this.eras) if (e.start.epoch <= epoch) found = e;
    return found.start.slot + (epoch - found.start.epoch) * found.parameters.epochLength;
  }

  /** Milliseconds since 1970 of the start of the slot. */
  timeMs(slot: number): number {
    const e = this.era(slot);
    return this.systemStartMs + Number(e.start.time.seconds) * 1000 + (slot - e.start.slot) * Number(e.parameters.slotLength.milliseconds);
  }
}

/** db-sync's `block.time`: UTC without a zone, whole seconds. */
export function dbsyncTime(ms: number): string {
  return new Date(ms).toISOString().replace('T', ' ').replace(/\.\d+Z$/, '');
}
