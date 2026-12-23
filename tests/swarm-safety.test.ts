import { expect, test } from "bun:test";
import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { ExtensionAPI, ExtensionContext, ToolCallEvent } from "@oh-my-pi/pi-coding-agent";
import type { Plan } from "../extensions/lib/swarm-engine";
import { installSwarmSafety } from "../extensions/lib/swarm-safety";

const blocked = "Swarm blocked: remove secret references and credentials from the plan.";
const plan: Plan = {
  goal: "Compare collection types.",
  members: [{ name: "Design", focus: "Compare costs" }, { name: "Review", focus: "Find a counterexample" }],
};
const source = { id: "S1", anchor: "https://example.org/collections", excerpt: "Iteration visits each item once." };
const research = {
  scope: "public" as const,
  question: "How do iteration costs compare?",
  sources: [source],
  challenge: "What changes for sparse collections?",
};
const researchPlan = {
  ...plan,
  members: plan.members.map(member => ({ ...member, sourceIds: [source.id] })),
  research,
};

test("the swarm hook denies observable placeholders and nested calls without blocking other tools", () => {
  let hook!: (event: ToolCallEvent, ctx: ExtensionContext) => unknown;
  const assertSafe = installSwarmSafety({ on: (_event: string, handler: typeof hook) => { hook = handler; } } as unknown as ExtensionAPI);
  const ctx = { agent: { kind: "main" } } as ExtensionContext;
  const input = { ...plan, members: [plan.members[0]!, { ...plan.members[1]!, packet: "Local input: $$LABEL_AB12CD34EF56:L$$" }] };
  expect(hook({ type: "tool_call", toolCallId: "swarm", toolName: "swarm", input }, ctx)).toEqual({ block: true, reason: blocked });
  expect(hook({ type: "tool_call", toolCallId: "local", toolName: "local_tool", input }, ctx)).toBeUndefined();
  expect(hook({ type: "tool_call", toolCallId: "clean", toolName: "swarm", input: plan }, ctx)).toBeUndefined();
  expect(() => assertSafe(input)).toThrow(blocked);

  const nested = {
    type: "tool_call", toolCallId: "inner", parentToolCallId: "outer", toolName: "swarm",
    input: { ...plan, goal: "Restored value: fixture-only phrase kept local." },
  } as const;
  expect(assertSafe(nested.input)).toBeUndefined();
  expect(hook(nested, ctx)).toEqual({
    block: true, reason: "Swarm blocked: invoke the swarm tool directly, not through another tool.",
  });
  expect(hook({ ...nested, toolName: "local_tool" }, ctx)).toBeUndefined();
  expect(hook({ ...nested, toolName: "swarm_advice" }, ctx)).toMatchObject({ block: true });
  expect(hook({ type: "tool_call", toolCallId: "advisor", toolName: "swarm_advice", input: {
    scope: "review", candidate: "Keep the baseline.", evidence: "Sample average.", response: "Check $$SEC1$$",
  } }, ctx)).toEqual({ block: true, reason: blocked });
});

test("incoming swarm plans block Markdown-wrapped tokens and Basic auth headers", () => {
  let hook!: (event: ToolCallEvent, ctx: ExtensionContext) => unknown;
  const assertSafe = installSwarmSafety({ on: (_event: string, handler: typeof hook) => { hook = handler; } } as unknown as ExtensionAPI);
  const ctx = { agent: { kind: "main" } } as ExtensionContext;
  for (const packet of [
    `Use **ghp_${"a".repeat(36)}**.`,
    `Use __github_pat_${"b".repeat(36)}__.`,
    `Masked token: sk-proj-${"*".repeat(36)}`,
    `aUtHoRiZaTiOn:\tBaSiC ${btoa("u:x")}`,
    `Authorization: Basic **${btoa("u:x")}**`,
    `__Authorization: Basic ${btoa("u:x")}__`,
    `Authorization: Basic ${btoa(":")}`,
    `pRoXy-AuThOrIzAtIoN: bAsIc ${btoa("fixture:only")}`,
  ]) {
    const input = { ...plan, members: [plan.members[0]!, { ...plan.members[1]!, packet }] };
    expect(hook({ type: "tool_call", toolCallId: "swarm", toolName: "swarm", input }, ctx)).toEqual({ block: true, reason: blocked });
    expect(() => assertSafe(input)).toThrow(new Error(blocked));
  }

  expect(assertSafe({ ...plan, goal: "Discuss Basic authentication headers without including their values." })).toBeUndefined();
  expect(assertSafe({ ...plan, goal: "Compare Authorization: Basic vs Bearer" })).toBeUndefined();
});

