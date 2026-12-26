import { expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionContext, SubagentLifecyclePayload } from "@oh-my-pi/pi-coding-agent";
import { Activity, installActivity, isTrackedLead } from "../extensions/lib/activity";
import type { Event } from "../extensions/lib/swarm-engine";

const scout = "swarm-project";
const roster = ["ScoutA", "ScoutB"].map(name => ({ agent: scout, name }));

function fixture() {
  const events: Event[] = [];
  const snapshot = {
    running: [] as { id: string; type: string; agentId?: string; status: string }[],
    recent: [] as { id: string; type: string; agentId?: string; status: string }[],
  };
  const cancelled: string[] = [];
  const ctx = {
    agent: { kind: "main", id: "Main", name: "main", depth: 0 },
    getAsyncJobSnapshot: () => snapshot,
    cancelAsyncJob: (id: string) => { cancelled.push(id); return true; },
    setInterval: () => 1,
    clearTimer() {},
  } as unknown as ExtensionContext;
  const settled: string[] = [];
  const activity = new Activity(ctx, { id: "local", emit: event => events.push(event), close() {} }, role => settled.push(role));
  return { activity, events, snapshot, ctx, cancelled, settled };
}

test("a successful aggregate cannot credit a second receipt for the same worker", () => {
  const { activity, events, snapshot } = fixture();
  snapshot.recent.push(
    { id: "ScoutA", type: "task", agentId: "scouta", status: "completed" },
    { id: "ScoutA-2", type: "task", agentId: "scouta", status: "completed" },
  );
  activity.admit("batch", roster);
  activity.update("batch", { async: { jobId: "ScoutA", jobIds: ["ScoutA", "ScoutA-2"], state: "completed" } }, true);

  expect(activity.completedBatches).toBe(0);
  expect(activity.work(true)).toEqual([{
    state: "incomplete", expected: 2, assigned: ["ScoutA", "ScoutB"],
    workers: [{ name: "ScoutA", role: scout, state: "complete" }],
  }]);
  expect(events.find(event => event.kind === "error")?.text).toContain("1 native task outcome(s) unconfirmed");
  expect(activity.admit("retry", [roster[1]])).toBeUndefined();
});

test("a result cannot substitute an unexpected name or role for an assignment", () => {
  const { activity, events } = fixture();
  activity.admit("batch", roster);
  activity.update("batch", { results: [
    { id: "scouta", agent: scout, exitCode: 0 },
    { id: "ScoutB", agent: "swarm-web", exitCode: 0 },
    { id: "Unassigned", agent: scout, exitCode: 0 },
  ] }, true);

  expect(activity.completedBatches).toBe(0);
  expect(activity.work(true)[0]).toMatchObject({
    state: "incomplete", workers: [{ name: "scouta", role: scout, state: "complete" }],
  });
  expect(events.find(event => event.kind === "error")?.text).toContain("1 native task outcome(s) unconfirmed");
});

test("evicted receipts release a terminal batch as incomplete and preserve reported sibling success", () => {
  const { activity, snapshot } = fixture();
  snapshot.running.push({ id: "ScoutA-2", agentId: "ScoutA", type: "task", status: "running" });
  activity.admit("batch", roster);
  activity.update("batch", {
    async: { jobId: "ScoutA-2", state: "completed" },
    progress: [{ id: "ScoutA", agent: scout, status: "completed" }],
  }, true);
  expect(activity.pending).toBe(true);
  expect(activity.admit("contending", [roster[1]])).toContain("claimed");

  snapshot.running.length = 0;
  activity.refresh();
  expect(activity.work(true)[0]).toMatchObject({
    state: "incomplete", workers: [{ name: "ScoutA", role: scout, state: "complete" }],
  });
  expect(activity.completedBatches).toBe(0);
  expect(activity.admit("retry", [roster[1]])).toBeUndefined();
});

