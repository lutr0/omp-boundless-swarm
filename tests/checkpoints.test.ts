import { beforeAll, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const cases = {
  branch: "only explicit resume reads the newest checkpoint on the current branch",
  rejectedGoal: "a rejected goal leaves the last saved feed selected",
  continuation: "command tools remain available during native continuation and close on final end",
  steering: "reusing a displayed run header in a steered user prompt cannot inherit the original grant",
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
import swarm from "../../extensions/swarm.ts";
import { installCheckpoints, lastCheckpoint } from "../../extensions/lib/checkpoints.ts";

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
  const reads = [];
  const ctx = {
    mode: "tui", hasUI: true, agent: { kind: "main" }, isIdle: () => true,
    ui: { notify: message => notices.push(message), setStatus() {} },
    sessionManager: { getBranch: () => branch, getEntries: () => [...branch, ...siblings], getSessionId: () => "fixture-session" },
  };
  const dispatch = async (name, event) => {
    for (const hook of hooks.get(name) ?? []) await hook(event, ctx);
  };
  const call = action => tools.get("swarm_checkpoint").execute("fixture-call", { action }, undefined, undefined, ctx);
  install({
    on(name, hook) { hooks.set(name, [...(hooks.get(name) ?? []), hook]); },
    registerCommand(name, command) { commands.set(name, command); },
    registerTool(tool) { tools.set(tool.name, tool); },
    getActiveTools: () => [...tools.keys()],
    appendEntry(customType, data) { branch.push(JSON.parse(JSON.stringify({ type: "custom", customType, data }))); },
    async sendUserMessage(content) {
      prompts.push(content);
      await dispatch("before_agent_start", { reason: "prompt", prompt: content });
      await dispatch("message_start", { message: { role: "user", content } });
      branch.push({ type: "message", message: { role: "user", content } });
      if (continuing) await dispatch("agent_end", { willContinue: true });
      try { reads.push(await call(read)); }
      catch (error) { reads.push(error); }
    },
  });
  return {
    ctx, notices, prompts, reads, call, dispatch, start: () => dispatch("session_start", {}),
    end: () => dispatch("agent_end", { willContinue: false }),
    work: () => tools.get("swarm_work").execute("index", {}, undefined, undefined, ctx),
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

const scenarios = {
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
