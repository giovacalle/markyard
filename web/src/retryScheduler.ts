/** Retry timers and failed-attempt counts of a queue, by item id. The queue decides what to retry. */
export class RetryScheduler {
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly attempts = new Map<string, number>();

  /** The number of the attempt that would follow a failure now, from 1. */
  nextAttempt(id: string): number {
    return (this.attempts.get(id) ?? 0) + 1;
  }

  isScheduled(id: string): boolean {
    return this.timers.has(id);
  }

  schedule(id: string, attempt: number, delay: number, run: () => void): void {
    this.cancel(id);
    this.attempts.set(id, attempt);
    this.timers.set(
      id,
      setTimeout(() => {
        this.timers.delete(id);
        run();
      }, delay),
    );
  }

  /** Stops the timer but keeps the attempt count: the item is being tried now. */
  cancel(id: string): void {
    clearTimeout(this.timers.get(id));
    this.timers.delete(id);
  }

  /** Stops the timer and starts counting again: the item is done, gone, or was changed. */
  reset(id: string): void {
    this.cancel(id);
    this.attempts.delete(id);
  }

  resetAll(): void {
    for (const timer of this.timers.values()) {
      clearTimeout(timer);
    }
    this.timers.clear();
    this.attempts.clear();
  }

  /** Keeps counting under the item's new id. */
  moveAttempts(oldId: string, newId: string): void {
    const attempts = this.attempts.get(oldId);
    this.reset(oldId);
    if (attempts !== undefined) {
      this.attempts.set(newId, attempts);
    }
  }
}