test.each([true, false])("a matching final result settles after eviction (result first: %s)", resultFirst => {
  const { activity, snapshot } = fixture();
  snapshot.running.push({ id: "ScoutA-2", agentId: "ScoutA", type: "task", status: "running" });
  activity.admit("batch", [roster[0]]);
  activity.update("batch", { async: { jobId: "ScoutA-2" } }, true);
  const finish = () => activity.update("batch", { results: [{ id: "scouta", agent: scout, exitCode: 0 }] }, true);
  if (resultFirst) finish();
  expect(activity.pending).toBe(true);
  snapshot.running.length = 0;
  activity.refresh();
  if (!resultFirst) {
    expect(activity.pending).toBe(true);
    finish();
  }
  expect(activity.pending).toBe(false);
  expect(activity.completedBatches).toBe(1);
  expect(activity.admit("next", [roster[0]])).toBeUndefined();
});

test("a sibling failure delivered after the launch receipt is retained", () => {
  const { activity, events, snapshot } = fixture();
  snapshot.recent.push({ id: "ScoutA-2", agentId: "ScoutA", type: "task", status: "completed" });
  activity.admit("batch", roster);
  activity.update("batch", { async: { jobId: "ScoutA-2" } }, true);
  activity.update("batch", { results: [{ id: "ScoutB", agent: scout, exitCode: 1 }] }, true);

  expect(activity.pending).toBe(false);
  expect(activity.completedBatches).toBe(0);
  expect(activity.work(true)[0].workers).toEqual([
    { name: "ScoutA", role: scout, state: "complete" },
    { name: "ScoutB", role: scout, state: "failed" },
  ]);
  expect(events.at(-1)).toMatchObject({ from: "ScoutB", state: "failed" });
});

test("admission checks for settled jobs before rejecting a reused work claim", () => {
  const { activity, snapshot } = fixture();
  const job = { id: "ScoutA-2", agentId: "scouta", type: "task", status: "running" };
  snapshot.running.push(job);
  activity.admit("batch", [roster[0]]);
  activity.update("batch", { async: { jobId: job.id } }, true);
  expect(activity.admit("competing", [roster[0]])).toContain("claimed");

  snapshot.recent.push({ ...snapshot.running.pop()!, status: "completed" });
  expect(activity.admit("retry", [roster[0]])).toBeUndefined();
  expect(activity.completedBatches).toBe(1);
  expect(activity.work(true)).toMatchObject([{ state: "active", assigned: ["ScoutA"] }]);
});

test("a failed aggregate retains batch-level failure after a late success update", () => {
  const { activity, events, snapshot } = fixture();
  const job = { id: "ScoutA-2", agentId: "scouta", type: "task", status: "running" };
  snapshot.running.push(job);
  activity.admit("batch", [roster[0]]);
  activity.update("batch", { async: { jobId: job.id, state: "failed" } }, true);
  snapshot.recent.push({ ...snapshot.running.pop()!, status: "completed" });
  activity.update("batch", { async: { jobId: job.id, state: "completed" } }, false);

  expect(activity.work(true)[0]).toMatchObject({
    state: "incomplete", workers: [{ name: "ScoutA", role: scout, state: "complete" }],
  });
  expect(events.at(-1)).toMatchObject({ kind: "error", text: "Native task batch failed; inspect the OMP result." });
});

function runtime(ctx: ExtensionContext, activity?: Activity, completed?: () => void) {
  const handlers = new Map<string, (event: object, ctx: ExtensionContext) => void>();
  const events = new Map<string, (data: unknown) => void>();
  installActivity({
    on: (event: string, handler: (event: object, ctx: ExtensionContext) => void) => { handlers.set(event, handler); },
    events: { on: (channel: string, listener: (data: unknown) => void) => { events.set(channel, listener); } },
  } as unknown as ExtensionAPI, () => activity, () => false, completed);
  return {
    spawn: (agent: string, parentToolCallId: string) => handlers.get("before_subagent_spawn")?.({
      agent, parentToolCallId, invocationKind: "task", itemIndex: 0,
    }, ctx),
    lifecycle: (id: string, agent: string, parentToolCallId: string, status: SubagentLifecyclePayload["status"], sessionFile?: string) =>
      events.get("task:subagent:lifecycle")?.({
        id, agent, parentToolCallId, status, sessionFile, index: 0, agentSource: "project",
        description: "PRIVATE TASK TEXT",
      }),
    progress: (id: string, agent: string, parentToolCallId: string, status: string) =>
      events.get("task:subagent:progress")?.({ parentToolCallId, agent, progress: { id, status } }),
    startTask: (toolCallId: string, agent: string) =>
      handlers.get("tool_execution_start")?.({ toolCallId, toolName: "task", args: { agent } }, ctx),
    receipt: (toolCallId: string, details?: object, isError = false) =>
      handlers.get("tool_result")?.({ toolCallId, toolName: "task", details, isError, content: [] }, ctx),
  };
}

