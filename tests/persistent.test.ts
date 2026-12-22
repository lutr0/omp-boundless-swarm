import { expect, test } from "bun:test";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

// Real OMP sessions and Agent Hub. Only the model transports are fixtures.
test.each([false, true])("persistent comparisons preserve earlier coverage gaps across waves (partial opening: %s)", async partial => {
  const dir = await mkdtemp(join(tmpdir(), "swarm-investigation-"));
  const replies: string[] = [];
  const packets: { model: string; prompt: string }[] = [];
  let requests = 0;
  let reviews = 0;
  let turns = 0;
  let capped = false;
  let saved = 0;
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
        packets.push({ model, prompt: JSON.stringify(messages) });
        capped ||= "max_tokens" in body || "max_completion_tokens" in body;
        delta = { role: "assistant", content: partial && requests === 1 ? "@Missing No delivery." : longEvidence };
      } else if (!tools || !messages.some((m: { role: string }) => m.role === "user")) {
        return Response.json({ model, choices: [{ message: { role: "assistant", content: "391" }, finish_reason: "stop" }] });
      } else {
        turns++;
        for (const m of messages) if (m.role === "tool") replies.push(JSON.stringify(m.content));
        const checkpoint = JSON.stringify(messages).includes("Persistent swarm quality check");
        if (turns === 1 || (reviews === 1 && (partial ? saved === 1 : checkpoint))) {
          const n = ++reviews;
          const args = {
            goal: "Compare two limits", rounds: 2,
            members: ["Analyst", "Skeptic"].map(name => ({
              name, focus: "Verify the current limit.", sourceIds: !partial && n === 2 && name === "Analyst" ? ["S1", "S2"] : ["S" + n],
            })),
            research: partial && n === 2 ? {
              scope: "project", question: "What does version 2 support?",
              sources: [{ id: "S2", anchor: "limits.ts:2", excerpt: "Version 2: 20 items." }],
            } : {
              scope: "public", question: "What is the published limit?",
              ...(n === 2 ? { challenge: "Check whether the limit depends on the version." } : {}),
              sources: [{ id: "S" + n, anchor: `https://example.org/v${n}`, excerpt: `Version ${n}: ${10 * n} items.` }],
            },
          };
          delta = { role: "assistant", tool_calls: [{ index: 0, id: `wave_${n}`, type: "function", function: { name: "swarm", arguments: JSON.stringify(args) } }] };
        } else if (saved < reviews) {
          saved = reviews;
          const action = { op: "save", verdict: "improved", incumbent: `${10 * saved} at version ${saved}`,
            alternative: saved === 1 ? "No limit" : "10 at version 1", next: "Check the next release",
            sourceIds: saved === 1 ? ["S1"] : partial ? ["S2"] : ["S1", "S2"] };
          delta = { role: "assistant", tool_calls: [{ index: 0, id: `save_${saved}`, type: "function", function: { name: "swarm_checkpoint", arguments: JSON.stringify({ action }) } }] };
        } else delta = { role: "assistant", content: "Assessment complete." };
      }
      return fixtureChunk(model, delta);
    },
  });
  try {
    await mkdir(join(dir, "swarm"), { mode: 0o700 });
    await writeFile(join(dir, "swarm/roles.yml"), [
      "statistician:", '  model: "@quant"', "  instructions: Compare absolute and relative changes.",
    ].join("\n"), { mode: 0o600 });
    const [exit, out, err] = await runFixture(dir, server.url, "/swarm --persistent --open --verify --roles=statistician,critic Compare two limits", {
      check: `if (!await Bun.file("swarm/roles.yml").exists()) process.exit(3);`,
    });
    const diagnostic = JSON.stringify({ exit, out, err, requests, turns, reviews, replies: replies.slice(-2).map(text => text.slice(-300)) });
    expect(exit, diagnostic).toBe(0);
    expect(reviews, diagnostic).toBe(2);
    expect(requests, diagnostic).toBe(4);
    const analysis = packets.filter(p => p.model === "moonshotai/kimi-k3.1-pro");
    const critics = packets.filter(p => p.model === "deepseek/deepseek-v4.1-flash-1214");
    expect(analysis).toHaveLength(2);
    expect(critics).toHaveLength(2);
    for (const { prompt } of analysis) expect(prompt).toContain("Compare absolute and relative changes.");
    for (const { prompt } of critics) {
      expect(prompt).not.toContain("Compare absolute and relative changes.");
      expect(prompt).toContain("Independently identify the strongest falsifier");
    }
    expect(replies.join(" ")).toContain("Saved wave 1");
    expect(capped).toBe(false);
    expect(replies.join(" ")).toContain("Saved wave 2");
    const feeds = join(dir, ".omp/agent/swarm");
    const logs = (await readdir(feeds)).filter(file => file.endsWith(".log"));
    expect(logs).toHaveLength(1);
    const board = await Bun.file(join(feeds, logs[0].replace(/\.log$/, ".swarm"))).text();
    const events = board.trim().split("\n").map(line => JSON.parse(line));
    expect(events.filter(event => event.kind === "start").map(event => event.wave)).toEqual([1, 2]);
    const outcome = partial ? "failed" : "complete";
    expect(events.filter(event => event.kind === "close").map(event => event.state)).toEqual([outcome]);
    expect(events.some(event => event.kind === "state" && event.from === "Skeptic" && event.state === "running")).toBe(true);
    expect(events.filter(event => event.state === "queued" && event.from === "Analyst")
      .map(event => [event.role, event.model])).toEqual([["statistician", "kimi"], ["statistician", "kimi"]]);
    expect(board).not.toContain("Compare absolute and relative changes.");
    const feed = await Bun.file(join(feeds, logs[0])).text();
    expect(feed).toContain("Wave 1:");
    expect(feed).toContain("Wave 2:");
    expect(feed).toContain(longEvidence);
    expect(feed).toContain("Assessment: improved");
    if (partial) {
      const latest = events.find(e => e.wave === 2 && e.text.startsWith("Assessment:"));
      expect(latest.text).toContain("partial coverage");
      expect(latest.text).toContain("S2: limits.ts:2");
      expect(latest.text).not.toContain("S1:");
    } else {
      expect(feed).toContain("2 in scope");
      expect(feed).toContain("S1: https://example.org/v1; S2: https://example.org/v2");
    }
    expect(events.at(-1).text).toContain(`Swarm ${outcome} · 2 review waves started`);
    expect(feed).toContain(events.at(-1).text);
    expect(feed).toContain("Operator check passed (exit 0).");
    expect(feed.trimEnd()).toEndWith("--- swarm feed closed ---");
    expect(replies.join(" ")).toContain(partial ? "limits.ts:2" : "https://example.org/v2");
  } finally {
    server.stop(true);
    await rm(dir, { recursive: true, force: true });
  }
}, 16000);

