import { expect, test } from "bun:test";
import {
  runSwarm, validatePlan, WorkerFailure, type Event, type Hooks, type Member, type Plan, type Post, type Route, type Worker,
  type WorkerStateEvent,
} from "../extensions/lib/swarm-engine";

const pair: Plan = {
  goal: "Review the operator evidence.",
  members: [{ name: "Ada", focus: "Assess the evidence." }, { name: "Bo", focus: "Challenge the finding." }],
};

test("only a member's packet and newly delivered posts enter its round, with exclusive direct replies", async () => {
  const members: Member[] = [
    { name: "Alice", focus: "ALICE_MISSION", packet: "ALICE_PACKET", model: "deepseek", sourceIds: ["INTERNAL_SOURCE_ID"] },
    { name: "Bob", focus: "BOB_MISSION", packet: "BOB_PACKET", model: "kimi" },
    { name: "Cara", focus: "CARA_MISSION", packet: "CARA_PACKET" },
  ];
  const replies: Record<string, string[]> = {
    Alice: ["alice-opening", "@Bob alice-revised", "alice-final"],
    Bob: ["@aLiCe bob-challenge", "bob-final"],
    Cara: ["cara-opening", "cara-followup"],
  };
  const prompts: Record<string, string[]> = {};
  const calls: { post: Post; candidates: Member[] }[] = [];
  const events: Event[] = [];
  const finishes: [string, string, boolean][] = [];
  const summary = await runSwarm({ goal: "Resolve the evidence disagreement.", members }, {
    async open({ name }) {
      const history: string[] = [];
      prompts[name] = history;
      return {
        async ask(prompt) {
          history.push(prompt);
          return replies[name][history.length - 1];
        },
        finish(result, error = false) { finishes.push([name, result, error]); },
      };
    },
    async route(post, candidates) {
      calls.push({ post, candidates });
      return { recipients: post.from === "Alice" ? ["Cara"] : post.round === 2 ? ["Alice"] : [] };
    },
    emit: event => events.push(event),
  }, new AbortController().signal);

  for (const member of members) {
    for (const prompt of prompts[member.name]) {
      expect(prompt).toContain("Resolve the evidence disagreement.");
      expect(prompt).toContain(member.packet!);
      expect(prompt).toContain(member.focus);
      expect(prompt).not.toContain("INTERNAL_SOURCE_ID");
      for (const peer of members) {
        expect(prompt).toContain(peer.name);
        if (peer !== member) {
          expect(prompt).not.toContain(peer.packet!);
          expect(prompt).not.toContain(peer.focus);
        }
      }
    }
    for (const lines of Object.values(replies)) {
      for (const line of lines) expect(prompts[member.name][0]).not.toContain(line.replace(/^@\w+ /, ""));
    }
    expect(summary).not.toContain(member.packet!);
    expect(JSON.stringify(events)).not.toContain(member.packet!);
  }
  expect(prompts.Alice[1]).toContain("alice-opening");
  expect(prompts.Alice[1]).toContain("bob-challenge");
  expect(prompts.Alice[1]).not.toContain("cara-opening");
  expect(prompts.Alice[2]).toContain("cara-followup");
  expect(prompts.Alice[2]).not.toContain("bob-challenge");
  expect(prompts.Bob[1]).toContain("alice-revised");
  expect(prompts.Bob[1]).not.toContain("alice-opening");
  expect(prompts.Cara[1]).toContain("alice-opening");
  expect(prompts.Cara[1]).not.toContain("bob-challenge");
  expect(calls.map(({ post, candidates }) => [post.from, post.round, candidates])).toEqual([
    ["Alice", 1, [{ name: "Bob", focus: "BOB_MISSION" }, { name: "Cara", focus: "CARA_MISSION" }]],
    ["Cara", 1, [{ name: "Alice", focus: "ALICE_MISSION" }, { name: "Bob", focus: "BOB_MISSION" }]],
    ["Cara", 2, [{ name: "Alice", focus: "ALICE_MISSION" }, { name: "Bob", focus: "BOB_MISSION" }]],
  ]);
  expect(events.filter(event => event.kind === "route").map(event => [event.from, event.round, event.recipients])).toEqual([
    ["Bob", 1, ["Alice"]], ["Alice", 1, ["Cara"]], ["Cara", 1, []], ["Alice", 2, ["Bob"]], ["Cara", 2, ["Alice"]],
  ]);
  expect(finishes).toEqual([["Alice", "alice-final", false], ["Bob", "bob-final", false], ["Cara", "cara-followup", false]]);
  for (const conclusion of ["alice-final", "bob-final", "cara-followup"]) expect(summary).toContain(conclusion);
  for (const old of ["alice-opening", "alice-revised", "bob-challenge", "cara-opening"]) expect(summary).not.toContain(old);
});

