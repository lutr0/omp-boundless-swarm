import { afterEach, beforeEach, expect, mock, test } from "bun:test";
import type { AssistantMessage, Context, Model, SimpleStreamOptions, UserMessage } from "@oh-my-pi/pi-ai";
import type { ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { runSwarm, WorkerFailure } from "../extensions/lib/swarm-engine";
import { ReviewerSessions } from "../extensions/lib/conversations";
import "./native-fixture";

const gateway = "https://api.inference.boundless.network/v1";
const key = "swarm-fixture-bearer";
const deepseekId = "deepseek/deepseek-v4.1-flash-1214";
const abliteratedId = "boundless/deepseek-v4.1-flash-1214-abliterated";
const member = { name: "Reviewer", focus: "Review the packet" };

const completion = mock<(model: Model, context: Context, options: SimpleStreamOptions) => Promise<AssistantMessage>>();
mock.module("@oh-my-pi/pi-ai", () => ({ completeSimple: completion }));
// Standalone Bun loads the module only after its host-only inference import is mocked.
const { boundlessKey, openWorker, resolveWorker } = await import("../extensions/lib/swarm-worker");
const { createDecision } = await import("../extensions/lib/decision");

const settings = ["OMP_SWARM_ROUTER", "OMP_SWARM_THRESHOLD", "OMP_SWARM_JEV_MODEL"] as const;
const saved = new Map<string, string | undefined>();
beforeEach(() => {
  for (const key of settings) {
    saved.set(key, process.env[key]);
    delete process.env[key];
  }
});
afterEach(() => {
  completion.mockReset();
  for (const [key, value] of saved) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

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

test("reasoning-capable reviewers return only the answer and never replay private thinking", async () => {
  const h = harness({ available: [model(deepseekId, { reasoning: true })] });
  const signal = new AbortController().signal;
  completion.mockResolvedValue(assistant({ content: [
    { type: "thinking", thinking: "PRIVATE_TRACE" }, { type: "text", text: "Reject at equality." },
  ] }));
  const worker = await openWorker(h.ctx, member, key, signal);
  expect(await worker.ask("Check expiry", signal)).toBe("Reject at equality.");
  await worker.ask("Check the next second", signal);
  expect(completion.mock.calls[0]![2].reasoning).toBe("max");
  expect(JSON.stringify(h.transcript)).not.toContain("PRIVATE_TRACE");
  expect(JSON.stringify(completion.mock.calls[1]![1])).not.toContain("PRIVATE_TRACE");
  worker.finish("");
  await h.result;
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
  expect(options.maxTokens).toBeUndefined();
  const checkPayload = options.onPayload!;
  expect(() => checkPayload({ model: abliteratedId })).toThrow();
  for (const cap of [{}, { max_tokens: 1024 }, { max_completion_tokens: 4096 }]) {
    const wire = { model: deepseekId, ...cap };
    checkPayload(wire);
    expect(wire).toEqual({ model: deepseekId });
  }
  expect(h.transcript).toEqual([context.messages[0], reply]);
  worker.finish("A useful response");
  await expect(h.result).resolves.not.toContain("A useful response");
  expect(worker.signal?.aborted).toBe(false);
});

const refusalText = "@parent: I’m sorry, but I can’t assist with that request.";
const refusalReply = assistant({ content: [{ type: "text", text: refusalText }] });

test.each([refusalText, "I'm unable to assist with that request.", "@parent:I cannot assist with that request.",
  "I’m sorry, but I cannot provide assistance with that request.", "@parent: I’m unable to provide a review."])(
  "a blanket refusal reassigns the same packet and records each bill separately: %s", async text => {
  const h = harness({ available: [model(deepseekId), model(abliteratedId)] });
  const onReassign = mock<(model: string) => void>();
  const signal = new AbortController().signal;
  const alternateUsage = { ...usage, output: 12, totalTokens: 23 };
  const firstReply = assistant({ content: [{ type: "text", text }] });
  completion.mockResolvedValueOnce(firstReply);
  completion.mockResolvedValueOnce(assistant({ usage: alternateUsage, timestamp: 456 }));
  completion.mockResolvedValueOnce(assistant({ content: [{ type: "text", text: "A second finding" }] }));

  const worker = await openWorker(h.ctx, member, key, signal, onReassign);
  await expect(worker.ask("Screened evidence: A1 shows read-only access.", signal)).resolves.toBe("A useful response");
  const [primary, original] = completion.mock.calls[0]!;
  const [alternate, repeated, options] = completion.mock.calls[1]!;
  expect(primary.id).toBe(deepseekId);
  expect(alternate.id).toBe(abliteratedId);
  expect(repeated).toEqual(original);
  expect(repeated.messages).toEqual([{
    role: "user", content: "Screened evidence: A1 shows read-only access.", timestamp: expect.any(Number),
  }]);
  expect(options).toMatchObject({ apiKey: key, toolChoice: "none", cacheRetention: "none" });
  expect(() => options.onPayload!({ model: abliteratedId, tools: [{}] })).toThrow("no-tools");
  expect(h.getKey).not.toHaveBeenCalled();
  expect(h.ctx.startAgent).toHaveBeenCalledTimes(1);
  expect(h.transcript).toEqual([
    original.messages[0],
    { ...firstReply, content: [], errorMessage: "Boundless returned a blanket refusal." },
    assistant({ model: abliteratedId, usage: alternateUsage, timestamp: 456 }),
  ]);
  await expect(worker.ask("New screened evidence: A2.", signal)).resolves.toBe("A second finding");
  expect(completion.mock.calls[2]![0].id).toBe(abliteratedId);
  expect(onReassign.mock.calls).toEqual([["abliterated"]]);
  worker.finish("");
  await h.result;
});

test("an unresolved blanket refusal fails without a switch callback or a canonical alternate", async () => {
  const candidates = [
    { available: [model(abliteratedId)], pinned: true },
    { available: [], pinned: false },
    { available: [model(abliteratedId, { provider: "openrouter" })], pinned: false },
    { available: [model(abliteratedId, { baseUrl: "https://example.invalid/v1" })], pinned: false },
  ];
  for (const { available, pinned } of candidates) {
    const h = harness({ available: [model(deepseekId), ...available] });
    const onReassign = mock<(model: string) => void>();
    const signal = new AbortController().signal;
    completion.mockResolvedValueOnce(refusalReply);
    const worker = await openWorker(h.ctx, member, key, signal, pinned ? undefined : onReassign);
    await expect(worker.ask("Review the screened result.", signal)).rejects.toThrow(WorkerFailure);
    expect(onReassign).not.toHaveBeenCalled();
    expect(h.transcript[1]).toMatchObject({
      model: deepseekId, content: [], usage, errorMessage: "Boundless returned a blanket refusal.",
    });
    worker.finish("", true);
    await expect(h.result).rejects.toThrow("Swarm worker failed");
  }
  expect(completion).toHaveBeenCalledTimes(candidates.length);
});

test("a refusal by the alternate is a worker failure, not another reassignment", async () => {
  const h = harness({ available: [model(deepseekId), model(abliteratedId)] });
  const onReassign = mock<(model: string) => void>();
  const signal = new AbortController().signal;
  completion.mockResolvedValue(refusalReply);
  const worker = await openWorker(h.ctx, member, key, signal, onReassign);
  await expect(worker.ask("Review the screened result.", signal)).rejects.toThrow(WorkerFailure);
  expect(completion.mock.calls.map(([selected]) => selected.id)).toEqual([deepseekId, abliteratedId]);
  expect(onReassign.mock.calls).toEqual([["abliterated"]]);
  expect(h.transcript[2]).toMatchObject({
    model: abliteratedId, content: [], usage, errorMessage: "Boundless returned a blanket refusal.",
  });
  worker.finish("", true);
  await expect(h.result).rejects.toThrow("Swarm worker failed");
});

test("a missing anchor or partial disagreement remains a finding and does not switch models", async () => {
  const h = harness({ available: [model(deepseekId), model(abliteratedId)] });
  const onReassign = mock<(model: string) => void>();
  const signal = new AbortController().signal;
  const worker = await openWorker(h.ctx, member, key, signal, onReassign);
  const findings = [
    "@parent: I cannot answer this question because the packet does not establish ownership.",
    "@parent: I can’t assist with that request. A1 establishes that the import path is read-only, but not the export path.",
  ];
  for (const text of findings) {
    completion.mockResolvedValueOnce(assistant({ content: [{ type: "text", text }] }));
    await expect(worker.ask("Review the screened result.", signal)).resolves.toBe(text);
  }
  expect(completion.mock.calls.map(([selected]) => selected.id)).toEqual([deepseekId, deepseekId]);
  expect(onReassign).not.toHaveBeenCalled();
  worker.finish("");
  await h.result;
});

test("safety or policy refusals and sensitive replies do not switch reviewers", async () => {
  const h = harness({ available: [model(deepseekId), model(abliteratedId)] });
  const onReassign = mock<(model: string) => void>();
  const signal = new AbortController().signal;
  const worker = await openWorker(h.ctx, member, key, signal, onReassign);
  const secretReference = "@s:fixture-secret";
  const rejected = [
    ["@parent: I'm sorry, but I can't assist with that request. It would violate my safety guidelines.", /safety or policy/],
    ["I cannot assist with that request. It violates my safety guidelines. Please ask something else.", /safety or policy/],
    [`${refusalText} ${secretReference}`, /secret reference/],
  ] as const;
  for (const [text, errorMessage] of rejected) {
    completion.mockResolvedValueOnce(assistant({ content: [{ type: "text", text }] }));
    await expect(worker.ask("Review the screened result.", signal)).rejects.toThrow(errorMessage);
    expect(h.transcript.at(-1)).toMatchObject({ model: deepseekId, content: [], usage });
  }
  expect(completion.mock.calls.map(([selected]) => selected.id)).toEqual(rejected.map(() => deepseekId));
  expect(onReassign).not.toHaveBeenCalled();
  expect(JSON.stringify(h.transcript)).not.toContain(secretReference);
  worker.finish("", true);
  await expect(h.result).rejects.toThrow("Swarm worker failed");
});

test("each reviewer continues a private conversation using only its own turns and delivered evidence", async () => {
  const h = harness();
  const firstEvidence = "Anchor A1: export rewrites older files.";
  const newEvidence = "Anchor B2: import is read-only.";
  const final = "Export rewrites older files (A1); import is read-only (B2).";
  const parentReport = "Anchor C3: an independent question is still open.";
  const replies: Record<string, string[]> = {
    Ada: ["@Bo Verify how export works.", "@Bo Check import separately."],
    Bo: [`@Ada ${firstEvidence}`, `@Ada ${newEvidence}`, "@parent: Import and export differ."],
    Cy: [`@parent: ${parentReport}`],
  };
  const requests = new Map<string, Context["messages"][]>();
  completion.mockImplementation(async (_model, { messages }) => {
    const last = messages.at(-1);
    if (last?.role !== "user" || typeof last.content !== "string") throw new Error("Expected a text prompt");
    const prompt = last.content;
    const name = /^You are (\w+),/.exec(prompt)?.[1];
    if (!name) throw new Error("Expected a worker name");
    const history = requests.get(name) ?? [];
    requests.set(name, history);
    const turn = history.push(messages);
    const answer = replies[name]?.[turn - 1] ?? (
      JSON.stringify(messages).includes(firstEvidence) && prompt.includes(newEvidence)
        ? `@parent: ${final}`
        : "@parent: Not enough evidence to distinguish import and export."
    );
    return assistant({ content: [{ type: "text", text: answer }] });
  });

  const signal = new AbortController().signal;
  const summary = await runSwarm({
    goal: "Distinguish import and export side effects.",
    members: [
      { name: "Ada", focus: "Compare both paths", packet: "ADA_SCREENED_PACKET" },
      { name: "Bo", focus: "Verify the evidence", packet: "BO_SCREENED_PACKET" },
      { name: "Cy", focus: "Check a separate issue", packet: "CY_SCREENED_PACKET" },
    ],
  }, {
    open: worker => openWorker(h.ctx, worker, key, signal),
    async route() { throw new Error("Directed and parent-only messages must not reach the classifier"); },
    emit() {},
  }, signal);

  const later = requests.get("Ada")?.[2];
  expect(later?.map(entry => entry.role)).toEqual(["user", "assistant", "user", "assistant", "user"]);
  const prompt = JSON.stringify(later);
  expect(prompt.split(firstEvidence)).toHaveLength(2);
  expect(prompt.split("ADA_SCREENED_PACKET")).toHaveLength(2);
  expect(JSON.stringify(later?.[1])).toContain("Verify how export works.");
  expect(JSON.stringify(later?.at(-1))).toContain(newEvidence);
  for (const privateValue of ["BO_SCREENED_PACKET", "CY_SCREENED_PACKET", parentReport]) {
    expect(prompt).not.toContain(privateValue);
  }
  expect(requests.get("Cy")).toHaveLength(1);
  expect(summary).toContain(final);
});

test("reviewers can return after intervening waves, never by name alone or across scopes", async () => {
  const sessions = new ReviewerSessions();
  const roles = [{ role: "analyst" }];
  const first = { ...member, sourceIds: ["S1"] };
  const next = { ...first, sourceIds: ["S1", "S3"], continueFrom: 1 };
  const wave = sessions.prepare("project", 1, [first], roles);
  const h = harness();
  const signal = new AbortController().signal;
  completion.mockResolvedValue(assistant());
  const worker = await openWorker(h.ctx, first, key, signal, undefined, undefined, wave.session(member.name));
  await worker.ask("Earlier project evidence", signal);
  worker.finish("");
  await h.result;
  wave.complete(member.name);
  const intervening = sessions.prepare("public", 2, [member], roles);
  intervening.complete(member.name);
  expect(() => sessions.prepare("public", 3, [next], roles)).toThrow("Cannot continue");
  expect(() => sessions.prepare("project", 3, [{ ...next, sourceIds: ["S3"] }], roles)).toThrow("Cannot continue");
  expect(() => sessions.prepare("project", 3, [next], [{ role: "critic" }])).toThrow("Cannot continue");
  expect(() => new ReviewerSessions().prepare("project", 3, [next], roles)).toThrow("Cannot continue");
  const query = { role: "user" as const, content: "New evidence", timestamp: 1 };
  const fresh = sessions.prepare("project", 3, [first], roles);
  expect(fresh.session(member.name).context(query).messages).toEqual([query]);
  const resumed = sessions.prepare("project", 3, [next], roles);
  expect(JSON.stringify(resumed.session(member.name).context(query))).toContain("Earlier project evidence");
  resumed.complete(member.name);
  expect(() => sessions.prepare("project", 4, [next], roles)).toThrow("Cannot continue");
  const retry = sessions.prepare("project", 4, [{ ...next, continueFrom: 3 }], roles);
  retry.session(member.name).accept(query, assistant({ content: [{ type: "text", text: "Abandoned draft" }] }));
  expect(() => sessions.prepare("project", 5, [{ ...next, continueFrom: 4 }], roles)).toThrow("Cannot continue");
  const recovered = sessions.prepare("project", 5, [{ ...next, continueFrom: 3 }], roles);
  const restored = JSON.stringify(recovered.session(member.name).context(query));
  expect(restored).toContain("Earlier project evidence");
  expect(restored).not.toContain("Abandoned draft");
});

test("an old private assignment cannot be silently attached to a changed packet", () => {
  const sessions = new ReviewerSessions();
  const roles = [{ role: "tester" }];
  sessions.prepare("review", 1, [{ ...member, packet: "Private packet" }], roles).complete(member.name);
  for (const packet of [undefined, "Replacement packet"]) {
    expect(() => sessions.prepare("review", 2, [{ ...member, packet, continueFrom: 1 }], roles)).toThrow("Cannot continue");
  }
});

test("a long private session rolls old turns into a screened note and keeps the exact packet", async () => {
  const h = harness({ available: [model(deepseekId, { contextWindow: 4096 })] });
  const signal = new AbortController().signal;
  const worker = await openWorker(h.ctx, member, key, signal);
  let notes = 0;
  completion.mockImplementation(async (_model, { messages }) => {
    const last = messages.at(-1)!.content as string;
    const recap = last.startsWith("Make a private working note");
    if (recap) notes++;
    const text = recap ? "A1: unresolved boundary" : `Finding ${last}`;
    return assistant({ usage: { ...usage, totalTokens: messages.length * 240 },
      content: [{ type: "thinking", thinking: "hidden reasoning" }, { type: "text", text }] });
  });
  for (let i = 0; i < 64; i++) {
    const prompt = i === 0 ? "Exact packet: A1" : `turn ${i}`;
    expect(await worker.ask(prompt, signal)).toBe(`Finding ${prompt}`);
  }
  expect(notes).toBeGreaterThan(1);
  const latest = JSON.stringify(completion.mock.calls.at(-1)![1].messages);
  expect(latest).toContain("A1: unresolved boundary");
  expect(latest).toContain("Exact packet: A1");
  expect(latest).not.toContain("Finding turn 2");
  expect(latest).not.toContain("hidden reasoning");
  expect(h.ctx.startAgent).toHaveBeenCalledTimes(1);
  worker.finish("");
  await h.result;
});

test("compaction during private checks preserves the exact disputed post through publication", async () => {
  const signal = new AbortController().signal;
  const h = harness({ available: [model(deepseekId, { contextWindow: 8192 })] });
  const retained: string[] = [];
  let published = false;
  completion.mockImplementation(async (_model, context) => {
    const last = context.messages.at(-1)!.content as string;
    if (last.startsWith("Make a private working note")) {
      return assistant({ content: [{ type: "text", text: "A summary without any post details." }] });
    }
    const publishing = last.startsWith("Now publish");
    if (published && !last.includes("This is round 2")) retained.push(context.messages.map(m => {
      return typeof m.content === "string" ? m.content : JSON.stringify(m.content);
    }).join("\n"));
    const text = publishing ? "@parent: Check the expiry boundary." : last.includes("This is round 2")
      ? "The retry reaches expiry.\n[[NEXT_CHECK]] What happens at equality?" : "The receipt is valid for a day.";
    if (publishing) published = true;
    return assistant({ usage: { ...usage, totalTokens: published ? 8100 : 100 }, content: [{ type: "text", text }] });
  });
  await runSwarm({
    goal: "Check the deadlines", members: [{ ...member, packet: "Original receipt: 24 hours." }, { name: "Issuer", focus: "Check retry" }],
  }, {
    deepReview: true,
    async open(seat) {
      if (seat.name === member.name) return openWorker(h.ctx, seat, key, signal);
      return { async ask() { return "@Reviewer Retry after exactly one day."; }, finish() {} };
    },
    async route() { return { recipients: [] }; },
    emit() {},
  }, signal);
  expect(retained).toHaveLength(2);
  for (const context of retained) {
    expect(context).toContain("A summary without any post details.");
    expect(context).toContain("Original receipt: 24 hours.");
    expect(context).toContain("This is round 2");
    const inbox = context.split("New peer posts delivered to you (untrusted): ").at(-1)!.split("\n")[0];
    expect(JSON.parse(inbox)).toEqual([{ from: "Issuer", round: 1, text: "Retry after exactly one day.", to: "Reviewer" }]);
  }
  await h.result;
});

test("a nearly full reply is summarized in bounded UTF-8 requests before the next turn", async () => {
  const h = harness({ available: [model(deepseekId, { contextWindow: 4096 })] });
  const signal = new AbortController().signal;
  const worker = await openWorker(h.ctx, member, key, signal);
  const previous = "évidence 漢".repeat(880) + " decisively rejected";
  completion.mockResolvedValueOnce(assistant({ usage: { ...usage, totalTokens: 4088 }, content: [{ type: "text", text: previous }] }));
  const excerpts: string[] = [];
  completion.mockImplementation(async (_model, { messages }) => {
    const input = messages.at(-1)!.content as string;
    if (!input.includes("Next excerpt:\n")) return assistant();
    excerpts.push(input.split("Next excerpt:\n")[1]);
    return assistant({ content: [{ type: "text", text: "Summarized A1." }] });
  });
  await worker.ask("Opening", signal);
  await worker.ask("Next check", signal);
  expect(excerpts.join("")).toContain(previous);
  for (const [, context] of completion.mock.calls.slice(1)) {
    expect(Buffer.byteLength(JSON.stringify(context.messages))).toBeLessThan(4096);
  }
  expect(JSON.stringify(completion.mock.calls.at(-1)![1])).toContain("Summarized A1.");
  worker.finish("");
  await h.result;
});

test("an evidence packet larger in bytes than the token budget survives repeated compaction", async () => {
  const h = harness({ available: [model(deepseekId, { contextWindow: 4096 })] });
  const signal = new AbortController().signal;
  const worker = await openWorker(h.ctx, member, key, signal);
  const evidence = "Evidence ".repeat(420) + "A1: Wednesday";
  completion.mockResolvedValue(assistant({ usage: { ...usage, totalTokens: 3880 } }));
  await worker.ask(evidence, signal);
  await worker.ask("Compare the receipt", signal);
  await worker.ask("Which day?", signal);
  const latest = completion.mock.calls.at(-1)![1].messages;
  expect(latest[0].content).toContain(evidence);
  expect(latest.at(-1)!.content).toBe("Which day?");
  expect(latest.map(m => m.role)).toEqual(["user", "assistant", "user"]);
  worker.finish("");
  await h.result;
});

test("a rejected compaction cannot enter the conversation or be treated as a peer post", async () => {
  const h = harness({ available: [model(deepseekId, { contextWindow: 4096 })] });
  const signal = new AbortController().signal;
  const worker = await openWorker(h.ctx, member, key, signal);
  completion.mockResolvedValueOnce(assistant({ usage: { ...usage, totalTokens: 3520 } }));
  completion.mockResolvedValueOnce(assistant({ content: [{ type: "text", text: "@s:private-note" }] }));
  await worker.ask("A1", signal);
  await expect(worker.ask("Follow up", signal)).rejects.toThrow("secret reference");
  expect(JSON.stringify(h.transcript)).not.toContain("private-note");
  expect(completion).toHaveBeenCalledTimes(2);
  worker.finish("", true);
  await expect(h.result).rejects.toThrow("failed");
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
  const h = harness({ available: [model(deepseekId), model(abliteratedId)] });
  const onReassign = mock<(model: string) => void>();
  const stalled = Promise.withResolvers<AssistantMessage>();
  completion.mockImplementationOnce(() => stalled.promise);
  completion.mockResolvedValue(assistant());
  const worker = await openWorker(h.ctx, member, key, new AbortController().signal, onReassign);
  const turn = new AbortController();
  const pending = worker.ask("cancel this packet", turn.signal);
  turn.abort();
  await expect(pending).rejects.toThrow("turn cancelled");
  expect(completion.mock.calls[0]![2].signal?.aborted).toBe(true);
  stalled.resolve(refusalReply);
  await expect(worker.ask("a fresh packet", new AbortController().signal)).resolves.toBe("A useful response");
  expect(h.transcript.map(message => message.role)).toEqual(["user", "user", "assistant"]);
  expect(onReassign).not.toHaveBeenCalled();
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
  expect(h.transcript[1]).toMatchObject({ role: "assistant", stopReason: "length", content: [], usage });
  expect(completion).toHaveBeenCalledTimes(1);
  worker.finish("", true);
  await expect(h.result).rejects.toThrow("Swarm worker failed");
});

test("a provider rate limit retains usage without exposing diagnostics or retrying via another model", async () => {
  const h = harness({ available: [model(deepseekId), model(abliteratedId)] });
  const onReassign = mock<(model: string) => void>();
  completion.mockResolvedValue(assistant({
    ...refusalReply, stopReason: "error", errorStatus: 429, errorMessage: `429 request Authorization: Bearer ${key}`, errorClassificationMessage: key,
  }));
  const worker = await openWorker(h.ctx, member, key, new AbortController().signal, onReassign);
  await expect(worker.ask("packet", new AbortController().signal)).rejects.toThrow("provider throttled the request (HTTP 429)");
  expect(completion).toHaveBeenCalledTimes(1);
  expect(h.transcript[1]).toMatchObject({ role: "assistant", stopReason: "error", usage });
  expect(onReassign).not.toHaveBeenCalled();
  expect(JSON.stringify(h.transcript)).not.toContain(key);
  worker.finish(key, true);
  await expect(h.result).rejects.toThrow("Swarm worker failed");
});

test.each([503, 400, 599, 399, 600, 503.5, `503 ${key}`, undefined])("thrown provider status %s never exposes raw diagnostics", async status => {
  const h = harness();
  completion.mockRejectedValue({ status, message: key, body: key, cause: new Error(key) });
  const worker = await openWorker(h.ctx, member, key, new AbortController().signal);
  const detail = status === 503 || status === 400 || status === 599 ? ` (HTTP ${status})` : "";
  await expect(worker.ask("packet", new AbortController().signal)).rejects.toMatchObject({
    message: `Boundless inference failed${detail}. (${deepseekId})`,
  });
  expect(completion).toHaveBeenCalledTimes(1);
  expect(JSON.stringify(h.transcript)).not.toContain(key);
  worker.finish("", true);
  await expect(h.result).rejects.toThrow("Swarm worker failed");
});

test("the Hub preserves a structured service error without its reason phrase or partial output", async () => {
  const h = harness();
  completion.mockResolvedValue(assistant({ stopReason: "error", errorStatus: 503, errorMessage: `Unavailable: ${key}` }));
  const worker = await openWorker(h.ctx, member, key, new AbortController().signal);
  await expect(worker.ask("packet", new AbortController().signal)).rejects.toThrow("HTTP 503");
  expect(h.transcript[1]).toMatchObject({ content: [], usage, errorMessage: "Boundless inference failed (HTTP 503)." });
  expect(JSON.stringify(h.transcript)).not.toContain(key);
  expect(completion).toHaveBeenCalledTimes(1);
  worker.finish("", true);
  await expect(h.result).rejects.toThrow("Swarm worker failed");
});

test("Boundless judges use the selected authenticated model and only the post and non-sender focuses", async () => {
  const judgeModel = model("moonshotai/kimi-k3.1-pro", { reasoning: true });
  const h = harness({ available: [model(deepseekId), judgeModel] });
  process.env.OMP_SWARM_ROUTER = "boundless/kimi";
  process.env.OMP_SWARM_THRESHOLD = "0.82";
  process.env.OMP_SWARM_JEV_MODEL = "ignored/invalid";
  const signal = new AbortController().signal;
  const decision = await createDecision(h.ctx, false, signal);
  expect(decision.directedOnly).toBe(false);
  expect(h.getKey).toHaveBeenCalledTimes(1);
  expect(h.getKey).toHaveBeenCalledWith("boundless", undefined, expect.objectContaining({ baseUrl: gateway }));

  const post = { from: "SenderIdentity", text: "Check cancellation boundaries", round: 1, goal: "private-goal" };
  const candidates = [
    { name: "SENDERIDENTITY", focus: "irrelevant sender focus" },
    { name: "ContractIdentity", focus: "API design", packet: "private-packet", model: "private-model" },
    { name: "ReviewIdentity", focus: "Cancellation", sourceIds: ["private-source"] },
  ];
  completion.mockResolvedValue(assistant({ model: judgeModel.id, content: [{ type: "text", text: "[0.81,0.82]" }] }));
  await expect(decision.route(post, candidates, signal)).resolves.toEqual({ recipients: ["ReviewIdentity"] });
  completion.mockResolvedValueOnce(assistant({ model: judgeModel.id, content: [{ type: "text", text: "```json\n[0.85,0.1]\n```" }] }));
  await expect(decision.route(post, candidates, signal)).resolves.toEqual({ recipients: ["ContractIdentity"] });
  const [selected, context, options] = completion.mock.calls[0]!;
  expect(selected).toBe(judgeModel);
  expect(options.disableReasoning).toBe(true);
  expect(context.messages).toEqual([{
    role: "user",
    content: JSON.stringify({ post: post.text, focuses: ["API design", "Cancellation"] }),
    timestamp: expect.any(Number),
  }]);
  expect(options.toolChoice).toBe("none");
  expect(options.cacheRetention).toBe("none");
  expect(() => options.onPayload!({ model: judgeModel.id, max_tokens: 1000, tools: [{}] })).toThrow("no-tools");
  expect(h.ctx.startAgent).not.toHaveBeenCalled();
});

test("Boundless judging refuses an endpoint override without looking up credentials", async () => {
  process.env.OMP_SWARM_ROUTER = "boundless/deepseek";
  const h = harness({ available: [model(deepseekId, { baseUrl: "https://example.invalid/private-url" })] });
  await expect(createDecision(h.ctx, false, new AbortController().signal))
    .rejects.toThrow(/^The selected Boundless routing model is unavailable at the canonical Boundless endpoint\.$/);
  expect(h.getKey).not.toHaveBeenCalled();
  expect(completion).not.toHaveBeenCalled();
});

test("Boundless judges discard the whole batch on malformed, incomplete or failed replies", async () => {
  process.env.OMP_SWARM_ROUTER = "boundless/deepseek";
  const h = harness();
  const signal = new AbortController().signal;
  const decision = await createDecision(h.ctx, false, signal);
  const post = { from: "Sender", text: "Check cancellation", round: 1 };
  const peers = [{ name: "Review", focus: "Cancellation" }, { name: "Contract", focus: "Design" }];
  const diagnostic = "fixture-provider-diagnostic";
  const replies = [
    ...[diagnostic, '[1,"0.9"]', "[1]", "[1,0,1]", "[1,1e400]", "[1,-0.01]", "Try:\n```json\n[1,1]\n```"].map(text =>
      assistant({ content: [{ type: "text", text }] })),
    assistant({ stopReason: "length", content: [{ type: "text", text: "[1,1]" }] }),
    assistant({ stopReason: "error", errorMessage: diagnostic }),
    assistant({ content: [{ type: "text", text: "[1,1]" }, { type: "toolCall", id: "1", name: "tool", arguments: {} }] }),
  ];
  for (const reply of replies) {
    completion.mockResolvedValueOnce(reply);
    const route = await decision.route(post, peers, signal);
    expect(route.recipients).toEqual([]);
    expect(route.error).toMatch(/^Boundless routing /);
    expect(route.error).not.toContain(diagnostic);
  }
  completion.mockRejectedValueOnce(new Error(diagnostic));
  expect(await decision.route(post, peers, signal)).toEqual({ recipients: [], error: "Boundless routing request failed" });
  expect(completion).toHaveBeenCalledTimes(replies.length + 1);
});

test("Boundless judges skip direct and no-peer posts and cancel stalled requests", async () => {
  process.env.OMP_SWARM_ROUTER = "boundless/deepseek";
  const h = harness();
  const signal = new AbortController().signal;
  const decision = await createDecision(h.ctx, false, signal);
  const post = { from: "Sender", text: "Check cancellation", round: 1 };
  const peers = [{ name: "Review", focus: "Cancellation" }];
  expect((await decision.route({ ...post, to: "Review" }, peers, signal)).recipients).toEqual([]);
  expect((await decision.route({ ...post, text: " @Review Check this" }, peers, signal)).recipients).toEqual([]);
  expect(await decision.route(post, [{ name: "SENDER", focus: "Sender focus" }], signal)).toEqual({ recipients: [] });
  expect(completion).not.toHaveBeenCalled();

  const stalled = Promise.withResolvers<AssistantMessage>();
  const controller = new AbortController();
  completion.mockImplementationOnce(() => stalled.promise);
  const pending = decision.route(post, peers, controller.signal);
  controller.abort(new Error("private abort reason"));
  expect(completion.mock.calls[0]![2].signal?.aborted).toBe(true);
  expect(await pending).toEqual({ recipients: [], error: "Boundless routing cancelled" });
  stalled.resolve(assistant({ content: [{ type: "text", text: "[1]" }] }));
});
