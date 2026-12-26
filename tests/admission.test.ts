import { expect, test } from "bun:test";
import { WaveAdmission } from "../extensions/lib/admission";

// Model the native adapter's next fetch after a rejected request, not a new
// model call. Headers arrive immediately; bodies finish under test control.
test("a rejected burst halves capacity once and cancelled retries yield to queued work", async () => {
  const gate = new WaveAdmission();
  const calls: string[] = [];
  function launch(id: string, rejected: boolean) {
    const controller = new AbortController();
    const opened = Promise.withResolvers<void>();
    const closed = Promise.withResolvers<void>();
    const requested = Promise.withResolvers<void>();
    const done = gate.run(async () => {
      calls.push(id);
      const status = rejected ? 429 : 200;
      rejected = false;
      return new Response(null, { status });
    }, controller.signal, async send => {
      let response = await send(id);
      if (response.status === 429) {
        requested.resolve();
        response = await send(id);
      }
      expect(response.ok).toBe(true);
      opened.resolve();
      await closed.promise;
    });
    return { opened: opened.promise, close: closed.resolve, requested: requested.promise, done, controller };
  }
  const running = launch("running", false);
  await running.opened;
  const first = launch("first", true);
  const cancelled = launch("cancelled", true);
  const second = launch("second", true);
  await Promise.all([cancelled.requested, first.requested, second.requested]);
  await first.opened;
  expect(calls).toEqual(["running", "first", "cancelled", "second", "first"]);
  cancelled.controller.abort(new Error("operator stop"));
  await expect(cancelled.done).rejects.toThrow("operator stop");
  running.close();
  await second.opened;
  expect(calls.slice(4)).toEqual(["first", "second"]);
  first.close();
  second.close();
  await Promise.all([running.done, first.done, second.done]);
});

test("a stopped worker releases a stream even if its adapter does not settle; cancelled Request waiters are removed", async () => {
  const gate = new WaveAdmission();
  const worker = new AbortController();
  const stalled = Promise.withResolvers<void>();
  const headers = Promise.withResolvers<void>();
  const active = gate.run(async () => new Response(), worker.signal, async send => {
    await send("running");
    headers.resolve();
    await stalled.promise;
  });
  await headers.promise;
  const request = new AbortController();
  const retry = new Request("https://example.invalid/", { signal: request.signal });
  let attempts = 0;
  const result = gate.run(async () => new Response(null, { status: ++attempts === 1 ? 429 : 200 }),
    new AbortController().signal, async send => {
      await send("initial");
      const waiting = send(retry);
      request.abort(new Error("request stopped"));
      await expect(waiting).rejects.toThrow("request stopped");
      expect(attempts).toBe(1);
      const resumed = send("retry");
      worker.abort();
      return (await resumed).status;
    });
  expect(await result).toBe(200);
  stalled.resolve();
  await active;
});

test("a network error after a throttle frees the slot without counting as recovery", async () => {
  const gate = new WaveAdmission();
  const signal = new AbortController().signal;
  const slow = Promise.withResolvers<void>();
  let attempts = 0;
  const first = gate.run(async () => new Response(), signal, async send => { await send("slow"); await slow.promise; });
  const second = gate.run(async () => {
    attempts++;
    if (attempts === 2) throw new Error("disconnected");
    return new Response(null, { status: attempts === 1 ? 429 : 200 });
  }, signal, async send => {
    await send("initial");
    const retry = send("retry");
    slow.resolve();
    await expect(retry).rejects.toThrow("disconnected");
    const sibling = gate.run(async () => new Response(), signal, other => other("new sibling"));
    const next = send("next attempt");
    expect(attempts).toBe(2);
    await sibling;
    return (await next).status;
  });
  expect(await second).toBe(200);
  await first;
});

test("without a deadline or siblings, do not add attempts or a timer", async () => {
  const admission = new WaveAdmission();
  const replies = [429, 429, 503];
  const result = await admission.run(async () => new Response(null, { status: replies.shift() }), new AbortController().signal,
    async send => [(await send("same")).status, (await send("same")).status]);
  expect(result).toEqual([429, 429]);
  expect(replies).toEqual([503]);
});

test("a 429 gates new waves as well as native retries, then grows on completed streams", async () => {
  const gate = new WaveAdmission();
  const signal = new AbortController().signal;
  const started = Date.now();
  await gate.run(async () => new Response(null, {
    status: 429, headers: { "Retry-After": "0.04" },
  }), signal, send => send("throttle"));
  const starts: number[] = [];
  const jobs = Array.from({ length: 4 }, (_, i) => {
    const ready = Promise.withResolvers<void>();
    const close = Promise.withResolvers<void>();
    const done = gate.run(async () => {
      starts.push(i);
      ready.resolve();
      return new Response();
    }, signal, async send => {
      await send("next");
      await close.promise;
    });
    return { ready: ready.promise, release: close.resolve, done };
  });
  await jobs[0]!.ready;
  expect(Date.now() - started).toBeGreaterThanOrEqual(40);
  expect(starts).toEqual([0]);
  jobs[0]!.release();
  await Promise.all([jobs[1]!.ready, jobs[2]!.ready]);
  expect(starts).toEqual([0, 1, 2]);
  for (const job of jobs) job.release();
  await Promise.all(jobs.map(job => job.done));
  expect(starts).toEqual([0, 1, 2, 3]);
});

test("an in-band 429 limits subsequent calls; cancellation clears a long cooldown waiter", async () => {
  const gate = new WaveAdmission();
  const signal = new AbortController().signal;
  await gate.run(async () => new Response(), signal, async send => {
    await send("stream");
    return { stopReason: "error", errorStatus: 429 };
  });
  const headers = Promise.withResolvers<Response>();
  const active = gate.run(() => headers.promise, signal, send => send("active"));
  let sends = 0;
  const controller = new AbortController();
  const pending = gate.run(async () => { sends++; return new Response(); }, controller.signal, send => send("next"));
  expect(sends).toBe(0);
  headers.resolve(new Response(null, { status: 429, headers: { "Retry-After": new Date(Date.now() + 60_000).toUTCString() } }));
  await active;
  expect(sends).toBe(0);
  controller.abort(new Error("stop now"));
  await expect(pending).rejects.toThrow("stop now");
});

test("a concurrent 429 can revoke a just-awakened reservation before the inference timer starts", async () => {
  const gate = new WaveAdmission();
  const signal = new AbortController().signal;
  const sendOnce = (send: (input: string) => Promise<Response>) => send("request");
  const seed = [429, 503, 503, 503].map(status =>
    gate.run(async () => new Response(null, { status }), signal, sendOnce));
  await Promise.all(seed);
  const first = Promise.withResolvers<Response>();
  const other = Promise.withResolvers<Response>();
  const batch = [first, other].map(slot => gate.run(() => slot.promise, signal, sendOnce));
  const activity: boolean[] = [];
  const queued = gate.run(async () => new Response(), signal, sendOnce, state => activity.push(state));
  first.resolve(new Response(null, { status: 503 }));
  other.resolve(new Response(null, { status: 429, headers: { "Retry-After": "0.05" } }));
  await Promise.all(batch);
  expect(activity).toEqual([]);
  await queued;
  expect(activity).toEqual([true, false]);
});