function leadRuntime(id: string, role: string, sessionFile: string) {
  const jobs = fixture();
  const ctx = {
    ...jobs.ctx, agent: { kind: "sub", name: role, id, parentId: "Main", depth: 1 },
    sessionManager: { getSessionFile: () => sessionFile, getSessionId: () => sessionFile },
  } as unknown as ExtensionContext;
  const completions: string[] = [];
  return { ...jobs, ctx, completions, bus: runtime(ctx, undefined, () => completions.push("completed")) };
}

test.each(["", "-open"])("native %s specialist lifecycles are scoped to the admitted lead and settle separately", suffix => {
  const { activity, ctx, events, settled } = fixture();
  const leadRole = `wide-research${suffix}`;
  const scoutRole = `project-scout${suffix}`;
  const criticRole = `research-critic${suffix}`;
  const root = runtime(ctx, activity);
  const lead = leadRuntime("Lead-2", leadRole, "native-session-one");
  const other = leadRuntime("Lead-2", leadRole, "another-native-session");

  activity.admit("root", [{ agent: leadRole, name: "Lead" }]);
  root.spawn(leadRole, "root");
  root.lifecycle("Stranger", leadRole, "unrelated-call", "started", "unrelated-session");
  root.lifecycle("Lead-2", leadRole, "root", "started", "native-session-one");
  expect(isTrackedLead(lead.ctx)).toBe(true);
  expect(isTrackedLead(other.ctx)).toBe(false);
  other.bus.spawn(scoutRole, "other");
  other.bus.lifecycle("Lead-2.Unrelated", scoutRole, "other", "completed");

  lead.bus.spawn(scoutRole, "specialists");
  lead.bus.spawn(criticRole, "specialists");
  lead.bus.lifecycle("Lead-2.Unrelated", scoutRole, "unrelated-call", "completed");
  lead.bus.lifecycle("DifferentLead.False", scoutRole, "specialists", "completed");
  lead.bus.lifecycle("Lead-2.Match.False", scoutRole, "specialists", "completed");
  lead.bus.lifecycle("Lead-2.WrongMode", suffix ? "project-scout" : "project-scout-open", "specialists", "completed");
  lead.bus.lifecycle("Lead-2.Reader", scoutRole, "specialists", "started");
  lead.bus.progress("Lead-2.Reader", scoutRole, "specialists", "completed");
  expect(activity.completedWorkers).toBe(0);
  expect(activity.work(true)[0].workers).toEqual([
    { name: "Lead-2", role: leadRole, state: "running" },
    { name: "Lead-2.Reader", role: scoutRole, state: "running" },
  ]);
  lead.bus.lifecycle("Lead-2.Reader", scoutRole, "specialists", "completed");
  lead.bus.lifecycle("Lead-2.Reader", scoutRole, "specialists", "completed");
  expect(activity.missingFanout).toBe(true);
  lead.bus.lifecycle("Lead-2.Check", criticRole, "specialists", "completed");
  expect(activity.missingFanout).toBe(false);
  expect(activity.completedWorkers).toBe(2);
  expect(lead.completions).toHaveLength(2);
  expect(other.completions).toHaveLength(0);
  expect(activity.pending).toBe(true);

  root.lifecycle("Lead-2", leadRole, "root", "completed", "native-session-one");
  expect(isTrackedLead(lead.ctx)).toBe(false);
  expect(activity.pending).toBe(true);
  root.receipt("root", { results: [{ id: "Lead-2", agent: leadRole, index: 0, exitCode: 0 }] });
  expect(activity.pending).toBe(false);
  expect(activity.completedBatches).toBe(1);
  expect(settled).toEqual([scoutRole, criticRole]);
  expect(events.find(event => event.from === "Lead-2.Reader")).toMatchObject({
    kind: "state", role: scoutRole, state: "running", text: "Task running · parent Lead-2",
  });
  expect(JSON.stringify(events)).not.toMatch(/PRIVATE TASK TEXT|Unrelated|Stranger|native-session-one|False|WrongMode/);
});

