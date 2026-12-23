import { expect, test } from "bun:test";
import { WaveAdmission } from "../extensions/lib/admission";

// Model the native adapter's next fetch after a rejected request, not a new
// model call. Headers arrive immediately; bodies finish under test control.
test("only throttled retries wait for a stream, handing off one at a time and skipping cancelled waiters", async () => {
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
  const cancelled = launch("cancelled", true);
  const first = launch("first", true);
  const second = launch("second", true);
  await Promise.all([cancelled.requested, first.requested, second.requested]);
  expect(calls).toEqual(["running", "cancelled", "first", "second"]);
  cancelled.controller.abort(new Error("operator stop"));
  await expect(cancelled.done).rejects.toThrow("operator stop");
  running.close();
  await first.opened;
  expect(calls.slice(4)).toEqual(["first"]);
  first.close();
  await second.opened;
  expect(calls.slice(4)).toEqual(["first", "second"]);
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

test("a network error after a throttled attempt does not throttle a later native retry", async () => {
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
    return gate.run(async () => new Response(), signal, async other => {
      await other("new sibling");
      return (await send("next attempt")).status;
    });
  });
  expect(await second).toBe(200);
  await first;
});

test("no sibling, no wait: leave Retry-After and the attempt count to the native adapter", async () => {
  const admission = new WaveAdmission();
  const replies = [429, 429, 503];
  const result = await admission.run(async () => new Response(null, { status: replies.shift() }), new AbortController().signal,
    async send => [(await send("same")).status, (await send("same")).status]);
  expect(result).toEqual([429, 429]);
  expect(replies).toEqual([503]);
});
