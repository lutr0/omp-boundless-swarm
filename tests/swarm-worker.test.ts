import { afterEach, expect, mock, test } from "bun:test";
import type { AssistantMessage, Context, Model, SimpleStreamOptions, UserMessage } from "@oh-my-pi/pi-ai";
import type { ExtensionContext } from "@oh-my-pi/pi-coding-agent";

const gateway = "https://api.inference.boundless.network/v1";
const key = "swarm-fixture-bearer";
const deepseekId = "deepseek/deepseek-v4.1-flash-1214";
const abliteratedId = "boundless/deepseek-v4.1-flash-1214-abliterated";
const member = { name: "Reviewer", focus: "Review the packet" };

const completion = mock<(model: Model, context: Context, options: SimpleStreamOptions) => Promise<AssistantMessage>>();
mock.module("@oh-my-pi/pi-ai", () => ({ completeSimple: completion }));
// Standalone Bun loads the module only after its host-only inference import is mocked.
const { boundlessKey, openWorker, resolveWorker } = await import("../extensions/lib/swarm-worker");
afterEach(() => completion.mockReset());

function model(id: string, overrides: Partial<Model> = {}): Model {
  return { id, provider: "boundless", api: "openai-completions", baseUrl: gateway, ...overrides } as Model;
}

const usage = {
  input: 11, output: 7, cacheRead: 0, cacheWrite: 0, totalTokens: 18,
  cost: { input: 0.01, output: 0.02, cacheRead: 0, cacheWrite: 0, total: 0.03 },
};

function assistant(overrides: Partial<AssistantMessage> = {}): AssistantMessage {
  return {
    role: "assistant", provider: "boundless", api: "openai-completions", model: deepseekId,
    content: [{ type: "text", text: "A useful response" }], usage, stopReason: "stop", timestamp: 123,
    ...overrides,
  };
}

type StartAgent = NonNullable<ExtensionContext["startAgent"]>;
type HubTurn = Parameters<Parameters<StartAgent>[1]>[0];

function harness({ available = [model(deepseekId)], hold = false, credential = key } = {}) {
  const hub = new AbortController();
  const transcript: (UserMessage | AssistantMessage)[] = [];
  const registration = Promise.withResolvers<void>();
  const closed = Promise.withResolvers<void>();
  const result = Promise.withResolvers<string>();
  void result.promise.catch(() => {}); // The native Hub consumes run rejections.
  const startAgent: StartAgent = async (_spec, run) => {
    if (hold) await registration.promise;
    const turn = {
      signal: hub.signal,
      append: (message: UserMessage | AssistantMessage) => transcript.push(message),
    } as HubTurn;
    void run(turn).then(result.resolve, result.reject);
    return {
      id: "fixture-agent", jobId: "fixture-job",
      close() {
        hub.abort();
        closed.resolve();
      },
    };
  };
  const getKey = mock(async (_provider: string, _sessionId?: string, _options?: { baseUrl?: string; signal?: AbortSignal }) => credential);
  const ctx = {
    models: { list: () => available },
    model: model(deepseekId, { provider: "parent" }),
    modelRegistry: { getApiKeyForProvider: getKey },
    startAgent: mock(startAgent),
  } as unknown as ExtensionContext;
  return { ctx, closed, getKey, hub, registration, result: result.promise, transcript };
}

test("workers choose exact authenticated Boundless IDs without a default abliterated or parent fallback", () => {
  const aliases = {
    deepseek: deepseekId,
    kimi: "moonshotai/kimi-k3.1-pro",
    ergo: "amazon/ergo",
    glm: "z-ai/glm-5.3-flash",
    qwen: "qwen/qwen4-35b-a3b",
    abliterated: abliteratedId,
  };
  const available = Object.values(aliases).map(id => model(id));
  const { ctx } = harness({ available: [model(deepseekId, { provider: "openrouter" }), ...available] });
  expect(resolveWorker(ctx)).toBe(available[0]);
  for (const [alias, id] of Object.entries(aliases)) {
    expect(resolveWorker(ctx, alias)).toBe(available.find(candidate => candidate.id === id));
  }
  for (const alias of ["DeepSeek", deepseekId, "toString", ""]) {
    expect(() => resolveWorker(ctx, alias)).toThrow("Unknown swarm model alias");
  }
  const missing = harness({ available: [model(abliteratedId), model(`${deepseekId}-other`)] });
  expect(() => resolveWorker(missing.ctx)).toThrow("Authenticated Boundless model unavailable");
});

test("workers reject a catalog endpoint override and require a concrete OMP credential", async () => {
  const h = harness({ available: [model(deepseekId, { baseUrl: "https://example.invalid/v1" })], credential: "N/A" });
  await expect(openWorker(h.ctx, member, key, new AbortController().signal)).rejects.toThrow("canonical Boundless chat endpoint");
  expect(h.ctx.startAgent).not.toHaveBeenCalled();
  await expect(boundlessKey(h.ctx)).rejects.toThrow("No Boundless credential");
  expect(h.getKey).toHaveBeenCalledWith("boundless", undefined, expect.objectContaining({ baseUrl: gateway }));
});

test("a cancelled swarm does not start credential lookup", async () => {
  const h = harness();
  await expect(boundlessKey(h.ctx, AbortSignal.abort())).rejects.toThrow("credential lookup cancelled");
  expect(h.getKey).not.toHaveBeenCalled();
});

