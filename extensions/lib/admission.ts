type Send = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

function retryDelay(headers: Headers): number {
  const value = headers.get("retry-after");
  if (!value) return 0;
  const ms = /^\d+(?:\.\d+)?$/.test(value) ? Number(value) * 1000 : Date.parse(value) - Date.now();
  return Number.isFinite(ms) && ms > 0 ? ms : 0;
}

// One ticket, including subsequent waves, compactions, routing and advice.
// Admission never sends or retries on its own. The native adapter owns attempts.
export class WaveAdmission {
  #running = 0;
  #limit = Infinity;
  #generation = 0;
  #clean = 0;
  #resumeAt = 0;
  #timer?: ReturnType<typeof setTimeout>;
  readonly #waiting = new Set<() => void>();

  #drain() {
    if (!this.#waiting.size) {
      clearTimeout(this.#timer);
      this.#timer = undefined;
      return;
    }
    const delay = this.#resumeAt - Date.now();
    if (delay > 0) {
      this.#timer ??= setTimeout(() => {
        this.#timer = undefined;
        this.#drain();
      }, Math.min(delay, 2_147_483_647));
      return;
    }
    for (const resume of this.#waiting) {
      if (this.#running >= this.#limit) break;
      resume();
    }
  }

  #wait(signal: AbortSignal) {
    const { promise, resolve, reject } = Promise.withResolvers<void>();
    const cancel = () => {
      this.#waiting.delete(resume);
      this.#drain();
      reject(signal.reason);
    };
    const resume = () => {
      this.#waiting.delete(resume);
      signal.removeEventListener("abort", cancel);
      this.#running++;
      resolve();
    };
    this.#waiting.add(resume);
    signal.addEventListener("abort", cancel, { once: true });
    this.#drain();
    return promise;
  }

  async run<T>(
    send: Send, signal: AbortSignal, perform: (transport: Send) => Promise<T>, onActive?: (active: boolean) => void,
  ): Promise<T> {
    let held: AbortSignal | undefined;
    let generation = 0;
    const cancel = () => release();
    const release = (outcome?: "success" | "throttle") => {
      if (!held) return;
      held.removeEventListener("abort", cancel);
      held = undefined;
      onActive?.(false);
      // Coalesce a burst of rejections. Old streams draining after a cut do
      // not count toward recovery. Grow by one for each clean window.
      if (generation === this.#generation) {
        if (outcome === "throttle") {
          this.#limit = Math.max(1, Math.floor(this.#running / 2));
          this.#generation++;
          this.#clean = 0;
        } else if (outcome === "success" && this.#limit !== Infinity && ++this.#clean >= this.#limit) {
          this.#limit++;
          this.#clean = 0;
        }
      }
      this.#running--;
      this.#drain();
    };
    signal.throwIfAborted();
    try {
      const result = await perform(async (input, init) => {
        release();
        const transportSignal = init?.signal ?? (input instanceof Request ? input.signal : undefined);
        const request = transportSignal ? AbortSignal.any([signal, transportSignal]) : signal;
        request.throwIfAborted();
        if (this.#running >= this.#limit || this.#waiting.size || Date.now() < this.#resumeAt) {
          for (;;) {
            await this.#wait(request);
            // Another response can reduce the window or extend the deadline
            // between the reservation and this continuation.
            if (this.#running <= this.#limit && Date.now() >= this.#resumeAt) break;
            this.#running--;
            this.#drain();
            request.throwIfAborted();
          }
        } else this.#running++;
        held = request;
        generation = this.#generation;
        request.addEventListener("abort", cancel, { once: true });
        try {
          request.throwIfAborted();
          onActive?.(true);
          const response = await send(input, init);
          if (response.status === 429) {
            this.#resumeAt = Math.max(this.#resumeAt, Date.now() + retryDelay(response.headers));
            release("throttle");
          } else if (!response.ok) release();
          return response;
        } catch (error) {
          release();
          throw error;
        }
      });
      // A successful HTTP response may contain an in-band error in the SSE body.
      const message = result as { stopReason?: string; errorStatus?: number } | undefined;
      if (message?.errorStatus === 429) release("throttle");
      else if (message?.stopReason !== "error" && message?.stopReason !== "aborted") release("success");
      return result;
    } finally {
      release();
    }
  }
}