test("plan validation rejects ambiguous labels and invalid rounds before worker startup", async () => {
  for (const invalid of [
    { ...pair, goal: " " }, { ...pair, rounds: 0 }, { ...pair, rounds: 2.5 },
    { ...pair, members: [pair.members[0]] },
    { ...pair, members: Array.from({ length: 9 }, (_, i) => ({ name: `A${i}`, focus: "Focus" })) },
    ...["ada", "3Ada", "Ada_2", "Ada\n", "Åda", "A".repeat(33)].map(name => ({
      ...pair, members: [pair.members[0], { name, focus: "Focus" }],
    })),
    { ...pair, members: [pair.members[0], { name: "Bo", focus: " " }] },
  ]) expect(() => validatePlan(invalid)).toThrow();

  let opens = 0;
  await expect(runSwarm({ ...pair, rounds: Infinity }, {
    async open() { opens++; throw new Error("Unexpected worker startup"); },
    async route() { return { recipients: [] }; },
    emit() {},
  }, new AbortController().signal)).rejects.toThrow("positive whole number");
  expect(opens).toBe(0);
});

test("failed or invalid routing never delivers, and worker lifecycle failures remain visible", async () => {
  const members = ["Missing", "Turn", "BadDirect", "WithError", "BadRoute", "ThrowRoute"].map(name => ({ name, focus: name }));
  const events: Event[] = [];
  const states: WorkerStateEvent[] = [];
  const asked: string[] = [];
  const routed: [string, string[]][] = [];
  const finishes: [string, boolean][] = [];
  const privateError = "RAW_UPSTREAM_DETAIL";
  const summary = await runSwarm({ goal: pair.goal, members }, {
    async open({ name }) {
      if (name === "Missing") throw new Error(privateError);
      return {
        async ask() {
          asked.push(name);
          if (name === "Turn") throw new Error(privateError);
          return name === "BadDirect" ? "@Missing direct-message" : `${name} conclusion`;
        },
        finish(_result, error = false) {
          finishes.push([name, error]);
          if (name === "ThrowRoute") throw new Error(privateError);
        },
      };
    },
    async route(post, candidates) {
      routed.push([post.from, candidates.map(candidate => candidate.name)]);
      if (post.from === "WithError") return { recipients: ["BadDirect"], error: privateError };
      if (post.from === "BadRoute") return { recipients: ["BadDirect", "Ghost"] };
      throw new Error(privateError);
    },
    emit: event => events.push(event),
    state: event => states.push(event),
  }, new AbortController().signal);

  expect(asked).toEqual(["Turn", "BadDirect", "WithError", "BadRoute", "ThrowRoute"]);
  expect(routed).toEqual([
    ["WithError", ["BadDirect", "BadRoute", "ThrowRoute"]],
    ["BadRoute", ["BadDirect", "WithError", "ThrowRoute"]],
    ["ThrowRoute", ["BadDirect", "WithError", "BadRoute"]],
  ]);
  expect(events.filter(event => event.kind === "route")).toEqual([]);
  expect(events.filter(event => event.kind === "error").map(event => event.from)).toEqual([
    "Missing", "Turn", "BadDirect", "WithError", "BadRoute", "ThrowRoute", "ThrowRoute",
  ]);
  expect(finishes).toEqual([["Turn", true], ["BadDirect", false], ["WithError", false], ["BadRoute", false], ["ThrowRoute", false]]);
  expect(summary).toContain("ThrowRoute conclusion");
  expect(summary).toContain("Worker startup failed");
  expect(summary).toContain("Worker turn failed");
  expect(summary).toContain("invalid recipients");
  expect(summary).toContain("Worker cleanup failed");
  expect(summary).not.toContain(privateError);
  expect(JSON.stringify([events, states])).not.toContain(privateError);
  expect(states.filter(({ from }) => from === "Missing").map(({ round, state }) => [round, state])).toEqual([
    [0, "queued"], [0, "failed"],
  ]);
  expect(states.filter(({ from }) => from === "Turn").map(({ round, state }) => [round, state])).toEqual([
    [0, "queued"], [1, "running"], [1, "failed"],
  ]);
  expect(states.filter(({ from }) => from === "WithError").at(-1)?.state).toBe("complete");
  expect(states.filter(({ from }) => from === "ThrowRoute").at(-1)?.state).toBe("failed");
  expect(events.at(-1)).toMatchObject({ kind: "done", state: "complete", text: "Completed with 7 degraded conditions." });
});