test.each(["absent", "unsaved", "recovered", "inconclusive", "blocked", "setup retry"])("persistent settlement: %s", async scenario => {
  const dir = await mkdtemp(join(tmpdir(), "swarm-settlement-"));
  let turns = 0;
  let workers = 0;
  let reminders = 0;
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    async fetch(req) {
      const { messages, model, tools } = await req.json();
      if (model !== "parent") {
        workers++;
        return fixtureChunk(model, { role: "assistant", content: "Version 1 allows ten items [S1]." });
      }
      if (!tools || !messages.some((m: { role: string }) => m.role === "user")) {
        return Response.json({ model, choices: [{ message: { role: "assistant", content: "391" }, finish_reason: "stop" }] });
      }
      const call = (name: string, args: unknown) => fixtureChunk(model, { role: "assistant", tool_calls: [
        { index: 0, id: `step_${turns}`, type: "function", function: { name, arguments: JSON.stringify(args) } },
      ] });
      if (++turns <= (scenario === "setup retry" ? 2 : 1) && scenario !== "absent") return call("swarm", {
        goal: "Check the limit", rounds: 1,
        members: ["Analyst", "Critic"].map(name => ({ name, focus: "Confirm the version.", sourceIds: ["S1"],
          ...(scenario === "setup retry" && turns === 1 ? { model: "ergo" } : {}) })),
        research: { scope: "public", question: "What is the limit?",
          sources: [{ id: "S1", anchor: "https://example.org/v1", excerpt: "Version 1: 10 items." }] },
      });
      if (JSON.stringify(messages).includes("Persistent swarm quality check") && ++reminders === 1 && scenario !== "unsaved") {
        return call("swarm_checkpoint", { action: {
          op: "save", verdict: scenario === "recovered" || scenario === "setup retry" ? "retained" : scenario, incumbent: "10 items",
          alternative: "No limit", next: "Check version 2", sourceIds: ["S1"],
        } });
      }
      return fixtureChunk(model, { role: "assistant", content: "Done." });
    },
  });
  try {
    const [exit, out, err] = await runFixture(dir, server.url, "/swarm --persistent --waves=1 --verify Compare versions", {
      check: `await Bun.write("gate-ran", "yes")`,
    });
    expect(exit, out + err).toBe(0);
    const feeds = join(dir, ".omp/agent/swarm");
    const file = (await readdir(feeds)).find(name => name.endsWith(".swarm"))!;
    const events = (await Bun.file(join(feeds, file)).text()).trim().split("\n").map(line => JSON.parse(line));
    const close = events.at(-1);
    const recovered = scenario === "recovered" || scenario === "setup retry";
    expect(close.state, JSON.stringify({ out, err, close })).toBe(recovered ? "complete" : "failed");
    if (scenario === "setup retry") {
      expect(events.some(e => e.kind === "error" && e.text.includes("model unavailable"))).toBe(true);
      expect(events.filter(e => e.kind === "start").map(e => e.wave)).toEqual([1]);
    }
    expect(workers).toBe(scenario === "absent" ? 0 : 2);
    if (scenario === "absent" || scenario === "unsaved") {
      expect(err).toContain(scenario === "absent" ? "no source-backed review" : "missing checkpoint for wave 1");
      expect(await Bun.file(join(dir, "gate-ran")).exists()).toBe(false);
      expect(reminders).toBe(scenario === "absent" ? 0 : 1);
    } else {
      expect(close.text).toContain("operator check passed");
      if (!recovered) expect(close.text).toContain(`assessment ${scenario}`);
    }
  } finally {
    server.stop(true);
    await rm(dir, { recursive: true, force: true });
  }
}, 16000);

