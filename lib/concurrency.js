/**
 * Per-key and global upstream in-flight concurrency limiters.
 */

export class KeyConcurrencyLimiter {
  constructor() {
    this.counts = new Map();
  }

  /** Return the current number of active in-flight requests for a key. */
  inFlight(keyId) {
    return this.counts.get(keyId) || 0;
  }

  /** Try to acquire an in-flight slot for `keyId` up to `limit` (0 = unlimited). */
  tryAcquire(keyId, limit) {
    const max = Math.max(0, Math.floor(Number(limit) || 0));
    const current = this.counts.get(keyId) || 0;
    if (max > 0 && current >= max) {
      return { ok: false, current, limit: max };
    }
    const next = current + 1;
    this.counts.set(keyId, next);
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      const cur = this.counts.get(keyId) || 0;
      if (cur <= 1) this.counts.delete(keyId);
      else this.counts.set(keyId, cur - 1);
    };
    return { ok: true, current: next, limit: max, release };
  }
}

export class UpstreamConcurrencyLimiter {
  #active = 0;
  #queue = [];

  /** Number of currently active upstream requests. */
  get active() {
    return this.#active;
  }

  /** Number of requests currently waiting in the FIFO queue. */
  get queued() {
    return this.#queue.length;
  }

  #makeRelease(getLimit) {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.#active = Math.max(0, this.#active - 1);
      this.drain(getLimit());
    };
  }

  #removeWaiter(waiter) {
    const idx = this.#queue.indexOf(waiter);
    if (idx >= 0) this.#queue.splice(idx, 1);
  }

  /** Wake queued waiters in FIFO order while slots remain under `limit` (0 = unlimited). */
  drain(limit) {
    const max = Math.max(0, Math.floor(Number(limit) || 0));
    while (this.#queue.length > 0 && (max === 0 || this.#active < max)) {
      const waiter = this.#queue.shift();
      if (!waiter || waiter.settled) continue;
      waiter.settled = true;
      clearTimeout(waiter.timer);
      if (waiter.signal && waiter.onAbort) {
        waiter.signal.removeEventListener('abort', waiter.onAbort);
      }
      this.#active += 1;
      waiter.resolve({
        ok: true,
        waitedMs: Date.now() - waiter.enqueuedAt,
        release: this.#makeRelease(waiter.getLimit),
      });
    }
  }

  /** Acquire an upstream slot, optionally waiting in a bounded FIFO queue on capacity. */
  acquire({ limit, getLimit, queueTimeoutMs, signal } = {}) {
    const resolveLimit = typeof getLimit === 'function' ? getLimit : () => limit;
    const max = Math.max(0, Math.floor(Number(resolveLimit()) || 0));

    if (signal?.aborted) {
      return Promise.resolve({
        ok: false,
        reason: 'aborted',
        active: this.#active,
        limit: max,
        queued: this.#queue.length,
      });
    }

    if (max === 0 || this.#active < max) {
      this.#active += 1;
      return Promise.resolve({
        ok: true,
        waitedMs: 0,
        release: this.#makeRelease(resolveLimit),
      });
    }

    const timeoutMs = Math.max(0, Math.floor(Number(queueTimeoutMs) || 0));
    if (timeoutMs <= 0) {
      return Promise.resolve({
        ok: false,
        reason: 'full',
        active: this.#active,
        limit: max,
        queued: this.#queue.length,
      });
    }

    const maxQueue = Math.max(max * 4, 20);
    if (this.#queue.length >= maxQueue) {
      return Promise.resolve({
        ok: false,
        reason: 'queue_full',
        active: this.#active,
        limit: max,
        queued: this.#queue.length,
      });
    }

    return new Promise((resolve) => {
      const waiter = {
        enqueuedAt: Date.now(),
        getLimit: resolveLimit,
        resolve,
        signal,
        settled: false,
        timer: null,
        onAbort: null,
      };

      waiter.timer = setTimeout(() => {
        if (waiter.settled) return;
        waiter.settled = true;
        this.#removeWaiter(waiter);
        if (signal && waiter.onAbort) {
          signal.removeEventListener('abort', waiter.onAbort);
        }
        resolve({
          ok: false,
          reason: 'timeout',
          active: this.#active,
          limit: Math.max(0, Math.floor(Number(resolveLimit()) || 0)),
          queued: this.#queue.length,
        });
      }, timeoutMs);

      if (signal) {
        waiter.onAbort = () => {
          if (waiter.settled) return;
          waiter.settled = true;
          this.#removeWaiter(waiter);
          clearTimeout(waiter.timer);
          resolve({
            ok: false,
            reason: 'aborted',
            active: this.#active,
            limit: Math.max(0, Math.floor(Number(resolveLimit()) || 0)),
            queued: this.#queue.length,
          });
        };
        signal.addEventListener('abort', waiter.onAbort, { once: true });
      }

      this.#queue.push(waiter);
    });
  }
}