test("worker state advances independently without publishing a post before the round settles", async () => {
  const waiting = Promise.withResolvers<string>();
  const reviewing = Promise.withResolvers<WorkerStateEvent>();
  const events: Event[] = [];
  const run = runSwarm({ ...pair, members: [
    { ...pair.members[0], model: "test-alias" }, pair.members[1],
  ] }, {
    async open({ name }) {
      return { async ask() { return name === "Ada" ? "Ada result" : waiting.promise; }, finish() {} };
    },
    async route() { throw new Error("Public routing should not run"); },
    directedOnly: true,
    emit: event => events.push(event),
    state(event) {
      if (event.from === "Ada" && event.state === "review") reviewing.resolve(event);
    },
  }, new AbortController().signal);

  const review = await Promise.race([reviewing.promise, run.then(() => { throw new Error("Run ended without the review state"); })]);
  expect(review).toMatchObject({ from: "Ada", round: 1, model: "test-alias", state: "review" });
  expect(events.some(({ kind }) => kind === "post")).toBe(false);
  waiting.resolve("Bo result");
  expect(await run).toContain("Bo result");
  expect(events.filter(({ kind }) => kind === "post").map(({ from }) => from)).toEqual(["Ada", "Bo"]);
});

test("later failures retain earlier conclusions and disappear from the next round's roster", async () => {
  const members = [...pair.members, { name: "Cy", focus: "Review assumptions." }, { name: "Missing", focus: "Review sources." }];
  const prompts: Record<string, string[]> = { Ada: [], Bo: [], Cy: [] };
  const finishes: [string, string, boolean][] = [];
  const summary = await runSwarm({ goal: pair.goal, members }, {
    async open({ name }) {
      if (name === "Missing") throw new Error("Startup failure");
      return {
        async ask(prompt) {
          const round = prompts[name].push(prompt);
          if (name === "Bo" && round === 2) throw new Error("Turn failure");
          return `${name} conclusion ${round}`;
        },
        finish(result, error = false) { finishes.push([name, result, error]); },
      };
    },
    async route({ from, round }) {
      return { recipients: from !== "Ada" ? ["Ada"] : round === 1 ? ["Bo", "Cy"] : ["Cy"] };
    },
    emit() {},
  }, new AbortController().signal);

  expect(prompts.Ada).toHaveLength(3);
  expect(prompts.Ada[0]).toContain('"roster":["Ada","Bo","Cy"]');
  expect(prompts.Ada[2]).toContain('"roster":["Ada","Cy"]');
  expect(summary).toContain("**Bo (round 1)**\n\n> Bo conclusion 1");
  expect(summary).toContain("Bo (round 2): Worker turn failed.");
  expect(finishes.filter(([name]) => name === "Bo")).toEqual([["Bo", "Worker turn failed.", true]]);
});