test.each(["stalled", "edited", "failed edit", "volatile diagnostics", "read-only", "review", "oscillating", "path alias"])("operator verification handles failed checks: %s", async scenario => {
  const dir = await mkdtemp(join(tmpdir(), "swarm-verification-"));
  const stdoutMarker = "fixture-private-stdout";
  const stderrMarker = "fixture-private-stderr";
  const stopped = "Swarm stopped unverified: the check still failed without repair progress.";
  const readOnly = scenario === "read-only";
  const review = readOnly || scenario === "review";
  const edited = scenario === "edited";
  const oscillating = scenario === "oscillating";
  let started = false;
  let changed = false;
  let repairs = 0;
  let leaked = false;
  let userPrompt = "", coordinatorContext = "";
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    async fetch(req) {
      const { messages, model, tools } = await req.json();
      if (model !== "parent") return fixtureChunk(model, { role: "assistant", content: "Check the initial value." });
      if (!tools || !messages.some((m: { role: string }) => m.role === "user")) {
        return Response.json({ model, choices: [{ message: { role: "assistant", content: "391" }, finish_reason: "stop" }] });
      }
      const prompt = JSON.stringify(messages);
      userPrompt ||= JSON.stringify(messages.find((m: { role: string }) => m.role === "user").content);
      coordinatorContext ||= prompt;
      if (!started) {
        started = true;
        const members = [{ name: "Tester", focus: "Check coverage" }, { name: "Critic", focus: "Find missing cases" }];
        return fixtureChunk(model, { role: "assistant", tool_calls: [{ index: 0, id: "inspect", type: "function",
          function: { name: "swarm", arguments: JSON.stringify({ goal: "Check the fixture", members, rounds: 1 }) } }] });
      }
      if (!review && !changed) {
        changed = true;
        return fixtureChunk(model, { role: "assistant", tool_calls: [{ index: 0, id: "initial_edit", type: "function",
          function: { name: "write", arguments: JSON.stringify({ path: "repair.txt", content: "initial" }) } }] });
      }
      leaked ||= prompt.includes(stdoutMarker) || prompt.includes(stderrMarker);
      let delta;
      const attempt = repairs + 1;
      if (prompt.includes(`Repair attempt ${attempt}.`)) {
        repairs = attempt;
        // A redundant repair always ends the fixture rather than spinning.
        const alias = scenario === "path alias" && attempt === 1;
        if (edited || oscillating || alias || (scenario === "failed edit" && attempt === 1) || attempt === 2) {
          const path = alias ? "./repair.txt" : scenario === "failed edit" && attempt === 1 ? "models.yml/repair.txt" : "repair.txt";
          const content = alias ? "initial" : attempt === 1 ? "partial" : oscillating && attempt === 2 ? "initial" : "complete";
          delta = { role: "assistant", tool_calls: [{ index: 0, id: `repair_${attempt}`, type: "function",
            function: { name: "write", arguments: JSON.stringify({ path, content }) } }] };
        }
      }
      delta ??= { role: "assistant", content: "Repair turn complete." };
      return fixtureChunk(model, delta);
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
    const request = `/swarm --verify --waves=1 ${readOnly ? "--read-only " : ""}${scenario === "review" ? "Review" : "Repair"} the fixture`;
    const [exit, out, err] = await runFixture(dir, server.url, request, { check });
    const diagnostic = JSON.stringify({ exit, out, err, repairs });
    expect(exit, diagnostic).toBe(0);
    expect(repairs, diagnostic).toBe(review ? 0 : edited || oscillating ? 2 : 1);
    if (review) expect(await Bun.file(join(dir, "repair.txt")).exists()).toBe(false);
    if (readOnly) {
      expect(userPrompt).toContain("Repair the fixture");
      expect(userPrompt).not.toContain("Run Swarm. Define success");
      expect(coordinatorContext).toContain("No edits, repairs or builders");
      expect(coordinatorContext).not.toContain("automatically delegate disjoint edits");
    }
    const feeds = join(dir, ".omp/agent/swarm");
    const logs = (await readdir(feeds)).filter(file => file.endsWith(".log"));
    expect(logs).toHaveLength(1);
    const feed = await Bun.file(join(feeds, logs[0])).text();
    const board = await Bun.file(join(feeds, logs[0].replace(/\.log$/, ".swarm"))).text();
    const events = board.trim().split("\n").map(line => JSON.parse(line));
    expect(events.filter(event => event.kind === "close").map(event => event.state)).toEqual([edited ? "complete" : "failed"]);
    expect(events.filter(event => event.text === "Running operator check")).toHaveLength(review ? 1 : edited || oscillating ? 3 : 2);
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
      if (review) expect(reported).not.toContain(stopped);
      else expect(reported).toContain(stopped);
    }
  } finally {
    server.stop(true);
    await rm(dir, { recursive: true, force: true });
  }
}, 16000);

