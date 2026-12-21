import { expect, test } from "bun:test";
import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { delivered, explicitPrint, installKeyword, swarmRanges } from "../extensions/lib/activation";
import { enterMode, verificationArgs, verify } from "../extensions/lib/control";
import { parseRequest } from "../extensions/lib/request";
import { Activity } from "../extensions/lib/activity";
import type { Event } from "../extensions/lib/swarm-engine";

test("standalone prose matches native draft offsets, not code, file references or quotes", () => {
  const text = "é: `swarm`\r\n\r\n    ```ts swarm\r\n \tswarm\r\n\r\n```ts\r\nswarm\r\n```\r\nswarm, then swarm.";
  expect(swarmRanges(text).map(({ from, to }) => [from, to])).toEqual(
    [text.indexOf("swarm,"), text.lastIndexOf("swarm")].map(from => [from, from + "swarm".length]),
  );
  for (const input of ["Swarm", "swarming", "pre-swarm", "@swarm", "swarm.ts", "dir/swarm", "a::swarm", "swarm()", "/foo swarm", "!swarm", "```\nswarm", "    swarm", "\tswarm", "<code>swarm</code>", "`a\nswarm`", "> swarm", "https://test.org/?q=swarm"]) {
    expect(swarmRanges(input), input).toEqual([]);
  }
});