for (const [kind, addressing, credential] of [
  ["Bearer auth", "public", `Bearer ${"f".repeat(24)}`],
  ["Bearer auth", "direct", `Bearer ${"f".repeat(24)}`],
  ["bold GitHub token", "public", `**ghp_${"a".repeat(36)}**`],
  ["underscore-wrapped GitHub token", "direct", `__github_pat_${"b".repeat(36)}__`],
  ["Basic auth", "public", `aUtHoRiZaTiOn: BaSiC ${btoa("u:x")}`],
  ["formatted Basic auth", "public", `Authorization: Basic **${btoa("u:x")}**`],
  ["emphasized Basic header", "direct", `__Authorization: Basic ${btoa("u:x")}__`],
  ["Basic proxy auth", "direct", `pRoXy-AuThOrIzAtIoN: bAsIc ${btoa("fixture:only")}`],
] as const) {
  test(`${kind} in ${addressing} replies is discarded before publication`, async () => {
    const blocked = "Worker post blocked: it contained a secret reference or credential-shaped text.";
    const marker = "unsafe fixture post";
    const reply = addressing === "public"
      ? `${marker} ${"x".repeat(2_000)} ${credential}`
      : `@Ada ${marker} ${credential}`;
    const events: Event[] = [];
    const routed: Post[] = [];
    const prompts: string[] = [];
    const finishes: [string, string, boolean][] = [];
    const summary = await runSwarm(pair, {
      async open({ name }) {
        let round = 0;
        return {
          async ask(prompt) {
            prompts.push(prompt);
            return ++round === 2 && name === "Bo" ? reply : `${name} safe conclusion ${round}`;
          },
          finish(result, error = false) { finishes.push([name, result, error]); },
        };
      },
      async route(post) {
        routed.push(post);
        return { recipients: [post.from === "Ada" ? "Bo" : "Ada"] };
      },
      emit: event => events.push(event),
    }, new AbortController().signal);

    expect(routed.map(post => [post.from, post.round])).toEqual([["Ada", 1], ["Bo", 1]]);
    expect(events.filter(event => event.from === "Bo" && event.round === 2)).toEqual([
      { kind: "error", from: "Bo", round: 2, text: blocked },
    ]);
    expect(finishes.filter(([name]) => name === "Bo")).toEqual([["Bo", blocked, true]]);
    expect(summary).toContain("**Bo (round 1)**\n\n> Bo safe conclusion 1");
    expect(summary).toContain(`Bo (round 2): ${blocked}`);
    const exposed = JSON.stringify({ events, routed, prompts, finishes, summary });
    expect(exposed).not.toContain(marker);
    expect(exposed).not.toContain(credential);
  });
}

test("final posts address the parent only, even if a worker names an active peer", async () => {
  const events: Event[] = [];
  const prompts: Record<string, string[]> = { Ada: [], Bo: [] };
  const summary = await runSwarm({ ...pair, rounds: 2 }, {
    async open({ name }) {
      const peer = name === "Ada" ? "Bo" : "Ada";
      return {
        async ask(prompt) {
          const round = prompts[name].push(prompt);
          return round === 1 ? `@${peer} opening from ${name}` : `@${peer} final from ${name}`;
        },
        finish() {},
      };
    },
    async route() { throw new Error("Directed posts must never reach the router"); },
    emit: event => events.push(event),
  }, new AbortController().signal);

  expect(prompts.Ada[0]).toMatch(/start with @Name/i);
  expect(prompts.Ada[1]).toContain("posts go to the parent");
  expect(prompts.Ada[1]).not.toMatch(/start with @Name/i);
  expect(events.filter(event => event.kind === "post" && event.round === 2).map(event => event.recipients)).toEqual([[], []]);
  expect(events.filter(event => event.kind === "route").map(event => event.round)).toEqual([1, 1]);
  expect(summary).toContain("Directed final-round post was not delivered");
  expect(summary).toContain("> final from Ada");
});