test.each([
  ["64-member opening wave and expansion", true, 64, 9, undefined],
  ["mismatched opening wave", true, 2, 0, "Supply exactly 64 members"],
  ["large opening wave without a specified count", false, 9, 0, undefined],
] as const)("native swarm roster: %s", async (_scenario, selectedCount, suppliedCount, extraCount, rejection) => {
  const dir = await mkdtemp(join(tmpdir(), "swarm-scale-"));
  const goal = "Review the release schedule";
  const members = Array.from({ length: suppliedCount }, (_, i) => ({
    name: `Reviewer${String(i + 1).padStart(2, "0")}`, focus: `Check schedule item ${i + 1}`,
  }));
  const source = { id: "S1", anchor: "release-schedule.txt:1", excerpt: "Adjacent releases ship on Wednesday and Thursday." };
  const expansion = Array.from({ length: extraCount }, (_, i) => ({
    name: `Followup${i + 1}`, focus: `Check adjacent release ${i + 1}`, sourceIds: [source.id],
    ...(i === 0 && { handoff: "Followup2" }), ...(i === 1 && { role: "tester" }),
  }));
  const expected = extraCount ? [members, expansion] : [members];
  const sender = members[0].name;
  const recipient = members.at(-1)!.name;
  const note = "The launch window is Tuesday morning.";
  const conclusion = "Confirmed the Tuesday window against the schedule.";
  const followup = "No overlap with the adjacent releases according to the schedule [S1].";
  const turns: { name: string; round: number; receivedNote: boolean; receivedSource: boolean; toolCount: number }[] = [];
  const receipts: string[] = [];
  let proposed = 0;
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    async fetch(req) {
      const { messages, model, tools } = await req.json() as {
        messages: { role: string; content: unknown }[]; model: string; tools?: unknown[];
      };
      if (model !== "parent") {
        const prompt = JSON.stringify(messages);
        const name = /You are (\w+),/.exec(prompt)?.[1] ?? "(unknown)";
        const round = Number(/This is round (\d+)/.exec(prompt)?.[1]);
        turns.push({ name, round, receivedNote: prompt.includes(note), receivedSource: prompt.includes(source.excerpt),
          toolCount: tools?.length ?? 0 });
        const content = round === 1 && name === sender ? `@${recipient.toLowerCase()} ${note}`
          : round === 2 && name === recipient ? conclusion
          : name === expansion.at(-1)?.name ? followup : "No schedule changes to share.";
        return fixtureChunk(model, { role: "assistant", content });
      }
      if (!tools || !messages.some(m => m.role === "user")) {
        return Response.json({ model, choices: [{ message: { role: "assistant", content: "391" }, finish_reason: "stop" }] });
      }
      const result = messages.findLast(message => message.role === "tool");
      if (result) receipts[proposed - 1] = JSON.stringify(result.content);
      const reconsider = JSON.stringify(messages).includes("Swarm completion check");
      if (proposed === 0 || (proposed === 1 && extraCount && reconsider && receipts[0]?.includes(conclusion))) {
        const plan = proposed++ === 0 ? { goal, members, rounds: 2 } : {
          goal, members: expansion, rounds: 2,
          research: { scope: "project", question: "Do adjacent releases conflict with this schedule?", sources: [source] },
        };
        return fixtureChunk(model, { role: "assistant", tool_calls: [{
          index: 0, id: `scale_wave_${proposed}`, type: "function",
          function: { name: "swarm", arguments: JSON.stringify(plan) },
        }] });
      }
      return fixtureChunk(model, { role: "assistant", content: "Review finished." });
    },
  });
  try {
    if (extraCount) await writeFile(join(dir, "release-schedule.txt"), `${source.excerpt}\n`);
    const options = selectedCount ? "--agents=64 --board" : "--board";
    const [exit, out, err] = await runFixture(dir, server.url, `/swarm ${options} ${goal}`, { direct: true });
    const diagnostic = JSON.stringify({ exit, out: out.slice(-2000), err: err.slice(-2000), receipts: receipts.map(text => text.slice(-1000)) });
    expect(exit, diagnostic).toBe(0);
    expect(proposed, diagnostic).toBe(expected.length);

    const feeds = join(dir, ".omp/agent/swarm");
    const boards = (await readdir(feeds)).filter(file => file.endsWith(".swarm"));
    expect(boards).toHaveLength(1);
    const board = await Bun.file(join(feeds, boards[0])).text();
    const events = board.trim().split("\n").map(line => JSON.parse(line));
    const waves = events.filter(event => event.kind === "start").map(event => event.wave);
    const queued = events.filter(event => event.kind === "state" && event.state === "queued");
    if (rejection) {
      expect(receipts[0], diagnostic).toContain(rejection);
      expect(err).toContain("opening wave of 64 reviewers never ran");
      expect(events.filter(event => event.kind === "close").map(event => event.state)).toEqual(["failed"]);
      expect(waves).toEqual([]);
      expect(queued).toHaveLength(0);
      expect(turns).toHaveLength(0);
      return;
    }

    expect(receipts[0], diagnostic).toContain(conclusion);
    if (extraCount) {
      expect(receipts[1], diagnostic).toContain(followup);
      expect(receipts[1]).toContain(`${source.id}: ${source.anchor}`);
    }
    expect(waves).toEqual(expected.map((_, i) => i + 1));
    expect(queued.map(event => [event.wave, event.from]))
      .toEqual(expected.flatMap((roster, i) => roster.map(member => [i + 1, member.name])));
    expect(queued.filter(event => event.wave === 1).map(event => event.assignment)).toEqual(members.map(member => member.focus));
    expect(turns.filter(turn => turn.round === 1).map(turn => turn.name).sort())
      .toEqual(expected.flatMap(roster => roster.map(member => member.name)).sort());
    const secondTurns = [[recipient, 2]];
    if (extraCount) {
      secondTurns.push(["Followup2", 2]);
      expect(queued.find(event => event.from === "Followup2")?.role).toBe("tester");
    }
    expect(turns.filter(turn => turn.round !== 1).map(turn => [turn.name, turn.round])).toEqual(secondTurns);
    expect(turns.filter(turn => turn.receivedNote).map(turn => [turn.name, turn.round])).toEqual([[recipient, 2]]);
    expect(turns.filter(turn => turn.receivedSource).map(turn => turn.name).sort())
      .toEqual([...expansion.map(member => member.name), ...(extraCount ? ["Followup2"] : [])].sort());
    expect(turns.every(turn => turn.toolCount === 0)).toBe(true);
    expect(events.filter(event => event.kind === "route" && event.via === "direct")
      .map(event => [event.from, event.round, event.recipients])).toEqual([
        [sender, 1, [recipient]], ...(extraCount ? [["Followup1", 1, ["Followup2"]]] : []),
      ]);
    expect(events.filter(event => event.kind === "close").map(event => event.state)).toEqual(["complete"]);
  } finally {
    server.stop(true);
    await rm(dir, { recursive: true, force: true });
  }
}, 16000);