test("a specialist failure is visible and another lead's success does not satisfy the pair", () => {
  const { activity, ctx, events, settled } = fixture();
  const root = runtime(ctx, activity);
  for (const name of ["One", "Two"]) {
    const leadRole = "wide-research";
    const lead = leadRuntime(name, leadRole, `session-${name}`);
    activity.admit(name, [{ agent: leadRole, name }]);
    root.spawn(leadRole, name);
    root.lifecycle(name, leadRole, name, "started", `session-${name}`);
    lead.bus.spawn("web-scout", "web");
    lead.bus.spawn("research-critic", "review");
    lead.bus.lifecycle(`${name}.Scout`, "web-scout", "web", "completed");
    lead.bus.lifecycle(`${name}.Critic`, "research-critic", "review", name === "One" ? "completed" : "failed");
    root.receipt(name, { results: [{ id: name, agent: leadRole, index: 0, exitCode: 0 }] });
  }
  expect(activity.completedWorkers).toBe(3);
  expect(activity.completedBatches).toBe(1);
  expect(activity.missingFanout).toBe(true);
  expect(activity.failed).toBe(true);
  expect(settled).toEqual(["web-scout", "research-critic", "web-scout"]);
  expect(events.find(event => event.from === "Two.Critic")).toMatchObject({ state: "failed", text: "Task failed · parent Two" });
});

test("a final lead receipt cancels an owned queued specialist before first native progress", () => {
  const { activity, ctx, events } = fixture();
  const root = runtime(ctx, activity);
  const lead = leadRuntime("Root", "wide-research", "queued-run");
  activity.admit("root", [{ agent: "wide-research", name: "Root" }]);
  root.spawn("wide-research", "root");
  root.lifecycle("Root", "wide-research", "root", "started", "queued-run");
  lead.bus.receipt("nested", {
    async: { jobId: "owned-child-job", jobIds: ["owned-child-job", "mixed-unrelated"] },
    progress: [
      { id: "Root.Read", agent: "web-scout", status: "pending" },
      { id: "Root.Unrelated", agent: "task", status: "pending" },
    ],
  });
  lead.snapshot.running.push(
    { id: "owned-child-job", type: "task", agentId: "Root.Read", status: "running" },
    { id: "mixed-unrelated", type: "task", agentId: "Root.Unrelated", status: "running" },
    { id: "other-job", type: "task", agentId: "Root.Read", status: "running" },
  );
  root.receipt("root", { results: [{ id: "Root", agent: "wide-research", exitCode: 0 }] });

  expect(lead.cancelled).toEqual(["owned-child-job"]);
  expect(activity.pending).toBe(false);
  expect(activity.completedBatches).toBe(0);
  expect(events.filter(event => event.from === "Root.Read").map(event => event.state)).toEqual(["queued", "failed"]);
  expect(events.some(event => event.from === "Root.Unrelated")).toBe(false);
});