test("directed-only rounds keep unaddressed posts and final reports with the parent", async () => {
  const members = [...pair.members, { name: "Cy", focus: "Review assumptions." }];
  const replies: Record<string, string[]> = {
    Ada: ["@bO focused claim", "focused claim"],
    Bo: ["Bo parent report", "Bo revised report"],
    Cy: ["@Ada critical objection"],
  };
  const prompts: Record<string, string[]> = { Ada: [], Bo: [], Cy: [] };
  const events: Event[] = [];
  const routed: Post[] = [];
  const summary = await runSwarm({ goal: pair.goal, members, rounds: 2 }, {
    directedOnly: true,
    async open({ name }) {
      return {
        async ask(prompt) { return replies[name][prompts[name].push(prompt) - 1]; },
        finish() {},
      };
    },
    async route(post) {
      routed.push(post);
      return { recipients: ["Cy"] };
    },
    emit: event => events.push(event),
  }, new AbortController().signal);

  expect(routed).toEqual([]);
  expect(prompts.Ada[0]).toMatch(/start with @Name.*only to the parent/i);
  expect(prompts.Ada[0]).not.toContain("TypeSafe");
  expect(prompts.Ada[1]).toContain("critical objection");
  expect(prompts.Ada[1]).not.toContain("Bo parent report");
  expect(prompts.Bo[1]).toContain("focused claim");
  expect(prompts.Bo[1]).not.toContain("critical objection");
  expect(prompts.Cy).toHaveLength(1);
  expect(events.filter(event => event.kind === "route").map(event =>
    [event.from, event.round, event.recipients, event.text],
  )).toEqual([
    ["Ada", 1, ["Bo"], ""],
    ["Bo", 1, [], "Parent only."],
    ["Cy", 1, ["Ada"], ""],
    ["Ada", 2, [], "Parent only."],
    ["Bo", 2, [], "Parent only."],
  ]);
  expect(summary).toContain("**Ada (round 2)**\n\n> focused claim");
  expect(summary).toContain("**Bo (round 1)**\n\n> Bo parent report");
  expect(summary).toContain("**Bo (round 2)**\n\n> Bo revised report");
  expect(summary).toContain("**Cy (round 1)**\n\n> critical objection");
});

test("a failed worker explains a known output limit without losing a peer's conclusion", async () => {
  const summary = await runSwarm(pair, {
    async open({ name }) {
      return {
        async ask() {
          if (name === "Ada") throw new WorkerFailure("Boundless returned an incomplete response (output limit reached).");
          return "Evidence is inconclusive.";
        },
        finish() {},
      };
    },
    async route() { return { recipients: [] }; },
    emit() {},
  }, new AbortController().signal);
  expect(summary).toContain("Ada (round 1): Boundless returned an incomplete response (output limit reached).");
  expect(summary).toContain("Evidence is inconclusive.");
});

test("no usable worker result fails the wave instead of prompting a persistent retry", async () => {
  const events: Event[] = [];
  await expect(runSwarm(pair, {
    async open({ name }) {
      if (name === "Ada") throw new Error("private startup details");
      return { async ask() { throw new Error("private turn details"); }, finish() {} };
    },
    async route() { throw new Error("no post to route"); },
    emit: event => events.push(event),
  }, new AbortController().signal)).rejects.toThrow("No worker conclusions. Ada: Worker startup failed. Bo: Worker turn failed.");
  expect(events.at(-1)?.text).toBe("Failed: no worker conclusions.");
});

