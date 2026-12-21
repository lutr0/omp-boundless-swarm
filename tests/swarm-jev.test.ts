import { expect, mock, type Mock, spyOn, test } from "bun:test";
import type { ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { jevKey, routePost } from "../extensions/lib/swarm-jev";

const key = "fixture-typesafe-key";
const settings = { model: "jev-preview", threshold: 0.60 };
const privateDetail = "fixture-private-detail";
const post = { from: "SenderIdentity", text: "The draft needs an invariant for cancellation.", round: 1 };
const candidates = [
  { name: "SENDERIDENTITY", focus: "The sender's focus" },
  { name: "GrammarIdentity", focus: "Spelling review", model: "fixture-model" },
  { name: "ContractIdentity", focus: "Cancellation semantics", packet: "fixture-private-packet" },
  { name: "ReviewIdentity", focus: "Invariant review" },
];

type Fetch = (...args: Parameters<typeof fetch>) => Promise<Response>;

async function withFetch(implementation: Fetch, check: (stub: Mock<typeof fetch>) => Promise<void>) {
  const stub = spyOn(globalThis, "fetch").mockImplementation(implementation as typeof fetch);
  try {
    await check(stub);
  } finally {
    stub.mockRestore();
  }
}

test("uses only the independent TypeSafe credential for Jev", async () => {
  const getApiKeyForProvider = mock(async (provider: string) => provider === "typesafe" ? key : "fixture-boundless-key");
  const ctx = { modelRegistry: { getApiKeyForProvider } } as unknown as ExtensionContext;
  const signal = new AbortController().signal;

  expect(await jevKey(ctx, signal)).toBe(key);
  expect(getApiKeyForProvider).toHaveBeenCalledTimes(1);
  expect(getApiKeyForProvider).toHaveBeenCalledWith("typesafe", undefined, {
    baseUrl: "https://api.typesafe.ai",
    signal: expect.any(AbortSignal),
  });
});

test("rejects missing, failed and cancelled TypeSafe credential lookups without exposing details", async () => {
  const getApiKeyForProvider = mock(async () => "N/A");
  const ctx = { modelRegistry: { getApiKeyForProvider } } as unknown as ExtensionContext;
  const signal = new AbortController().signal;

  await expect(jevKey(ctx, signal)).rejects.toThrow("No TypeSafe credential is available in OMP.");
  getApiKeyForProvider.mockImplementationOnce(async () => { throw new Error(privateDetail); });
  await expect(jevKey(ctx, signal)).rejects.toThrow(/^TypeSafe credential lookup failed\.$/);
  await expect(jevKey(ctx, AbortSignal.abort(privateDetail))).rejects.toThrow(/^TypeSafe credential lookup cancelled\.$/);
  expect(getApiKeyForProvider).toHaveBeenCalledTimes(2);
});

test("cancels TypeSafe credential lookup even when the registry never resolves", async () => {
  const parent = new AbortController();
  const stalled = new Promise<string>(() => {});
  const getApiKeyForProvider = mock(
    (_provider: string, _sessionId: string | undefined, _options: { signal: AbortSignal }) => stalled,
  );
  const ctx = { modelRegistry: { getApiKeyForProvider } } as unknown as ExtensionContext;
  const pending = jevKey(ctx, parent.signal);
  const lookup = getApiKeyForProvider.mock.calls[0]?.[2].signal;

  parent.abort(new Error(privateDetail));
  await expect(pending).rejects.toThrow(/^TypeSafe credential lookup cancelled\.$/);
  expect(lookup).not.toBe(parent.signal);
  expect(lookup?.aborted).toBe(true);
});

test.serial("batches relevance scores and delivers only to relevant non-senders", async () => {
  await withFetch(async () => Response.json({ answers: {
    q0: { type: "noul", noul: 0.5999 }, q1: { type: "noul", noul: 0.60 }, q2: { type: "noul", noul: 1 },
  } }), async stub => {
    const screened = { ...post, goal: "fixture-private-goal" };
    const route = await routePost(screened, candidates, key, settings, new AbortController().signal);
    expect(route).toEqual({ recipients: ["ContractIdentity", "ReviewIdentity"] });
    expect(stub).toHaveBeenCalledTimes(1);
    const [url, options] = stub.mock.calls[0]!;
    expect(url).toBe("https://api.typesafe.ai/v1/systemone");
    expect(options?.method).toBe("POST");
    expect(options?.redirect).toBe("error");
    expect(new Headers(options?.headers).get("Authorization")).toBe(`Bearer ${key}`);
    const payload = String(options?.body);
    expect(JSON.parse(payload)).toEqual({
      model: "jev-preview",
      state: post.text,
      questions: {
        q0: { type: "noul", instructions: expect.stringContaining("Spelling review") },
        q1: { type: "noul", instructions: expect.stringContaining("Cancellation semantics") },
        q2: { type: "noul", instructions: expect.stringContaining("Invariant review") },
      },
    });
    for (const privateValue of [...candidates.map(member => member.name), post.from, candidates[0]!.focus,
      "fixture-private-packet", "fixture-private-goal", "fixture-model", key]) {
      expect(payload).not.toContain(privateValue);
    }
  });
});

test.serial("keeps direct posts and posts without other candidates out of the classifier", async () => {
  await withFetch(async () => Response.json({}), async stub => {
    const signal = new AbortController().signal;
    await routePost({ ...post, to: "ContractIdentity" }, candidates, key, settings, signal);
    await routePost({ ...post, text: `@ContractIdentity ${post.text}` }, candidates, key, settings, signal);
    expect(await routePost(post, [candidates[0]!], key, settings, signal)).toEqual({ recipients: [] });
    expect(stub).not.toHaveBeenCalled();
  });
});

test.serial("does not contact Jev without a TypeSafe credential", async () => {
  await withFetch(async () => Response.json({}), async stub => {
    const route = await routePost(post, candidates, "", settings, new AbortController().signal);
    expect(route.recipients).toEqual([]);
    expect(route.error).toContain("TypeSafe credential");
    expect(stub).not.toHaveBeenCalled();
  });
});

test.serial("fails the whole batch on any missing or invalid answer type or score", async () => {
  const invalidAnswers = [
    "null",
    '{"type":"noul"}',
    '{"noul":0.9}',
    '{"type":"other","noul":0.9}',
    '{"type":"noul","noul":"0.9"}',
    '{"type":"noul","noul":-0.01}',
    '{"type":"noul","noul":1.01}',
    '{"type":"noul","noul":1e400}',
  ];
  for (const badAnswer of invalidAnswers) {
    await withFetch(async () => new Response(
      `{"answers":{"q0":{"type":"noul","noul":1},"q1":${badAnswer},"q2":{"type":"noul","noul":0}}}`,
    ), async () => {
      const route = await routePost(post, candidates, key, settings, new AbortController().signal);
      expect(route.recipients).toEqual([]);
      expect(route.error).toBeTruthy();
    });
  }
});

test.serial("does not deliver or leak details on redirects, HTTP errors, invalid JSON or transport failures", async () => {
  const failures: Fetch[] = [
    async () => new Response(null, { status: 302, headers: { Location: `https://redirect.invalid/${privateDetail}` } }),
    async () => new Response(privateDetail, { status: 503 }),
    async () => new Response(privateDetail),
    async () => { throw new Error(privateDetail); },
  ];
  for (const response of failures) {
    await withFetch(response, async stub => {
      const route = await routePost(post, candidates, key, settings, new AbortController().signal);
      expect(route.recipients).toEqual([]);
      expect(route.error).toBeTruthy();
      expect(route.error).not.toContain(privateDetail);
      expect(stub).toHaveBeenCalledTimes(1);
    });
  }
});

test.serial("avoids fetch when already aborted and cancels a request in flight", async () => {
  await withFetch((_, options) => {
    const signal = options?.signal;
    const { promise, reject } = Promise.withResolvers<Response>();
    signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
    return promise;
  }, async stub => {
    const cancelled = AbortSignal.abort(privateDetail);
    const skipped = await routePost(post, candidates, key, settings, cancelled);
    expect(skipped.recipients).toEqual([]);
    expect(skipped.error).toBeTruthy();
    expect(skipped.error).not.toContain(privateDetail);
    expect(stub).not.toHaveBeenCalled();

    const controller = new AbortController();
    const pending = routePost(post, candidates, key, settings, controller.signal);
    expect(stub).toHaveBeenCalledTimes(1);
    controller.abort(privateDetail);
    expect(stub.mock.calls[0]?.[1]?.signal?.aborted).toBe(true);
    const route = await pending;
    expect(route.recipients).toEqual([]);
    expect(route.error).toBeTruthy();
    expect(route.error).not.toContain(privateDetail);
  });
});
