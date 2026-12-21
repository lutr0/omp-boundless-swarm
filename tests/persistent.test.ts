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
  let capped = false;
  let saved = false;
  const longEvidence = "primary evidence ".repeat(1300) + "decisive final observation";
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    async fetch(req) {
      const body = await req.json();
      const { messages, model, tools } = body;
      const worker = model !== "parent";
      let delta;
      if (worker) {
        requests++;
        capped ||= "max_tokens" in body || "max_completion_tokens" in body;
        delta = { role: "assistant", content: longEvidence };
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
        } else if (reviews === 2 && !saved) {
          saved = true;
          const action = { op: "save", verdict: "improved", incumbent: "20 at version 2", alternative: "10 at version 1", next: "Check release 3", sourceIds: ["S2"] };
          delta = { role: "assistant", tool_calls: [{ index: 0, id: "save_2", type: "function", function: { name: "swarm_checkpoint", arguments: JSON.stringify({ action }) } }] };
        } else delta = { role: "assistant", content: "Assessment complete." };
      }
      const chunk = { id: "chatcmpl-review", object: "chat.completion.chunk", created: 1, model,
        choices: [{ index: 0, delta, finish_reason: delta.tool_calls ? "tool_calls" : "stop" }] };
      return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, { headers: { "Content-Type": "text/event-stream" } });
    },
  });
  try {
    const [exit, out, err] = await runFixture(dir, server.url, "/swarm --persistent --open --verify Compare two limits",
      `if (!await Bun.file('retry').exists()) { await Bun.write('retry', 'failed'); process.exit(3); }`);
    const diagnostic = JSON.stringify({ exit, out, err, requests, turns, reviews, replies: replies.slice(-2).map(text => text.slice(-300)) });
    expect(exit, diagnostic).toBe(0);
    expect(reviews, diagnostic).toBe(2);
    expect(requests, diagnostic).toBe(4);
    expect(turns, diagnostic).toBe(7);
    expect(capped).toBe(false);
    expect(replies.join(" ")).toContain("Saved wave 2");
    const feeds = join(dir, ".omp/agent/swarm");
    const logs = (await readdir(feeds)).filter(file => file.endsWith(".log"));
    expect(logs).toHaveLength(1);
    const board = await Bun.file(join(feeds, logs[0].replace(/\.log$/, ".swarm"))).text();
    const events = board.trim().split("\n").map(line => JSON.parse(line));
    expect(events.filter(event => event.kind === "start").map(event => event.wave)).toEqual([1, 2]);
    expect(events.filter(event => event.kind === "close").map(event => event.state)).toEqual(["complete"]);
    expect(events.some(event => event.kind === "state" && event.from === "Skeptic" && event.state === "running")).toBe(true);
    const feed = await Bun.file(join(feeds, logs[0])).text();
    expect(feed).toContain("Wave 1:");
    expect(feed).toContain("Wave 2:");
    expect(feed).toContain("2 in scope");
    expect(feed).toContain(longEvidence);
    expect(feed).toContain("Assessment: improved");
    expect(feed).toContain("ERROR Swarm: Operator check failed (exit 3).");
    expect(feed).toContain("Operator check passed (exit 0).");
    expect(feed.trimEnd()).toEndWith("--- swarm feed closed ---");
    expect(replies.join(" ")).toContain("https://example.org/v2");
  } finally {
    server.stop(true);
    await rm(dir, { recursive: true, force: true });
  }
}, 16000);