for (const directedOnly of [true, false]) {
  test(`unchanged ${directedOnly ? "direct" : "public"} posts reach a new peer without waking previous recipients`, async () => {
    const members = [...pair.members, { name: "Cy", focus: "Review assumptions." }];
    const replies: Record<string, string[]> = {
      Ada: directedOnly ? ["@Bo stable finding", "@cY stable finding"] : ["stable finding", "stable finding"],
      Bo: directedOnly ? ["@Ada same challenge", "@ADA same challenge"] : ["same challenge", "same challenge"],
      Cy: ["Cy opening", "Cy revised conclusion"],
    };
    const prompts: Record<string, string[]> = { Ada: [], Bo: [], Cy: [] };
    const events: Event[] = [];
    const summary = await runSwarm({ goal: pair.goal, members, rounds: 4 }, {
      directedOnly,
      async open({ name }) {
        return {
          async ask(prompt) { return replies[name][prompts[name].push(prompt) - 1]; },
          finish() {},
        };
      },
      async route({ from, round }) {
        if (from === "Ada") return { recipients: round === 1 ? ["Bo"] : ["Bo", "Cy"] };
        return { recipients: from === "Bo" ? ["Ada"] : [] };
      },
      emit: event => events.push(event),
    }, new AbortController().signal);

    expect(prompts.Ada).toHaveLength(2);
    expect(prompts.Bo).toHaveLength(2);
    expect(prompts.Cy).toHaveLength(2);
    expect(prompts.Cy[1]).toContain("stable finding");
    expect(events.filter(event => event.kind === "route" && event.recipients?.length).map(event =>
      [event.from, event.round, event.recipients],
    )).toEqual([
      ["Ada", 1, ["Bo"]], ["Bo", 1, ["Ada"]], ["Ada", 2, ["Cy"]],
    ]);
    expect(events).toContainEqual({
      kind: "route", from: "Bo", round: 2, recipients: [], text: "Parent only: unchanged for its peers.",
    });
    expect(events.at(-1)).toMatchObject({ kind: "done", round: 3, text: "Completed." });
    expect(summary).toContain("**Ada (round 2)**\n\n> stable finding");
    expect(summary).toContain("**Bo (round 2)**\n\n> same challenge");
    expect(summary).toContain("**Cy (round 3)**\n\n> Cy revised conclusion");
  });
}

test("Hub stops during routing preserve earlier posts and exclude only the stopped seats", async () => {
  const stopped = new AbortController();
  const entered = Promise.withResolvers<void>();
  const adaRoute = Promise.withResolvers<Route>();
  const boRoute = Promise.withResolvers<Route>();
  const events: Event[] = [];
  const prompts: Record<string, string[]> = { Ada: [], Bo: [], Cy: [] };
  const finishes: [string, string, boolean][] = [];
  const members = [...pair.members, { name: "Cy", focus: "Review assumptions." }];
  const run = runSwarm({ goal: pair.goal, members, rounds: 2 }, {
    async open({ name }) {
      return {
        ...(name === "Bo" ? { signal: stopped.signal } : {}),
        async ask(prompt) { return `${name} post ${prompts[name].push(prompt)}`; },
        finish(result, error = false) { finishes.push([name, result, error]); },
      };
    },
    async route({ from }) {
      if (from === "Ada") return adaRoute.promise;
      if (from === "Bo") {
        entered.resolve();
        return boRoute.promise;
      }
      return { recipients: ["Ada"] };
    },
    emit: event => events.push(event),
  }, new AbortController().signal);

  await entered.promise;
  stopped.abort();
  adaRoute.resolve({ recipients: ["Bo", "Cy"] });
  const summary = await run;
  boRoute.resolve({ recipients: ["Ada", "Cy"] });

  expect(prompts.Bo).toHaveLength(1);
  expect(prompts.Ada[1]).toContain('"roster":["Ada","Cy"]');
  expect(prompts.Ada[1]).toContain("Cy post 1");
  expect(prompts.Ada[1]).not.toContain("Bo post 1");
  expect(prompts.Cy[1]).toContain("Ada post 1");
  expect(events.filter(event => event.kind === "route").map(event => [event.from, event.recipients])).toEqual([
    ["Ada", ["Cy"]], ["Cy", ["Ada"]],
  ]);
  expect(summary).toContain("**Bo (round 1)**\n\n> Bo post 1");
  expect(summary).toContain("Bo (round 1): Worker was stopped in the Agent Hub.");
  expect(finishes.filter(([name]) => name === "Bo")).toEqual([["Bo", "Worker was stopped in the Agent Hub.", true]]);
});