test("a missed peer delivery keeps usable findings but cannot close a native run as complete", async () => {
  const dir = await mkdtemp(join(tmpdir(), "swarm-partial-"));
  let turns = 0;
  let reply = "";
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    async fetch(req) {
      const { model, messages, tools } = await req.json();
      if (model !== "parent") return fixtureChunk(model, { role: "assistant",
        content: JSON.stringify(messages).includes("You are Dates,") ? "@Unknown: Please challenge." : "Verified the date." });
      if (!tools || !messages.some((m: { role: string }) => m.role === "user")) {
        return Response.json({ model, choices: [{ message: { role: "assistant", content: "391" }, finish_reason: "stop" }] });
      }
      if (++turns === 1) {
        const members = [{ name: "Dates", focus: "Compare release dates" }, { name: "Critic", focus: "Check exceptions" }];
        return fixtureChunk(model, { role: "assistant", tool_calls: [{
          index: 0, id: "partial", type: "function",
          function: { name: "swarm", arguments: JSON.stringify({ goal: "Compare release dates", members }) },
        }] });
      }
      reply = JSON.stringify(messages);
      return fixtureChunk(model, { role: "assistant", content: "Partial results only." });
    },
  });
  try {
    const [exit, out, err] = await runFixture(dir, server.url, "/swarm Compare release dates", { direct: true });
    expect(exit, out + err).toBe(0);
    expect(reply).toContain("Verified the date.");
    expect(reply).toContain("nothing delivered");
    expect(turns).toBe(2);
    const feeds = join(dir, ".omp/agent/swarm");
    const file = (await readdir(feeds)).find(file => file.endsWith(".swarm"))!;
    const events = (await Bun.file(join(feeds, file)).text()).trim().split("\n").map(line => JSON.parse(line));
    expect(events.filter(e => e.kind === "close").map(e => e.state)).toEqual(["failed"]);
  } finally {
    server.stop(true);
    await rm(dir, { recursive: true, force: true });
  }
}, 16000);
test.each(["/swarm Compare release dates", "Use a swarm to compare release dates"])(
  "the same run survives its completion check without redundant passes: %s", async request => {
  const dir = await mkdtemp(join(tmpdir(), "swarm-repeat-"));
  let parentTurns = 0;
  let workers = 0;
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    async fetch(req) {
      const { messages, model, tools } = await req.json();
      if (model !== "parent") {
        workers++;
        return fixtureChunk(model, { role: "assistant", content: "The two release dates differ." });
      }
      if (!tools || !messages.some((m: { role: string }) => m.role === "user")) {
        return Response.json({ model, choices: [{ message: { role: "assistant", content: "391" }, finish_reason: "stop" }] });
      }
      parentTurns++;
      if (parentTurns === 1 || parentTurns === 3) {
        const members = [{ name: "Dates", focus: "Compare release dates" }, { name: "Critic", focus: "Check exceptions" }];
        return fixtureChunk(model, { role: "assistant", tool_calls: [{
          index: 0, id: `review_${parentTurns}`, type: "function",
          function: { name: "swarm", arguments: JSON.stringify({ goal: "Compare release dates", members }) },
        }] });
      }
      return fixtureChunk(model, { role: "assistant", content: "Review complete." });
    },
  });
  try {
    const [exit, out, err] = await runFixture(dir, server.url, request, { direct: true });
    expect(exit, out + err).toBe(0);
    expect(workers).toBe(4);
    expect(parentTurns).toBe(4);
    const dirpath = join(dir, ".omp/agent/swarm");
    const boards = (await readdir(dirpath)).filter(file => file.endsWith(".swarm"));
    expect(boards).toHaveLength(1);
    const events = (await Bun.file(join(dirpath, boards[0])).text()).trim().split("\n").map(line => JSON.parse(line));
    expect(events.at(-1)).toMatchObject({ kind: "close", state: "complete" });
  } finally {
    server.stop(true);
    await rm(dir, { recursive: true, force: true });
  }
}, 16000);