test.each([true, false])("a later frame-less dispatch failure cannot be hidden by the earlier pair (tool error: %s)", toolError => {
  const { activity, ctx, events } = fixture();
  const root = runtime(ctx, activity);
  const lead = leadRuntime("Root", "wide-research", "failed-run");
  activity.admit("root", [{ agent: "wide-research", name: "Root" }]);
  root.spawn("wide-research", "root");
  root.lifecycle("Root", "wide-research", "root", "started", "failed-run");
  lead.bus.spawn("web-scout", "scout");
  lead.bus.spawn("research-critic", "critic");
  lead.bus.lifecycle("Root.Scout", "web-scout", "scout", "completed");
  lead.bus.lifecycle("Root.Critic", "research-critic", "critic", "completed");
  expect(activity.missingFanout).toBe(false);
  lead.bus.startTask("late", "project-scout");
  if (toolError) lead.bus.receipt("late", undefined, true);
  else lead.bus.receipt("late", { results: [{ id: "Root.Late", agent: "project-scout", exitCode: 1 }] });
  root.receipt("root", { results: [{ id: "Root", agent: "wide-research", exitCode: 0 }] });

  expect(activity.completedWorkers).toBe(2);
  expect(activity.completedBatches).toBe(0);
  expect(activity.failed).toBe(true);
  expect(lead.completions).toHaveLength(2);
  expect(events.some(event => toolError ? event.kind === "error" && event.from === "Root" :
    event.from === "Root.Late" && event.state === "failed")).toBe(true);
});

test("equally named overlapping leads retain their independent native launch identities", () => {
  const first = fixture(), second = fixture();
  const firstLead = leadRuntime("Same", "wide-research", "root-session-one");
  const secondLead = leadRuntime("Same", "wide-research", "root-session-two");
  const one = runtime(first.ctx, first.activity), two = runtime(second.ctx, second.activity);
  for (const [owner, bus, file] of [[first.activity, one, "root-session-one"], [second.activity, two, "root-session-two"]] as const) {
    owner.admit("root", [{ agent: "wide-research", name: "Same" }]);
    bus.spawn("wide-research", "root");
    bus.lifecycle("Same", "wide-research", "root", "started", file);
  }
  expect(isTrackedLead(firstLead.ctx)).toBe(true);
  expect(isTrackedLead(secondLead.ctx)).toBe(true);
  first.activity.stop(true);
  expect(isTrackedLead(firstLead.ctx)).toBe(false);
  expect(isTrackedLead(secondLead.ctx)).toBe(true);
  second.activity.stop(true);
});

test.each([true, false])("cancellation uses only owned native job receipts (explicit stop: %s)", stop => {
  const { activity, snapshot, ctx, events, cancelled } = fixture();
  const root = runtime(ctx, activity);
  const lead = leadRuntime("Root", "wide-research", "cancel-run");
  activity.admit("root", [{ agent: "wide-research", name: "Root" }]);
  root.spawn("wide-research", "root");
  root.lifecycle("Root", "wide-research", "root", "started", "cancel-run");
  lead.bus.receipt("nested", { async: { jobId: "owned-child-job" } });
  lead.bus.spawn("web-scout", "nested");
  lead.bus.lifecycle("Root.Read", "web-scout", "nested", "started");
  lead.snapshot.running.push(
    { id: "owned-child-job", type: "task", agentId: "Root.Read", status: "running" },
    { id: "separate-job", type: "task", agentId: "Root.Read", status: "running" },
  );
  if (stop) {
    snapshot.running.push({ id: "owned-lead-job", type: "task", agentId: "Root", status: "running" });
    root.receipt("root", { async: { jobId: "owned-lead-job" } });
    activity.stop(true);
  } else {
    root.receipt("root", { results: [{ id: "Root", agent: "wide-research", exitCode: 1, aborted: true }] });
  }

  expect(cancelled).toEqual(stop ? ["owned-lead-job"] : []);
  expect(lead.cancelled).toEqual(["owned-child-job"]);
  expect(isTrackedLead(lead.ctx)).toBe(false);
  expect(events.at(-1)).toMatchObject({ from: "Root.Read", state: "cancelled" });
  expect(activity.completedWorkers).toBe(0);
});