test("a Hub stop during a worker turn does not await or publish that worker's reply", async () => {
  const stopped = new AbortController();
  const entered = Promise.withResolvers<void>();
  const late = Promise.withResolvers<string>();
  const events: Event[] = [];
  const finishes: [string, boolean][] = [];
  const run = runSwarm(pair, {
    async open({ name }) {
      return {
        ...(name === "Bo" ? { signal: stopped.signal } : {}),
        async ask() {
          if (name === "Ada") return "@Bo Ada conclusion";
          entered.resolve();
          return late.promise;
        },
        finish(_result, error = false) { finishes.push([name, error]); },
      };
    },
    async route() { throw new Error("No public posts to route"); },
    emit: event => events.push(event),
  }, new AbortController().signal);

  await entered.promise;
  stopped.abort();
  const summary = await run;
  late.resolve("late Bo post");
  expect(events.filter(event => event.kind === "post").map(event => [event.from, event.text])).toEqual([["Ada", "Ada conclusion"]]);
  expect(events.filter(event => event.kind === "route")).toEqual([]);
  expect(summary).not.toContain("**Bo");
  expect(finishes).toEqual([["Bo", true], ["Ada", false]]);
});

test("cancellation closes opened workers immediately and closes a late startup exactly once", async () => {
  const controller = new AbortController();
  const entered = Promise.withResolvers<void>();
  const lateWorker = Promise.withResolvers<Worker>();
  const lateClosed = Promise.withResolvers<void>();
  const events: Event[] = [];
  const states: WorkerStateEvent[] = [];
  const finished: [string, boolean][] = [];
  let turns = 0;
  const worker = (name: string): Worker => ({
    async ask() { turns++; return "Unexpected turn"; },
    finish(_result, error = false) {
      finished.push([name, error]);
      if (name === "Bo") lateClosed.resolve();
    },
  });
  const run = runSwarm(pair, {
    async open(member) {
      if (member.name === "Ada") return worker("Ada");
      entered.resolve();
      return lateWorker.promise;
    },
    async route() { return { recipients: [] }; },
    emit: event => events.push(event),
    state: event => states.push(event),
  }, controller.signal);
  await entered.promise;
  controller.abort();
  await expect(run).rejects.toMatchObject({ name: "AbortError" });
  expect(finished).toEqual([["Ada", true]]);
  lateWorker.resolve(worker("Bo"));
  await lateClosed.promise;
  expect(finished).toEqual([["Ada", true], ["Bo", true]]);
  expect(turns).toBe(0);
  expect(states.map(({ from, round, state }) => [from, round, state])).toEqual([
    ["Ada", 0, "queued"], ["Bo", 0, "queued"], ["Ada", 0, "cancelled"], ["Bo", 0, "cancelled"],
  ]);
  expect(events.at(-1)).toMatchObject({ kind: "done", state: "cancelled", text: "Cancelled." });
});