test("a short unflagged command discovers the live board and reassigns only the refusing automatic seat", async () => {
  const dir = await mkdtemp(join(tmpdir(), "swarm-attach-"));
  const feeds = join(dir, ".omp/agent/swarm");
  const models: string[] = [];
  let guided = false, dispatched = false, active: string[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    async fetch(req) {
      const { messages, model, tools } = await req.json();
      if (model !== "parent") {
        models.push(model);
        return fixtureChunk(model, { role: "assistant", content: model.startsWith("deepseek/") ?
          "I'm sorry, but I can't help with that request." : "The documented limit is ten [S1]." });
      }
      if (!tools || !messages.some((m: { role: string }) => m.role === "user")) {
        return Response.json({ model, choices: [{ message: { role: "assistant", content: "391" }, finish_reason: "stop" }] });
      }
      if (dispatched) return fixtureChunk(model, { role: "assistant", content: "The limit is ten." });
      dispatched = true;
      active = (await readdir(feeds)).filter(name => name.endsWith(".live"));
      guided = JSON.stringify(messages).includes("Run Swarm. Define success");
      const args = {
        goal: "Check the limit", rounds: null,
        members: ["Analyst", "Critic"].map((name, i) => ({
          name, focus: "Check the documented limit", role: null, handoff: null,
          sourceIds: ["S1"], packet: i ? "" : null, model: i ? "kimi" : null,
        })),
        research: { scope: "project", question: "What is the limit?", challenge: "",
          sources: [{ id: "S1", anchor: "limits.ts:4", excerpt: "Maximum: ten items." }] },
      };
      return fixtureChunk(model, { role: "assistant", tool_calls: [{ index: 0, id: "review", type: "function",
        function: { name: "swarm", arguments: JSON.stringify(args) } }] });
    },
  });
  try {
    const [code, out, err] = await runFixture(dir, server.url, "/swarm Check the limit");
    const diagnostic = JSON.stringify({ out, err, models, guided, active });
    expect(code, diagnostic).toBe(0);
    expect(active, diagnostic).toHaveLength(1);
    expect(guided, diagnostic).toBe(true);
    expect(models.sort(), diagnostic).toEqual(["boundless/deepseek-v4.1-flash-1214-abliterated",
      "deepseek/deepseek-v4.1-flash-1214", "moonshotai/kimi-k3.1-pro"]);
    expect((await readdir(feeds)).filter(name => name.endsWith(".live"))).toEqual([]);
    const rows = (await Bun.file(join(feeds, active[0].replace(".live", ".swarm"))).text()).trim().split("\n").map(line => JSON.parse(line));
    expect(rows.some(row => row.from === "Analyst" && row.model === "abliterated" && row.state === "running")).toBe(true);
    expect(rows.at(-1)).toMatchObject({ kind: "close", state: "complete" });
  } finally {
    server.stop(true);
    await rm(dir, { recursive: true, force: true });
  }
}, 16000);

