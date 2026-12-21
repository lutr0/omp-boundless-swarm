import { expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { installScouts, isPublicUrl } from "../extensions/lib/scouts";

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

function setup() {
  let allowed = false;
  let available = [qwen, deepseek, kimi];
  let active = ["read", "web_search", "mcp__fixture__read", "bash"];
  const handlers = new Map<string, Handler>();
  installScouts({
    on: (event: string, fn: Handler) => handlers.set(event, fn),
    getActiveTools: () => active,
    setActiveTools: async (names: string[]) => { active = names; },
  } as unknown as ExtensionAPI, () => allowed);
  function ctx(name?: string, cwd = ".", model = deepseek): ExtensionContext {
    return { cwd, model, agent: { kind: name ? "sub" : "main", name: name ?? "main" }, models: { list: () => available } } as unknown as ExtensionContext;
  }
  return {
    active: () => active,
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
  expect(hooks.call("task", { tasks: Array.from({ length: 9 }, () => ({ agent: web })) })).toMatchObject(blocked);
  expect(hooks.call("task", { agent: project, tools: ["custom_read"] })).toMatchObject(blocked);
  expect(hooks.call("task", { tasks: Array.from({ length: 8 }, () => ({ agent: web })) })).toBeUndefined();
  expect(hooks.spawn(project, 7)).toMatchObject(blocked);
  expect(hooks.spawn(web, 8)).toMatchObject(blocked);
  expect(hooks.spawn(web, 7)).toEqual({ model: [
    `boundless/${deepseek.id}:high`, `boundless/${kimi.id}:high`, `boundless/${qwen.id}:low`,
  ] });
  expect(hooks.spawn(web, 7)).toMatchObject(blocked);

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
  await hooks.start(projectCtx);
  expect(hooks.active()).toEqual(["read"]);
});