test.each(["stalled", "edited", "failed edit", "volatile diagnostics", "read-only"])("operator verification handles failed checks: %s", async scenario => {
  const dir = await mkdtemp(join(tmpdir(), "swarm-verification-"));
  const stdoutMarker = "fixture-private-stdout";
  const stderrMarker = "fixture-private-stderr";
  const stopped = "Swarm stopped unverified: the check still failed without repair progress.";
  const readOnly = scenario === "read-only";
  const edited = scenario === "edited";
  let repairs = 0;
  let leaked = false;
  let userPrompt = "";
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    async fetch(req) {
      const { messages, model, tools } = await req.json();
      if (!tools || !messages.some((m: { role: string }) => m.role === "user")) {
        return Response.json({ model, choices: [{ message: { role: "assistant", content: "391" }, finish_reason: "stop" }] });
      }
      const prompt = JSON.stringify(messages);
      userPrompt ||= JSON.stringify(messages.find((m: { role: string }) => m.role === "user").content);
      leaked ||= prompt.includes(stdoutMarker) || prompt.includes(stderrMarker);
      let delta;
      const attempt = repairs + 1;
      if (prompt.includes(`Repair attempt ${attempt}.`)) {
        repairs = attempt;
        // If a guard regresses, the unexpected second repair finishes the fixture.
        if (edited || (scenario === "failed edit" && attempt === 1) || attempt === 2) {
          const path = scenario === "failed edit" && attempt === 1 ? "models.yml/repair.txt" : "repair.txt";
          const content = attempt === 1 ? "partial" : "complete";
          delta = { role: "assistant", tool_calls: [{ index: 0, id: `repair_${attempt}`, type: "function",
            function: { name: "write", arguments: JSON.stringify({ path, content }) } }] };
        }
      }
      delta ??= { role: "assistant", content: "Repair turn complete." };
      const chunk = { id: "chatcmpl-verify", object: "chat.completion.chunk", created: 1, model,
        choices: [{ index: 0, delta, finish_reason: delta.tool_calls ? "tool_calls" : "stop" }] };
      return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, { headers: { "Content-Type": "text/event-stream" } });
    },
  });
  try {
    const check = `const repair = Bun.file('repair.txt');
      if (await repair.exists() && await repair.text() === 'complete') process.exit(0);
      console.log(${JSON.stringify(stdoutMarker)});
      console.error(${JSON.stringify(stderrMarker)});
      ${scenario === "volatile diagnostics" ? `const count = Bun.file('check-count');
        const next = await count.exists() ? Number(await count.text()) + 1 : 1;
        await Bun.write('check-count', String(next));
        console.error('check timestamp: ' + next);` : ""}
      process.exit(3);`;
    const request = `/swarm --verify ${readOnly ? "--read-only " : ""}Repair the fixture`;
    const [exit, out, err] = await runFixture(dir, server.url, request, check);
    const diagnostic = JSON.stringify({ exit, out, err, repairs });
    expect(exit, diagnostic).toBe(0);
    expect(repairs, diagnostic).toBe(readOnly ? 0 : edited ? 2 : 1);
    if (readOnly) {
      expect(userPrompt).toContain("Do not edit files");
      expect(userPrompt).not.toContain("Fix failures within scope");
    }
    const feeds = join(dir, ".omp/agent/swarm");
    const logs = (await readdir(feeds)).filter(file => file.endsWith(".log"));
    expect(logs).toHaveLength(1);
    const feed = await Bun.file(join(feeds, logs[0])).text();
    const board = await Bun.file(join(feeds, logs[0].replace(/\.log$/, ".swarm"))).text();
    const events = board.trim().split("\n").map(line => JSON.parse(line));
    expect(events.filter(event => event.kind === "close").map(event => event.state)).toEqual([edited ? "complete" : "failed"]);
    expect(events.filter(event => event.text === "Running operator check")).toHaveLength(readOnly ? 1 : edited ? 3 : 2);
    expect(leaked).toBe(false);
    const reported = out + err + feed + board;
    expect(reported).not.toContain(stdoutMarker);
    expect(reported).not.toContain(stderrMarker);
    if (edited) {
      expect(feed).toContain("Operator check passed (exit 0).");
      expect(reported).not.toContain(stopped);
    } else {
      expect(err).toContain("Operator check failed (exit 3).");
      expect(feed).toContain("Operator check failed (exit 3).");
      expect(reported).not.toContain("Operator check passed");
      if (readOnly) expect(reported).not.toContain(stopped);
      else expect(reported).toContain(stopped);
    }
  } finally {
    server.stop(true);
    await rm(dir, { recursive: true, force: true });
  }
}, 16000);

async function runFixture(dir: string, url: URL, request: string, check: string) {
  const adapter = join(dir, "transport.ts");
  await writeFile(adapter, `export default function transport() {
    const native = globalThis.fetch;
    globalThis.fetch = Object.assign((url, init) => {
      const target = String(url?.url ?? url);
      if (target === 'https://api.inference.boundless.network/v1/chat/completions') return native('${url}v1/chat/completions', init);
      if (target.startsWith('${url}')) return native(url, init);
      throw new Error('Unexpected external inference');
    }, native);
  }`);
  const provider = (id: string, baseUrl: string) => ({ type: "litellm", baseUrl, api: "openai-completions", apiKey: "fixture",
    models: [{ id, name: id, reasoning: false, contextWindow: 128000, maxTokens: 4096 }] });
  await writeFile(join(dir, "models.yml"), JSON.stringify({ providers: {
    fixture: provider("parent", `${url}v1`),
    boundless: provider("deepseek/deepseek-v4.1-flash-1214", "https://api.inference.boundless.network/v1"),
  } }));
  await writeFile(join(dir, "config.yml"), JSON.stringify({ modelRoles: { default: "fixture/parent" }, tools: { approvalMode: "yolo" },
    task: { completionProbe: false }, memory: { backend: "off" }, autolearn: { enabled: false } }));
  const child = Bun.spawn([
    "omp", "--allow-home", "--no-session", "--no-title", "--no-context-files", "--no-skills", "--no-rules", "--no-extensions",
    "-e", adapter, "-e", resolve(import.meta.dir, "../extensions/swarm.ts"), "--no-prewalk", "--no-lsp", "--model", "fixture/parent",
    "--wait-async", "-p", request,
  ], { cwd: dir, stdout: "pipe", stderr: "pipe", signal: AbortSignal.timeout(12000),
    env: { HOME: dir, PATH: process.env.PATH, PI_CODING_AGENT_DIR: dir, OMP_LOCAL_AUTH: "1",
      OMP_SWARM_VERIFY_JSON: JSON.stringify(["bun", "-e", check]) } });
  return Promise.all([child.exited, child.stdout.text(), child.stderr.text()]);
}
