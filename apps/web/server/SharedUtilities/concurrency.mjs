/** Simple counting semaphore. Bounds how many gated calls run at once without
 * claiming anything about true parallelism in the underlying process. */
export class Semaphore {
  // How many callers may still start right now.
  #available;
  // Callers waiting for a free slot, in arrival order.
  #queue = [];

  // Sets how many calls may run at once (at least one).
  constructor(permits) {
    this.#available = Math.max(1, permits);
  }

  // Takes a slot, waiting in line if none is free.
  async acquire() {
    if (this.#available > 0) {
      this.#available--;
      return;
    }
    await new Promise((resolve) => this.#queue.push(resolve));
  }

  // Gives the slot back: hands it to the next waiting caller, or marks it free.
  release() {
    const next = this.#queue.shift();
    if (next) next();
    else this.#available++;
  }
}
