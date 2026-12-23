import { expect, test } from "bun:test";
import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { delivered, explicitPrint, installKeyword, swarmRanges } from "../extensions/lib/activation";
import { enterMode, verificationArgs, verify } from "../extensions/lib/control";
import { instructions, parseRequest } from "../extensions/lib/request";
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
  const text = "please swarm --abliterated --goal --verify --agents=64";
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
    expect(requests[0]).not.toHaveProperty("agents");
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

test("only operator steers preserve an existing grant, never grant it or cross a branch boundary", () => {
  const steer = { role: "user", content: "use comparable inputs", steering: true, attribution: "user" };
  const message = (value: object) => ({ type: "message", message: value });
  const entries: object[] = [];
  const ctx = { sessionManager: { getBranch: () => entries } } as unknown as ExtensionContext;
  for (const kind of ["keyword", "command"] as const) {
    const activation = { kind, text: kind === "command" ? "Swarm · 00000000\n" : "swarm compare inputs" };
    entries.splice(0, entries.length, message({ ...steer, content: activation.text }));
    expect(delivered(ctx, activation)).toBe(false);
    entries.unshift(message({ role: "user", content: activation.text }));
    entries.push(message(steer), message({ ...steer, liveSteered: true }));
    expect(delivered(ctx, activation)).toBe(true);
    for (const boundary of [
      { type: "reset_boundary" }, message({ ...steer, steering: false }),
      message({ ...steer, attribution: "agent" }), message({ ...steer, synthetic: true }),
    ]) {
      entries.push(boundary, message(steer));
      expect(delivered(ctx, activation)).toBe(false);
      entries.splice(-2);
    }
  }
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

test("role options preserve positions and compose with flags without consuming literal goals", () => {
  expect(parseRequest("--research --roles=analyst,review-2,review-2,crit_ic --persistent --waves=3 -- --roles=literal")).toMatchObject({
    goal: "--roles=literal", roles: ["analyst", "review-2", "review-2", "crit_ic"], research: true, waves: 3,
  });
  expect(parseRequest("--roles=analyst,critic review")?.roles).toEqual(["analyst", "critic"]);
  expect(parseRequest("--roles=a,b,c,d,e,f,g,h review")?.roles).toEqual(["a", "b", "c", "d", "e", "f", "g", "h"]);
  const literal = parseRequest("-- --roles=analyst,critic review");
  expect(literal?.goal).toBe("--roles=analyst,critic review");
  expect(literal?.roles).toBeUndefined();
});

test("role options reject malformed rosters, paths and repeated flags", () => {
  for (const raw of [
    "--roles review",
    "--roles= review",
    "--roles=analyst review",
    "--roles=analyst,,critic review",
    "--roles=analyst,critic, review",
    "--roles=Analyst,critic review",
    "--roles=1analyst,critic review",
    "--roles=../analyst,critic review",
    "--roles=analyst,roles/critic review",
    "--roles=analyst,@critic review",
    "--roles=analyst,critic --roles=critic,analyst review",
    "--roles=analyst,critic",
  ]) expect(parseRequest(raw), raw).toBeUndefined();
});

test("agent count composes with review and research options without changing defaults", () => {
  expect(parseRequest("--agents=64 --board Compare designs")).toMatchObject({
    agents: 64, goal: "Compare designs", board: true, research: false, waves: Infinity,
  });
  expect(parseRequest("--persistent --agents=64 --waves=2 Compare designs")).toMatchObject({
    agents: 64, research: true, waves: 2,
  });
  expect(parseRequest("--waves=2 Compare designs")).toMatchObject({ research: false, waves: 2 });
  expect(parseRequest("--agents=2 Compare designs")?.agents).toBe(2);
  expect(parseRequest(`--agents=${Number.MAX_SAFE_INTEGER} Review`)?.agents).toBe(Number.MAX_SAFE_INTEGER);
  expect(parseRequest("Review")?.agents).toBeUndefined();
  expect(parseRequest("-- --agents=64 Review")).toMatchObject({ goal: "--agents=64 Review" });
  expect(parseRequest("-- --agents=64 Review")?.agents).toBeUndefined();
});

test("agent count rejects invalid numbers and role roster mismatches regardless of flag order", () => {
  const roles = ["analyst", ...Array(62).fill("reviewer"), "critic"];
  expect(parseRequest(`--roles=${roles.join(",")} --agents=64 Review`)?.roles).toEqual(roles);
  expect(parseRequest(`--agents=64 --roles=${roles.join(",")} Review`)?.roles).toEqual(roles);
  expect(parseRequest(`--roles=${roles.join(",")} Review`)?.roles).toEqual(roles);
  for (const raw of [
    "--agents Review", "--agents=0 Review", "--agents=1 Review", "--agents=-2 Review",
    "--agents=2.5 Review", "--agents=2e1 Review", "--agents=9007199254740992 Review",
    "--agents=2 --agents=2 Review", "--agents=64 --roles=analyst,critic Review",
    "--roles=analyst,reviewer,critic --agents=2 Review",
  ]) expect(parseRequest(raw), raw).toBeUndefined();
});

test("large review instructions require one enumerated roster, even in persistent research", () => {
  const plan = instructions(parseRequest("--agents=64 --persistent --waves=2 Review")!, []);
  expect(plan).toContain("exactly 64 discussion members independent focuses in the first wave");
  expect(plan).toContain("Later waves can resize.");
  expect(plan).toContain("one swarm tool call per wave with every member enumerated in the members array");
  expect(plan).toContain("not native scout or builder tasks");
  expect(plan).toContain("Research is required");
  const defaultPlan = instructions(parseRequest("Review")!, []);
  expect(defaultPlan).toContain("Seek out research when evidence can resolve uncertainty");
  expect(defaultPlan).toContain("Recruit more reviewers in a wave when the checks merit it");
});

test("planning applies the requested order without replacing the last blind reviewer", () => {
  const plan = instructions(parseRequest("--research --roles=critic,extractor,critic,analyst compare")!, []);
  expect(plan).toContain("exactly 4 discussion members independent focuses in every wave");
  expect(plan).toContain("1: critic, 2: extractor, 3: critic, 4: analyst");
  expect(plan).toContain("do not supply role fields on members");
  expect(plan).toContain("They have no tools");
  expect(plan).toContain("the last makes an independent blind assessment");
  expect(plan).not.toContain('"members":[');
});

test("native builder and scout batches each require top-level intent and context", () => {
  const builder = instructions(parseRequest("implement a fix")!, ["task"]);
  const scout = instructions(parseRequest("--research --read-only compare")!, ["task"]);
  expect(builder).toMatch(/swarm-builder[\s\S]+top-level `i`[^\n]+`context`[^\n]+strings/);
  expect(scout).toMatch(/swarm-web[^\n]+swarm-project[^\n]+top-level `i`[^\n]+`context`[^\n]+strings/);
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

const scoutTask = { agent: "swarm-project" };
const buildTask = { agent: "swarm-builder", task: "Implement the fixture." };
test("native team updates separate a running tool, a failed job and an unconfirmed patch", () => {
  const feed: Event[] = [];
  const job = { id: "j", type: "task", agentId: "Scout", status: "running", label: "private" };
  const ctx = { setInterval: () => 1, clearTimer() {}, getAsyncJobSnapshot: () => ({ running: [job], recent: [] }) } as unknown as ExtensionContext;
  const team = new Activity(ctx, { id: "local", emit: event => feed.push(event), close() {} });
  team.admit("a", [scoutTask]);
  team.update("a", { progress: [{ agent: "swarm-project", id: "Scout", status: "running", currentTool: "read" }], async: { jobId: "j" } }, true);
  job.status = "failed";
  team.refresh();
  team.admit("b", [buildTask]);
  team.update("b", { results: [{ agent: "swarm-builder", id: "Build", status: "completed", isolated: true, exitCode: 0, hasRootChanges: true }] }, true);
  expect(feed.filter(item => item.kind === "state").map(item => item.state)).toEqual(["running", "failed", "complete"]);
  expect(feed.at(-2)?.text).toBe("Task completed · patch produced; integration unconfirmed");
  expect(feed.at(-1)?.kind).toBe("error");
  expect(JSON.stringify(feed)).not.toContain("private");
  expect(team.pending).toBe(false);
  expect(team.completedBatches).toBe(0);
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
  team.admit("foreground", [buildTask]);
  team.update("foreground", { progress: [{ id: "Build", agent: "swarm-builder", status: "running" }] }, true);
  team.admit("detached", [scoutTask]);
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
  expect(team.completedBatches).toBe(0);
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
  team.admit("owned", [scoutTask, scoutTask]);
  team.update("owned", { async: { jobId: owned.id, jobIds: [owned.id, finished.id] } }, true);
  team.admit("foreground", [buildTask]);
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
  expect(team.completedBatches).toBe(0);
});

test("only settled, successful native results credit one batch, even after a failed batch", () => {
  const feed: Event[] = [];
  const team = new Activity({} as ExtensionContext, { id: "local", emit: event => feed.push(event), close() {} });
  const scout = { agent: "swarm-project", id: "Scout", status: "completed" };
  const other = { agent: "swarm-project", id: "Other", exitCode: 0 };

  team.update("Foreign", { results: [other] }, true);
  team.admit("Empty", [scoutTask]);
  team.update("Empty", undefined, true);
  team.admit("Unconfirmed", [scoutTask]);
  team.update("Unconfirmed", { progress: [scout] }, true);
  team.admit("Queued", [scoutTask]);
  team.update("Queued", { results: [{ ...other, status: "pending" }] }, true);
  team.admit("Unsettled", [scoutTask, scoutTask]);
  team.update("Unsettled", { progress: [{ ...scout, status: "running" }], results: [other] }, true);
  expect(team.completedBatches).toBe(0);
  expect(team.pending).toBe(false);
  expect(team.work(true).map(batch => batch.state)).toEqual(Array(4).fill("incomplete"));

  team.admit("Failed", [scoutTask, scoutTask]);
  team.update("Failed", { progress: [scout] }, false);
  team.update("Failed", { results: [other, { ...scout, exitCode: 1 }] }, true);
  expect(team.completedBatches).toBe(0);
  expect(team.failed).toBe(true);
  expect(feed.at(-1)).toMatchObject({ from: "Scout", state: "failed" });

  team.admit("Completed", [scoutTask, scoutTask]);
  team.update("Completed", { progress: [scout] }, false);
  expect(team.completedBatches).toBe(0);
  const results = { results: [{ ...scout, exitCode: 0 }, other] };
  team.update("Completed", results, true);
  expect(team.completedBatches).toBe(1);
  expect(team.admit("Completed", [scoutTask])).toContain("Duplicate");
  team.update("Completed", results, true);
  expect(team.completedBatches).toBe(1);
});

test("native async credit waits for every owned job and the final tool result", () => {
  const jobs = [
    { id: "one", type: "task", status: "completed" },
    { id: "two", type: "task", status: "running" },
    { id: "early", type: "task", status: "completed" },
    { id: "builder", type: "task", status: "completed" },
    { id: "late-error", type: "task", status: "running", agentId: "Scout" },
  ];
  const feed: Event[] = [];
  const ctx = {
    getAsyncJobSnapshot: () => ({ running: [], recent: jobs }),
    setInterval: () => 1, clearTimer() {},
  } as unknown as ExtensionContext;
  const team = new Activity(ctx, { id: "local", emit: event => feed.push(event), close() {} });
  team.admit("First", [scoutTask, scoutTask]);
  team.update("First", { async: { jobId: "one", jobIds: ["one", "two"] } }, true);
  expect(team.completedBatches).toBe(0);
  expect(team.pending).toBe(true);
  jobs[1].status = "completed";
  team.refresh();
  expect(team.completedBatches).toBe(1);
  expect(team.pending).toBe(false);
  team.refresh();

  team.admit("FinalError", [scoutTask]);
  team.update("FinalError", { async: { jobId: "early" } }, false);
  expect(team.completedBatches).toBe(1);
  team.update("FinalError", undefined, true, true);
  expect(team.completedBatches).toBe(1);
  expect(team.failed).toBe(true);

  team.admit("DetachedBuilder", [buildTask]);
  team.update("DetachedBuilder", { async: { jobId: "builder" } }, true);
  expect(team.completedBatches).toBe(1);

  team.admit("JobError", [scoutTask]);
  team.update("JobError", {
    async: { jobId: "late-error" },
    results: [{ agent: "swarm-project", id: "Scout", exitCode: 0 }],
  }, true);
  expect(team.completedBatches).toBe(1);
  jobs[4].status = "failed";
  team.refresh();
  expect(team.completedBatches).toBe(1);
  expect(team.pending).toBe(false);
  expect(feed.at(-1)).toMatchObject({ from: "Scout", state: "failed" });
});

test("a primary receipt cannot settle a missing sibling or regress a running scout", () => {
  const feed: Event[] = [];
  const jobs = ["One", "Two", "Outside"].map(id => ({ id, agentId: id, type: "task", status: "running" }));
  const cancelled: string[] = [];
  const ctx = {
    getAsyncJobSnapshot: () => ({ running: jobs, recent: [] }), setInterval: () => 1, clearTimer() {},
    cancelAsyncJob: (id: string) => cancelled.push(id),
  } as unknown as ExtensionContext;
  const team = new Activity(ctx, { id: "local", emit: event => feed.push(event), close() {} });
  team.admit("batch", [scoutTask, scoutTask]);
  const progress = ["One", "Two"].map(id => ({ ...scoutTask, id, status: "pending" }));
  team.update("batch", { progress, async: { jobId: "One", state: "running" } }, true);
  team.update("batch", { progress: progress.map(row => ({ ...row, status: "running" })), async: { jobId: "One", state: "running" } }, false);
  team.update("batch", { progress, async: { jobId: "One", state: "running" } }, false);
  expect(team.work(true)[0].workers.map(row => row.state)).toEqual(["running", "running"]);
  jobs[0].status = "completed";
  team.refresh();
  expect(team.work(true)[0].workers.map(row => row.state)).toEqual(["complete", "running"]);
  expect(team.completedBatches).toBe(0);
  team.stop(true);
  expect(cancelled).toEqual([]);
  expect(feed.filter(event => event.from === "Two").map(event => event.state)).toEqual(["queued", "running", "cancelled"]);
});

test("explicit job IDs exclude a same-named job from cancellation", () => {
  const cancelled: string[] = [];
  const jobs = ["Scout", "Scout-2"].map(id => ({ id, agentId: "Scout", type: "task", status: "running" }));
  const ctx = {
    getAsyncJobSnapshot: () => ({ running: jobs, recent: [] }), setInterval: () => 1, clearTimer() {},
    cancelAsyncJob: (id: string) => cancelled.push(id),
  } as unknown as ExtensionContext;
  const team = new Activity(ctx, { id: "local", emit() {}, close() {} });
  team.admit("batch", [scoutTask]);
  team.update("batch", { progress: [{ ...scoutTask, id: "Scout", status: "running" }],
    async: { jobId: "Scout-2", jobIds: ["Scout-2"] } }, true);
  team.stop(true);
  expect(cancelled).toEqual(["Scout-2"]);
});

test("a suffixed primary owns its worker even when another live job has the unsuffixed ID", () => {
  const cancelled: string[] = [];
  const jobs = ["Scout", "Scout-2", "Sibling"].map(id => ({
    id, agentId: id === "Scout-2" ? "Scout" : id, type: "task", status: "running",
  }));
  const ctx = {
    getAsyncJobSnapshot: () => ({ running: jobs, recent: [] }), setInterval: () => 1, clearTimer() {},
    cancelAsyncJob: (id: string) => cancelled.push(id),
  } as unknown as ExtensionContext;
  const team = new Activity(ctx, { id: "local", emit() {}, close() {} });
  team.admit("batch", [scoutTask, scoutTask]);
  const progress = ["Scout", "Sibling"].map(id => ({ ...scoutTask, id, status: "running" }));
  team.update("batch", { progress, async: { jobId: "Scout-2" } }, true);
  team.stop(true);
  expect(cancelled).toEqual(["Scout-2"]);
});

test("fast native jobs report the actual unsuccessful assignment before any progress arrives", () => {
  const recent = [
    { id: "One-2", type: "task", agentId: "One", status: "completed" },
    { id: "Two", type: "task", agentId: "Two", status: "failed" },
  ];
  const ctx = { getAsyncJobSnapshot: () => ({ running: [], recent }) } as unknown as ExtensionContext;
  const feed: Event[] = [];
  const team = new Activity(ctx, { id: "local", emit: event => feed.push(event), close() {} });
  team.admit("batch", ["One", "Two"].map(name => ({ ...scoutTask, name })));
  team.update("batch", { async: { jobId: "One-2", jobIds: ["One-2", "Two"] } }, true);
  expect(team.work(true)[0].workers).toEqual([
    { name: "One", role: scoutTask.agent, state: "complete" },
    { name: "Two", role: scoutTask.agent, state: "failed" },
  ]);
  expect(feed.map(event => [event.from, event.state])).toEqual([["One", "complete"], ["Two", "failed"]]);
});

test("a snapshot-only primary and a progress-only sibling settle in the same refresh", () => {
  const recent = [{ id: "One", agentId: "One", type: "task", status: "completed" }];
  const ctx = { getAsyncJobSnapshot: () => ({ running: [], recent }) } as unknown as ExtensionContext;
  const team = new Activity(ctx, { id: "local", emit() {}, close() {} });
  team.admit("batch", ["One", "Two"].map(name => ({ ...scoutTask, name })));
  team.update("batch", { progress: [{ ...scoutTask, id: "Two", status: "completed" }] }, false);
  expect(team.completedBatches).toBe(0);
  team.update("batch", { async: { jobId: "One", state: "completed" } }, true);
  expect(team.pending).toBe(false);
  expect(team.failed).toBe(false);
  expect(team.completedBatches).toBe(1);
  expect(team.work(false)[0].workers.map(row => row.state)).toEqual(["complete", "complete"]);
});

test("a failed aggregate never overwrites the success of an evicted sibling", () => {
  const running = [{ id: "Bad", agentId: "Bad", type: "task", status: "running" }];
  const ctx = { getAsyncJobSnapshot: () => ({ running, recent: [] }), setInterval: () => 1, clearTimer() {} } as unknown as ExtensionContext;
  const team = new Activity(ctx, { id: "local", emit() {}, close() {} });
  team.admit("batch", [scoutTask, scoutTask]);
  team.update("batch", { async: { jobId: "Good", jobIds: ["Good", "Bad"], state: "failed" },
    progress: [{ ...scoutTask, id: "Good", status: "completed" }, { ...scoutTask, id: "Bad", status: "failed" }] }, true);
  team.refresh();
  running[0].status = "failed";
  team.refresh();
  expect(team.work(true)[0].workers.map(row => [row.name, row.state])).toEqual([["Good", "complete"], ["Bad", "failed"]]);
  expect(team.pending).toBe(false);
  expect(team.failed).toBe(true);
});

test("an ambiguous sibling stays unowned after the colliding task finishes and leaves history", () => {
  const cancelled: string[] = [];
  const running = ["Primary", "Sibling", "Sibling-2"].map(id => ({
    id, agentId: id === "Sibling-2" ? "Sibling" : id, type: "task", status: "running",
  }));
  const recent: typeof running = [];
  const ctx = {
    getAsyncJobSnapshot: () => ({ running, recent }), setInterval: () => 1, clearTimer() {},
    cancelAsyncJob: (id: string) => cancelled.push(id),
  } as unknown as ExtensionContext;
  const team = new Activity(ctx, { id: "local", emit() {}, close() {} });
  team.admit("batch", [scoutTask, scoutTask]);
  const progress = ["Primary", "Sibling"].map(id => ({ ...scoutTask, id, status: "running" }));
  team.update("batch", { progress, async: { jobId: "Primary" } }, true);
  recent.push({ ...running.pop()!, status: "completed" });
  team.refresh();
  recent.length = 0;
  team.stop(true);
  expect(cancelled).toEqual(["Primary"]);
});

test.each([false, true])("an evicted suffixed job is reconciled without overriding live work (cancel: %s)", cancel => {
  const running = [{ id: "Other", agentId: "Other", type: "task", status: "running" }];
  const cancelled: string[] = [];
  const ctx = { getAsyncJobSnapshot: () => ({ running, recent: [] }), setInterval: () => 1, clearTimer() {},
    cancelAsyncJob: (id: string) => cancelled.push(id) } as unknown as ExtensionContext;
  const team = new Activity(ctx, { id: "local", emit() {}, close() {} });
  team.admit("batch", [scoutTask, scoutTask]);
  const progress = ["Scout", "Other"].map(id => ({ ...scoutTask, id, status: "completed" }));
  team.update("batch", { progress, async: { jobId: "Scout-2", jobIds: ["Scout-2", "Other"], state: "completed" } }, true);
  expect(team.pending).toBe(true);
  expect(team.completedBatches).toBe(0);
  expect(team.work(true)[0].workers.find(row => row.name === "Other")?.state).toBe("running");
  if (cancel) {
    team.stop(true);
    expect(cancelled).toEqual(["Other"]);
    expect(team.work(false)[0].workers.find(row => row.name === "Other")?.state).toBe("cancelled");
    return;
  }
  running.length = 0;
  team.refresh();
  expect(team.pending).toBe(false);
  expect(team.completedBatches).toBe(1);
  expect(team.failed).toBe(false);
});

test.each([true, false])("only explicit native job IDs grant cancellation (full list received: %s)", full => {
  const cancelled: string[] = [];
  const jobs = ["Primary", "Sibling"].map(id => ({ id, agentId: id, type: "task", status: "running" }));
  const ctx = {
    getAsyncJobSnapshot: () => ({ running: jobs, recent: [] }), setInterval: () => 1, clearTimer() {},
    cancelAsyncJob: (id: string) => cancelled.push(id),
  } as unknown as ExtensionContext;
  const team = new Activity(ctx, { id: "local", emit() {}, close() {} });
  team.admit("batch", [scoutTask, scoutTask]);
  const progress = jobs.map(({ id }) => ({ ...scoutTask, id, status: "running" }));
  team.update("batch", { progress, async: { jobId: "Primary" } }, true);
  if (full) {
    jobs.push({ ...jobs[1], id: "Sibling-2" });
    team.update("batch", { progress, async: { jobId: "Primary", jobIds: ["Primary", "Sibling-2"] } }, false);
  }
  team.stop(true);
  expect(cancelled).toEqual(full ? ["Primary", "Sibling-2"] : ["Primary"]);
});

test("a named worker's terminal aggregate survives eviction of a differently named running job", () => {
  const jobs = [{ id: "job-2", agentId: "Scout", type: "task", status: "running" }];
  const ctx = { getAsyncJobSnapshot: () => ({ running: jobs, recent: [] }), setInterval: () => 1, clearTimer() {} } as unknown as ExtensionContext;
  const team = new Activity(ctx, { id: "local", emit() {}, close() {} });
  const details = (status: string) => ({ progress: [{ ...scoutTask, id: "Scout", status }], async: { jobId: "job-2", state: status } });
  team.admit("batch", [{ ...scoutTask, name: "Scout" }]);
  team.update("batch", details("running"), true);
  jobs.length = 0;
  team.update("batch", details("completed"), false);
  expect(team.completedBatches).toBe(1);
  expect(team.pending).toBe(false);
  expect(team.failed).toBe(false);
  expect(team.admit("next", [{ ...scoutTask, name: "Scout" }])).toBeUndefined();
});

test.each([true, false])("late worker rows keep ownership and recover early receipts (only primary: %s)", primaryOnly => {
  const jobs = [{ id: "One", agentId: "One", type: "task", status: "completed" }];
  const ctx = { getAsyncJobSnapshot: () => ({ running: jobs, recent: [] }), setInterval: () => 1, clearTimer() {} } as unknown as ExtensionContext;
  const team = new Activity(ctx, { id: "local", emit() {}, close() {} });
  const items = ["One", "Two"].map(name => ({ ...scoutTask, name }));
  team.admit("batch", items);
  const async = { jobId: "One", ...(!primaryOnly && { jobIds: ["One", "Two"] }) };
  team.update("batch", { async }, true);
  expect(team.pending).toBe(true);
  expect(team.admit("competing", [items[1]])).toContain("claimed");
  jobs[0] = { id: "Two", agentId: "Two", type: "task", status: "running" };
  team.update("batch", { async, progress: items.map(({ name, agent }) => ({
    id: name, agent, status: name === "One" ? "completed" : "running",
  })) }, false);
  expect(team.completedBatches).toBe(0);
  jobs[0].status = "completed";
  team.refresh();
  if (primaryOnly) {
    // A matching name on an unrelated completed job must not count.
    expect(team.completedBatches).toBe(0);
    team.update("batch", { async: { ...async, state: "completed" },
      progress: items.map(({ name, agent }) => ({ id: name, agent, status: "completed" })) }, false);
  }
  expect(team.completedBatches).toBe(1);
  expect(team.pending).toBe(false);
  expect(team.failed).toBe(false);
});

test("late aggregate receipts recover jobs evicted from recent history, without ignoring live failures", () => {
  const feed: Event[] = [];
  const jobs = [{ id: "Last", type: "task", agentId: "Last", status: "running" }];
  const ctx = { getAsyncJobSnapshot: () => ({ running: jobs, recent: [] }), setInterval: () => 1, clearTimer() {} } as unknown as ExtensionContext;
  const team = new Activity(ctx, { id: "local", emit: event => feed.push(event), close() {} });
  const ids = ["First", "Second", "Third", "Fourth", "Fifth", "Sixth", "Last"];
  const details = (state: string) => ({
    progress: ids.map(id => ({ ...scoutTask, id, status: state })), async: { jobId: ids[0], jobIds: ids, state },
  });
  team.admit("batch", ids.map(() => scoutTask));
  team.update("batch", details("running"), true);
  team.update("batch", details("completed"), false);
  expect(team.pending).toBe(true);
  jobs[0].status = "failed";
  team.refresh();
  expect(team.pending).toBe(false);
  expect(team.completedBatches).toBe(0);
  expect(team.failed).toBe(true);
  expect(feed.findLast(event => event.from === "Last")?.state).toBe("failed");
  jobs.length = 0;
  team.admit("fresh", ids.map(() => scoutTask));
  team.update("fresh", details("running"), true);
  team.update("fresh", details("completed"), false);
  expect(team.completedBatches).toBe(1);
});

test("work claims are atomic, release at settlement and expose missing owners without private tickets", () => {
  const team = new Activity({} as ExtensionContext, { id: "local", emit() {}, close() {} });
  const one = { ...buildTask, name: "Schema" };
  const two = { ...buildTask, name: "Reader", task: "Different confidential ticket." };
  expect(team.admit("a", [one], "private")).toBeUndefined();
  expect(team.admit("b", [two, { ...one, name: "Renamed" }], "private")).toContain("claimed");
  expect(team.admit("c", [two])).toBeUndefined();
  expect(team.admit("d", [{ ...scoutTask, name: "reader" }])).toContain("claimed");
  expect(JSON.stringify(team.work(true))).not.toMatch(/private|confidential|Implement/);
  team.update("a", { results: [{ ...one, id: one.name, isolated: true, exitCode: 0 }] }, true, false, () => true);
  team.update("c", { results: [] }, true);
  expect(team.work(true)).toMatchObject([{ state: "incomplete", assigned: ["Reader"], expected: 1 }]);
  expect(team.work(false)[0].batchPatch).toBe("applied, not verified");
  expect(team.admit("retry", [one, two])).toBeUndefined();
  const result = { ...one, id: one.name, isolated: true, exitCode: 0 };
  team.update("retry", { results: [result, result] }, true, false, () => true);
  expect(team.completedBatches).toBe(1);
  expect(team.work(true).at(-1)).toMatchObject({ state: "incomplete", assigned: ["Schema", "Reader"] });
});
test("isolated native results need confirmed integration before earning batch credit", () => {
  const team = new Activity({} as ExtensionContext, { id: "local", emit() {}, close() {} });
  const details = { results: [{ agent: "swarm-builder", id: "Build", isolated: true, hasRootChanges: true, exitCode: 0 }] };
  team.admit("Unconfirmed", [buildTask]);
  team.update("Unconfirmed", details, true, false, () => false);
  expect(team.completedBatches).toBe(0);
  team.admit("Applied", [buildTask]);
  team.update("Applied", details, true, false, () => true);
  expect(team.completedBatches).toBe(1);
  expect(team.pending).toBe(false);
});