const nativeTest = process.env.SWARM_NATIVE_SMOKE === "1" ? test : test.skip;
nativeTest.each(["local", "offloaded", "unrelated"])("native OMP scopes the lead's nested lifecycles (%s)", async mode => {
  const offload = mode !== "local";
  const tracked = mode !== "unrelated";
  const dir = await mkdtemp(join(tmpdir(), "swarm-activity-native-"));
  const repo = join(dir, "repo");
  const agents = join(repo, ".omp/agents");
  const report = join(dir, "activity.json");
  const specialistReport = join(dir, "specialist-count");
  const probe = join(dir, "probe.ts");
  const calls: string[] = [];
  let holders = 0;
  const holding = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    async fetch(request) {
      const { model, messages } = await request.json() as {
        model: string; messages: { role: string; content?: unknown; tool_call_id?: string }[];
      };
      calls.push(model);
      const seen = (id: string) => messages.some(message => message.tool_call_id === id);
      const assignment = (agent: string, name: string) => ({
        agent, name, task: `Fixture assignment for ${name}`, solutionSpace: "Use the deterministic loopback fixture.",
      });
      const task = (id: string, args: object) => ({ tool_calls: [{
        index: 0, id, type: "function", function: { name: "task", arguments: JSON.stringify(args) },
      }] });
      if (model === "holder") {
        if (++holders === 8) holding.resolve();
        await release.promise;
      }
      if (offload && model === "parent" && seen("occupy") && !seen("root_lead")) await holding.promise;
      if (offload && model === "parent" && seen("root_lead")) release.resolve();
      const delta = model === "parent" && offload && !seen("occupy") ? task("occupy", {
        context: "Unrelated native agents occupy the main worker slots.",
        tasks: Array.from({ length: 8 }, (_, index) => assignment("fixture-holder", `Holder${index + 1}`)),
      }) : model === "parent" && !seen("root_lead") ? task("root_lead", assignment("wide-research-open", "Lead")) :
        model === "lead" && !seen("nested_scout") ? task("nested_scout", assignment("web-scout-open", "Reader")) :
        model === "lead" && !seen("nested_critic") ? task("nested_critic", assignment("research-critic-open", "Critic")) :
        { content: `Finished ${model} fixture.` };
      const chunk = { id: "activity-fixture", object: "chat.completion.chunk", created: 1, model,
        choices: [{ index: 0, delta: { role: "assistant", ...delta }, finish_reason: "tool_calls" in delta ? "tool_calls" : "stop" }] };
      return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, { headers: { "Content-Type": "text/event-stream" } });
    },
  });
  try {
    await mkdir(agents, { recursive: true });
    const definitions = [
      ["wide-research-open", "lead", "task", true],
      ["web-scout-open", "scout", "read", true],
      ["research-critic-open", "critic", "read", true],
      ["fixture-holder", "holder", "read", false],
    ];
    await Promise.all([
      ...definitions.map(([name, model, tools, blocking]) => writeFile(join(agents, `${name}.md`),
        `---\nname: ${name}\ndescription: Native activity fixture ${name}\nmodel: fixture/${model}\ntools: ${tools}\nblocking: ${blocking}\n---\nReturn the fixture result.\n`)),
      writeFile(join(dir, "models.yml"), JSON.stringify({ providers: { fixture: {
        type: "litellm", baseUrl: `${server.url}v1`, api: "openai-completions", apiKey: "fixture-key",
        models: ["parent", "lead", "scout", "critic", "holder"].map(id => ({ id, name: id, reasoning: false, contextWindow: 128000, maxTokens: 4096 })),
      } } })),
      writeFile(join(dir, "config.yml"), JSON.stringify({
        modelRoles: { default: "fixture/parent" }, tools: { approvalMode: "yolo" },
        async: { enabled: true }, task: { batch: true, maxConcurrency: 12, maxRecursionDepth: 3, completionProbe: false, workerThreads: 1 },
        memory: { backend: "off" }, autolearn: { enabled: false },
      })),
      writeFile(probe, `
import { isMainThread } from "node:worker_threads";
import { Activity, installActivity, isTrackedLead } from ${JSON.stringify(join(import.meta.dir, "../extensions/lib/activity.ts"))};
const nativeFetch = globalThis.fetch;
globalThis.fetch = Object.assign((url, init) => {
  if (String(url?.url ?? url) !== ${JSON.stringify(`${server.url}v1/chat/completions`)}) throw new Error("External fixture request refused");
  return nativeFetch(url, init);
}, nativeFetch);
export default function probe(pi) {
  let activity, specialistCompletions = 0;
  const events = [], settled = [];
  pi.on("tool_call", (event, ctx) => {
    if (event.toolName !== "task") return;
    if (ctx.agent.kind === "main") {
      if (!${tracked} || event.input.agent !== "wide-research-open") return;
      activity ??= new Activity(ctx, { id: "native-fixture", emit: event => events.push(event), close() {} }, role => settled.push(role));
      const refusal = activity.admit(event.toolCallId, [event.input]);
      if (refusal) return { block: true, reason: refusal };
    } else if (isTrackedLead(ctx) !== ${tracked} || isMainThread === ${offload}) {
      return { block: true, reason: \`Native lead not tracked on expected thread (tracked=\${isTrackedLead(ctx)}, main=\${isMainThread})\` };
    }
  });
  installActivity(pi, ctx => ctx.agent.kind === "main" ? activity : undefined, () => false, () => { specialistCompletions++; });
  pi.on("agent_end", async (_event, ctx) => {
    if (ctx.agent.name === "wide-research-open") await Bun.write(${JSON.stringify(specialistReport)}, String(specialistCompletions));
    if (ctx.agent.kind !== "main" || !activity) return;
    await Bun.write(${JSON.stringify(report)}, JSON.stringify({
      workers: activity.completedWorkers, batches: activity.completedBatches,
      missingFanout: activity.missingFanout, pending: activity.pending, events, settled,
    }));
  });
}
`),
    ]);
    const child = Bun.spawn([
      "omp", "--no-session", "--no-title", "--no-context-files", "--no-skills", "--no-rules", "--no-extensions",
      "-e", probe, "--no-prewalk", "--no-lsp", "--no-judge", "--no-spotlight", "--model", "fixture/parent",
      "--wait-async", "-p", "Run the nested activity fixture.",
    ], {
      cwd: repo, stdin: "ignore", stdout: "pipe", stderr: "pipe", signal: AbortSignal.timeout(10_000),
      env: { HOME: dir, PATH: process.env.PATH, PI_CODING_AGENT_DIR: dir, OMP_LOCAL_AUTH: "1" },
    });
    const [exit, stdout, stderr] = await Promise.all([child.exited, child.stdout.text(), child.stderr.text()]);
    const diagnostic = `${JSON.stringify(calls)}\n${stdout}\n${stderr}`;
    expect(exit, diagnostic).toBe(0);
    expect(calls, diagnostic).toEqual(expect.arrayContaining(["parent", "lead", "scout", "critic"]));
    expect(await readFile(specialistReport, "utf8"), diagnostic).toBe(tracked ? "2" : "0");
    if (!tracked) {
      expect(await Bun.file(report).exists(), diagnostic).toBe(false);
      return;
    }
    const outcome = JSON.parse(await readFile(report, "utf8"));
    expect(outcome, diagnostic).toMatchObject({
      workers: 2, batches: 1, missingFanout: false, pending: false,
      settled: ["web-scout-open", "research-critic-open"],
    });
    expect(outcome.events.some((event: Event) => event.from.startsWith("Holder")), diagnostic).toBe(false);
    expect(outcome.events, diagnostic).toEqual(expect.arrayContaining([
      expect.objectContaining({ from: "Lead.Reader", state: "running", text: expect.stringContaining("parent Lead") }),
      expect.objectContaining({ from: "Lead.Reader", state: "complete", role: "web-scout-open" }),
      expect.objectContaining({ from: "Lead.Critic", state: "complete", role: "research-critic-open" }),
    ]));
  } finally {
    release.resolve();
    server.stop(true);
    await rm(dir, { recursive: true, force: true });
  }
}, 12_000);