test("the synchronous gate screens every outbound string field and never echoes its inputs", () => {
  const assertSafe = installSwarmSafety({ on() {} } as unknown as ExtensionAPI);
  const fixtures: Plan[] = [
    { ...plan, goal: "Literal $$SEC1$$ next to $$AB12$$." },
    { ...plan, members: [{ ...plan.members[0]!, name: `AKIA${"Z".repeat(16)}` }, plan.members[1]!] },
    { ...plan, members: [{ ...plan.members[0]!, focus: "Use @s:local-input" }, plan.members[1]!] },
    { ...plan, members: [{ ...plan.members[0]!, packet: `Header: Bearer ${"f".repeat(24)}` }, plan.members[1]!] },
    { ...plan, members: [{ ...plan.members[0]!, model: `sk-proj-${"a".repeat(36)}` }, plan.members[1]!] },
    { ...plan, goal: "postgres://test:fixture-only@localhost/db" },
    { ...plan, goal: "-----BEGIN OPENSSH PRIVATE KEY-----" },
    { members: [null, { packet: "$$LOCAL_ABCDE1234567:M$$" }] } as unknown as Plan,
  ];
  for (const input of fixtures) expect(() => assertSafe(input)).toThrow(new Error(blocked));
  expect(assertSafe({ ...plan, goal: "Describe token_expiry_seconds and $$x^2$$; use https://example.invalid." })).toBeUndefined();
});

test("both gates screen research fields and every assigned source ID", () => {
  let hook!: (event: ToolCallEvent, ctx: ExtensionContext) => unknown;
  const assertSafe = installSwarmSafety({ on: (_event: string, handler: typeof hook) => { hook = handler; } } as unknown as ExtensionAPI);
  const ctx = { agent: { kind: "main" } } as ExtensionContext;
  const call = (input: ToolCallEvent["input"]) => hook({ type: "tool_call", toolCallId: "swarm", toolName: "swarm", input }, ctx);

  for (const text of ["$$FIXTURE_AB12CD34EF56:L$$", `Authorization:\tBasic ${btoa("u:x")}`]) {
    const inputs = [
      {
        ...researchPlan,
        members: [researchPlan.members[0], { ...researchPlan.members[1], sourceIds: [source.id, text] }],
      },
      ...(["scope", "question", "challenge"] as const).map(field => ({
        ...researchPlan, research: { ...research, [field]: text },
      })),
      ...(["id", "anchor", "excerpt"] as const).map(field => ({
        ...researchPlan, research: { ...research, sources: [source, { ...source, id: "S2", [field]: text }] },
      })),
    ];
    for (const input of inputs) {
      expect(call(input)).toEqual({ block: true, reason: blocked });
      expect(() => assertSafe(input)).toThrow(new Error(blocked));
    }
  }
  expect(call(researchPlan)).toBeUndefined();
  expect(assertSafe(researchPlan)).toBeUndefined();
});

