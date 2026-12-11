/** Simple counting semaphore. Bounds how many gated calls run at once without
 * claiming anything about true parallelism in the underlying process. */
export class Semaphore {
  /** How many more calls may start right now. */
  private available: number;
  /** Callers waiting for a free slot, in the order they arrived. */
  private readonly queue: Array<() => void> = [];

  /** Sets how many calls may run at once (at least one). */
  constructor(permits: number) {
    this.available = Math.max(1, permits);
  }

  /** Takes a slot, waiting in line if none is free. */
  async acquire(): Promise<void> {
    if (this.available > 0) {
      this.available--;
      return;
    }
    await new Promise<void>((resolve) => this.queue.push(resolve));
  }

  /** Gives the slot to the next waiting caller, or marks it free if nobody is waiting. */
  release(): void {
    const next = this.queue.shift();
    if (next) next();
    else this.available++;
  }
}