function fixtureChunk(model: string, delta: { role: string; content?: string; tool_calls?: unknown[] }) {
  const chunk = { id: "chatcmpl-fixture", object: "chat.completion.chunk", created: 1, model,
    choices: [{ index: 0, delta, finish_reason: delta.tool_calls ? "tool_calls" : "stop" }] };
  return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, { headers: { "Content-Type": "text/event-stream" } });
}

async function runFixture(dir: string, url: URL, request: string, { check, direct }: { check?: string; direct?: boolean } = {}) {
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
  const provider = (baseUrl: string, ...ids: string[]) => ({ type: "litellm", baseUrl, api: "openai-completions", apiKey: "fixture",
    models: ids.map(id => ({ id, name: id, reasoning: false, contextWindow: 128000, maxTokens: 4096 })) });
  await writeFile(join(dir, "models.yml"), JSON.stringify({ providers: {
    fixture: provider(`${url}v1`, "parent"),
    boundless: provider("https://api.inference.boundless.network/v1", "deepseek/deepseek-v4.1-flash-1214", "moonshotai/kimi-k3.1-pro",
      "boundless/deepseek-v4.1-flash-1214-abliterated"),
  } }));
  await writeFile(join(dir, "config.yml"), JSON.stringify({ modelRoles: { default: "fixture/parent", quant: "boundless/moonshotai/kimi-k3.1-pro" }, tools: { approvalMode: "yolo" },
    task: { completionProbe: false }, memory: { backend: "off" }, autolearn: { enabled: false } }));
  const child = Bun.spawn([
    "omp", "--allow-home", "--no-session", "--no-title", "--no-context-files", "--no-skills", "--no-rules", "--no-extensions",
    "-e", adapter, "-e", resolve(import.meta.dir, "../extensions/swarm.ts"), "--no-prewalk", "--no-lsp", "--model", "fixture/parent",
    "--wait-async", "-p", request,
  ], { cwd: dir, stdout: "pipe", stderr: "pipe", signal: AbortSignal.timeout(12000),
    env: { HOME: dir, PATH: process.env.PATH, PI_CODING_AGENT_DIR: dir, OMP_LOCAL_AUTH: "1",
      ...(check === undefined ? {} : { OMP_SWARM_VERIFY_JSON: JSON.stringify(["bun", "-e", check]) }),
      ...(direct ? { OMP_SWARM_ROUTER: "direct" } : {}),
    },
  });
  return Promise.all([child.exited, child.stdout.text(), child.stderr.text()]);
}