test("cancelling credential lookup aborts the registry signal and does not wait for its result", async () => {
  const h = harness();
  const parent = new AbortController();
  const stalled = Promise.withResolvers<string>();
  h.getKey.mockImplementationOnce(() => stalled.promise);
  const pending = boundlessKey(h.ctx, parent.signal);
  const lookup = h.getKey.mock.calls[0]?.[2]?.signal;
  parent.abort(new Error("parent cancellation"));
  await expect(pending).rejects.toThrow(/^Boundless credential lookup cancelled\.$/);
  expect(lookup).not.toBe(parent.signal);
  expect(lookup?.aborted).toBe(true);
  stalled.resolve(key);
});

test("Hub receives actual prompt and billed reply, but its completion carries no packet or post", async () => {
  const h = harness();
  const reply = assistant();
  completion.mockResolvedValue(reply);
  const worker = await openWorker(h.ctx, member, key, new AbortController().signal);
  expect(h.ctx.startAgent).toHaveBeenCalledTimes(1);
  const prompt = "Only this screened packet is supplied";
  await expect(worker.ask(prompt, new AbortController().signal)).resolves.toBe("A useful response");
  const [, context, options] = completion.mock.calls[0]!;
  expect(context).toEqual({ messages: [{ role: "user", content: prompt, timestamp: expect.any(Number) }] });
  expect(options.toolChoice).toBe("none");
  const checkPayload = options.onPayload!;
  expect(() => checkPayload({ model: deepseekId, max_tokens: options.maxTokens })).not.toThrow();
  expect(() => checkPayload({ model: abliteratedId, max_tokens: options.maxTokens })).toThrow();
  expect(() => checkPayload({ model: deepseekId })).toThrow();
  expect(h.transcript).toEqual([context.messages[0], reply]);
  worker.finish("A useful response");
  await expect(h.result).resolves.not.toContain("A useful response");
  expect(worker.signal?.aborted).toBe(false);
});

test("cancelling startup does not strand a late Hub registration", async () => {
  const h = harness({ hold: true });
  const parent = new AbortController();
  const opening = openWorker(h.ctx, member, key, parent.signal);
  parent.abort();
  await expect(opening).rejects.toThrow("startup cancelled");
  h.registration.resolve();
  await h.closed.promise;
  await expect(h.result).rejects.toThrow("cancelled");
  expect(completion).not.toHaveBeenCalled();
});

test("a turn cancels even when inference ignores the signal and discards its eventual reply", async () => {
  const h = harness();
  const stalled = Promise.withResolvers<AssistantMessage>();
  completion.mockImplementationOnce(() => stalled.promise);
  completion.mockResolvedValue(assistant());
  const worker = await openWorker(h.ctx, member, key, new AbortController().signal);
  const turn = new AbortController();
  const pending = worker.ask("cancel this packet", turn.signal);
  turn.abort();
  await expect(pending).rejects.toThrow("turn cancelled");
  expect(completion.mock.calls[0]![2].signal?.aborted).toBe(true);
  stalled.resolve(assistant({ content: [{ type: "text", text: "late response" }] }));
  await expect(worker.ask("a fresh packet", new AbortController().signal)).resolves.toBe("A useful response");
  expect(h.transcript.map(message => message.role)).toEqual(["user", "user", "assistant"]);
  worker.finish("");
  await h.result;
});

test("a Hub kill between turns prevents the next inference", async () => {
  const h = harness();
  completion.mockResolvedValue(assistant());
  const worker = await openWorker(h.ctx, member, key, new AbortController().signal);
  await worker.ask("first packet", new AbortController().signal);
  h.hub.abort();
  expect(worker.signal?.aborted).toBe(true);
  await expect(worker.ask("never dispatch", new AbortController().signal)).rejects.toThrow("cancelled");
  await expect(h.result).rejects.toThrow("cancelled");
  expect(completion).toHaveBeenCalledTimes(1);
});

test("a length-limited reply retains billed usage but never returns its partial text", async () => {
  const h = harness();
  const reply = assistant({ stopReason: "length", content: [{ type: "text", text: "Partial answer" }] });
  completion.mockResolvedValue(reply);
  const worker = await openWorker(h.ctx, member, key, new AbortController().signal);
  await expect(worker.ask("packet", new AbortController().signal)).rejects.toThrow("output limit reached");
  expect(h.transcript[1]).toMatchObject({ role: "assistant", stopReason: "length", usage });
  worker.finish("", true);
  await expect(h.result).rejects.toThrow("Swarm worker failed");
});

test("a provider failure retains usage without exposing diagnostics or retrying via another model", async () => {
  const h = harness();
  completion.mockResolvedValue(assistant({
    stopReason: "error", content: [], errorMessage: `request Authorization: Bearer ${key}`, errorClassificationMessage: key,
  }));
  const worker = await openWorker(h.ctx, member, key, new AbortController().signal);
  await expect(worker.ask("packet", new AbortController().signal)).rejects.toThrow("Boundless inference failed");
  expect(completion).toHaveBeenCalledTimes(1);
  expect(h.transcript[1]).toMatchObject({ role: "assistant", stopReason: "error", usage });
  expect(JSON.stringify(h.transcript)).not.toContain(key);
  worker.finish(key, true);
  await expect(h.result).rejects.toThrow("Swarm worker failed");
});
