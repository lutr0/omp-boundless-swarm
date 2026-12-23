import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { Plan } from "../extensions/lib/swarm-engine";

const plan: Plan = {
  goal: "Compare two collection types.",
  members: [{ name: "Design", focus: "Compare costs" }, { name: "Review", focus: "Find a counterexample" }],
};

test("native swarm activation enforces operator options, checks both providers, and prints local feeds", async () => {
  const dir = await mkdtemp(join(tmpdir(), "omp-test-swarm-"));
  const receipts: string[] = [];
  const keywordPrompts: string[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      if (!new URL(req.url).pathname.endsWith("/chat/completions")) return new Response(null, { status: 404 });
      const body: { model: string; messages: { role: string; content?: string | unknown[] }[] } = await req.json();
      const result = body.messages.findLast(message => message.role === "tool");
      let prompt: string | undefined;
      if (result) {
        receipts.push(JSON.stringify(result.content));
      } else {
        // Native notices can precede the request; the swarm notice after it quotes the goal.
        let keyword = false;
        for (const message of body.messages) {
          const content = JSON.stringify(message.content ?? "");
          if (content.includes("Swarm keyword:")) keyword = true;
          else if (prompt === undefined && message.role === "user" && content.includes("two collection types")) prompt = content;
        }
        if (keyword) keywordPrompts.push(prompt ?? "");
      }
      const call = prompt !== undefined;
      const request = prompt?.includes("fixture abliterated member") ? {
        ...plan, members: [{ ...plan.members[0], model: "abliterated" }, plan.members[1]],
      } : plan;
      const chunk = {
        id: "chatcmpl-swarm-fixture", object: "chat.completion.chunk", created: 1, model: body.model,
        choices: [{
          index: 0,
          delta: call ? { role: "assistant", tool_calls: [{
            index: 0, id: "call_swarm", type: "function",
            function: { name: "swarm", arguments: JSON.stringify(request) },
          }] } : { role: "assistant", content: "Fixture done." },
          finish_reason: call ? "tool_calls" : "stop",
        }],
      };
      return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, { headers: { "Content-Type": "text/event-stream" } });
    },
  });

  try {
    const root = resolve(import.meta.dir, "..");
    await mkdir(join(dir, "commands"));
    await writeFile(join(dir, "commands/forge-swarm.md"), [
      "---",
      "description: Fixture unrelated command",
      "---",
      "Boundless swarm request: Compare two collection types.",
    ].join("\n"));
    await writeFile(join(dir, "config.yml"), JSON.stringify({
      modelRoles: { default: "fixture/parent" },
      task: { completionProbe: false },
      tools: { approvalMode: "yolo" },
      memory: { backend: "off" },
      autolearn: { enabled: false },
    }));
    const modelsPath = join(dir, "models.yml");
    const fixture = {
      type: "litellm", baseUrl: `${server.url}v1`, api: "openai-completions", apiKey: "fixture",
      models: [{ id: "parent", name: "parent", reasoning: false, contextWindow: 128000, maxTokens: 4096 }],
    };
    await writeFile(modelsPath, JSON.stringify({ providers: { fixture } }));

    const run = async (args: string[], stdin?: string) => {
      const child = Bun.spawn([
        "omp", "--allow-home", "--no-session", "--no-title", "--no-context-files", "--no-skills", "--no-rules", "--no-extensions",
        "-e", join(root, "extensions/swarm.ts"), "--no-prewalk", "--no-lsp", "--model", "fixture/parent", "--wait-async", "-p", ...args,
      ], {
        cwd: dir, stdin: stdin === undefined ? "ignore" : new Blob([stdin]), stdout: "pipe", stderr: "pipe",
        signal: AbortSignal.timeout(8000),
        env: { HOME: dir, PATH: process.env.PATH, PI_CODING_AGENT_DIR: dir, OMP_LOCAL_AUTH: "1" },
      });
      const [exit, out, err] = await Promise.all([child.exited, child.stdout.text(), child.stderr.text()]);
      expect(exit, JSON.stringify({ args, receipts, out, err })).toBe(0);
      return { out, err };
    };

    const roles = join(dir, "swarm/roles.yml");
    expect((await run(["/swarm-roles init"])).out).toContain("Created");
    expect((await run(["/swarm-roles"])).out).toContain("critic");
    await writeFile(roles, "red-team: {model: abliterated, instructions: Check negative cases.}");
    expect((await run(["/swarm-roles init"])).out).toContain("left unchanged");
    expect((await run(["/swarm-roles"])).out).toContain("red-team");
    expect((await run(["/swarm --roles=analyst,red-team Compare two collection types."])).err).toContain("Authenticated Boundless model unavailable: boundless/deepseek-v4.1-flash-1214-abliterated");
    expect((await run(["/swarm --roles=missing,critic Compare two collection types."])).err).toContain("Unknown discussion role");
    await writeFile(roles, "advisor: {model: abliterated}");
    expect((await run(["/swarm --goal Compare two collection types."])).err).toContain("Authenticated Boundless model unavailable");
    await writeFile(roles, "critic: {model: abliterated}");
    expect((await run(["/swarm --goal Compare two collection types."])).err).toContain("Authenticated Boundless model unavailable");
    await writeFile(roles, 'analyst: {model: "@nonexistent-role"}');
    expect((await run(["/swarm --goal Compare two collection types."])).err).toContain("must resolve");
    await writeFile(roles, "{}");
    expect(receipts).toEqual([]);

    const flagged = "/swarm --abliterated Compare two collection types (fixture abliterated member).";
    const [fromStdin, fromOptionValue] = await Promise.all([
      run([], flagged),
      run(["--append-system-prompt", flagged], flagged),
    ]);
    expect(fromStdin.err).toContain("Use /swarm <goal> to explicitly request a Boundless swarm");
    expect(fromOptionValue.err).toContain("Use /swarm <goal> to explicitly request a Boundless swarm");
    expect(receipts).toEqual([]);
    expect(keywordPrompts).toEqual([]);

    const feedDir = join(dir, ".omp/agent/swarm");
    let feedId: string | undefined;
    for (const [prompt, expected, withBoundless, keyword] of [
      ["Compare two collection types without calling any other provider.", "Use /swarm <goal> to explicitly request a Boundless swarm"],
      ["Compare two collection types using `swarm` as a label", "Use /swarm <goal> to explicitly request a Boundless swarm"],
      ["Compare two collection types using this label:\n\n    swarm", "Use /swarm <goal> to explicitly request a Boundless swarm"],
      ["/forge-swarm", "Use /swarm <goal> to explicitly request a Boundless swarm"],
      ["/swarm Compare two collection types (fixture abliterated member).", "Authenticated Boundless model unavailable: boundless/deepseek-v4.1-flash-1214-abliterated"],
      ["orchestrate and swarm: Compare two collection types.", "Authenticated Boundless model unavailable", false, true],
      ["/swarm Compare two collection types.", "Authenticated Boundless model unavailable"],
      ["/swarm Compare two collection types.", "No TypeSafe credential is available in OMP.", true],
      [flagged, "No TypeSafe credential is available in OMP.", true],
    ] as const) {
      if (withBoundless) {
        await writeFile(modelsPath, JSON.stringify({ providers: {
          fixture,
          boundless: {
            type: "litellm", baseUrl: "https://api.inference.boundless.network/v1", api: "openai-completions",
            apiKey: "boundless-fixture",
            models: [
              "deepseek/deepseek-v4.1-flash-1214",
              "boundless/deepseek-v4.1-flash-1214-abliterated",
            ].map(id => ({ id, name: id, reasoning: false, contextWindow: 128000, maxTokens: 4096 })),
          },
        } }));
      }
      receipts.length = keywordPrompts.length = 0;
      const { out, err } = await run([prompt]);
      const diagnostic = JSON.stringify({ prompt, receipts, keywordPrompts, out, err });
      expect(keywordPrompts, diagnostic).toEqual(keyword ? [expect.stringContaining(prompt)] : []);
      expect(receipts, diagnostic).toHaveLength(1);
      const receipt = receipts[0]!;
      expect(receipt, diagnostic).toContain(expected);
      if (!keyword && !prompt.startsWith("/swarm ")) expect(existsSync(feedDir), diagnostic).toBe(false);
      if (withBoundless) {
        feedId = /Swarm feed: ([0-9a-f-]{36})/.exec(receipt)?.[1];
        expect(feedId, diagnostic).toBeDefined();
        const feed = Bun.file(join(feedDir, `${feedId}.log`));
        expect(await feed.text(), diagnostic).not.toMatch(/^START /m);
      }
    }

    const previewCommand = `/swarm-feed ${feedId}`;
    const short = feedId!.slice(0, 8).toUpperCase();
    const [preview, shortPreview, noFeed, jsonPreview, jsonError, listed, saved, split, board] = await Promise.all([
      run([previewCommand]),
      run([`/swarm-feed ${short}`]),
      run(["/swarm-feed"]),
      run(["--mode", "json", previewCommand]),
      run(["--mode", "json", "/swarm-feed not-an-id"]),
      run(["/swarm-board list"]),
      run([`/swarm-board ${short}`]),
      run([`/swarm-feed ${short} --split`]),
      run([`/swarm-feed ${short} --board`]),
    ]);
    expect(preview.out).toContain("ERROR Swarm: No TypeSafe credential is available in OMP.");
    expect(shortPreview.out).toEqual(preview.out);
    expect(split.err).toContain("A Tern pane is required");
    expect(board.err).toContain("A Tern pane is required");
    expect(noFeed.err).toContain("No swarm feed in this session.");
    expect(jsonError.err).toContain("Invalid swarm feed ID");
    expect(listed.out).toContain("No live swarms");
    const choices = await run(["/swarm board"]);
    expect(choices.out).toContain(feedId!);
    expect(choices.out).toContain("Saved");
    expect((await run([`/swarm board ${short}`])).err).toContain("A Tern pane is required");
    expect(saved.err).toContain("A Tern pane is required");
    for (const { out } of [jsonPreview, jsonError]) {
      for (const line of out.split("\n").filter(Boolean)) JSON.parse(line);
    }
  } finally {
    server.stop(true);
    await rm(dir, { recursive: true, force: true });
  }
}, 66000);
