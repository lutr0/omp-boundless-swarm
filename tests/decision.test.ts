import { afterEach, beforeEach, expect, mock, spyOn, test } from "bun:test";
import type { ExtensionContext } from "@oh-my-pi/pi-coding-agent";

// The production inference module is supplied by OMP's host. These tests use no Boundless
// completions; leave any existing host/mock intact so the worker tests can use their own.
try {
  await import("@oh-my-pi/pi-ai");
} catch {
  mock.module("@oh-my-pi/pi-ai", () => ({
    completeSimple: () => { throw new Error("Unexpected Boundless request"); },
  }));
}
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
  for (const [key, value] of saved) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

const post = { from: "Sender", text: "Review the API contract.", round: 1 };
const candidates = [{ name: "A", focus: "grammar" }, { name: "B", focus: "contract" }];
const signal = new AbortController().signal;

function harness() {
  const getApiKeyForProvider = mock(async () => "fixture-router-key");
  const list = mock(() => []);
  const ctx = { modelRegistry: { getApiKeyForProvider }, models: { list } } as unknown as ExtensionContext;
  return { ctx, getApiKeyForProvider, list };
}

test.serial("defaults to Jev and applies trusted model and threshold overrides to subsequent decisions", async () => {
  const { ctx, getApiKeyForProvider } = harness();
  const fetch = spyOn(globalThis, "fetch").mockImplementation(async () => Response.json({ answers: {
    q0: { type: "noul", noul: 0.59 }, q1: { type: "noul", noul: 0.60 },
  } }));
  try {
    const defaults = await createDecision(ctx, false, signal);
    expect(defaults.directedOnly).toBe(false);
    expect(await defaults.route(post, candidates, signal)).toEqual({ recipients: ["B"] });

    process.env.OMP_SWARM_ROUTER = "typesafe";
    process.env.OMP_SWARM_JEV_MODEL = "jev-preview-v2";
    process.env.OMP_SWARM_THRESHOLD = ".59";
    const custom = await createDecision(ctx, false, signal);
    expect(await custom.route(post, candidates, signal)).toEqual({ recipients: ["A", "B"] });
    expect(await defaults.route(post, candidates, signal)).toEqual({ recipients: ["B"] });
    expect(fetch.mock.calls.map(([, init]) => JSON.parse(String(init?.body)).model)).toEqual([
      "jev-preview", "jev-preview-v2", "jev-preview",
    ]);
    expect(getApiKeyForProvider).toHaveBeenCalledTimes(2);
    expect(getApiKeyForProvider).toHaveBeenCalledWith("typesafe", undefined, expect.objectContaining({
      baseUrl: "https://api.typesafe.ai",
    }));
  } finally {
    fetch.mockRestore();
  }
});

test("forced and explicit directed-only decisions bypass all model settings and credential lookup", async () => {
  const { ctx, getApiKeyForProvider, list } = harness();
  process.env.OMP_SWARM_THRESHOLD = "not a threshold";
  process.env.OMP_SWARM_JEV_MODEL = "not a slug";
  for (const [choice, forced] of [["typesafe", true], ["boundless/deepseek", true], ["invalid", true], ["direct", false]] as const) {
    process.env.OMP_SWARM_ROUTER = choice;
    const decision = await createDecision(ctx, forced, signal);
    expect(decision.directedOnly).toBe(true);
    expect(await decision.route(post, candidates, signal)).toEqual({ recipients: [] });
  }
  expect(list).not.toHaveBeenCalled();
  expect(getApiKeyForProvider).not.toHaveBeenCalled();
});

test("fails closed on malformed settings before model or credential lookup", async () => {
  const { ctx, getApiKeyForProvider, list } = harness();
  const invalid = [
    ["OMP_SWARM_ROUTER", ["", "typesafe ", "boundless/", "boundless/unknown", "boundless/abliterated", "boundless/deepseek/extra"]],
    ["OMP_SWARM_THRESHOLD", ["", "NaN", "-0.01", "1.01", "1e-1", " 0.6", "0.6suffix"]],
    ["OMP_SWARM_JEV_MODEL", ["", "../model", "provider/model", "Jev", "a".repeat(65)]],
  ] as const;
  for (const [name, values] of invalid) {
    for (const value of values) {
      process.env[name] = value;
      await expect(createDecision(ctx, false, signal)).rejects.toThrow(new RegExp(`^${name} must be`));
    }
    delete process.env[name];
  }
  expect(list).not.toHaveBeenCalled();
  expect(getApiKeyForProvider).not.toHaveBeenCalled();
});