for (const phase of ["ask", "route"] as const) {
  test(`cancellation during ${phase} does not wait for a hook to settle`, async () => {
    const controller = new AbortController();
    const entered = Promise.withResolvers<void>();
    const blockedAsk = Promise.withResolvers<string>();
    const blockedRoute = Promise.withResolvers<Route>();
    const events: Event[] = [];
    const finished: [string, boolean][] = [];
    const seenSignals: AbortSignal[] = [];
    const run = runSwarm(pair, {
      async open({ name }) {
        return {
          async ask(_prompt, signal) {
            seenSignals.push(signal);
            if (name === "Ada" && phase === "ask") {
              entered.resolve();
              return blockedAsk.promise;
            }
            return `${name} post`;
          },
          finish(_result, error = false) { finished.push([name, error]); },
        };
      },
      async route(post, _candidates, signal) {
        seenSignals.push(signal);
        if (post.from === "Ada" && phase === "route") {
          entered.resolve();
          return blockedRoute.promise;
        }
        return { recipients: ["Ada"] };
      },
      emit: event => events.push(event),
    }, controller.signal);
    await entered.promise;
    controller.abort();
    await expect(run).rejects.toMatchObject({ name: "AbortError" });
    expect(finished).toEqual([["Ada", true], ["Bo", true]]);
    expect(seenSignals).not.toHaveLength(0);
    for (const signal of seenSignals) expect(signal.aborted).toBe(true);
    expect(events.filter(event => event.kind === "route")).toEqual([]);
    if (phase === "ask") blockedAsk.reject(new Error("late ask failure"));
    else blockedRoute.reject(new Error("late route failure"));
  });
}

test("long posts survive routing, Unicode boundaries and final synthesis intact", async () => {
  const events: Event[] = [];
  const routed: [string, number][] = [];
  const oversized = "detailed-evidence".repeat(3000);
  const boundary = "x".repeat(1996);
  const summary = await runSwarm(pair, {
    async open({ name }) {
      let turn = 0;
      return {
        async ask() { return `${++turn} ${name === "Ada" ? oversized : `${boundary}😀z`}`; },
        finish() {},
      };
    },
    async route(post, [peer]) {
      routed.push([post.from, post.round]);
      return { recipients: [peer.name, peer.name] };
    },
    emit: event => events.push(event),
  }, new AbortController().signal);
  expect(routed).toEqual([["Ada", 1], ["Bo", 1], ["Ada", 2], ["Bo", 2]]);
  const posts = events.filter(event => event.kind === "post");
  expect(posts.map(post => post.round)).toEqual([1, 1, 2, 2, 3, 3]);
  for (const post of posts) {
    expect(post.text).toBe(`${post.round} ${post.from === "Ada" ? oversized : `${boundary}😀z`}`);
  }
  expect(summary).toContain(oversized);
  expect(summary).toContain(`${boundary}😀z`);
  expect(events.filter(event => event.kind === "route").map(event => event.recipients)).toEqual([
    ["Bo"], ["Ada"], ["Bo"], ["Ada"],
  ]);
});

test("overlapping runs with the same member names never mix feed or worker inboxes", async () => {
  const bothRunning = Promise.withResolvers<void>();
  let firstTurns = 0;
  async function run(tag: string) {
    const prompts: string[] = [];
    const events: Event[] = [];
    const hooks: Hooks = {
      async open({ name }) {
        let turns = 0;
        return {
          async ask(prompt) {
            prompts.push(prompt);
            if (++turns === 1) {
              if (++firstTurns === 4) bothRunning.resolve();
              await bothRunning.promise;
            }
            return `${tag}-${name}-${turns}`;
          },
          finish() {},
        };
      },
      async route(_post, [candidate]) { return { recipients: [candidate.name] }; },
      emit: event => events.push(event),
    };
    const plan = { goal: tag, rounds: 2, members: pair.members };
    const summary = await runSwarm(plan, hooks, new AbortController().signal);
    return { prompts, events, summary };
  }
  const tags = ["RUN_ONE_ONLY", "RUN_TWO_ONLY"];
  const runs = await Promise.all(tags.map(run));
  for (const [i, { prompts, events, summary }] of runs.entries()) {
    expect(prompts).toHaveLength(4);
    expect(prompts[2]).toContain(`${tags[i]}-Bo-1`);
    expect(prompts[3]).toContain(`${tags[i]}-Ada-1`);
    expect(summary).toContain(`${tags[i]}-Ada-2`);
    expect(JSON.stringify({ prompts, events, summary })).not.toContain(tags[1 - i]);
  }
});
