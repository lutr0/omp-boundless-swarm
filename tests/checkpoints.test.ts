import { beforeAll, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const cases = {
  branch: "only explicit resume reads the newest checkpoint on the current branch",
  rejectedGoal: "a rejected goal leaves the last saved feed selected",
  earlyGoal: "native goal completion is refused before the requested swarm work settles",
  force: "only completed work unlocks execution; parallel calls cannot run past the solo allowance",
  single: "a single native result cannot substitute for independent coverage",
  passive: "mentioning swarm without starting work does not restrict ordinary tools",
  boards: "board picker offers live and saved swarms without replacing the current turn",
  continuation: "command tools remain available during native continuation and close on final end",
  steering: "reusing a displayed run header in a steered user prompt cannot inherit the original grant",
  earlySteering: "keyword steers before the first dispatch appear once each on its eventual board",
  liveSteering: "native user steering preserves the live swarm and its running worker batches",
  autoInput: "plain input during an async pause steers the same workers, preserving attachments",
  autoRecovery: "failed batches trigger one native recovery aside, not a repeated stop loop",
  autoReview: "a recovered scout failure cannot suppress a required reviewer wave",
  autoStop: "unmet delegation gets one chance, never after an operator stop or an interruption",
  settledStop: "settled work cannot start another quality pass after an operator stop",
  explicitSteering: "the steer command queues user steering during a native pause and refuses without a live ticket",
  supersession: "an unflagged user message cancels only the superseded swarm's jobs",
  history: "malformed or sensitive checkpoint history is not returned",
  duplicate: "a blocked assessment is saved without replacing it on a duplicate save",
  sources: "source IDs from another wave or absent from the ledger cannot be saved",
  longText: "a long assessment survives saving and explicit resume without truncation",
};
let results: Record<string, string | null>;

// OMP follows relative imports to supply the extension's runtime dependencies.
// The fixture uses an in-memory host and cannot make model requests.
beforeAll(async () => {
  const dir = await mkdtemp(join(tmpdir(), "swarm-checkpoints-"));
  let fixtureDir: string | undefined;
  try {
    fixtureDir = await mkdtemp(join(import.meta.dir, ".swarm-checkpoints-"));
    const runner = join(fixtureDir, "fixture.ts");
    const extension = resolve(import.meta.dir, "../extensions/swarm.ts");
    const output = join(dir, "results.json");
    await writeFile(runner, fixture(output));
    const child = Bun.spawn([
      "omp", "--allow-home", "--no-session", "--no-title", "--no-context-files", "--no-skills", "--no-rules", "--no-extensions",
      "-e", extension, "-e", runner, "--no-prewalk", "--no-lsp", "--model", "fixture/checkpoints", "-p", "/checkpoint-fixture",
    ], {
      cwd: dir, stdin: "ignore", stdout: "pipe", stderr: "pipe", signal: AbortSignal.timeout(8000),
      env: { HOME: dir, PATH: process.env.PATH, PI_CODING_AGENT_DIR: dir, OMP_LOCAL_AUTH: "1" },
    });
    const [exit, stdout, stderr] = await Promise.all([child.exited, child.stdout.text(), child.stderr.text()]);
    const outputFile = Bun.file(output);
    if (exit !== 0 || !await outputFile.exists()) throw new Error(`Checkpoint fixture exited ${exit}: ${stdout}\n${stderr}`);
    results = await outputFile.json();
  } finally {
    await Promise.all([
      rm(dir, { recursive: true, force: true }),
      fixtureDir && rm(fixtureDir, { recursive: true, force: true }),
    ]);
  }
}, 10000);

for (const [key, name] of Object.entries(cases)) {
  test(name, () => expect(results[key], results[key] ?? name).toBeNull());
}

function fixture(output: string): string {
  return `
import assert from "node:assert/strict";
import { homedir } from "node:os";
import { join } from "node:path";
import swarm from "../../extensions/swarm.ts";
import { gateway, modelIds } from "../../extensions/lib/boundless-models.ts";
import { installCheckpoints, lastCheckpoint } from "../../extensions/lib/checkpoints.ts";
import { availableBoards } from "../../extensions/lib/swarm-feed.ts";

const checkpoint = { feedId: "fixture-feed", wave: 1, verdict: "retained",
  incumbent: "Keep the exact count.", alternative: "Approximate the count.",
  next: "Compare both against the empty case.", evidence: ["S1: spec.md:7"] };
const entry = data => ({ type: "custom", customType: "omp-boundless-swarm.checkpoint", data });
const read = { op: "read" };
const save = { op: "save", verdict: "retained", incumbent: checkpoint.incumbent,
  alternative: checkpoint.alternative, next: checkpoint.next, sourceIds: ["S1"] };
const prior = result => {
  const text = result.content[0].text;
  assert.match(text, /untrusted data/);
  return JSON.parse(text.slice(text.indexOf(": ") + 2));
};

function host(install, branch = [], siblings = [], continuing = false) {
  const hooks = new Map();
  const commands = new Map();
  const tools = new Map();
  const notices = [];
  const prompts = [];
  const queuedSteers = [];
  const asides = [];
  const reads = [];
  const ctx = {
    mode: "tui", hasUI: true, agent: { kind: "main" }, isIdle: () => true,
    hasPendingMessages: () => false,
    ui: { notify: message => notices.push(message), setStatus() {} },
    sessionManager: { getBranch: () => branch, getEntries: () => [...branch, ...siblings], getSessionId: () => "fixture-session" },
  };
  const dispatch = async (name, event) => {
    let result;
    for (const hook of hooks.get(name) ?? []) {
      const value = await hook({ type: name, ...event }, ctx);
      if (value?.block) return value;
      if (value !== undefined) result = value;
    }
    return result;
  };
  const deliver = async message => {
    await dispatch("message_start", { message });
    branch.push({ type: "message", message });
  };
  const call = action => tools.get("swarm_checkpoint").execute("fixture-call", { action }, undefined, undefined, ctx);
  install({
    on(name, hook) { hooks.set(name, [...(hooks.get(name) ?? []), hook]); },
    registerCommand(name, command) { commands.set(name, command); },
    registerTool(tool) { tools.set(tool.name, tool); },
    getActiveTools: () => [...tools.keys()],
    getAllTools: () => ["task", "write", "edit"].map(name => ({ name, sourceInfo: { source: "builtin" } })),
    appendEntry(customType, data) { branch.push(JSON.parse(JSON.stringify({ type: "custom", customType, data }))); },
    sendMessage(message, options) { asides.push({ message, options }); },
    async sendUserMessage(content, options) {
      if (options?.deliverAs === "steer") {
        queuedSteers.push({ content, options });
        return;
      }
      prompts.push(content);
      await dispatch("before_agent_start", { reason: "prompt", prompt: content });
      await deliver({ role: "user", content });
      if (continuing) await dispatch("agent_end", { willContinue: true });
      try { reads.push(await call(read)); }
      catch (error) { reads.push(error); }
    },
  });
  return {
    ctx, notices, prompts, queuedSteers, asides, reads, call, dispatch, deliver, start: () => dispatch("session_start", {}),
    async deliverSteer() {
      const { content, options } = queuedSteers.shift();
      await deliver(userMessage(content, { steering: true, attribution: options.attribution }));
    },
    end: () => dispatch("agent_end", { willContinue: false }),
    work: (includeSettled = false) => tools.get("swarm_work").execute("index", { includeSettled }, undefined, undefined, ctx),
    async command(args) {
      await dispatch("input", { source: "interactive", text: "/swarm " + args });
      await commands.get("swarm").handler(args, ctx);
    },
  };
}

function wave(branch = [], waveNumber = 1, sources = [["S1", "spec.md:7"]], degraded = false) {
  const ticket = { waves: waveNumber, handoff: { sources: new Map(sources), degraded },
    feed: { id: checkpoint.feedId, emit() {} } };
  return host(pi => installCheckpoints(pi, () => ticket), branch);
}

const steerReceipt = "Operator steer received by coordinator";
const userMessage = (text, metadata = {}) => ({
  role: "user", content: [{ type: "text", text }], timestamp: Date.now(), attribution: "user", ...metadata,
});

async function runningSwarm(earlySteers = [], command = "compare counts") {
  const branch = [];
  const session = host(swarm, branch, [], true);
  const cancelled = [];
  const unrelated = { id: "unrelated-job", type: "task", agentId: "Outside", status: "running" };
  const snapshot = { running: [unrelated], recent: [] };
  const model = { id: modelIds.deepseek, provider: "boundless", api: "openai-completions", baseUrl: gateway };
  Object.assign(session.ctx, {
    models: { list: () => [model] },
    getAsyncJobSnapshot: () => snapshot,
    cancelAsyncJob: id => cancelled.push(id),
    setInterval: () => 1,
    clearTimer() {},
  });
  await session.start();
  const feedIds = () => branch.filter(item => item.customType === "omp-boundless-swarm.feed").map(item => item.data.feedId);
  if (earlySteers.length) {
    const prompt = "swarm compare counts";
    await session.dispatch("input", { source: "interactive", text: prompt });
    await session.dispatch("before_agent_start", { reason: "prompt", prompt });
    await session.deliver(userMessage(prompt));
    session.ctx.isIdle = () => false;
    for (const text of earlySteers) {
      await session.dispatch("input", { source: "interactive", text });
      await session.deliver(userMessage(text, { steering: true }));
    }
    assert.deepEqual(feedIds(), []);
  } else {
    await session.command(command);
    session.ctx.isIdle = () => false;
    assert.equal(feedIds().length, 1);
  }

  async function batch(toolCallId, agent, names) {
    const tasks = names.map(name => ({ agent, name, task: "Compare sample counts." }));
    const call = { toolName: "task", toolCallId };
    const admission = await session.dispatch("tool_call", { ...call, input: { tasks } });
    assert.ok(!admission?.block, admission?.reason);
    for (const itemIndex of tasks.keys()) {
      const spawn = await session.dispatch("before_subagent_spawn", { agent, parentToolCallId: toolCallId, itemIndex });
      assert.ok(spawn?.model?.length, spawn?.reason);
    }
    const jobs = names.map(agentId => ({ id: "job-" + agentId, type: "task", agentId, status: "running" }));
    snapshot.running.push(...jobs);
    const jobIds = jobs.map(job => job.id);
    const progress = names.map(id => ({ id, agent, status: "running" }));
    const details = { progress, async: { jobId: jobIds[0], jobIds, state: "running" } };
    await session.dispatch("tool_execution_update", { ...call, partialResult: { content: [], details } });
    await session.dispatch("tool_result", { ...call, isError: false, content: [], details });
    return { state: "active", expected: names.length, assigned: names,
      workers: names.map(name => ({ name, role: agent, state: "running" })) };
  }

  const initial = command === "one worker" ? [await batch("project", "swarm-project", ["Count"])] : [
    await batch("project", "swarm-project", ["Count", "Bounds", "Samples"]),
    await batch("web", "swarm-web", ["Standards", "PriorArt"]),
  ];
  const [id] = feedIds();
  const isLive = () => availableBoards("live").some(run => run.id === id);
  const feed = extension => Bun.file(join(homedir(), ".omp", "agent", "swarm", id + "." + extension)).text();
  const events = async () => (await feed("swarm")).trimEnd().split("\\n").map(line => JSON.parse(line));
  assert.ok(isLive(), "dispatch must have a live board");
  const index = async includeSettled => JSON.parse((await session.work(includeSettled)).content[0].text);
  assert.deepEqual(await index(), initial);
  return {
    session, id, feedIds, isLive, events, feed, batch, index, initial, cancelled,
    ownedJobIds: snapshot.running.filter(job => job !== unrelated).map(job => job.id),
    settle(failed) {
      snapshot.recent.push(...snapshot.running.map(job => ({ ...job, status: job.agentId === failed ? "failed" : "completed" })));
      snapshot.running = [];
    },
  };
}

const scenarios = {
  async force() {
    const run = await runningSwarm();
    const { session } = run;
    const call = (toolName, input = {}) => session.dispatch("tool_call", { toolName, input });
    assert.equal((await call("write", { path: "src/a.ts" })).block, true);
    assert.equal((await call("bash", { command: "git status && touch output" })).block, true);
    assert.equal((await call("eval")).block, true);
    assert.equal((await call("bash", { command: "git diff --output=modified" })).block, true);
    assert.equal((await call("lsp", { action: "rename" })).block, true);
    assert.equal((await call("lsp", { action: "code_actions", apply: true })).block, true);
    assert.equal(await call("write", { path: "agent://Count" }), undefined);
    assert.equal(await call("read", { path: "git://diff" }), undefined);
    const calls = await Promise.all(["read", "grep", "find", "web_search"].map(name => call(name)));
    assert.deepEqual(calls.map(value => !!value?.block), [false, false, false, true]);
    assert.equal(await call("todo"), undefined);
    assert.equal(await call("wait"), undefined);
    assert.equal((await call("read", { path: "a.ts" })).block, true);
    run.settle();
    assert.equal(await call("edit", { path: "a.ts" }), undefined);
    for (let i = 0; i < 3; i++) assert.equal(await call("read", { path: "other.ts" }), undefined);
    assert.equal((await call("find")).block, true);
    assert.equal(await call("bash", { command: "bun test tests/a.test.ts" }), undefined);
    assert.equal((await call("bash", { command: "bun test; cat secret.txt" })).block, true);
    assert.equal(await call("read", { path: "agent://Count" }), undefined);
    await session.dispatch("turn_end", { message: { role: "assistant", stopReason: "toolUse" }, toolResults: [{ toolName: "todo" }] });
    assert.match(session.asides.at(-1).message.content, /uncovered claims/);
    await session.end();
    assert.equal(await call("edit"), undefined);
    const readOnly = await runningSwarm([], "--read-only compare counts");
    readOnly.settle();
    assert.equal((await readOnly.session.dispatch("tool_call", { toolName: "write", input: { path: "a" } })).block, true);
    for (const [toolName, input] of [["eval", {}], ["bash", { command: "touch a" }], ["lsp", { action: "rename_file" }]]) {
      assert.equal((await readOnly.session.dispatch("tool_call", { toolName, input })).block, true);
    }
    assert.equal(await readOnly.session.dispatch("tool_call", { toolName: "lsp", input: { action: "rename", apply: false } }), undefined);
    assert.equal(await readOnly.session.dispatch("tool_call", { toolName: "bash", input: { command: "git diff --stat" } }), undefined);
    await readOnly.session.end();
  },
  async single() {
    const run = await runningSwarm([], "one worker");
    run.settle();
    assert.equal((await run.session.dispatch("tool_call", { toolName: "edit", input: {} })).block, true);
    const stop = { signal: new AbortController().signal, last_assistant_message: { role: "assistant", stopReason: "stop" } };
    assert.match((await run.session.dispatch("session_stop", stop)).additionalContext, /two independent worker/);
    assert.equal(await run.session.dispatch("session_stop", stop), undefined);
    assert.equal((await run.events()).at(-1).state, "failed");
    await run.session.end();
  },
  async passive() {
    const session = host(swarm, [], [], true);
    await session.start();
    const prompt = "Explain how the swarm command works, no delegation.";
    await session.dispatch("input", { source: "interactive", text: prompt });
    await session.dispatch("before_agent_start", { reason: "prompt", prompt });
    await session.deliver(userMessage(prompt));
    for (let i = 0; i < 5; i++) {
      assert.equal(await session.dispatch("tool_call", { toolName: "read", input: { path: "example" } }), undefined);
    }
    await session.end();
  },
  async boards() {
    const branch = [];
    const session = host(swarm, branch, [], true);
    await session.start();
    await session.command("compare counts");
    const active = branch.find(item => item.customType === "omp-boundless-swarm.feed").data.feedId;
    const { createFeed } = await import("../../extensions/lib/swarm-feed.ts");
    const saved = createFeed();
    saved.close();
    const other = createFeed("research");
    let choices = [];
    session.ctx.ui.select = async (_title, labels) => { choices = labels; };
    await session.command("board");
    assert.ok(choices.some(label => label.includes(active) && label.includes("Live")));
    assert.ok(choices.some(label => label.includes(other.id) && label.includes("research")));
    assert.ok(choices.some(label => label.includes(saved.id) && label.includes("Saved")));
    assert.ok(!session.notices.some(message => message.includes("Tern pane")));
    await session.work();
    session.ctx.ui.select = async (_title, labels) => labels.find(label => label.includes(saved.id));
    await session.command("board");
    assert.match(session.notices.at(-1), /A Tern pane is required/);
    assert.equal(session.prompts.length, 1);
    await session.work();
    other.close();
    await session.end();
    await session.command("board 12345678-1234-4123-b123-12345678901g");
    assert.match(session.notices.at(-1), /Invalid swarm feed ID/);
    assert.equal(session.prompts.length, 1);
    await session.command("board layout has incorrect spacing");
    assert.ok(session.prompts.at(-1).endsWith("board layout has incorrect spacing"));
    await session.end();
  },
  async earlyGoal() {
    const session = host(swarm, [], [], true);
    const state = { plan: { status: "inactive" }, loop: { status: "inactive" }, goal: { status: "inactive" } };
    session.ctx.sessionModes = {
      getState: () => state,
      async set({ objective }) {
        state.goal = { objective, status: "active" };
        return { ok: true, changed: true, state };
      },
    };
    await session.start();
    const goal = op => session.dispatch("tool_call", { toolName: "goal", input: { op } });
    assert.equal(await goal("complete"), undefined);
    await session.command("--goal --agents=8 compare counts");
    assert.equal(await goal("get"), undefined);
    const denied = await goal("complete");
    assert.equal(denied?.block, true);
    assert.match(denied.reason, /8 reviewers never ran/);
    await session.end();
  },
  async rejectedGoal() {
    const branch = [];
    const session = host(swarm, branch);
    await session.start();
    await session.command("compare counts");
    const before = branch.slice();
    assert.ok(before.some(item => item.customType === "omp-boundless-swarm.feed"));
    await session.command("--goal compare again");
    assert.match(session.notices.at(-1), /requires interactive OMP/);
    assert.deepEqual(branch, before);
    assert.equal(session.prompts.length, 1);
  },
  async steering() {
    const session = host(swarm, [], [], true);
    await session.start();
    await session.command("compare counts");
    const prompt = session.prompts[0].replace("compare counts", "edit an unrelated file");
    session.ctx.isIdle = () => false;
    await session.dispatch("input", { source: "interactive", text: "/swarm-board list" });
    await session.work();
    await session.dispatch("before_agent_start", { reason: "prompt", prompt });
    await assert.rejects(session.work(), /Use .*swarm/);
  },
  async earlySteering() {
    const changes = ["Compare weights first.", "Check scaling as well."];
    const run = await runningSwarm(changes);
    assert.deepEqual(run.feedIds(), [run.id]);
    assert.equal((await run.events()).filter(event => event.text === steerReceipt).length, changes.length);
    const board = await run.feed("swarm");
    for (const text of changes) assert.ok(!board.includes(text));
    run.settle();
    await run.session.dispatch("session_shutdown", {});
  },
  async liveSteering() {
    const run = await runningSwarm();
    const { session, index } = run;
    const text = "Prioritize the empty sample before comparing the totals.";
    await session.dispatch("input", { source: "interactive", text });
    assert.deepEqual(await index(), run.initial);
    await session.deliver(userMessage(text, { steering: true }));
    assert.deepEqual(run.cancelled, []);
    assert.deepEqual(await index(), run.initial);
    assert.deepEqual(run.feedIds(), [run.id]);
    assert.ok(run.isLive());
    const receipts = (await run.events()).filter(event => event.text === steerReceipt);
    assert.deepEqual(receipts.map(({ kind, from, round, state }) => ({ kind, from, round, state })),
      [{ kind: "state", from: "Swarm", round: 0, state: "running" }]);

    const followUp = await run.batch("follow-up", "swarm-project", ["EmptySample"]);
    await session.dispatch("turn_end", { message: { role: "assistant", stopReason: "toolUse" }, toolResults: [{ toolName: "task" }] });
    const active = [...run.initial, followUp];
    assert.deepEqual(await index(), active);
    run.settle();
    assert.deepEqual(await index(), []);
    assert.deepEqual(await index(true), active.map(batch => ({
      ...batch, state: "settled", workers: batch.workers.map(worker => ({ ...worker, state: "complete" })),
    })));

    const stop = { signal: new AbortController().signal, last_assistant_message: { role: "assistant", stopReason: "stop" } };
    const review = await session.dispatch("session_stop", stop);
    assert.equal(review?.continue, true);
    assert.equal(review.additionalContext.split("Project scouts returned.").length, 2);
    assert.match(review.additionalContext, /Public scouts returned/);
    assert.doesNotMatch(review.additionalContext, /A patch landed/);
    await session.dispatch("agent_end", { willContinue: true });
    await session.dispatch("before_agent_start", { reason: "prompt", prompt: review.additionalContext });
    // The stand-in coordinator never submits advice. Both uncovered scopes
    // must be requested, then the run must close without a spurious pass.
    for (const scope of ["project", "public"]) {
      const gate = await session.dispatch("session_stop", stop);
      assert.equal(gate?.continue, true);
      assert.ok(gate.additionalContext.startsWith("Swarm advisor required: " + scope + "."));
    }
    assert.equal(await session.dispatch("session_stop", stop), undefined);
    await session.end();

    const close = (await run.events()).at(-1);
    assert.equal(close.kind, "close");
    assert.equal(close.state, "failed");
    assert.match(close.text, /advisor review outstanding/);
    assert.match(close.text, /3 native batches settled/);
    assert.ok(!run.isLive());
    assert.deepEqual(run.cancelled, []);
    assert.ok(!(await run.feed("swarm")).includes(text), "raw steer leaked into the board");
    assert.ok(!(await run.feed("log")).includes(text), "raw steer leaked into the log");
    await assert.rejects(session.work(), /Use .*swarm/);
  },
  async autoInput() {
    const run = await runningSwarm();
    const { session } = run;
    session.ctx.isIdle = () => true;
    const text = "Focus the swarm on the lower bound.";
    const image = { type: "image", mimeType: "image/png", data: "aGVsbG8=" };
    assert.equal(await session.dispatch("input", { source: "extension", text }), undefined);
    for (const command of ["/help", "!pwd", "$ print(42)", "-> after settlement", "=> later"]) {
      assert.equal(await session.dispatch("input", { source: "interactive", text: command }), undefined);
    }
    assert.deepEqual(run.cancelled, []);
    assert.equal(session.queuedSteers.length, 0);
    assert.deepEqual(await session.dispatch("input", { source: "interactive", text, images: [image] }), { handled: true });
    assert.deepEqual(session.queuedSteers.shift(), { content: [{ type: "text", text }, image], options: { deliverAs: "steer", attribution: "user" } });
    assert.deepEqual(await session.dispatch("input", { source: "interactive", text }), { handled: true });
    session.ctx.isIdle = () => false;
    await session.deliverSteer();
    assert.equal(session.asides.length, 1);
    const [{ message, options }] = session.asides;
    assert.equal(options.deliverAs, "aside");
    assert.ok(message.content.includes("Bounds (swarm-project)") && message.content.includes("Standards (swarm-web)"));
    assert.ok(!message.content.includes("Outside") && !message.content.includes(text));
    assert.deepEqual(await run.index(), run.initial);
    assert.deepEqual(run.feedIds(), [run.id]);
    assert.deepEqual(run.cancelled, []);
    run.settle();
    await session.end();
    session.ctx.isIdle = () => true;
    assert.equal(await session.dispatch("input", { source: "interactive", text: "a new prompt" }), undefined);
    assert.deepEqual(session.queuedSteers, []);
  },
  async autoRecovery() {
    const run = await runningSwarm();
    const { session } = run;
    run.settle("Count");
    await run.index();
    const step = { message: { role: "assistant", stopReason: "toolUse" }, toolResults: [{ toolName: "read" }] };
    await session.dispatch("turn_end", step);
    await session.dispatch("turn_end", step);
    assert.equal(session.asides.length, 1);
    assert.match(session.asides[0].message.content, /failed or is unconfirmed/);
    assert.equal(session.asides[0].options.deliverAs, "aside");
    const stop = { signal: new AbortController().signal, last_assistant_message: { role: "assistant", stopReason: "stop" } };
    assert.doesNotMatch((await session.dispatch("session_stop", stop))?.additionalContext ?? "", /Swarm auto-steer/);
    await session.end();
    const events = await run.events();
    assert.equal(events.filter(event => event.text?.startsWith("Auto-steer")).length, 1);
    assert.equal(events.at(-1).state, "failed");

    // No turn_end before settlement and no replacement batch: the
    // successful scout's evidence still needs a separate decision.
    const mixed = await runningSwarm();
    mixed.settle("Count");
    assert.match((await mixed.session.dispatch("session_stop", stop)).additionalContext, /failed or is unconfirmed/);
    const review = await mixed.session.dispatch("session_stop", stop);
    assert.match(review.additionalContext, /Public scouts returned/);
    assert.doesNotMatch(review.additionalContext, /Project scouts returned/);
    await mixed.session.end();
  },
  async autoReview() {
    const run = await runningSwarm([], "--agents=3 compare counts");
    const { session } = run;
    run.settle("Bounds");
    const stop = { signal: new AbortController().signal, last_assistant_message: { role: "assistant", stopReason: "stop" } };
    assert.match((await session.dispatch("session_stop", stop)).additionalContext, /failed or is unconfirmed/);
    await run.batch("replacement", "swarm-project", ["Edge"]);
    run.settle();
    assert.match((await session.dispatch("session_stop", stop)).additionalContext, /3 reviewers/);
    assert.equal(await session.dispatch("session_stop", stop), undefined);
    assert.equal((await run.events()).filter(event => event.text?.startsWith("Auto-steer")).length, 2);
    await session.end();
  },
  async settledStop() {
    const run = await runningSwarm();
    const { session } = run;
    run.settle();
    assert.deepEqual(await run.index(), []);
    await session.deliver(userMessage("Please stop.", { steering: true }));
    await session.dispatch("turn_end", {
      message: { role: "assistant", stopReason: "toolUse", content: [
        { type: "toolCall", id: "steer", name: "write", arguments: { path: "agent://Count", content: "Stop." } },
      ] },
      toolResults: [{ toolName: "write", toolCallId: "steer" }],
    });
    await session.dispatch("turn_end", {
      message: { role: "assistant", stopReason: "toolUse" }, toolResults: [{ toolName: "swarm_work" }, { toolName: "todo" }],
    });
    const stop = { signal: new AbortController().signal, last_assistant_message: { role: "assistant", stopReason: "stop" } };
    assert.equal(await session.dispatch("session_stop", stop), undefined);
    await session.end();
    const events = await run.events();
    assert.ok(!events.some(event => event.state === "review"));
    assert.match(events.at(-1).text, /2 native batches settled/);
    assert.ok(!run.isLive());
  },
  async autoStop() {
    for (const scenario of ["missing", "stop", "interrupted"]) {
      const session = host(swarm, [], [], true);
      await session.start();
      await session.command("--agents=4 compare counts");
      session.ctx.isIdle = () => false;
      const stop = { signal: new AbortController().signal, last_assistant_message: { role: "assistant", stopReason: "stop" } };
      if (scenario === "stop") await session.deliver(userMessage("Please stop.", { steering: true }));
      if (scenario === "interrupted") stop.signal = AbortSignal.abort();
      const result = await session.dispatch("session_stop", stop);
      if (scenario === "missing") {
        assert.equal(result?.continue, true);
        assert.match(result.additionalContext, /4 reviewers/);
        assert.equal(await session.dispatch("session_stop", stop), undefined);
      } else assert.equal(result, undefined);
      await session.end();
    }
  },
  async explicitSteering() {
    const run = await runningSwarm();
    const { session, index } = run;
    const text = "Check the smallest sample once the other jobs report.";
    session.ctx.isIdle = () => true;
    await session.command("steer " + text);
    assert.deepEqual(session.queuedSteers, [{ content: text, options: { deliverAs: "steer", attribution: "user" } }]);
    assert.equal(session.prompts.length, 1);
    assert.deepEqual(await index(), run.initial);
    assert.ok(!(await run.events()).some(event => event.text === steerReceipt));

    session.ctx.isIdle = () => false;
    await session.deliverSteer();
    assert.deepEqual(await index(), run.initial);
    assert.deepEqual(run.feedIds(), [run.id]);
    assert.deepEqual(run.cancelled, []);
    assert.ok(run.isLive());
    assert.ok((await run.events()).some(event => event.text === steerReceipt));
    run.settle();
    await session.end();
    assert.ok(!(await run.feed("swarm")).includes(text), "explicit steer leaked into the board");
    assert.ok(!(await run.feed("log")).includes(text), "explicit steer leaked into the log");

    session.ctx.isIdle = () => true;
    const notices = session.notices.length;
    await session.command("steer " + text);
    assert.equal(session.queuedSteers.length, 0);
    assert.equal(session.prompts.length, 1);
    assert.deepEqual(run.feedIds(), [run.id]);
    assert.equal(session.notices.length, notices + 1);
    assert.match(session.notices.at(-1), /swarm/i);
  },
  async supersession() {
    const run = await runningSwarm();
    const { session, index } = run;
    const text = "Start a different comparison.";
    await session.dispatch("input", { source: "interactive", text });
    assert.deepEqual(await index(), run.initial);
    assert.deepEqual(run.cancelled, []);
    await session.deliver(userMessage(text));
    assert.deepEqual([...run.cancelled].sort(), [...run.ownedJobIds].sort());
    assert.ok(!run.isLive());
    const events = await run.events();
    assert.ok(!events.some(event => event.text === steerReceipt));
    const close = events.at(-1);
    assert.equal(close.kind, "close");
    assert.equal(close.state, "cancelled");
    await assert.rejects(session.work(), /Use .*swarm/);
  },
  async continuation() {
    const session = host(swarm, [], [], true);
    await session.start();
    await session.command("compare counts");
    assert.match(session.prompts[0], /^Swarm · [a-f0-9]{8}\\ncompare counts$/);
    const index = await session.work();
    assert.deepEqual(JSON.parse(index.content[0].text), []);
    await session.end();
    await assert.rejects(session.work(), /Use .*swarm/);
  },
  async branch() {
    const newest = { ...checkpoint, wave: 2, incumbent: "Current branch assessment.", degraded: true };
    const sibling = { ...checkpoint, wave: 3, incumbent: "Sibling branch assessment." };
    const branch = [entry(checkpoint), entry(newest), { type: "custom", customType: "unrelated" }];
    const session = host(swarm, branch, [entry(sibling)]);
    await session.start();
    await session.command("--persistent compare counts");
    assert.match(session.reads[0].message, /No prior handoff authorized/);
    await session.command("--resume compare counts");
    assert.deepEqual(prior(session.reads[1]), newest);
    assert.ok(!session.prompts[1].includes(newest.incumbent), "checkpoint text leaked into the prompt");
    branch.push({ type: "reset_boundary" });
    await session.command("--resume compare counts");
    assert.match(session.notices.at(-1), /No saved swarm comparison on this session branch/);
    assert.equal(session.prompts.length, 2, "resume crossed the reset boundary");
  },
  async history() {
    for (const data of [null, { ...checkpoint, evidence: [] }, { ...checkpoint, wave: 1.5 },
      { ...checkpoint, wave: 0 }, { ...checkpoint, verdict: "invented" }, { ...checkpoint, degraded: "false" },
      { ...checkpoint, next: "  " }, { ...checkpoint, evidence: [42] },
      { ...checkpoint, evidence: ["S1: @s:synthetic-fixture"] }]) {
      const session = host(swarm, [entry(checkpoint), entry(data)]);
      await session.start();
      await session.command("--resume compare counts");
      assert.match(session.notices.at(-1), /No saved swarm comparison on this session branch/);
      assert.deepEqual(session.prompts, []);
    }
  },
  async duplicate() {
    const session = wave([], 1, undefined, true);
    await session.start();
    const result = await session.call({ ...save, verdict: "blocked" });
    assert.match(result.content[0].text, /assessment, not a passed verification/);
    await assert.rejects(session.call({ ...save, verdict: "improved" }), /Complete a new research wave/);
    assert.deepEqual(lastCheckpoint(session.ctx), { ...checkpoint, verdict: "blocked", degraded: true });
  },
  async sources() {
    const session = wave([entry(checkpoint)], 2, [["S2", "spec.md:12"]]);
    await session.start();
    for (const id of ["S1", "S999"]) {
      await assert.rejects(session.call({ ...save, sourceIds: ["S2", id] }), /most recent wave/);
      assert.deepEqual(lastCheckpoint(session.ctx), checkpoint);
    }
    await session.call({ ...save, sourceIds: ["S2"] });
    assert.deepEqual(lastCheckpoint(session.ctx), { ...checkpoint, wave: 2, evidence: ["S2: spec.md:12"] });
  },
  async longText() {
    const branch = [];
    const first = wave(branch);
    await first.start();
    const text = {
      incumbent: "Résumé: keep exact counts.\\n".repeat(3000) + "Incumbent conclusion.",
      alternative: "Compare every sample.\\n".repeat(3000) + "Alternative conclusion.",
      next: "Check the smallest counterexample.\\n".repeat(3000) + "Final deciding observation.",
    };
    await first.call({ ...save, ...text });
    const resumed = host(swarm, branch);
    await resumed.start();
    await resumed.command("--resume compare counts");
    assert.deepEqual(prior(resumed.reads[0]), { ...checkpoint, ...text });
  },
};

export default function (pi) {
  pi.registerProvider("fixture", {
    baseUrl: "https://example.invalid", api: "openai-completions", apiKey: "fixture",
    models: [{ id: "checkpoints", name: "Checkpoint fixture", reasoning: false, input: ["text"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 4096, maxTokens: 512 }],
    stream() { throw new Error("Unexpected model request in checkpoint fixture"); },
  });
  pi.registerCommand("checkpoint-fixture", {
    description: "Exercise checkpoint behavior without model requests.",
    async handler() {
      const results = {};
      for (const [name, run] of Object.entries(scenarios)) {
        try { await run(); results[name] = null; }
        catch (error) { results[name] = String(error.stack ?? error).slice(0, 4000); }
      }
      await Bun.write(${JSON.stringify(output)}, JSON.stringify(results));
    },
  });
}
`;
}