test("only a direct matching turn earns a keyword notice, not a replay, nested input or transformed prompt", () => {
  const handlers: Record<string, (event: object, ctx: object) => any> = {};
  const pi = { on: (name: string, fn: typeof handlers[string]) => { handlers[name] = fn; }, getActiveTools: () => ["swarm", "task"] } as unknown as ExtensionAPI;
  let planActive = false;
  const ctx = {
    isIdle: () => true, mode: "tui", agent: { kind: "main" }, sessionManager: { getSessionId: () => "s" },
    sessionModes: { getState: () => ({ plan: { status: planActive ? "active" : "inactive" } }) },
  };
  const requests: unknown[] = [];
  installKeyword(pi, (_ctx, _activation, request) => { requests.push(request); return true; });
  const text = "please swarm --abliterated --goal --verify";
  const start = (prompt: string) => handlers.before_agent_start({ reason: "prompt", prompt }, ctx);
  const input = (value = text) => handlers.input({ source: "interactive", text: value }, ctx);
  const bridgeKeys = ["PI_TOOL_CALL_ID", "PI_TOOL_BRIDGE_SESSION"] as const;
  const saved = [...bridgeKeys, "OMP_SWARM_KEYWORD"].map(key => [key, process.env[key]] as const);
  try {
    for (const [key] of saved) delete process.env[key];

    handlers.input({ source: "extension", text }, ctx);
    expect(start(text)).toBeUndefined();
    input(`    ${text}`);
    expect(start(text)).toBeUndefined();
    input();
    expect(start("unrelated")).toBeUndefined();
    expect(start(text)).toBeUndefined();

    for (const key of bridgeKeys) {
      process.env[key] = "bridge-fixture";
      input();
      delete process.env[key];
      expect(start(text)).toBeUndefined();
      input();
      process.env[key] = "bridge-fixture";
      expect(start(text)).toBeUndefined();
      delete process.env[key];
    }

    input();
    expect(start(text)?.message.display).toBe(false);
    expect(requests).toEqual([expect.objectContaining({ readOnly: false, abliterated: false, verify: false, goalMode: false })]);
    expect(start(text)).toBeUndefined();
    input("/ratchet swarm score");
    const ratchet = start("<ratchet-request>\nswarm score\n</ratchet-request>");
    expect(ratchet?.message.content).toContain("help://eval/ratchet");
    expect(ratchet?.message.content).toContain("Do not dispatch swarm builders.");
    expect(requests[1]).toMatchObject({ readOnly: false });

    planActive = true;
    input();
    expect(start(text)?.message.display).toBe(false);
    expect(requests[2]).toMatchObject({ readOnly: true });
    expect(explicitPrint(text, ["omp", "--print", text])).toBe(true);
    expect(explicitPrint(text, ["bun", "omp", "--", "-p", text])).toBe(false);
  } finally {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});

test("reset and later user messages revoke keyword consent even on the same branch", () => {
  const prompt = { type: "message", message: { role: "user", content: "swarm check" } };
  const entries: object[] = [prompt];
  const ctx = { sessionManager: { getBranch: () => entries } } as unknown as ExtensionContext;
  const activation = { kind: "keyword", text: prompt.message.content } as const;
  expect(delivered(ctx, activation)).toBe(true);
  entries.push({ type: "reset_boundary" });
  expect(delivered(ctx, activation)).toBe(false);
  entries.pop();
  entries.push({ type: "message", message: { role: "user", content: "swarm check another change" } });
  expect(delivered(ctx, activation)).toBe(false);
});

test("native goal gets the exact budget; rollback drops it only if it is still active and unchanged", async () => {
  const request = parseRequest("--goal --tokens=3000 --persistent --read-only review")!;
  type Action = { mode: "goal" } & ({ action: "enter"; objective: string; tokenBudget: number } | { action: "drop" });
  const received: Action[] = [];
  const inactive = { status: "inactive", objective: "", tokenBudget: 0 };
  let goal = inactive;
  const getState = () => ({ goal, loop: { status: "inactive" } });
  const ctx = {
    sessionManager: { getSessionId: () => "s" },
    sessionModes: {
      getState,
      set: async (action: Action) => {
        received.push(action);
        goal = action.action === "enter"
          ? { status: "active", objective: action.objective, tokenBudget: action.tokenBudget }
          : inactive;
        return { ok: true, changed: true, state: getState() };
      },
    },
  } as unknown as ExtensionContext;
  const rollback = await enterMode(ctx, request);
  const entered = goal;
  goal = { ...entered, status: "paused" };
  await expect(enterMode(ctx, request)).rejects.toThrow("current goal");
  await rollback?.();
  expect(received).toEqual([{ mode: "goal", action: "enter", objective: "review", tokenBudget: 3000 }]);

  goal = entered;
  await rollback?.();
  expect(goal.status).toBe("inactive");
  expect(request.readOnly).toBe(true);
  expect(parseRequest("--resume compare")).toMatchObject({ persistent: true, research: true, resume: true });
  for (const raw of ["--tokens=10 test", "--goal --verify test", "--minutes=0 test", "--persistent --waves=0 test", "--verify --verify test"]) expect(parseRequest(raw)).toBeUndefined();
});

test("operator gate is argv-only and never promotes killed checks or returns raw output", async () => {
  const request = parseRequest("--verify fix")!;
  const argv = verificationArgs(request, '["bun","test","one file.test.ts"]')!;
  expect(() => verificationArgs(request, '"bun test"')).toThrow("JSON argv");
  const calls: unknown[] = [];
  const pi = { exec: async (...args: unknown[]) => { calls.push(args); return { code: 0, killed: true, stdout: "private" }; } } as unknown as ExtensionAPI;
  const result = await verify(pi, "repo", argv, new AbortController().signal, 500);
  expect(result).toMatchObject({ passed: false, repair: false });
  expect(result.message).not.toContain("private");
  await verify(pi, "repo", argv, AbortSignal.abort(), 500);
  expect(calls).toEqual([["bun", ["test", "one file.test.ts"], expect.objectContaining({ cwd: "repo", timeout: 500 })]]);
});

test("native team updates separate a running tool, a failed job and an unconfirmed patch", () => {
  const feed: Event[] = [];
  const job = { id: "j", type: "task", agentId: "Scout", status: "running", label: "private" };
  const ctx = { setInterval: () => 1, clearTimer() {}, getAsyncJobSnapshot: () => ({ running: [job], recent: [] }) } as unknown as ExtensionContext;
  const team = new Activity(ctx, { id: "local", emit: event => feed.push(event), close() {} });
  team.admit("a");
  team.update("a", { progress: [{ agent: "swarm-project", id: "Scout", status: "running", currentTool: "read" }], async: { jobId: "j" } }, true);
  job.status = "failed";
  team.refresh();
  team.admit("b");
  team.update("b", { results: [{ agent: "swarm-builder", id: "Build", status: "completed", isolated: true, exitCode: 0, hasRootChanges: true }] }, true);
  expect(feed.map(item => item.state)).toEqual(["running", "failed", "complete"]);
  expect(feed.at(-1)?.text).toBe("Task completed · patch produced; integration unconfirmed");
  expect(JSON.stringify(feed)).not.toContain("private");
  expect(team.pending).toBe(false);
});

test("closing native activity resolves progress without a terminal outcome and leaves jobs alone", () => {
  const feed: Event[] = [];
  const cancelled: string[] = [];
  const unrelated = { id: "unrelated", type: "task", agentId: "Scout", status: "running" };
  const ctx = {
    setInterval: () => 1, clearTimer() {}, cancelAsyncJob: (id: string) => cancelled.push(id),
    getAsyncJobSnapshot: () => ({ running: [unrelated], recent: [] }),
  } as unknown as ExtensionContext;
  const team = new Activity(ctx, { id: "local", emit: event => feed.push(event), close() {} });
  team.admit("foreground");
  team.update("foreground", { progress: [{ id: "Build", agent: "swarm-builder", status: "running" }] }, true);
  team.admit("detached");
  team.update("detached", { progress: [{ id: "Scout", agent: "swarm-project", status: "running" }] }, false);
  team.update("detached", { async: { jobId: "private-owned-job" } }, true);
  team.update("unrelated", { async: { jobId: unrelated.id } }, true);
  team.stop(false);
  expect(feed.filter(item => item.state === "failed").map(item => [item.from, item.text])).toEqual([
    ["Build", "Task outcome unconfirmed; check Agent Hub"],
    ["Scout", "Task outcome unconfirmed; check Agent Hub"],
  ]);
  expect(team.failed).toBe(true);
  expect(team.pending).toBe(false);
  expect(cancelled).toEqual([]);
  expect(JSON.stringify(feed)).not.toContain("private-owned-job");
});

test("aborting tracks job-only metadata without cancelling unrelated or completed work", () => {
  const feed: Event[] = [];
  const cancelled: string[] = [];
  const owned = { id: "private-owned", type: "task", agentId: "private-worker", status: "running" };
  const unrelated = { ...owned, id: "unrelated" };
  const finished = { ...owned, id: "private-finished", status: "completed" };
  const ctx = {
    setInterval: () => 1, clearTimer() {}, cancelAsyncJob: (id: string) => cancelled.push(id),
    getAsyncJobSnapshot: () => ({ running: [owned, unrelated], recent: [finished] }),
  } as unknown as ExtensionContext;
  const team = new Activity(ctx, { id: "local", emit: event => feed.push(event), close() {} });
  team.admit("owned");
  team.update("owned", { async: { jobId: owned.id, jobIds: [owned.id, finished.id] } }, true);
  team.admit("foreground");
  team.update("foreground", { progress: [{ id: "Build", agent: "swarm-builder", status: "running" }] }, false);
  team.update("unrelated", { async: { jobId: unrelated.id } }, true);
  team.stop(true);
  expect(cancelled).toEqual([owned.id]);
  expect(feed.filter(item => item.state !== "running").map(item => [item.from, item.state, item.text])).toEqual([
    ["Swarm", "complete", "Task completed"],
    ["Swarm", "cancelled", "Task cancelled · worker outcome unconfirmed"],
    ["Build", "cancelled", "Task cancelled · worker outcome unconfirmed"],
  ]);
  expect(team.failed).toBe(true);
  expect(team.pending).toBe(false);
  expect(JSON.stringify(feed)).not.toContain("private");
});