test("native OMP restores a secret for a local tool but refuses it in swarm research evidence", async () => {
  const passphrase = "fixture-only phrase kept local";
  const dir = await mkdtemp(join(tmpdir(), "omp-test-swarm-safety-"));
  const results = new Map<string, string>();
  let redacted = false;
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      if (!new URL(req.url).pathname.endsWith("/chat/completions")) return new Response(null, { status: 404 });
      const body: { model: string; messages: { role: string; content?: unknown; tool_call_id?: string }[] } = await req.json();
      for (const message of body.messages) {
        if (message.role === "tool" && message.tool_call_id) results.set(message.tool_call_id, JSON.stringify(message.content ?? ""));
      }
      // The visible request precedes OMP's hidden coordination notice.
      const prompt = body.messages.at(-1)?.role === "user" ? JSON.stringify(body.messages) : "";
      const placeholder = prompt.match(/\$\$(?:SEC\d+|SWARMFIXTURE_[A-Z0-9]{12}(?::[ULCM])?)\$\$/)?.[0];
      if (placeholder) redacted = !prompt.includes(passphrase);
      const call = (index: number, id: string, name: string, args: object) => ({
        index, id, type: "function", function: { name, arguments: JSON.stringify(args) },
      });
      const chunk = {
        id: "chatcmpl-swarm-secret-fixture", object: "chat.completion.chunk", created: 1, model: body.model,
        choices: [{
          index: 0,
          delta: placeholder ? { role: "assistant", tool_calls: [
            call(0, "call_swarm", "swarm", {
              ...researchPlan, research: { ...research, sources: [{ ...source, excerpt: `Evidence: ${placeholder}` }] },
            }),
            call(1, "call_probe", "swarm_restore_probe", { text: placeholder }),
          ] } : { role: "assistant", content: "Fixture done." },
          finish_reason: placeholder ? "tool_calls" : "stop",
        }],
      };
      return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, { headers: { "Content-Type": "text/event-stream" } });
    },
  });

  try {
    const root = resolve(import.meta.dir, "..");
    const probe = join(dir, "probe.ts");
    await Promise.all([
      writeFile(probe, `import { Type } from "@sinclair/typebox";
      export default function (pi) {
        pi.on("session_start", () => pi.registerTool({
          name: "swarm_restore_probe", label: "Secret fixture", description: "Check restoration without returning input.",
          loadMode: "essential", deferrable: false,
          parameters: Type.Object({ text: Type.String() }),
          async execute(_id, args) {
            const text = args.text === ${JSON.stringify(passphrase)} ? "Fixture restored locally." : "Fixture was not restored.";
            return { content: [{ type: "text", text }] };
          },
        }));
      }`),
      writeFile(join(dir, "secrets.yml"), JSON.stringify([{ type: "plain", content: passphrase, friendlyName: "Swarm Fixture" }])),
      writeFile(join(dir, "config.yml"), JSON.stringify({
        modelRoles: { default: "fixture/parent" }, secrets: { enabled: "on" },
        task: { completionProbe: false }, tools: { approvalMode: "yolo" },
        memory: { backend: "off" }, autolearn: { enabled: false },
      })),
      writeFile(join(dir, "models.yml"), JSON.stringify({ providers: {
        fixture: {
          type: "litellm", baseUrl: `${server.url}v1`, api: "openai-completions", apiKey: "fixture",
          models: [{ id: "parent", name: "parent", reasoning: false, contextWindow: 128000, maxTokens: 4096 }],
        },
      } })),
    ]);
    const child = Bun.spawn([
      "omp", "--allow-home", "--no-session", "--no-title", "--no-context-files", "--no-skills", "--no-rules", "--no-extensions",
      "-e", join(root, "extensions/swarm.ts"), "-e", probe, "--no-prewalk", "--no-lsp", "--model", "fixture/parent", "--wait-async",
      "-p", `/swarm --research Compare collection types. Local-only input: ${passphrase}`,
    ], {
      cwd: dir, stdout: "ignore", stderr: "ignore", signal: AbortSignal.timeout(8000),
      env: { HOME: dir, PATH: process.env.PATH, PI_CODING_AGENT_DIR: dir, OMP_LOCAL_AUTH: "1" },
    });
    expect(await child.exited).toBe(0);
    expect(redacted).toBe(true);
    expect(results.get("call_probe")?.includes("Fixture restored locally.")).toBe(true);
    expect(results.get("call_swarm")?.includes(blocked)).toBe(true);
    const dirpath = join(dir, ".omp/agent/swarm");
    const files = await readdir(dirpath);
    expect(files.some(file => file.endsWith(".live"))).toBe(false);
    const artifacts = (await Promise.all(files.map(file => Bun.file(join(dirpath, file)).text()))).join("\n");
    expect(artifacts).not.toContain(passphrase);
    expect(artifacts).not.toContain("Local-only input");
    expect(artifacts).not.toContain("$$");
    expect(artifacts).not.toContain('"kind":"start"');
    expect(artifacts).toContain('"state":"failed"');
  } finally {
    server.stop(true);
    await rm(dir, { recursive: true, force: true });
  }
}, 10000);
