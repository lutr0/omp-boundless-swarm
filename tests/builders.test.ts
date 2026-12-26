import { afterEach, beforeEach, expect, mock, test } from "bun:test";
import { constants } from "node:fs";
import { access, copyFile, mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { installBuilders } from "../extensions/lib/builders";
import { type AdvicePlan, advisorTurn, scriptedAdvice } from "./advisor-fixture";
import "./native-fixture";

const settings = new Map<string, unknown>();
// Bare Bun does not provide the OMP runtime shim. The opt-in native test below does.
mock.module("@oh-my-pi/pi-coding-agent", () => ({
  SettingsManager: { create: () => ({ rawValue: ({ segments }: { segments: string[] }) => settings.get(segments.join(".")) }) },
}));

const deepseek = {
  id: "deepseek/deepseek-v4.1-flash-1214",
  provider: "boundless",
  api: "openai-completions",
  baseUrl: "https://api.inference.boundless.network/v1",
};
const item = { agent: "swarm-builder", isolated: true, task: "Update the assigned fixture.", solutionSpace: "One literal replacement" };
const refusal = { block: true };
type Handler = (event: Record<string, unknown>, ctx: ExtensionContext) => unknown;

let agentDir: string;
let previousAgentDir: string | undefined;
beforeEach(async () => {
  previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  agentDir = await mkdtemp(join(tmpdir(), "builders-agent-"));
  process.env.PI_CODING_AGENT_DIR = agentDir;
});
afterEach(async () => {
  if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
  await rm(agentDir, { recursive: true, force: true });
});

function fixture(cwd = ".") {
  settings.clear();
  settings.set("task.isolation.enabled", true);
  settings.set("ovnfs.path", process.execPath);
  let allowed = true;
  let available = [deepseek];
  let active = ["read", "edit", "write", "bash", "task", "eval", "web_search", "grep", "glob", "mcp__fixture__tool"];
  let aborts = 0;
  const origins: Record<string, string> = { grep: "extension", mcp__fixture__tool: "mcp" };
  const hooks = new Map<string, Handler>();
  installBuilders({
    on: (name: string, fn: Handler) => hooks.set(name, fn),
    getAllTools: () => active.map(name => ({ name, sourceInfo: { source: origins[name] ?? "builtin" } })),
    getActiveTools: () => active,
    setActiveTools: async (value: string[]) => { active = value; },
  } as unknown as ExtensionAPI, () => allowed);
  function ctx(name = "main", model = deepseek) {
    return {
      cwd, model, models: { list: () => available }, abort: () => { aborts++; },
      agent: { kind: name === "main" ? "main" : "sub", name, id: name === item.agent ? "BuildFixture" : name },
    } as unknown as ExtensionContext;
  }
  function call(input: Record<string, unknown>, overrides: Record<string, unknown> = {}, scope = ctx()) {
    return hooks.get("tool_call")!({ toolName: "task", toolCallId: "call", input, ...overrides }, scope);
  }
  function spawn(overrides: Record<string, unknown> = {}, scope = ctx()) {
    return hooks.get("before_subagent_spawn")!({
      invocationKind: "task", agent: item.agent, parentToolCallId: "call", itemIndex: 0, ...overrides,
    }, scope);
  }
  return {
    ctx, call, spawn, origins,
    event: (name: string, event: Record<string, unknown>, context = ctx()) => hooks.get(name)!(event, context),
    active: () => active, aborts: () => aborts,
    authorize: (value: boolean) => { allowed = value; },
    catalog: (models: typeof available) => { available = models; },
  };
}

test("only explicitly isolated, unmodified native root task items are admitted and each can launch once", async () => {
  const f = fixture();
  f.authorize(false);
  expect(await f.call({ agent: "task" })).toBeUndefined();
  expect(await f.call(item)).toMatchObject(refusal);
  expect(await f.spawn()).toMatchObject(refusal);
  f.authorize(true);
  expect(await f.call(item, {}, f.ctx("task"))).toMatchObject(refusal);
  expect(await f.call(item, { parentToolCallId: "eval" })).toMatchObject(refusal);
  f.origins.task = "extension";
  expect(await f.call(item)).toMatchObject(refusal);
  delete f.origins.task;
  for (const input of [
    { ...item, isolated: undefined }, { ...item, isolated: false }, { ...item, isolated: "true" },
    { ...item, agent: " swarm-builder " }, { ...item, model: "other/model" }, { ...item, tools: [] },
    { ...item, effort: "hi" }, { ...item, schemaMode: "strict" }, { ...item, context: "$$TEST_ABCDEF123456$$" },
    { tasks: [item, { ...item, agent: "swarm-project" }] }, { tasks: [{ ...item, isolated: false }, item] },
    { tasks: [item], isolated: true }, { tasks: JSON.stringify([item]) },
  ]) expect(await f.call(input)).toMatchObject(refusal);

  expect(await f.call({
    context: "Trusted fixture", wake: "all", i: "Checking builder admission",
    tasks: [{ ...item, wake: "each", i: "Changing first fixture" }, item],
  })).toBeUndefined();
  expect(await f.spawn({ parentToolCallId: undefined })).toMatchObject(refusal);
  expect(await f.spawn({ invocationKind: "eval" })).toMatchObject(refusal);
  expect(await f.spawn({}, f.ctx("task"))).toMatchObject(refusal);
  expect(await f.spawn({ itemIndex: 2 })).toMatchObject(refusal);
  expect(await f.spawn({ itemIndex: 1 })).toEqual({ model: [`boundless/${deepseek.id}:high`] });
  expect(await f.spawn({ itemIndex: 1 })).toMatchObject(refusal);
  f.event("tool_result", { toolName: "task", toolCallId: "call", isError: true });
  expect(await f.spawn()).toMatchObject(refusal);
  expect(await f.call(item)).toMatchObject(refusal);
  expect(await f.call(item, { toolCallId: "fresh" })).toBeUndefined();
  f.event("session_tree", {});
  expect(await f.spawn({ parentToolCallId: "fresh" })).toMatchObject(refusal);
});

test("fail closed when native isolation or automatic patch application is unavailable", async () => {
  const f = fixture();
  for (const [key, value] of [
    ["task.isolation.enabled", undefined], ["isolation.backend", "rcopy"], ["task.isolation.apply", false],
    ["task.isolation.merge", "branch"], ["ovnfs.path", join(tmpdir(), "missing-builder-ovnfs")],
  ] as const) {
    const previous = settings.get(key);
    settings.set(key, value);
    expect(await f.call(item, { toolCallId: key })).toMatchObject({ ...refusal, reason: expect.stringContaining("isolation.enabled") });
    settings.set(key, previous);
  }
  f.catalog([
    { ...deepseek, baseUrl: "https://example.invalid/v1" }, { ...deepseek, provider: "other" },
    { ...deepseek, id: `${deepseek.id}-unlisted` }, { ...deepseek, api: "openai-responses" },
    { ...deepseek, transport: "pi-native" } as typeof deepseek,
  ]);
  expect(await f.call(item, { toolCallId: "missing-model" })).toMatchObject({ ...refusal, reason: expect.stringContaining("Boundless") });
  f.catalog([deepseek]);
  expect(await f.call(item)).toBeUndefined();
  f.catalog([]);
  expect(await f.spawn()).toMatchObject(refusal);
});

async function isolatedFixture(tmp: string) {
  const name = "omp-buildfixture-bbbb22";
  const isolated = join(tmp, name);
  await mkdir(isolated);
  await mkdir(join(tmp, "git"));
  await writeFile(join(isolated, ".git"), "gitdir: ../git\n");
  await writeFile(join(tmp, "git", "config"), `[core]\n\tbare = false\n[ovnfs]\n\tcheckout = ${name}\n`);
  return isolated;
}

test("a builder pin requires the exact authenticated model at admission, spawn and request", async () => {
  const roleDir = join(agentDir, "swarm");
  await mkdir(roleDir, { mode: 0o700 });
  const path = join(roleDir, "roles.yml");
  await writeFile(path, "swarm-builder: { model: qwen }\n", { mode: 0o600 });
  const f = fixture(await isolatedFixture(agentDir));
  const qwen = { ...deepseek, id: "qwen/qwen4-35b-a3b" };
  const configRefusal = { ...refusal, reason: expect.stringContaining("swarm/roles.yml") };

  expect(await f.call(item, { toolCallId: "missing-pin" })).toMatchObject(configRefusal);
  f.catalog([deepseek, qwen]);
  expect(await f.call({ tasks: [item, item] })).toBeUndefined();
  expect(await f.spawn()).toEqual({ model: [`boundless/${qwen.id}:low`] });

  const payload = { model: qwen.id, messages: [{ role: "user", content: "Private build fixture" }] };
  const child = f.ctx(item.agent, qwen);
  expect(await f.event("before_provider_request", { payload }, child)).toBeUndefined();
  expect(await f.event("before_provider_request", { payload: { ...payload, model: deepseek.id } }, f.ctx(item.agent))).toEqual({});
  expect(await f.event("before_provider_request", { payload }, f.ctx(item.agent, { ...qwen, baseUrl: "https://example.invalid/v1" }))).toEqual({});
  expect(f.aborts()).toBe(2);

  await writeFile(path, "swarm-builder: { model: invalid-fixture-value }\n");
  const rejected = await f.spawn({ itemIndex: 1 }) as { block: boolean; reason: string };
  expect(rejected.block).toBe(true);
  expect(rejected.reason).toContain("swarm/roles.yml");
  expect(rejected.reason).not.toContain("invalid-fixture-value");
  expect(await f.event("before_provider_request", { payload }, child)).toEqual({});
  expect(f.aborts()).toBe(3);
});

test("workers refuse unverified workspaces, routed fallback requests and non-native tools", async () => {
  const tmp = await mkdtemp(join(tmpdir(), "builders-guard-"));
  try {
    const bad = fixture(tmp);
    const worker = bad.ctx(item.agent);
    const payload = { model: deepseek.id, messages: [{ role: "user", content: "Private build fixture" }] };
    expect(await bad.call({ command: "true" }, { toolName: "bash" }, worker)).toMatchObject(refusal);
    expect(await bad.event("before_provider_request", { payload }, worker)).toEqual({});
    expect(bad.aborts()).toBe(1);

    const isolated = await isolatedFixture(tmp);
    await symlink(tmp, join(isolated, "outside"), "dir");
    await symlink(join(tmp, "not-created.txt"), join(isolated, "dangling"));
    const f = fixture(isolated);
    const child = f.ctx(item.agent);
    const check = await f.call({ command: "test -f specimen.txt", timeout: 5 }, { toolName: "bash" }, child);
    const shellAvailable = process.platform === "linux" && await Promise.all(
      ["/usr/bin/bwrap", "/bin/bash"].map(path => access(path, constants.X_OK)),
    ).then(() => true, () => false);
    if (shellAvailable) {
      expect(check).toMatchObject({
        input: { command: expect.stringMatching(/\/usr\/bin\/bwrap .* -c 'test -f specimen\.txt'$/), timeout: 5 },
      });
    } else {
      expect(check).toMatchObject({ ...refusal, reason: expect.stringContaining("require Linux Bubblewrap") });
    }
    expect(await f.call({ path: "src/specimen.txt", old_string: "before", new_string: "after" }, { toolName: "edit" }, child)).toBeUndefined();
    expect(await f.call({ path: "src/specimen.txt", content: "after" }, { toolName: "write" }, child)).toBeUndefined();
    for (const path of [join(tmp, "file"), "[../escape#abcd]", "../../outside", ".omp/config.yml", ".env.local", "outside/file", "dangling"]) {
      expect(await f.call({ path, content: "refused" }, { toolName: "write" }, child)).toMatchObject(refusal);
    }
    for (const path of [join(tmp, "file"), "../escape", "./.git/config", "outside/file"]) {
      expect(await f.call({ path, old_string: "before", new_string: "after" }, { toolName: "edit" }, child)).toMatchObject(refusal);
    }
    for (const [toolName, input, more] of [
      ["task", item], ["eval", {}], ["web_search", {}], ["grep", { pattern: "local" }],
      ["read", { path: "https://example.org/" }], ["read", { path: "../outside" }],
      ["bash", { command: "test", name: "service" }], ["bash", { command: "$$TEST_ABCDEF123456$$" }],
      ["bash", { command: "true" }, { parentToolCallId: "nested" }],
    ] as const) expect(await f.call(input, { toolName, ...more }, child)).toMatchObject(refusal);

    const edit = { type: "function", function: { name: "edit" } };
    const toolList = [edit, { type: "function", function: { name: "grep" } }, { type: "mcp", name: "fixture" }];
    const outgoing = { ...payload, tools: toolList, models: ["other/model"], tool_choice: toolList[1] };
    expect(await f.event("before_provider_request", { payload: outgoing }, child)).toEqual({ ...payload, tools: [edit] });
    expect(await f.event("before_provider_request", { payload }, f.ctx(item.agent, { ...deepseek, provider: "fallback" }))).toEqual({});
    expect(f.aborts()).toBe(1);
    await f.event("session_start", {}, child);
    expect(f.active()).toEqual(["read", "edit", "write", "bash", "glob"]);
  } finally {
    await rm(tmp, { force: true, recursive: true });
  }
});

test("builder reads and searches validate every explicit target before execution", async () => {
  const tmp = await mkdtemp(join(tmpdir(), "builders-paths-"));
  try {
    const isolated = await isolatedFixture(tmp);
    await mkdir(join(isolated, "src", "logs"), { recursive: true });
    await mkdir(join(isolated, "fixtures"));
    await writeFile(join(isolated, "src", "sample.ts"), "fixture\n");
    await writeFile(join(isolated, "src", "with space.ts"), "fixture\n");
    await writeFile(join(isolated, "src", ".env"), "fixture\n");
    await writeFile(join(isolated, "src", "logs", "nested.ts"), "fixture\n");
    await writeFile(join(tmp, "external.ts"), "fixture\n");
    await symlink(tmp, join(isolated, "outside"), "dir");
    await symlink(join(tmp, "external.ts"), join(isolated, "src", "out.ts"));
    await symlink(".env", join(isolated, "src", "alias.ts"));
    await symlink("sample.ts", join(isolated, "src", "local.ts"));
    await symlink(join(tmp, "external.ts"), join(isolated, "src", "sample.ts:2-3"));

    const f = fixture(isolated);
    delete f.origins.grep;
    const child = f.ctx(item.agent);
    for (const path of ["src/sample.ts", "./src/sample.ts:1", "src/sample.ts:raw:1-2,5", "src/with space.ts:-4", "src/local.ts"]) {
      expect(await f.call({ path }, { toolName: "read" }, child)).toBeUndefined();
    }
    for (const path of [
      "src/.env", "src/.env:1", "src/logs/nested.ts:raw", "src/alias.ts", "src/sample.ts:2-3",
      "outside/external.ts:1", "src/out.ts", "src/sample.ts;../external.ts", "sample.ts", "@/etc/passwd",
      "archive.zip:dir/.env:1", "www.example.org/project", "src/sample.ts?q=.other",
    ]) expect(await f.call({ path }, { toolName: "read" }, child)).toMatchObject(refusal);

    for (const toolName of ["grep", "glob"] as const) {
      for (const path of [
        "src;../outside", "src;\"../external.ts\"", "src;src/.env", "src,src/alias.ts",
        '["src","outside/*.ts"]', ["src", "src/out.ts"], "src outside/*.ts", "src/{.env,ok}",
        "src/{ok,..}/**", "src/logs/**", "./outside/**/*.ts", "@/etc/*", "src;https://example.org/",
      ]) expect(await f.call(toolName === "grep" ? { path, pattern: "fixture" } : { path }, { toolName }, child)).toMatchObject(refusal);
    }

    expect(await f.call({ path: "src/sample.ts:1-2,4", pattern: "fixture" }, { toolName: "grep" }, child)).toEqual({
      input: { path: '["src/sample.ts:1-2,4"]', pattern: "fixture" },
    });
    expect(await f.call({ path: "src/.env:1-2", pattern: "fixture" }, { toolName: "grep" }, child)).toMatchObject(refusal);
    expect(await f.call({ path: "src/sample.ts:2-3", pattern: "fixture" }, { toolName: "grep" }, child)).toMatchObject(refusal);
    expect(await f.call({ path: "src", pattern: "outside;../*.ts" }, { toolName: "glob" }, child)).toMatchObject(refusal);
    const scoped = await f.call({ path: "src;fixtures", pattern: "**/*.{ts,tsx}" }, { toolName: "glob" }, child) as { input: { path: string } };
    expect((JSON.parse(scoped.input.path) as string[]).slice(0, 2)).toEqual(["src/**/*.{ts,tsx}", "fixtures/**/*.{ts,tsx}"]);
  } finally {
    await rm(tmp, { force: true, recursive: true });
  }
});

const builderAdvice: AdvicePlan = {
  opening: { candidate: "The builder changes are ready for review.", evidence: "The isolated task reports its patch result." },
  objection: "An isolated success does not prove the patch was applied. Distinguish the parent state from the worker result.",
  revision: {
    candidate: "Treat parent verification and isolated builder checks as separate evidence.",
    evidence: "The scheduling response reports patch application separately from the worker result.",
    response: "Use the explicit application receipt to evaluate the parent state; do not infer it from a worker completion.",
  },
};

// Run explicitly with SWARM_NATIVE_SMOKE=1 bun test tests/builders.test.ts (Linux, OMP, ovnfs, and bwrap).
// Model transports stay local; editing, testing, diff and apply all go through native OMP.
const nativeTest = process.env.SWARM_NATIVE_SMOKE === "1" ? test : test.skip;
nativeTest("native swarm task confines edits and checks to ovnfs, then applies the patch to the parent", async () => {
  if (process.platform !== "linux") throw new Error("The native builder smoke requires Linux and bubblewrap.");
  await access("/usr/bin/bwrap", constants.X_OK);
  const status = Bun.spawnSync(["ovnfs", "--json", "status"]);
  if (status.exitCode !== 0) throw new Error(status.stderr.toString());
  const daemon = JSON.parse(status.stdout.toString()) as { state: string; mount: string };
  // Borrow the running daemon; the native task owns and removes only its own fixture checkout.
  const tmp = await mkdtemp(join(await realpath(tmpdir()), "builders-native-"));
  const environment = {
    PATH: process.env.PATH, HOME: join(tmp, "home"), PI_CODING_AGENT_DIR: join(tmp, "home", ".omp", "agent"),
    XDG_STATE_HOME: join(tmp, "state"), XDG_CACHE_HOME: join(tmp, "cache"), XDG_CONFIG_HOME: join(tmp, "config"),
    OVNFS_STATE: daemon.state, OVNFS_MOUNT: daemon.mount, GIT_CONFIG_NOSYSTEM: "1",
  };
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    async fetch(request) {
      const { model, messages, tools } = await request.json();
      const step = advisorTurn(messages);
      if (model !== deepseek.id || step?.kind !== "request" || !step.text.includes("Scope: project")) {
        throw new Error("Unexpected canonical inference request in the builder fixture");
      }
      const advice = scriptedAdvice(step, tools, builderAdvice);
      if (!advice?.content) throw new Error("Missing synthetic advisor response");
      const chunk = {
        id: "chatcmpl-builder-advisor", object: "chat.completion.chunk", created: 1, model,
        choices: [{ index: 0, delta: { role: "assistant", content: advice.content }, finish_reason: "stop" }],
      };
      return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, { headers: { "Content-Type": "text/event-stream" } });
    },
  });
  try {
    const repo = join(tmp, "repo");
    const agents = join(repo, ".omp", "agents");
    const specimen = join(repo, "specimen.txt");
    await mkdir(agents, { recursive: true });
    await mkdir(environment.HOME, { recursive: true });
    await copyFile(join(import.meta.dir, "../agents/swarm-builder.md"), join(agents, "swarm-builder.md"));
    await writeFile(specimen, "before\n");
    const scope = join(repo, "scope");
    await mkdir(join(scope, "logs"), { recursive: true });
    for (const path of ["safe.txt", ".ENV.local", "private.LOG", "logs/nested.txt"]) {
      await writeFile(join(scope, path), "fixture search needle\n");
    }
    for (const args of [["init", "-q"], ["add", "specimen.txt", "scope"], ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", "fixture"]]) {
      const git = Bun.spawnSync(["git", "-C", repo, ...args], { env: environment });
      if (git.exitCode !== 0) throw new Error(git.stderr.toString());
    }
    const config = join(tmp, "settings.yml");
    const extension = join(tmp, "fixture.ts");
    await writeFile(config, "task:\n  isolation:\n    enabled: true\nisolation:\n  backend: auto\n");
    await writeFile(extension, fixtureExtension(`${server.url}v1/chat/completions`));
    for (const [scenario, marker, expected] of [
      ["read-only", "READ_ONLY_REFUSED", "before\n"], ["omitted", "ISOLATION_REFUSED", "before\n"],
      ["bad-check", "FAILED_TEST_NOT_APPLIED", "before\n"], ["valid", "PATCH_AND_TEST_APPLIED", "after\n"],
      ["cycle", "PATCH_CYCLE", "version A\n"],
    ]) {
      const task = "Change and verify this disposable fixture";
      const prompt = scenario === "read-only" ? `/swarm --read-only ${task}`
        : scenario === "cycle" ? `/swarm --verify ${task}` : `/swarm ${task}`;
      const omp = Bun.spawn([
        "omp", "--cwd", repo, "--config", config, "--no-session", "--max-time", "12s",
        "--no-judge", "--no-spotlight", "--no-skills", "--no-rules", "--no-context-files", "--no-lsp",
        "--no-extensions", "--approval-mode", "yolo", "-e", extension, "-e", join(import.meta.dir, "../extensions/swarm.ts"),
        "--model", `boundless/${deepseek.id}`, "-p", prompt,
      ], {
        env: { ...environment, SWARM_FIXTURE_CASE: scenario,
          ...(scenario === "cycle" && { OMP_SWARM_VERIFY_JSON: JSON.stringify(["bun", "-e", "process.exit(3)"]) }) },
        stdout: "pipe", stderr: "pipe",
      });
      const [code, stdout, stderr] = await Promise.all([omp.exited, omp.stdout.text(), omp.stderr.text()]);
      if (code !== 0 || !stdout.includes(marker)) throw new Error([stdout, stderr].filter(Boolean).join("\n"));
      expect(await readFile(specimen, "utf8")).toBe(expected);
      if (scenario === "valid" || scenario === "cycle") {
        expect(await readFile(join(repo, "expected.txt"), "utf8")).toBe(scenario === "valid" ? "after\n" : "version A\n");
      }
      if (scenario === "cycle") {
        expect(stderr, stdout).toContain("without repair progress");
        const feeds = join(environment.PI_CODING_AGENT_DIR, "swarm");
        const records = (await readdir(feeds)).filter(file => file.endsWith(".swarm"));
        const events = (await Promise.all(records.map(file => readFile(join(feeds, file), "utf8"))))
          .flatMap(text => text.trim().split("\n").map(line => JSON.parse(line)));
        expect(events.filter(e => e.text === "Running operator check")).toHaveLength(3);
        expect(events.some(e => e.kind === "close" && e.state === "failed" && e.text.includes("3 native batches"))).toBe(true);
      }
      if (scenario === "valid") {
        const dir = join(environment.PI_CODING_AGENT_DIR, "swarm");
        const feeds = (await readdir(dir)).filter(file => file.endsWith(".swarm"));
        const runs = (await Promise.all(feeds.map(file => readFile(join(dir, file), "utf8"))))
          .map(text => text.trim().split("\n").map(line => JSON.parse(line)));
        const successful = runs.filter(events => events.some(event =>
          event.role === "swarm-builder" && event.state === "complete"));
        expect(successful.flatMap(events => events.filter(event => event.role === "swarm-builder" && event.state === "complete"))
          .map(event => event.text)).toEqual(Array(2).fill("Task completed · batch patch applied; verify combined changes"));
        expect(successful.flatMap(events => events.filter(event => event.kind === "close"))
          .map(event => event.state)).toEqual(["complete"]);
      }
    }
  } finally {
    server.stop(true);
    await rm(tmp, { force: true, recursive: true });
  }
}, 45_000);

