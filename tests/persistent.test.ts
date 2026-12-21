import { expect, test } from "bun:test";
import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

// Real OMP sessions and Agent Hub. Only the model transports are fixtures.
test("a persistent open run can challenge its first answer with fresh evidence and then settles", async () => {
  const dir = await mkdtemp(join(tmpdir(), "swarm-investigation-"));
  const replies: string[] = [];
  let requests = 0;
  let reviews = 0;
  let turns = 0;
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    async fetch(req) {
      const { messages, model, tools } = await req.json();
      const worker = model !== "parent";
      let delta;
      if (worker) {
        requests++;
        delta = { role: "assistant", content: "Scoped assessment of the assigned evidence." };
      } else if (!tools || !messages.some((m: { role: string }) => m.role === "user")) {
        return Response.json({ model, choices: [{ message: { role: "assistant", content: "391" }, finish_reason: "stop" }] });
      } else {
        turns++;
        for (const m of messages) if (m.role === "tool") replies.push(JSON.stringify(m.content));
        const checkpoint = JSON.stringify(messages).includes("Persistent swarm quality check");
        if (turns === 1 || (checkpoint && reviews === 1)) {
          const n = ++reviews;
          const args = {
            goal: "Compare two limits", rounds: 2,
            members: ["Analyst", "Skeptic"].map(name => ({ name, focus: "Verify the current limit.", sourceIds: ["S" + n] })),
            research: {
              scope: "public", question: "What is the published limit?",
              ...(n === 2 ? { challenge: "Check whether the limit depends on the version." } : {}),
              sources: [{ id: "S" + n, anchor: `https://example.org/v${n}`, excerpt: `Version ${n}: ${10 * n} items.` }],
            },
          };
          delta = { role: "assistant", tool_calls: [{ index: 0, id: `wave_${n}`, type: "function", function: { name: "swarm", arguments: JSON.stringify(args) } }] };
        } else delta = { role: "assistant", content: "Assessment complete." };
      }
      const chunk = { id: "chatcmpl-review", object: "chat.completion.chunk", created: 1, model,
        choices: [{ index: 0, delta, finish_reason: delta.tool_calls ? "tool_calls" : "stop" }] };
      return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, { headers: { "Content-Type": "text/event-stream" } });
    },
  });
  try {
    const adapter = join(dir, "transport.ts");
    await writeFile(adapter, `export default function transport() {
      const native = globalThis.fetch;
      globalThis.fetch = Object.assign((url, init) => {
        const target = String(url?.url ?? url);
        if (target === 'https://api.inference.boundless.network/v1/chat/completions') return native('${server.url}v1/chat/completions', init);
        if (target.startsWith('${server.url}')) return native(url, init);
        throw new Error('Unexpected external inference');
      }, native);
    }`);
    const provider = (id: string, baseUrl: string) => ({ type: "litellm", baseUrl, api: "openai-completions", apiKey: "fixture",
      models: [{ id, name: id, reasoning: false, contextWindow: 128000, maxTokens: 4096 }] });
    await writeFile(join(dir, "models.yml"), JSON.stringify({ providers: {
      fixture: provider("parent", `${server.url}v1`),
      boundless: provider("deepseek/deepseek-v4.1-flash-1214", "https://api.inference.boundless.network/v1"),
    } }));
    await writeFile(join(dir, "config.yml"), JSON.stringify({ modelRoles: { default: "fixture/parent" }, tools: { approvalMode: "yolo" },
      task: { completionProbe: false }, memory: { backend: "off" }, autolearn: { enabled: false } }));
    const child = Bun.spawn([
      "omp", "--allow-home", "--no-session", "--no-title", "--no-context-files", "--no-skills", "--no-rules", "--no-extensions",
      "-e", adapter, "-e", resolve(import.meta.dir, "../extensions/swarm.ts"), "--no-prewalk", "--no-lsp", "--model", "fixture/parent",
      "--wait-async", "-p", "/swarm --persistent --open Compare two limits",
    ], { cwd: dir, stdout: "pipe", stderr: "pipe", signal: AbortSignal.timeout(12000),
      env: { HOME: dir, PATH: process.env.PATH, PI_CODING_AGENT_DIR: dir, OMP_LOCAL_AUTH: "1" } });
    const [exit, out, err] = await Promise.all([child.exited, child.stdout.text(), child.stderr.text()]);
    const diagnostic = JSON.stringify({ exit, out, err, requests, turns, reviews, replies: replies.slice(-2) });
    expect(exit, diagnostic).toBe(0);
    expect(reviews, diagnostic).toBe(2);
    expect(requests, diagnostic).toBe(4);
    expect(turns, diagnostic).toBe(5);
    const feeds = join(dir, ".omp/agent/swarm");
    const logs = await readdir(feeds);
    expect(logs).toHaveLength(1);
    const feed = await Bun.file(join(feeds, logs[0])).text();
    expect(feed).toContain("Wave 1:");
    expect(feed).toContain("Wave 2:");
    expect(feed).toContain("2 in scope");
    expect(feed).not.toContain("ERROR");
    expect(feed.trimEnd()).toEndWith("--- swarm feed closed ---");
    expect(replies.join(" ")).toContain("https://example.org/v2");
  } finally {
    server.stop(true);
    await rm(dir, { recursive: true, force: true });
  }
}, 16000);
