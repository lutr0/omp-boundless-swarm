type Send = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

// Per wave, not per provider account. Never invent a concurrency limit or
// resend a request. Only an OMP transport retry after an actual 429 waits
// for a sibling stream to finish. OMP still owns Retry-After and attempts.
export class WaveAdmission {
  #running = 0;
  readonly #waiting = new Set<() => void>();

  #release() {
    const next = this.#waiting.values().next().value;
    if (next) next(); // Transfer this slot directly to the oldest waiter.
    else this.#running--;
  }

  #wait(signal: AbortSignal) {
    return new Promise<void>((resolve, reject) => {
      const cancel = () => {
        this.#waiting.delete(resume);
        reject(signal.reason);
      };
      const resume = () => {
        this.#waiting.delete(resume);
        signal.removeEventListener("abort", cancel);
        resolve();
      };
      this.#waiting.add(resume);
      signal.addEventListener("abort", cancel, { once: true });
    });
  }

  async run<T>(send: Send, signal: AbortSignal, perform: (transport: Send) => Promise<T>): Promise<T> {
    let throttled = false;
    let held = false;
    const release = () => {
      if (!held) return;
      held = false;
      this.#release();
    };
    // The Hub may stop waiting before a stalled adapter settles.
    signal.throwIfAborted();
    signal.addEventListener("abort", release, { once: true });
    try {
      return await perform(async (input, init) => {
        release();
        const transportSignal = init?.signal ?? (input instanceof Request ? input.signal : undefined);
        const request = transportSignal ? AbortSignal.any([signal, transportSignal]) : signal;
        request.throwIfAborted();
        if (throttled && this.#running) await this.#wait(request);
        else this.#running++;
        throttled = false;
        held = true;
        try {
          request.throwIfAborted();
          const response = await send(input, init);
          throttled = response.status === 429;
          if (!response.ok) release();
          return response;
        } catch (error) {
          release();
          throw error;
        }
      });
    } finally {
      signal.removeEventListener("abort", release);
      release(); // Successful headers do not mean the streaming turn is over.
    }
  }
}
