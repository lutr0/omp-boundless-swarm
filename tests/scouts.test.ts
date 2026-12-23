import { afterEach, beforeEach, expect, test } from "bun:test";
import { copyFile, mkdir, mkdtemp, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { installScouts, isPublicUrl } from "../extensions/lib/scouts";
import { type AdvicePlan, advisorTurn, scriptedAdvice } from "./advisor-fixture";

const web = "swarm-web";
const project = "swarm-project";
const deepseek = {
  id: "deepseek/deepseek-v4.1-flash-1214",
  provider: "boundless",
  api: "openai-completions",
  baseUrl: "https://api.inference.boundless.network/v1",
};
const kimi = { ...deepseek, id: "moonshotai/kimi-k3.1-pro" };
const qwen = { ...deepseek, id: "qwen/qwen4-35b-a3b" };
const blocked = { block: true };
type Handler = (event: Record<string, unknown>, ctx: ExtensionContext) => unknown;

let agentDir: string;
let previousAgentDir: string | undefined;
beforeEach(async () => {
  previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  agentDir = await mkdtemp(join(tmpdir(), "scouts-agent-"));
  process.env.PI_CODING_AGENT_DIR = agentDir;
});
afterEach(async () => {
  if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
  await rm(agentDir, { recursive: true, force: true });
});

function setup() {
  let allowed = false;
  let available = [qwen, deepseek, kimi];
  let active = ["read", "web_search", "mcp__fixture__read", "bash"];
  let aborts = 0;
  const handlers = new Map<string, Handler>();
  installScouts({
    on: (event: string, fn: Handler) => handlers.set(event, fn),
    getActiveTools: () => active,
    setActiveTools: async (names: string[]) => { active = names; },
  } as unknown as ExtensionAPI, () => allowed);
  function ctx(name?: string, cwd = ".", model = deepseek): ExtensionContext {
    return {
      cwd, model, agent: { kind: name ? "sub" : "main", name: name ?? "main" },
      models: { list: () => available }, abort: () => { aborts++; },
    } as unknown as ExtensionContext;
  }
  return {
    active: () => active,
    aborts: () => aborts,
    authorize: (value: boolean) => { allowed = value; },
    catalog: (value: typeof available) => { available = value; },
    ctx,
    start: (context: ExtensionContext) => handlers.get("session_start")!({}, context),
    call(toolName: string, input: Record<string, unknown>, context = ctx(), parentToolCallId?: string) {
      return handlers.get("tool_call")!({ toolCallId: "call", toolName, input, parentToolCallId }, context);
    },
    spawn(agent: string, itemIndex = 0, parentToolCallId: string | null = "call", context = ctx()) {
      return handlers.get("before_subagent_spawn")!({ agent, itemIndex, parentToolCallId: parentToolCallId ?? undefined }, context);
    },
    request(payload: unknown, context: ExtensionContext) {
      return handlers.get("before_provider_request")!({ payload }, context);
    },
  };
}

test("ordinary task calls are unaffected, but both scout launch hooks require active main-session permission", () => {
  const hooks = setup();
  expect(hooks.call("task", { tasks: [{ agent: "scout" }, { agent: "reviewer" }] })).toBeUndefined();
  expect(hooks.spawn("scout")).toBeUndefined();
  expect(hooks.call("task", { agent: web })).toMatchObject(blocked);
  expect(hooks.spawn(web)).toMatchObject(blocked);

  hooks.authorize(true);
  expect(hooks.call("task", { agent: web }, hooks.ctx("scout"))).toMatchObject(blocked);
  expect(hooks.call("task", { agent: web }, hooks.ctx(), "eval-call")).toMatchObject(blocked);
  expect(hooks.spawn(web, 0, null)).toMatchObject(blocked);
  expect(hooks.call("task", { agent: web })).toBeUndefined();
  expect(hooks.spawn(web, 0, "call", hooks.ctx("scout"))).toMatchObject(blocked);
  hooks.authorize(false);
  expect(hooks.spawn(web)).toMatchObject(blocked);
});

test("screen scout assignments and outgoing search arguments before secret restoration", () => {
  const hooks = setup();
  hooks.authorize(true);
  const secret = "$$TEST_ABCDEF123456$$";
  expect(hooks.call("task", { context: secret, tasks: [{ agent: web }] })).toMatchObject(blocked);
  expect(hooks.call("task", { tasks: [{ agent: project, task: `Bearer ${"a".repeat(30)}` }] })).toMatchObject(blocked);
  expect(hooks.spawn(project)).toMatchObject(blocked);
  const child = hooks.ctx(web);
  for (const query of [secret, "(site:service.internal OR site:example.org)", "https://example.org/?refresh_token=example"]) {
    expect(hooks.call("web_search", { query }, child)).toMatchObject(blocked);
  }
  for (const suffix of [secret, encodeURIComponent(secret), "?client_secret=example", "#id_token=example"]) {
    expect(hooks.call("read", { path: `https://example.org/${suffix}` }, child)).toMatchObject(blocked);
  }
});

test("only matching same-role batch items can launch, with exact authenticated Boundless candidates", () => {
  const hooks = setup();
  hooks.authorize(true);
  expect(hooks.call("task", { tasks: [{ agent: web }, { agent: project }] })).toMatchObject(blocked);
  expect(hooks.call("task", { tasks: [{ agent: web }, { agent: "reviewer" }] })).toMatchObject(blocked);
  expect(hooks.call("task", { agent: project, tools: ["custom_read"] })).toMatchObject(blocked);
  expect(hooks.call("task", { tasks: Array.from({ length: 64 }, () => ({ agent: web })) })).toBeUndefined();
  expect(hooks.spawn(project, 63)).toMatchObject(blocked);
  expect(hooks.spawn(web, 64)).toMatchObject(blocked);
  expect(hooks.spawn(web, 63)).toEqual({ model: [
    `boundless/${deepseek.id}:high`, `boundless/${kimi.id}:high`, `boundless/${qwen.id}:low`,
  ] });
  expect(hooks.spawn(web, 63)).toMatchObject(blocked);

  hooks.catalog([
    { ...deepseek, id: `${deepseek.id}-unlisted` },
    { ...deepseek, provider: "other" },
    { ...deepseek, baseUrl: "https://example.com/remote" },
  ]);
  expect(hooks.spawn(web, 6)).toMatchObject({ ...blocked, reason: expect.stringContaining("authenticated") });
  expect(hooks.call("task", { agent: web })).toMatchObject({ ...blocked, reason: expect.stringContaining("authenticated") });
  hooks.catalog([qwen]);
  expect(hooks.call("task", { agent: project })).toBeUndefined();
  expect(hooks.spawn(project)).toEqual({ model: [`boundless/${qwen.id}:low`] });
});

test("each scout pin requires its exact authenticated model and aborts alternate routes", async () => {
  const roleDir = join(agentDir, "swarm");
  await mkdir(roleDir, { mode: 0o700 });
  await writeFile(join(roleDir, "roles.yml"), "swarm-web: { model: qwen }\nswarm-project: { model: kimi }\n", { mode: 0o600 });
  for (const [role, pin, effort] of [[web, qwen, "low"], [project, kimi, "high"]] as const) {
    const hooks = setup();
    hooks.authorize(true);
    hooks.catalog([deepseek]);
    expect(hooks.call("task", { agent: role })).toMatchObject({ ...blocked, reason: expect.stringContaining("swarm/roles.yml") });
    hooks.catalog([deepseek, qwen, kimi]);
    expect(hooks.call("task", { agent: role })).toBeUndefined();
    expect(hooks.spawn(role)).toEqual({ model: [`boundless/${pin.id}:${effort}`] });

    const payload = { model: pin.id, messages: [{ role: "user", content: "Screened evidence question." }] };
    const child = hooks.ctx(role, ".", pin);
    const alternate = { ...payload, model: deepseek.id };
    expect(hooks.request(payload, child)).toBeUndefined();
    expect(hooks.request(alternate, child)).toEqual({});
    expect(hooks.request(alternate, hooks.ctx(role))).toEqual({});
    expect(hooks.aborts()).toBe(2);
  }
});

test("public targets reject alternate literal IPs, internal names, and non-anonymous URLs", () => {
  for (const allowed of ["https://example.com/guide#feature", "http://docs.example.org/v2?locale=en", "https://example.com/:5-7", "https://bücher.de/"]) {
    expect(isPublicUrl(allowed)).toBe(true);
  }
  for (const refused of [
    "file:///source.md", "local://notes.md", "https:///example.com/", "https://localhost/source", "https://service.internal/",
    "https://service.local./", "https://example.com@service.test/", "https://@example.com/", "https://example.com:8080/",
    "https://127.1/", "https://0x7f000001/", "https://[::1]/", "https://8.8.8.8/", "https://example.com/%0a",
    "https://example.com/a;source.md", "https://example.com/?%74oken=fixture", "https://example.com/\nfoo",
  ]) expect(isPublicUrl(refused)).toBe(false);
});

test("scouts can use only their own evidence tools and cannot delegate image questions", async () => {
  const dir = await mkdtemp(join(tmpdir(), "swarm-scouts-"));
  try {
    const root = join(dir, "project");
    await mkdir(root);
    await Promise.all([
      writeFile(join(root, "source.md"), "First-party fixture."),
      writeFile(join(root, "example.log"), "Excluded fixture."),
      writeFile(join(dir, "outside.md"), "Outside fixture."),
      symlink(join(dir, "outside.md"), join(root, "link.md")),
    ]);
    const hooks = setup();
    const webCtx = hooks.ctx(web, root);
    const projectCtx = hooks.ctx(project, root);
    expect(hooks.call("read", { path: "https://example.com/spec" }, webCtx)).toBeUndefined();
    expect(hooks.call("web_search", { query: "site:example.com release notes" }, webCtx)).toBeUndefined();
    expect(hooks.call("web_search", { query: "site:service.internal release notes" }, webCtx)).toMatchObject(blocked);
    expect(hooks.call("read", { path: "source.md" }, webCtx)).toMatchObject(blocked);
    expect(await hooks.call("read", { path: "https://example.com/spec" }, projectCtx)).toMatchObject(blocked);
    expect(hooks.call("web_search", { query: "release notes" }, projectCtx)).toMatchObject(blocked);
    for (const tool of ["mcp__fixture__read", "bash", "attachment_qa", "task"]) {
      expect(hooks.call(tool, {}, webCtx)).toMatchObject(blocked);
    }
    expect(await hooks.call("read", { path: "./source.md:1:raw" }, projectCtx)).toBeUndefined();
    for (const path of ["../outside.md", "local://source.md", "source.md?q=describe", "source.md:img", "link.md", "example.log", root]) {
      expect(await hooks.call("read", { path }, projectCtx)).toMatchObject(blocked);
    }
  } finally {
    await rm(dir, { force: true, recursive: true });
  }
});

test("native request tools are role scoped; a fallback cannot forward the scout's content", async () => {
  const hooks = setup();
  const read = { type: "function", function: { name: "read" } };
  const search = { type: "function", function: { name: "web_search" } };
  const payload = {
    model: deepseek.id,
    messages: [{ role: "user", content: "Screened evidence question." }],
    tools: [read, search, { type: "mcp", name: "mcp__fixture__read" }],
    tool_choice: { type: "function", function: { name: "web_search" } },
    models: ["other/model"],
  };
  const projectCtx = hooks.ctx(project);
  expect(hooks.request(payload, hooks.ctx())).toBeUndefined();
  expect(hooks.request(payload, projectCtx)).toEqual({ model: payload.model, messages: payload.messages, tools: [read] });
  expect(hooks.request(payload, hooks.ctx(web))).toEqual({
    model: payload.model, messages: payload.messages, tools: [read, search], tool_choice: payload.tool_choice,
  });
  expect(hooks.request(payload, hooks.ctx(project, ".", { ...deepseek, provider: "other" }))).toEqual({});
  expect(hooks.aborts()).toBe(0);
  await hooks.start(projectCtx);
  expect(hooks.active()).toEqual(["read"]);
});

const nativeTest = process.env.SWARM_NATIVE_SMOKE === "1" ? test : test.skip;
nativeTest("native asynchronous project scouts stay owned through operator steering and resume on delivery", async () => {
  const dir = await mkdtemp(join(tmpdir(), "scouts-native-"));
  const repo = join(dir, "repo");
  const agents = join(repo, ".omp/agents");
  const scouts = Array.from({ length: 8 }, (_, i) => ({
    name: `Scout${i + 1}`, path: `specimen-${i + 1}.txt`, evidence: `Fixture observation [${i + 1}].`,
  }));
  const completion = "All eight project observations verified.";
  const steer = "Check all eight observations before signing off.";
  const advicePlan: AdvicePlan = {
    opening: { candidate: "All eight observations were received.", evidence: "Eight assigned scout reports are in scope." },
    objection: "Eight reports could duplicate an observation. Check each numbered report against its assigned file.",
    revision: {
      candidate: "Each of the eight assigned files produced its corresponding numbered observation.",
      evidence: "The reported observation numbers cover one through eight without repeats.",
      response: "Checked the distinct numbered observations rather than tallying messages.",
    },
  };
  const advisorPhases: string[] = [];
  let coordinatorReceived = false;
  let soloSteps = 0;
  let autoSteered = false;
  let rawSteerForwarded = false;
  const scheduled = Promise.withResolvers<void>();
  const inspected = Promise.withResolvers<void>();
  let launched = false;
  let attemptedStop = false;
  let indexed = false;
  let waits = 0;
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    async fetch(request) {
      const { model, messages, tools } = await request.json() as {
        model: string; messages: { role: string; content?: unknown; tool_call_id?: string }[]; tools?: unknown[];
      };
      const respond = (delta: { content?: string; tool_calls?: unknown[] }) => {
        const chunk = { id: "chatcmpl-scout-fixture", object: "chat.completion.chunk", created: 1, model,
          choices: [{ index: 0, delta: { role: "assistant", ...delta }, finish_reason: delta.tool_calls ? "tool_calls" : "stop" }] };
        return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, { headers: { "Content-Type": "text/event-stream" } });
      };
      const call = (id: string, name: string, args: object) => respond({ tool_calls: [{
        index: 0, id, type: "function", function: { name, arguments: JSON.stringify(args) },
      }] });
      const adviceStep = advisorTurn(messages);
      if (adviceStep?.kind === "request") {
        if (!adviceStep.text.includes("Scope: project")) throw new Error("Expected the project advisor");
        advisorPhases.push(adviceStep.phase);
      }
      const advice = scriptedAdvice(adviceStep, tools, advicePlan);
      if (advice?.call) {
        const transcript = JSON.stringify(messages);
        if (!scouts.every(({ evidence }) => transcript.includes(evidence))) {
          throw new Error("The advisor gate opened before the scout deliveries settled");
        }
        return call(`fixture_advice_${messages.length}`, "swarm_advice", advice.call);
      }
      if (advice?.content && adviceStep?.kind === "request") return respond({ content: advice.content });
      if (model === deepseek.id) {
        rawSteerForwarded ||= JSON.stringify(messages).includes(steer);
        // A blocking task could not return its scheduling receipt while the scouts are held here.
        await scheduled.promise;
        const assignment = JSON.stringify(messages.findLast(message => message.role === "user")?.content ?? "");
        const scout = scouts.find(({ path }) => assignment.includes(path));
        if (!scout) throw new Error(`Missing scout assignment: ${assignment}`);
        if (scouts.indexOf(scout) >= 4) await inspected.promise;
        const result = messages.findLast(message => message.role === "tool");
        if (!result) return call(`fixture_read_${scout.name}`, "read", { path: scout.path });
        if (!JSON.stringify(result.content)?.includes(scout.evidence)) throw new Error(`Native read failed for ${scout.name}`);
        return respond({ content: scout.evidence });
      }
      if (model !== "parent") throw new Error(`Unexpected model: ${model}`);
      coordinatorReceived ||= JSON.stringify(messages).includes(steer);
      if (!launched) {
        if (soloSteps < 2) return call("scope_" + ++soloSteps, "read", { path: "overview.txt" });
        autoSteered = JSON.stringify(messages).includes("Swarm auto-steer:");
        if (!autoSteered) return respond({ content: "No delegation guidance." });
        launched = true;
        return call("fixture_batch", "task", {
          i: "Checking project observations", context: "Only the assigned disposable first-party fixture files are in scope.",
          tasks: scouts.map(({ name, path }) => ({
            name, agent: project, task: `Read ${path} and report its observation.`, solutionSpace: "One local file read",
          })),
        });
      }
      if (!messages.some(message => message.role === "tool" && message.tool_call_id === "fixture_batch")) {
        throw new Error("Parent did not receive the native scheduling receipt");
      }
      if (!attemptedStop) {
        attemptedStop = true;
        // Hold every scout until the native idle steer wakes the parent.
        return respond({ content: "Dispatch complete." });
      }
      if (!coordinatorReceived) return respond({ content: "Still waiting for correction." });
      scheduled.resolve();
      if (!indexed) {
        const work = messages.find(message => message.role === "tool" && message.tool_call_id === "fixture_work");
        if (!work) return call("fixture_work", "swarm_work", {});
        const index = JSON.stringify(work.content);
        indexed = index.includes("active") && scouts.every(scout => index.includes(scout.name) && !index.includes(scout.path));
        inspected.resolve();
        if (!indexed) return respond({ content: `Unexpected native assignment index: ${index}` });
      }
      const transcript = JSON.stringify(messages);
      if (scouts.every(({ evidence }) => transcript.includes(evidence))) {
        // Merely waiting or asking for status after a steer is not permission
        // to resume. Check a reported observation against the original file.
        if (!messages.some(message => message.tool_call_id === "verify_observation")) {
          return call("verify_observation", "read", { path: scouts[0].path });
        }
        return respond({ content: completion });
      }
      if (++waits > scouts.length * 2) throw new Error("Native wait did not deliver every scout observation");
      return call(`fixture_wait_${waits}`, "wait", { i: "Joining project scouts" });
    },
  });
  try {
    await mkdir(agents, { recursive: true });
    const adapter = join(dir, "transport.ts");
    const endpoint = `${server.url}v1/chat/completions`;
    const provider = (baseUrl: string, id: string) => ({
      type: "litellm", baseUrl, api: deepseek.api, apiKey: "fixture-key",
      models: [{ id, name: id, reasoning: false, contextWindow: 128000, maxTokens: 4096 }],
    });
    await Promise.all([
      copyFile(join(import.meta.dir, "../agents/swarm-project.md"), join(agents, "swarm-project.md")),
      writeFile(join(repo, "overview.txt"), "Each independent check has a separate file."),
      ...scouts.map(({ path, evidence }) => writeFile(join(repo, path), `${evidence}\n`)),
      writeFile(join(dir, "models.yml"), JSON.stringify({ providers: {
        fixture: provider(`${server.url}v1`, "parent"), boundless: provider(deepseek.baseUrl, deepseek.id),
      } })),
      writeFile(join(dir, "config.yml"), JSON.stringify({
        modelRoles: { default: "fixture/parent" }, tools: { approvalMode: "yolo" },
        async: { enabled: true }, task: { batch: true, maxConcurrency: 4, completionProbe: false },
        memory: { backend: "off" }, autolearn: { enabled: false },
      })),
      writeFile(adapter, `export default function transport(pi) {
        let sent = false;
        pi.on("agent_end", (event, ctx) => {
          if (sent || !event.willContinue || ctx.agent.kind !== "main" || !ctx.getAsyncJobSnapshot()?.running.some(job => job.type === "task")) return;
          sent = true;
          // Submit on the next event-loop turn, after agent_end unwinds.
          setImmediate(async () => {
            if (!ctx.isIdle()) throw new Error("Expected an idle scheduling pause");
            await pi.sendUserMessage(${JSON.stringify(steer)}, { deliverAs: "steer", attribution: "user" });
          });
        });
        const native = globalThis.fetch;
        globalThis.fetch = Object.assign((url, init) => {
          const target = String(url?.url ?? url);
          if (target === ${JSON.stringify(`${deepseek.baseUrl}/chat/completions`)} || target === ${JSON.stringify(endpoint)}) {
            return native(${JSON.stringify(endpoint)}, init);
          }
          throw new Error("Unexpected external fixture request");
        }, native);
      }`),
    ]);

    const child = Bun.spawn([
      "omp", "--no-session", "--no-title", "--no-context-files", "--no-skills", "--no-rules", "--no-extensions",
      "-e", adapter, "-e", join(import.meta.dir, "../extensions/swarm.ts"), "--no-prewalk", "--no-lsp", "--no-judge", "--no-spotlight",
      "--model", "fixture/parent", "--wait-async", "-p", "/swarm --read-only Check the eight disposable project files",
    ], {
      cwd: repo, stdin: "ignore", stdout: "pipe", stderr: "pipe", signal: AbortSignal.timeout(12_000),
      env: { HOME: dir, PATH: process.env.PATH, PI_CODING_AGENT_DIR: dir, OMP_LOCAL_AUTH: "1" },
    });
    const [exit, stdout, stderr] = await Promise.all([child.exited, child.stdout.text(), child.stderr.text()]);
    const diagnostic = `${stdout}\n${stderr}`;
    expect(exit, diagnostic).toBe(0);
    expect(stdout, diagnostic).toContain(completion);
    expect(indexed).toBe(true);
    expect(autoSteered).toBe(true);
    expect(coordinatorReceived).toBe(true);
    expect(rawSteerForwarded).toBe(false);
    expect(advisorPhases).toEqual(["challenge", "reassess"]);

    const feedDir = join(dir, ".omp/agent/swarm");
    const feeds = (await readdir(feedDir)).filter(file => file.endsWith(".swarm"));
    expect(feeds).toHaveLength(1);
    const events = (await Bun.file(join(feedDir, feeds[0])).text()).trim().split("\n")
      .map(line => JSON.parse(line) as { kind: string; from: string; role?: string; state?: string });
    expect(JSON.stringify(events)).not.toContain(steer);
    const reminders = events.flatMap(event => "text" in event && String(event.text).startsWith("Auto-steer") ? [event.text] : []);
    expect(reminders).toEqual([expect.stringContaining("no review wave or native swarm batch completed"), "Auto-steer · advisor review outstanding (project)"]);
    expect(events.filter(event => event.kind === "state" && event.from === "Swarm" &&
      "text" in event && event.text === "Operator steer received by coordinator")).toHaveLength(1);
    const states = events.filter(event => event.kind === "state" && event.role === project);
    expect(new Set(states.map(event => event.from.toLowerCase()))).toEqual(new Set(scouts.map(scout => scout.name.toLowerCase())));
    for (const { name } of scouts) {
      const trail = states.filter(event => event.from.toLowerCase() === name.toLowerCase()).map(event => event.state);
      expect(trail, name).toContain("running");
      expect(trail.slice(trail.indexOf("running")), name).not.toContain("queued");
      expect(trail.at(-1), name).toBe("complete");
    }
    expect(events.filter(event => event.kind === "error" || event.state === "failed" || event.state === "cancelled")).toEqual([]);
    expect(events.filter(event => event.kind === "close").map(event => event.state)).toEqual(["complete"]);
  } finally {
    scheduled.resolve();
    inspected.resolve();
    server.stop(true);
    await rm(dir, { recursive: true, force: true });
  }
}, 16_000);