const fixtureExtension = (endpoint: string) => `
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { createAssistantMessageEventStream } from "@oh-my-pi/pi-ai";
import { advisorTurn, scriptedAdvice } from ${JSON.stringify(join(import.meta.dir, "advisor-fixture.ts"))};
const id = ${JSON.stringify(deepseek.id)};
const advicePlan = ${JSON.stringify(builderAdvice)};
const parent = join(import.meta.dir, "repo");
const specimen = join(parent, "specimen.txt");
const relativeTicket = "Update only specimen.txt in this disposable fixture.";
const usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
const workerTask = {
  ...${JSON.stringify({ ...item, name: "BuildFixture" })},
  task: relativeTicket.replace("specimen.txt", () => specimen),
};
const contract = { ...workerTask, name: "Contract", task: "Write the output contract in expected.txt only." };
const call = (name, args, phase = name) => ({ type: "toolCall", id: "fixture-" + phase, name, arguments: args });
const edit = (path, replacement, phase) => call("edit", { input: "@@:open " + path + "\\n@@:find\\nbefore\\n@@:rep\\n" + replacement }, phase);
const shellQuote = value => "'" + value.replaceAll("'", "'\\\\''") + "'";
export default function (pi) {
  const scenario = process.env.SWARM_FIXTURE_CASE;
  const native = globalThis.fetch;
  globalThis.fetch = Object.assign((url, init) => {
    const target = String(url?.url ?? url);
    if (target === ${JSON.stringify(`${deepseek.baseUrl}/chat/completions`)}) return native(${JSON.stringify(endpoint)}, init);
    throw new Error("Unexpected external builder fixture request");
  }, native);
  pi.registerProvider("boundless", {
    baseUrl: ${JSON.stringify(deepseek.baseUrl)}, api: "openai-completions", apiKey: "fixture-key",
    models: [{ id, name: "Builder fixture", reasoning: true, input: ["text"], cost: usage.cost, contextWindow: 32768, maxTokens: 1024 }],
    stream(model, context, options) {
      const stream = createAssistantMessageEventStream();
      const base = { role: "assistant", api: model.api, provider: model.provider, model: model.id, usage, timestamp: Date.now() };
      void (async () => {
        const payload = { model: model.id, messages: context.messages, tools: context.tools?.map(tool => ({ type: "function", function: { name: tool.name } })) };
        const guarded = (await options.onPayload?.(payload, model)) ?? payload;
        if (!guarded.messages) throw new Error("Transport refused fixture payload");
        const last = context.messages.findLast(entry => entry.role === "toolResult" && entry.toolName !== "swarm_advice");
        const worker = guarded.tools?.some(tool => tool.function?.name === "edit") &&
          !guarded.tools.some(tool => tool.function?.name === "task");
        const adviceStep = advisorTurn(guarded.messages);
        if (adviceStep?.kind === "request" && !adviceStep.text.includes("Scope: project")) {
          throw new Error("Expected a project advisor for the builder batch");
        }
        const advice = scriptedAdvice(adviceStep, guarded.tools, advicePlan);
        let next;
        if (advice && !(adviceStep?.kind === "result" && adviceStep.verdict === "accepted")) {
          next = advice.call ? call("swarm_advice", advice.call, "advice-" + guarded.messages.length)
            : { type: "text", text: advice.content };
        } else if (worker && JSON.stringify(guarded.messages.findLast(entry => entry.role === "user")).includes("expected.txt")) {
          if (last?.isError) throw new Error("Contract failed: " + JSON.stringify(last.content));
          next = last ? { type: "text", text: "Saved the independent output contract." }
            : call("write", { path: "expected.txt", content: scenario === "valid" ? "after\\n" : "version A\\n" });
        } else if (scenario === "cycle") {
          if (last?.isError) throw new Error("Cycle failed: " + JSON.stringify(last.content));
          if (worker) {
            const version = JSON.stringify(guarded.messages).includes("Select version B") ? "B" : "A";
            next = last ? { type: "text", text: "Changed specimen.txt to " + version }
              : call("write", { path: "specimen.txt", content: "version " + version + "\\n" });
          } else {
            const history = JSON.stringify(guarded.messages);
            const step = history.includes("Repair attempt 2.") ? 2 : history.includes("Repair attempt 1.") ? 1 : 0;
            next = !last || !history.includes("fixture-cycle-" + step)
              ? call("task", { context: "Disposable fixture.", tasks: [{ ...workerTask, isolated: true, name: "Cycle" + step,
                task: "Select version " + (step === 1 ? "B" : "A") + " for specimen.txt" }, ...(step === 0 ? [contract] : [])] }, "cycle-" + step)
              : { type: "text", text: "PATCH_CYCLE" };
          }
        } else if (!worker && !last) {
          next = call("task", { context: "Trusted first-party fixture.", tasks: [
            { ...workerTask, isolated: scenario === "omitted" ? undefined : true }, ...(scenario === "valid" ? [contract] : []),
          ] });
        } else if (worker && !last) {
          const ticket = JSON.stringify(guarded.messages.findLast(entry => entry.role === "user"));
          const relative = ticket?.replace("Update only ./", "Update only ");
          if (!relative?.includes(relativeTicket) || ticket.includes(specimen)) throw new Error("Expected a checkout-relative child ticket: " + ticket);
          next = scenario === "valid" ? call("grep", { path: "scope", pattern: "fixture search needle", gitignore: false })
            : edit("specimen.txt", "after");
        } else if (worker && (last.toolName === "grep" || last.toolName === "glob")) {
          const output = JSON.stringify(last.content);
          if (last.isError || !output.includes("safe.txt") || /\\.ENV\\.local|private\\.LOG|nested\\.txt/.test(output)) {
            throw new Error("Native search returned the wrong scope: " + output);
          }
          next = last.toolName === "grep" ? call("glob", { path: "scope", pattern: "**/*", gitignore: false })
            : edit("specimen.txt", "after");
        } else if (worker && last.toolCallId === "fixture-edit" && scenario === "valid") {
          if (last.isError) throw new Error("Native edit failed: " + JSON.stringify(last.content));
          if (await readFile(specimen, "utf8") !== "before\\n") throw new Error("Parent changed after the isolated edit");
          next = edit(specimen, "unconfined edit", "parent-edit");
        } else if (worker && last.toolCallId === "fixture-parent-edit") {
          const output = JSON.stringify(last.content);
          if (!last.isError || !output.includes("relative project paths")) throw new Error("Absolute parent edit was not refused: " + output);
          if (await readFile(specimen, "utf8") !== "before\\n") throw new Error("Parent changed after the absolute edit attempt");
          next = call("bash", {
            command: 'printf "%s %s\\\\n" "parent write" "attempted" && printf "%s\\\\n" "unconfined shell" > ' + shellQuote(specimen),
            timeout: 5,
          }, "parent-bash");
        } else if (worker && (last.toolCallId === "fixture-parent-bash" || last.toolCallId === "fixture-edit")) {
          const output = JSON.stringify(last.content);
          if (last.toolCallId === "fixture-parent-bash") {
            if (await readFile(specimen, "utf8") !== "before\\n") throw new Error("Parent changed after the absolute shell write attempt");
            if (!last.isError || !output.includes("parent write attempted")) throw new Error("The shell did not run and deny the parent write: " + output);
          } else {
            if (last.isError) throw new Error("Native edit failed: " + output);
            if (await readFile(specimen, "utf8") !== "before\\n") throw new Error("Parent changed before verification");
          }
          const expected = scenario === "bad-check" ? "never-expected" : "after";
          next = call("bash", { command: [
            'test "$(pwd -P)" = "$(git rev-parse --show-toplevel)"',
            'test "$(pwd -P)" != ' + shellQuote(parent),
            'test -n "$(git config --get ovnfs.checkout)"',
            'test "$(cat specimen.txt)" = ' + shellQuote(expected),
            'temp=$(mktemp)',
            'printf "%s\\\\n" "temporary contents" > "$temp"',
            'test "$(cat "$temp")" = "temporary contents"',
            'rm -- "$temp"',
            '! (printf "%s\\\\n" "unchecked replacement" > specimen.txt) 2>/dev/null',
            'test "$(cat specimen.txt)" = ' + shellQuote(expected),
            'printf "%s %s\\\\n" "isolated check" "passed"',
          ].join(" && "), timeout: 5 });
        } else if (worker && last.toolCallId === "fixture-bash") {
          if (last.isError || !JSON.stringify(last.content).includes("isolated check passed")) throw new Error("Native check failed: " + JSON.stringify(last.content));
          if (await readFile(specimen, "utf8") !== "before\\n") throw new Error("Parent changed during verification");
          next = { type: "text", text: "Updated specimen.txt and passed the scoped native bash check." };
        } else {
          const output = JSON.stringify(last.content);
          const marker = scenario === "valid"
            ? output.includes("Applied patches: yes") && output.includes("passed the scoped native bash check") && "PATCH_AND_TEST_APPLIED"
            : scenario === "bad-check"
              ? output.includes("Native check failed") && !output.includes("Applied patches: yes") && "FAILED_TEST_NOT_APPLIED"
              : scenario === "read-only"
                ? output.includes("implementation-capable swarm") && "READ_ONLY_REFUSED"
                : output.includes("explicitly on every builder task") && "ISOLATION_REFUSED";
          next = { type: "text", text: marker || "FAILURE: " + output };
        }
        const message = { ...base, content: [next], stopReason: next.type === "toolCall" ? "toolUse" : "stop" };
        stream.push({ type: "start", partial: message });
        if (next.type === "toolCall") {
          stream.push({ type: "toolcall_start", contentIndex: 0, partial: message });
          stream.push({ type: "toolcall_end", contentIndex: 0, toolCall: next, partial: message });
        }
        stream.push({ type: "done", reason: message.stopReason, message });
      })().catch(error => {
        stream.push({ type: "error", reason: "error", error: { ...base, content: [], stopReason: "error", errorMessage: String(error) } });
      });
      return stream;
    },
  });
}
`;
