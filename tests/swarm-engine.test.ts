import { expect, test } from "bun:test";
import { setImmediate } from "node:timers/promises";
import {
  runSwarm, validatePlan, WorkerFailure, type Event, type Hooks, type Member, type Plan, type Post, type Route, type Worker,
  type WorkerStateEvent,
} from "../extensions/lib/swarm-engine";
import { expandTracks } from "../extensions/lib/tracks";

const pair: Plan = {
  goal: "Review the operator evidence.",
  members: [{ name: "Ada", focus: "Assess the evidence." }, { name: "Bo", focus: "Challenge the finding." }],
};

test("private checks can run for many passes without inflating peer coverage or routing drafts", async () => {
  let checks = 0;
  const routed: Post[] = [];
  const events: Event[] = [];
  const peer: string[] = [];
  const summary = await runSwarm(pair, {
    deepReview: true,
    async open({ name }) {
      return {
        async ask(prompt) {
          if (name === "Bo") peer.push(prompt);
          if (prompt.startsWith("Now publish")) {
            if (name === "Ada") return "The retry outlives the receipt.";
            return peer.length > 2 ? "@parent: The missing boundary is equality." : "@parent: No overlap before expiry.";
          }
          if (name === "Bo") return "No further checks.";
          if (++checks === 17) return "The boundary is 24 hours.";
          return `@Bo PRIVATE_NOTE ${checks}\n[[NEXT_CHECK]] What happens at hour ${checks}?`;
        },
        finish() {},
      };
    },
    async route(post) { routed.push(post); return { recipients: ["Bo"] }; },
    emit: e => events.push(e),
    state: e => events.push(e),
  }, new AbortController().signal);
  expect(checks).toBe(17);
  expect(routed.map(p => p.text)).toEqual(["The retry outlives the receipt."]);
  expect(peer.join(" ")).toContain("The retry outlives the receipt.");
  expect(JSON.stringify([peer, events, summary])).not.toContain("PRIVATE_NOTE");
  expect(summary).toContain("2/2 opening posts · 1 reviewers posted after peer input");
  expect(summary).toContain("The missing boundary is equality.");
});

test.each([
  ["revisited question", "Different result.\n[[NEXT_CHECK]]  Check expiry? "],
  ["repeated result", "Receipt expired.\n[[NEXT_CHECK]] Try a new hour."],
  ["no result", "[[NEXT_CHECK]] Try a new hour."],
])("private investigation settles on %s", async (_name, second) => {
  const counts: number[] = [];
  const summary = await runSwarm(pair, {
    deepReview: true,
    async open() {
      let n = 0;
      return {
        async ask(prompt) {
          if (prompt.startsWith("Now publish")) return "@parent: The receipt is no longer valid.";
          if (++n === 1) return "Receipt expired.\n[[NEXT_CHECK]] Check expiry?";
          if (n === 2) return second;
          throw new Error("Reopened a settled investigation");
        },
        finish() { counts.push(n); },
      };
    },
    async route() { throw new Error("Private check leaked"); },
    emit() {},
  }, new AbortController().signal);
  expect(counts).toEqual([2, 2]);
  expect(summary).toContain("The receipt is no longer valid.");
  expect(summary).not.toContain("Degraded");
});

test("distinct technical literals survive deduplication and ordinary next steps remain publishable", async () => {
  const summary = await runSwarm(pair, {
    deepReview: true,
    async open() {
      const endpoints = ["/Users", "/users", "/users?a=one two", "/users?a=one  two"];
      let index = 0;
      return {
        async ask(prompt) {
          if (prompt.startsWith("Now publish")) {
            return `@parent: Checked ${index} paths.\nNext check: Inspect the server's normalization rules.`;
          }
          if (index === endpoints.length) return "The last two paths have different whitespace.";
          const path = endpoints[index++];
          return `Candidate ${path}\n[[NEXT_CHECK]] Compare ${path}`;
        },
        finish() {},
      };
    },
    async route() { return { recipients: [] }; },
    emit() {},
  }, new AbortController().signal);
  expect(summary).toContain("Checked 4 paths.");
  expect(summary).toContain("Next check: Inspect");
});

test("a stopped reviewer cannot queue another private check or post a partial result", async () => {
  const stop = new AbortController();
  let calls = 0;
  const summary = await runSwarm(pair, {
    deepReview: true,
    async open({ name }) {
      return {
        signal: name === "Ada" ? stop.signal : undefined,
        async ask() {
          if (name === "Bo") return "@parent: Confirmed independently.";
          if (++calls === 2) stop.abort();
          return `Unpublished ${calls}\n[[NEXT_CHECK]] Boundary ${calls}?`;
        },
        finish() {},
      };
    },
    async route() { return { recipients: [] }; },
    emit() {},
  }, new AbortController().signal);
  expect(calls).toBe(2);
  expect(summary).toContain("1/2 opening posts");
  expect(summary).not.toContain("Unpublished");
});

test("an explicit round limit skips extra private calls even when full-depth review is enabled", async () => {
  let calls = 0;
  const summary = await runSwarm({ ...pair, rounds: 1 }, {
    deepReview: true,
    async open() {
      return { async ask() { calls++; return "One bounded finding."; }, finish() {} };
    },
    async route() { throw new Error("Unexpected delivery"); },
    emit() {},
  }, new AbortController().signal);
  expect(calls).toBe(2);
  expect(summary).toContain("2/2 opening posts");
});

test("later turns send only new deliveries without repeating private packets or earlier posts", async () => {
  const members: Member[] = [
    { name: "Alice", focus: "ALICE_MISSION", packet: "ALICE_PACKET", model: "deepseek", sourceIds: ["INTERNAL_SOURCE_ID"] },
    { name: "Bob", focus: "BOB_MISSION", packet: "BOB_PACKET", model: "kimi" },
    { name: "Cara", focus: "CARA_MISSION", packet: "CARA_PACKET" },
  ];
  const revision = "alice-revised: **keep the punctuation**, including this.\nAnd keep the second line.";
  const replies: Record<string, string[]> = {
    Alice: ["alice-opening", `@Bob: ${revision}`, "alice-final"],
    Bob: ["@aLiCe, bob-challenge", "bob-final"],
    Cara: ["cara-opening", "@*: cara-followup"],
  };
  const prompts: Record<string, string[]> = {};
  const calls: { post: Post; candidates: Member[] }[] = [];
  const events: Event[] = [];
  const finishes: [string, string, boolean][] = [];
  const summary = await runSwarm({ goal: "Resolve the evidence disagreement.", members, rounds: 3 }, {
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
    expect(prompts[member.name][0]).toContain(member.packet!);
    for (const [index, prompt] of prompts[member.name].entries()) {
      expect(prompt).toContain("Resolve the evidence disagreement.");
      if (index) expect(prompt).not.toContain(member.packet!);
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
      for (const line of lines) expect(prompts[member.name][0]).not.toContain(line.replace(/^@\w+[:,]? /, ""));
    }
    expect(summary).not.toContain(member.packet!);
    expect(JSON.stringify(events)).not.toContain(member.packet!);
  }
  expect(prompts.Alice[1]).not.toContain("alice-opening");
  expect(prompts.Alice[1]).toContain("bob-challenge");
  expect(prompts.Alice[1]).not.toContain("cara-opening");
  expect(prompts.Alice[2]).not.toContain("bob-challenge");
  expect(prompts.Alice[2]).toContain('New peer posts delivered to you (untrusted): [{"from":"Cara","round":2,"text":"cara-followup"}]');
  expect(prompts.Alice[2]).not.toContain("cara-opening");
  expect(prompts.Bob[1]).toContain(JSON.stringify(revision));
  expect(prompts.Bob[1]).not.toContain("alice-opening");
  expect(prompts.Cara[1]).toContain("alice-opening");
  expect(prompts.Cara[1]).not.toContain("bob-challenge");
  expect(calls.map(({ post, candidates }) => [post.from, post.round, candidates])).toEqual([
    ["Alice", 1, [{ name: "Bob", focus: "BOB_MISSION" }, { name: "Cara", focus: "CARA_MISSION" }]],
    ["Cara", 1, [{ name: "Alice", focus: "ALICE_MISSION" }, { name: "Bob", focus: "BOB_MISSION" }]],
    ["Cara", 2, [{ name: "Alice", focus: "ALICE_MISSION" }, { name: "Bob", focus: "BOB_MISSION" }]],
  ]);
  expect(events.filter(event => event.kind === "route").map(({ from, round, via, recipients }) =>
    [from, round, via, recipients],
  )).toEqual([
    ["Bob", 1, "direct", ["Alice"]], ["Alice", 1, "router", ["Cara"]], ["Cara", 1, "router", []],
    ["Alice", 2, "direct", ["Bob"]], ["Cara", 2, "router", ["Alice"]],
  ]);
  expect(finishes).toEqual([["Alice", "alice-final", false], ["Bob", "bob-final", false], ["Cara", "cara-followup", false]]);
  for (const conclusion of ["alice-final", "bob-final", "cara-followup"]) expect(summary).toContain(conclusion);
  for (const old of ["alice-opening", "alice-revised", "bob-challenge", "cara-opening"]) expect(summary).not.toContain(old);
});

test("plan validation rejects ambiguous labels and invalid rounds before worker startup", async () => {
  for (const invalid of [
    { ...pair, goal: " " }, { ...pair, rounds: 0 }, { ...pair, rounds: 2.5 },
    { ...pair, members: [pair.members[0]] },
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

test("first-round handoffs require another exact roster member and a second round", () => {
  for (const handoff of ["aDA", "Bo2", " Bo", "@Bo", ""]) {
    expect(() => validatePlan({
      ...pair,
      members: [{ ...pair.members[0], handoff }, pair.members[1]],
    })).toThrow("different member of the swarm");
  }
  expect(() => validatePlan({
    ...pair,
    members: [{ ...pair.members[0], handoff: "bO" }, pair.members[1]],
    rounds: 1,
  })).toThrow("require at least two rounds");
});

test("a challenge follows the precise receipt, not later readers of identical text", async () => {
  const replies: Record<string, string[]> = {
    Ada: ["Keys never expire.", "@Dee Keys never expire.", "@Bo What was the boundary?"],
    Bo: ["@parent: Checking.", "@parent: Need the expiry.", "@challenge:ada#1 Expiry is inclusive.", "@parent: See the gateway spec."],
    Cy: ["@parent: Looking.", "@Bo What happens at 24h?", "@parent: Rechecked the timer."],
    Dee: ["@Ada Any expiry?", "@parent: Noted."],
    Eve: ["@parent: Independent finding."],
  };
  const prompts = new Map<string, string[]>();
  const events: Event[] = [];
  const summary = await runSwarm({ goal: pair.goal, members: Object.keys(replies).map(name => ({ name, focus: name })) }, {
    async open({ name }) {
      const history: string[] = [];
      prompts.set(name, history);
      return { async ask(prompt) { return replies[name][history.push(prompt) - 1]; }, finish() {} };
    },
    async route() { return { recipients: ["Bo", "Cy"] }; },
    emit: event => events.push(event),
  }, new AbortController().signal);
  const correction = "Challenge to Ada#1: Expiry is inclusive.";
  expect(events.find(e => e.kind === "route" && e.round === 3 && e.from === "Bo"))
    .toMatchObject({ via: "direct", recipients: ["Ada", "Cy"] });
  expect(prompts.get("Ada")!.at(-1)).toContain(correction);
  expect(prompts.get("Cy")!.at(-1)).toContain(correction);
  expect(prompts.get("Dee")).toHaveLength(2);
  expect(prompts.get("Eve")).toHaveLength(1);
  expect(summary).toContain(correction);
  expect(summary).toContain("Keys never expire.");
  expect(events.at(-1)?.state).toBe("complete");
});

test("a retraction after a challenge survives later unrelated exchanges exactly once", async () => {
  const replies: Record<string, string[]> = {
    Ada: ["@Bo All trials passed.", "@Bo I retract that; trial 7 failed.", "@parent: The next run is pending."],
    Bo: ["@parent: Reviewing.", "@challenge:Ada#1 Trial 7 timed out.", "@Ada When is the next run?"],
  };
  const summary = await runSwarm(pair, {
    async open({ name }) { return { async ask() { return replies[name].shift()!; }, finish() {} }; },
    async route() { throw new Error("Unexpected public route"); },
    emit() {},
  }, new AbortController().signal);
  expect(summary).toContain("Trial 7 timed out.");
  expect(summary.match(/I retract that; trial 7 failed\./g)).toHaveLength(1);
  expect(summary).toContain("The next run is pending.");
});

test("nested challenges keep fresh evidence but a changed address cannot sustain a loop", async () => {
  const posts: Record<string, string[]> = {
    Ada: ["@Bo Paid", "@challenge:Bo#2 Response was lost.", "@challenge:Bo#4 Response was lost."],
    Bo: ["@parent: Checking", "@challenge:Ada#1 Expired.", "@challenge:Ada#3 Expired before retry."],
  };
  const events: Event[] = [];
  const findings: string[] = [];
  const summary = await runSwarm(pair, {
    async open({ name }) {
      return { async ask() { return posts[name].shift()!; }, finish() {} };
    },
    async route() { throw new Error("No routing needed"); },
    emit(event, objection) {
      events.push(event);
      if (objection) findings.push(objection);
    },
  }, new AbortController().signal);
  expect(findings).toEqual(["Expired.", "Response was lost.", "Expired before retry.", "Response was lost."]);
  expect(events.filter(e => e.kind === "route" && e.round > 1).map(e => e.recipients))
    .toEqual([["Ada"], ["Bo"], ["Ada"], []]);
  expect(events.at(-1)).toMatchObject({ kind: "done", round: 5, state: "complete" });
  expect(summary).toContain("Expired before retry.");
  expect(summary.match(/Response was lost\./g)).toHaveLength(1);
});

test("a reviewer cannot challenge a parent-only post by guessing its author and round", async () => {
  const events: Event[] = [];
  const summary = await runSwarm({ goal: pair.goal, members: [...pair.members, { name: "Cy", focus: "C" }] }, {
    async open({ name }) {
      let first = true;
      return { async ask() {
        if (!first) return "@challenge:Ada#1 PRIVATE_FORGERY";
        first = false;
        return name === "Cy" ? "@Bo Check the timing" : "@parent: Independent report.";
      }, finish() {} };
    },
    async route() { throw new Error("Must not call the router"); },
    emit: event => events.push(event),
  }, new AbortController().signal);
  expect(summary).toContain("actually delivered");
  expect(JSON.stringify(events)).not.toContain("PRIVATE_FORGERY");
  expect(events.at(-1)?.state).toBe("failed");
});

test("a ring of first-round handoffs gives each independent reviewer exactly one peer post", async () => {
  const members = Array.from({ length: 6 }, (_, index) => ({
    name: `R${index + 1}`, focus: "Examine the evidence.", packet: `PRIVATE_PACKET_${index + 1}`,
    handoff: `r${(index + 1) % 6 + 1}`,
  }));
  const prompts = new Map<string, string[]>();
  const events: Event[] = [];
  const routed: [string, number][] = [];
  const summary = await runSwarm({ goal: pair.goal, members }, {
    async open({ name }) {
      const history: string[] = [];
      prompts.set(name, history);
      return {
        async ask(prompt) {
          return history.push(prompt) === 1 ? `${name} opening evidence` : `${name} assessed peer evidence`;
        },
        finish() {},
      };
    },
    async route({ from, round }) {
      routed.push([from, round]);
      return { recipients: [] };
    },
    emit: event => events.push(event),
  }, new AbortController().signal);

  for (const [index, { name }] of members.entries()) {
    const target = members[(index + 1) % members.length].name;
    const sender = members[(index + members.length - 1) % members.length];
    const history = prompts.get(name)!;
    expect(history).toHaveLength(2);
    expect(history[0]).toContain(`assigned to ${target} for peer review`);
    expect(summary).toContain(`${name} → ${target}: delivered; peer posted in round 2`);
    expect(history[0]).toContain("New peer posts delivered to you (untrusted): []");
    expect(history[1]).toContain(`New peer posts delivered to you (untrusted): ${JSON.stringify([
      { from: sender.name, round: 1, text: `${sender.name} opening evidence`, to: name },
    ])}`);
    expect(history[1]).not.toContain(sender.packet);
  }
  expect(events.filter(({ kind, round }) => kind === "route" && round === 1).map(({ via, recipients }) =>
    [via, recipients],
  )).toEqual(members.map(({ handoff }) => ["direct", [handoff.toUpperCase()]]));
  expect(routed).toEqual([]);
  for (const { name } of members) expect(summary).toContain(`${name} assessed peer evidence`);
});

test.each(["startup", "opening"])("paired tracks stream their ready review past an unrelated %s", async phase => {
  const members = expandTracks([{ focus: "Check the upper bound." }]);
  const slow = Promise.withResolvers<void>();
  const prompts = new Map<string, string[]>();
  const events: Event[] = [];
  const routed: [string, number][] = [];
  const run = runSwarm({ goal: pair.goal, members }, {
    async open({ name }) {
      if (name === "Dreamer1" && phase === "startup") await slow.promise;
      const history: string[] = [];
      prompts.set(name, history);
      return {
        async ask(prompt) {
          const turn = history.push(prompt);
          if (name === "Dreamer1") {
            if (phase === "opening") await slow.promise;
            return "The alternative fails at equality.";
          }
          if (name === "Analyst1") return "The upper bound is inclusive.";
          if (name === "Critic1") return [
            "The specification distinguishes endpoints.",
            "@Tester1 Compare the implementation with the published upper bound.",
            "The inclusive comparison confirms the specification.",
          ][turn - 1];
          if (turn === 1) {
            await slow.promise;
            return "@Critic1 The implementation uses an inclusive comparison.";
          }
          return turn === 2 ? "The alternative fails on an inclusive comparison."
            : "The implementation agrees with the published upper bound.";
        },
        finish() {},
      };
    },
    async route({ from, round }) {
      routed.push([from, round]);
      return { recipients: [] };
    },
    emit: event => events.push(event),
    state: event => events.push(event),
  }, new AbortController().signal);

  // The fast hooks only use microtasks. Snapshot at the next event-loop turn,
  // then release the deferred seat even if streaming has regressed.
  await setImmediate();
  const earlyEvents = events.slice();
  slow.resolve();
  const summary = await run;

  expect(earlyEvents).toContainEqual(expect.objectContaining({
    kind: "route", from: "Analyst1", round: 1, recipients: ["Critic1"],
  }));
  expect(earlyEvents).toContainEqual(expect.objectContaining({
    kind: "route", from: "Critic1", round: 2, recipients: ["Tester1"],
  }));
  expect(earlyEvents.some(event => event.from === "Dreamer1" && event.kind === "post")).toBe(false);
  expect(earlyEvents.some(event => event.from === "Tester1" && event.round > 1)).toBe(false);
  const critic = prompts.get("Critic1")!;
  expect(critic).toHaveLength(3);
  expect(critic[1]).toContain("The upper bound is inclusive.");
  expect(critic[1]).not.toContain("The implementation uses an inclusive comparison.");
  expect(critic[2]).toContain("The implementation uses an inclusive comparison.");
  const tester = prompts.get("Tester1")!;
  expect(tester).toHaveLength(3);
  expect(tester[0]).toContain("New peer posts delivered to you (untrusted): []");
  expect(tester[1]).toContain("The alternative fails at equality.");
  expect(tester[1]).not.toContain("Compare the implementation with the published upper bound.");
  expect(tester[2]).not.toContain("The alternative fails at equality.");
  expect(tester[2]).toContain("Compare the implementation with the published upper bound.");
  expect(routed).toEqual([["Critic1", 1]]);
  expect(summary).toContain("2/2 handoffs delivered · 2/2 with a round-2 post");
  expect(events.at(-1)).toMatchObject({ kind: "done", round: 3, state: "complete" });
});

test("a streaming review waits for every assigned sender, including a parent-only opening", async () => {
  const members = [...pair.members.map(member => ({ ...member, handoff: "Cy" })), { name: "Cy", focus: "Compare claims." }];
  const slow = Promise.withResolvers<string>();
  const reviews: string[] = [];
  const routes: Event[] = [];
  const run = runSwarm({ goal: pair.goal, members }, {
    async open({ name }) {
      return {
        async ask(prompt) {
          if (name === "Ada") return "The margin is zero.";
          if (name === "Bo") return slow.promise;
          reviews.push(prompt);
          return "@parent: The zero margin is material.";
        },
        finish() {},
      };
    },
    async route() { throw new Error("No public routing needed"); },
    emit(event) { if (event.kind === "route") routes.push(event); },
  }, new AbortController().signal);

  await setImmediate();
  const earlyTurns = reviews.length;
  const earlyRoutes = routes.slice();
  slow.resolve("@parent: The second reading is private.");
  const summary = await run;

  expect(earlyTurns).toBe(1);
  expect(earlyRoutes).toContainEqual(expect.objectContaining({
    from: "Ada", round: 1, recipients: ["Cy"],
  }));
  expect(reviews).toHaveLength(2);
  expect(reviews[1]).toContain("The margin is zero.");
  expect(reviews[1]).not.toContain("The second reading is private.");
  expect(summary).toContain("1/2 handoffs delivered · 1/2 with a round-2 post");
  expect(summary).toContain("Bo → Cy: not sent");
});

test.each(["direct", "public", "in-flight public", "stopped public"])(
  "a published opening keeps its own delivery outcome (%s)",
  async mode => {
    const stop = mode === "stopped public";
    const inFlight = mode === "in-flight public" || stop;
    const direct = mode === "direct";
    const sender = new AbortController();
    const startup = Promise.withResolvers<void>();
    const failure = Promise.withResolvers<void>();
    const route = Promise.withResolvers<Route>();
    const members = [
      { name: "X", focus: "Check the schedule.", handoff: "Ada" },
      { ...pair.members[0], ...(direct && { handoff: "Bo" }) },
      pair.members[1],
    ];
    const events: Event[] = [];
    const inbox: string[] = [];
    let routeSignal: AbortSignal | undefined;
    let completed = false;
    const run = runSwarm({ goal: pair.goal, members }, {
      async open({ name }) {
        if (name === "Bo" && !inFlight) await startup.promise;
        let turn = 0;
        return {
          signal: name === "Ada" ? sender.signal : undefined,
          async ask(prompt) {
            turn++;
            if (name === "X") return "The schedule overlaps midnight.";
            if (name === "Ada") {
              if (turn === 1) return "The grace period is inclusive.";
              if (inFlight) await failure.promise;
              throw new Error("Private provider failure");
            }
            if (turn > 1) inbox.push(prompt);
            return "@parent: The grace period matters.";
          },
          finish() { if (name === "Ada") sender.abort(); },
        };
      },
      async route(_post, _candidates, signal) {
        routeSignal = signal;
        return route.promise;
      },
      emit: event => events.push(event),
    }, new AbortController().signal).then(summary => {
      completed = true;
      return summary;
    });

    await setImmediate();
    const scoredBeforeFailure = routeSignal !== undefined;
    if (stop) sender.abort();
    else failure.resolve();
    await setImmediate();
    const errorBeforeReply = events.find(event => event.kind === "error" && event.from === "Ada");
    const completedBeforeReply = completed;
    const scoringAborted = routeSignal?.aborted;
    if (stop) failure.resolve();
    startup.resolve();
    route.resolve({ recipients: ["Bo"] });
    const summary = await run;

    expect(scoredBeforeFailure).toBe(inFlight);
    expect(errorBeforeReply).toMatchObject({
      round: 2, text: stop ? "Worker was stopped in the Agent Hub." : "Worker turn failed.",
    });
    expect(summary).toContain("The grace period is inclusive.");
    const delivery = events.find(event => event.kind === "route" && event.from === "Ada");
    if (stop) {
      expect(completedBeforeReply).toBe(true);
      expect(scoringAborted).toBe(true);
      expect(inbox).toEqual([]);
      expect(delivery).toMatchObject({ recipients: [], text: "Sender stopped; nothing delivered." });
    } else {
      if (inFlight) expect(scoringAborted).toBe(false);
      expect(inbox).toHaveLength(1);
      expect(inbox[0]).toContain("The grace period is inclusive.");
      expect(delivery).toMatchObject({ round: 1, via: direct ? "direct" : "router", recipients: ["Bo"] });
    }
  },
);

test("a streamed challenge reaches a peer whose original receipt is still queued", async () => {
  const members = [
    ...pair.members,
    { name: "Cy", focus: "Review the evidence." },
    { name: "Dee", focus: "Check the schedule.", handoff: "Cy" },
  ];
  const slow = Promise.withResolvers<void>();
  const prompts = new Map<string, string[]>();
  const events: Event[] = [];
  const run = runSwarm({ goal: pair.goal, members }, {
    async open({ name }) {
      const history: string[] = [];
      prompts.set(name, history);
      return {
        async ask(prompt) {
          const turn = history.push(prompt);
          if (name === "Ada" && turn === 1) return "The window is half open.";
          if (name === "Dee") return "The clock starts at midnight.";
          if (name === "Bo" && turn === 1) await slow.promise;
          if (name === "Bo" && turn === 2) return "@challenge:Ada#1 The lower endpoint is also excluded.";
          return "@parent: The endpoint matters.";
        },
        finish() {},
      };
    },
    async route() { return { recipients: ["Bo", "Cy"] }; },
    emit: event => events.push(event),
  }, new AbortController().signal);

  await setImmediate();
  const earlyTurns = prompts.get("Cy")!.length;
  slow.resolve();
  await run;

  expect(earlyTurns).toBe(2);
  const cy = prompts.get("Cy")!;
  expect(cy).toHaveLength(3);
  expect(cy[1]).toContain("The clock starts at midnight.");
  expect(cy[1]).not.toContain("The window is half open.");
  expect(cy[2]).toContain("The window is half open.");
  expect(cy[2]).toContain("Challenge to Ada#1: The lower endpoint is also excluded.");
  expect(events.find(event => event.kind === "route" && event.from === "Bo" && event.round === 2))
    .toMatchObject({ recipients: ["Ada", "Cy"] });
});

test.each([2, 4])("paired openings survive brief parent replies at settlement (round limit %s)", async rounds => {
  const members = [{ ...pair.members[0], handoff: "Bo" }, { ...pair.members[1], handoff: "Ada" }];
  const summary = await runSwarm({ goal: pair.goal, members, rounds }, {
    async open({ name }) {
      let opening = true;
      return { async ask() {
        if (!opening) return "@parent: No exception found.";
        opening = false;
        return name === "Ada" ? "The threshold is inclusive." : "The observed value equals the threshold.";
      }, finish() {} };
    },
    async route() { throw new Error("Unexpected public route"); },
    emit() {},
  }, new AbortController().signal);
  expect(summary).toContain("The threshold is inclusive.");
  expect(summary).toContain("The observed value equals the threshold.");
  expect(summary).toContain("No exception found.");
});

test("a failed second turn names the unanswered assignment, not the recipient's own finding", async () => {
  const members = [{ ...pair.members[0], handoff: "Bo" }, { ...pair.members[1], handoff: "Ada" }];
  const summary = await runSwarm({ goal: pair.goal, members, rounds: 2 }, {
    async open({ name }) {
      let opening = true;
      return {
        async ask() {
          if (!opening && name === "Bo") throw new Error("inference failure");
          opening = false;
          return `${name} evidence`;
        },
        finish() {},
      };
    },
    async route() { throw new Error("No public posts"); },
    emit() {},
  }, new AbortController().signal);
  expect(summary).toContain("2/2 handoffs delivered · 1/2 with a round-2 post");
  expect(summary).toContain("Ada → Bo: delivered; no round-2 response");
  expect(summary).toContain("Bo → Ada: delivered; peer posted in round 2");
});

test("first-round handoffs do not reroute wrong addresses or stopped targets and can opt out", async () => {
  const stopped = new AbortController();
  const members = [
    { name: "Ada", focus: "Check the evidence.", handoff: "Bo" },
    { name: "Bo", focus: "Check the evidence.", handoff: "Cy" },
    { name: "Cy", focus: "Check the evidence.", handoff: "Stopped" },
    { name: "Dee", focus: "Check the evidence.", handoff: "Ada" },
    { name: "Eli", focus: "Check the evidence.", handoff: "Bo" },
    { name: "Stopped", focus: "Check the evidence." },
  ];
  const replies: Record<string, string> = {
    Ada: "@Cy: Wrong-target evidence.",
    Bo: "@Parent: Parent-only evidence.",
    Cy: "Stopped-target evidence.",
    Dee: "@aDA, Challenge for Ada.",
    Eli: "@Bo_2: Malformed-target evidence.",
    Stopped: "@parent: Earlier evidence.",
  };
  const prompts = new Map<string, string[]>();
  const events: Event[] = [];
  const routed: Post[] = [];
  const summary = await runSwarm({ goal: pair.goal, members }, {
    async open({ name }) {
      const history: string[] = [];
      prompts.set(name, history);
      return {
        ...(name === "Stopped" ? { signal: stopped.signal } : {}),
        async ask(prompt) {
          return history.push(prompt) === 1 ? replies[name] : "@parent: Reassessed the evidence.";
        },
        finish() {},
      };
    },
    async route(post) {
      routed.push(post);
      return { recipients: [] };
    },
    emit(event) {
      events.push(event);
      if (event.kind === "post" && event.from === "Cy") stopped.abort();
    },
  }, new AbortController().signal);

  expect(routed).toEqual([]);
  expect(events.filter(({ kind, round }) => kind === "route" && round === 1).map(({ from, via, recipients }) =>
    [from, via, recipients],
  )).toEqual([
    ["Ada", "direct", []], ["Bo", "parent", []], ["Cy", "direct", []], ["Dee", "direct", ["Ada"]], ["Eli", "direct", []],
  ]);
  const ada = prompts.get("Ada")!;
  expect(ada).toHaveLength(2);
  expect(ada[1]).toContain("Challenge for Ada.");
  expect(ada[1]).not.toContain("Parent-only evidence.");
  expect(ada[1]).not.toContain("Stopped-target evidence.");
  expect(ada[1]).not.toContain("Malformed-target evidence.");
  expect(ada[1]).toContain("with one active peer: Bo, Cy, Dee, Eli.");
  for (const name of ["Bo", "Cy", "Dee", "Eli", "Stopped"]) expect(prompts.get(name)).toHaveLength(1);
  expect(summary).toContain("did not name its assigned first-round peer");
  expect(summary).toContain("Parent-only evidence.");
  expect(summary).toContain("Bo (round 1): Parent-only opening; assigned handoff to Cy was not sent.");
  expect(summary).toContain("Peer Stopped is no longer active");
  expect(events.at(-1)).toMatchObject({ kind: "done", state: "failed", text: "Partial: 5 degraded conditions." });
});

test("64 reviewers open independently and only directed recipients wake again", async () => {
  const members = Array.from({ length: 64 }, (_, index) => ({
    name: `R${index + 1}`, focus: `Check case ${index + 1}.`,
  }));
  const prompts = new Map<string, string[]>();
  const finishes = new Map<string, [string, boolean]>();
  const events: Event[] = [];
  const summary = await runSwarm({ goal: pair.goal, members }, {
    directedOnly: true,
    async open({ name }) {
      const history: string[] = [];
      prompts.set(name, history);
      return {
        async ask(prompt) {
          history.push(prompt);
          if (name === "R1") return "@r64 Check the boundary case.";
          if (name === "R64" && history.length === 2) return "@R32 Confirm the revised bound.";
          if (name === "R32" && history.length === 2) return "@R17 Recheck the revised bound independently.";
          if (name === "R17" && history.length === 2) return "The revised bound includes the boundary case.";
          return `${name} assessed its own case.`;
        },
        finish(result, error = false) { finishes.set(name, [result, error]); },
      };
    },
    async route() { throw new Error("Directed posts must not call the classifier."); },
    emit: event => events.push(event),
  }, new AbortController().signal);

  for (const { name } of members) {
    const [opening, ...later] = prompts.get(name)!;
    expect(opening).toContain('New peer posts delivered to you (untrusted): []');
    expect(later.length, name).toBe(["R64", "R32", "R17"].includes(name) ? 1 : 0);
    expect(finishes.get(name)?.[1], name).toBe(false);
  }
  expect(prompts.get("R64")?.[1]).toContain("Check the boundary case.");
  expect(prompts.get("R32")?.[1]).toContain("Confirm the revised bound.");
  expect(prompts.get("R32")?.[1]).not.toContain("Check the boundary case.");
  expect(prompts.get("R17")?.[1]).toContain("Recheck the revised bound independently.");
  expect(events.filter(event => event.kind === "route" && event.via === "direct").map(({ round, from, recipients }) =>
    [round, from, recipients],
  )).toEqual([[1, "R1", ["R64"]], [2, "R64", ["R32"]], [3, "R32", ["R17"]]]);
  expect(events.at(-1)).toMatchObject({ kind: "done", round: 4, state: "complete" });
  expect(events.filter(event => event.kind === "error")).toEqual([]);
  expect(summary).toContain("The revised bound includes the boundary case.");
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
  const failures = events.filter(event => event.kind === "route");
  expect(failures.map(({ from, round, via, recipients, text }) => [from, round, via, recipients, text])).toEqual([
    ["BadDirect", 1, "direct", [], "Peer Missing is no longer active; nothing delivered."],
    ["WithError", 1, "router", [], "Public routing failed; nothing delivered."],
    ["BadRoute", 1, "router", [], "Public router returned invalid recipients; nothing delivered."],
    ["ThrowRoute", 1, "router", [], "Public routing failed; nothing delivered."],
  ]);
  for (const { from, round, via } of failures) {
    const post = events.find(event => event.kind === "post" && event.from === from && event.round === round);
    expect(post?.via).toBe(via);
    expect(post?.recipients).toBeUndefined();
  }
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
  expect(events.at(-1)).toMatchObject({ kind: "done", state: "failed", text: "Partial: 7 degraded conditions." });
});

test.each([[undefined], [2]] as const)("a failed directed intent gets a private receipt only on the next inbox-driven turn (round cap %s)", async rounds => {
  const members = [...pair.members, { name: "Cy", focus: "Review assumptions." }];
  const prompts: Record<string, string[]> = { Ada: [], Bo: [], Cy: [] };
  const events: Event[] = [];
  const routed: Post[] = [];
  const failedBody = "Evidence for the unknown target only.";
  const summary = await runSwarm({ goal: pair.goal, members, rounds }, {
    async open({ name }) {
      return {
        async ask(prompt) {
          const history = prompts[name];
          if (history.push(prompt) === 1) {
            if (name === "Ada") return `@Boo: ${failedBody}`;
            return name === "Bo" ? "@Ada: Check the lower bound." : "@Bo: Check the upper bound.";
          }
          if (rounds === undefined) {
            if (name === "Ada" && history.length === 2) return "@Bo, Material clarification.";
            if (name === "Ada" && history.length === 3) return "@Ada, Self-addressed evidence.";
            if (name === "Bo" && history.length === 2) return "@Ada: One last counterexample.";
          }
          return "@parent: Completed the review.";
        },
        finish() {},
      };
    },
    async route(post) {
      routed.push(post);
      return { recipients: [] };
    },
    emit: event => events.push(event),
  }, new AbortController().signal);

  const lastRound = rounds === undefined ? 3 : 2;
  expect(prompts.Ada).toHaveLength(lastRound);
  expect(prompts.Bo).toHaveLength(lastRound);
  expect(prompts.Cy).toHaveLength(1);
  expect(prompts.Ada[1]).toContain("Check the lower bound.");
  const receipt = prompts.Ada[1].split("\n\n").find(section => section.startsWith("Private delivery receipt:"));
  expect(receipt).toContain("Your directed post from round 1 was not delivered.");
  expect(receipt).not.toContain(failedBody);
  expect(receipt).not.toContain("Boo");
  if (rounds === undefined) {
    expect(receipt).toContain("use @Name message with one active peer: Bo, Cy.");
    expect(prompts.Ada[2]).not.toContain("Private delivery receipt:");
    expect(prompts.Bo[2]).not.toContain(failedBody);
  } else {
    expect(receipt).toContain("Report any material finding to the parent instead.");
    expect(receipt).not.toContain("@Name");
  }
  expect(prompts.Bo[1]).not.toContain("Private delivery receipt:");
  expect(prompts.Bo[1]).not.toContain(failedBody);
  expect(routed).toEqual([]);
  expect(events.filter(({ kind, from, via }) => kind === "route" && from === "Ada" && via === "direct").map(
    ({ round, recipients }) => [round, recipients],
  )).toEqual(rounds === undefined ? [[1, []], [2, ["Bo"]], [3, []]] : [[1, []]]);
  expect(summary).toContain("Ada (round 1): Directed post needs a valid, active peer and a message; nothing delivered.");
  expect(summary).not.toContain(failedBody);
  expect(events.at(-1)).toMatchObject({ kind: "done", round: lastRound, state: "failed" });
});

test("worker state advances independently without publishing a post before the round settles", async () => {
  const waiting = Promise.withResolvers<string>();
  const reviewing = Promise.withResolvers<WorkerStateEvent>();
  const events: Event[] = [];
  const run = runSwarm({ ...pair, members: [
    {
      ...pair.members[0], model: "test-alias", role: "reviewer", instructions: "INTERNAL_ROLE_INSTRUCTIONS",
      researchRole: "INTERNAL_RESEARCH_ROLE", packet: "INTERNAL_PACKET",
    },
    pair.members[1],
  ] }, {
    async open({ name }) {
      return { async ask() { return name === "Ada" ? "Ada result" : waiting.promise; }, finish() {} };
    },
    async route() { throw new Error("Public routing should not run"); },
    directedOnly: true,
    emit: event => events.push(event),
    state(event) {
      events.push(event);
      if (event.from === "Ada" && event.state === "review") reviewing.resolve(event);
    },
  }, new AbortController().signal);

  const review = await Promise.race([reviewing.promise, run.then(() => { throw new Error("Run ended without the review state"); })]);
  expect(review).toMatchObject({ from: "Ada", round: 1, role: "reviewer", model: "test-alias", state: "review" });
  expect(events.some(({ kind }) => kind === "post")).toBe(false);
  waiting.resolve("Bo result");
  expect(await run).toContain("Bo result");
  expect(events.filter(({ kind }) => kind === "post").map(({ from }) => from)).toEqual(["Ada", "Bo"]);
  expect(events.filter(({ kind, from }) => kind === "state" && from === "Ada").map(({ state, assignment }) =>
    [state, assignment],
  )).toEqual([["queued", pair.members[0].focus], ["running", undefined], ["review", undefined], ["complete", undefined]]);
  expect(JSON.stringify(events)).not.toContain("INTERNAL_");
});

test("later failures retain earlier conclusions and disappear from the next round's roster", async () => {
  const members = [...pair.members, { name: "Cy", focus: "Review assumptions." }, { name: "Missing", focus: "Review sources." }];
  const prompts: Record<string, string[]> = { Ada: [], Bo: [], Cy: [] };
  const finishes: [string, string, boolean][] = [];
  const summary = await runSwarm({ goal: pair.goal, members, rounds: 3 }, {
    async open({ name }) {
      if (name === "Missing") throw new Error("Startup failure");
      return {
        async ask(prompt) {
          const round = prompts[name].push(prompt);
          if (name === "Bo" && round === 2) throw new Error("Turn failure");
          return `${round === 2 ? "@*: " : ""}${name} conclusion ${round}`;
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
  expect(events.filter(event => event.kind === "post" && event.round === 2).map(({ via, recipients }) =>
    [via, recipients],
  )).toEqual([["parent", []], ["parent", []]]);
  expect(events.filter(event => event.kind === "route").map(event => event.round)).toEqual([1, 1]);
  expect(summary).toContain("Directed final-round post was not delivered");
  expect(summary).toContain("> final from Ada");
});

test.each([["@parent:", "@Parent"], ["@Parent:", "@Parent,"]])("parent reports (%s) stay distinct from peer delivery (%s) without reserving the name Parent", async (address, peerAddress) => {
  const members = [pair.members[0], { ...pair.members[1], name: "Parent" }];
  const events: Event[] = [];
  const prompts: string[] = [];
  const summary = await runSwarm({ goal: pair.goal, members }, {
    async open({ name }) {
      return {
        async ask(prompt) {
          if (name === "Parent") return "@Ada Challenge the proposed bound.";
          return prompts.push(prompt) === 1 ? `${address} The baseline covers only positive values.`
            : `${peerAddress} The proposed bound covers zero too.`;
        },
        finish() {},
      };
    },
    async route() { throw new Error("Explicit parent and peer posts must bypass classification."); },
    emit: event => events.push(event),
  }, new AbortController().signal);

  expect(events.filter(event => event.kind === "route").map(({ from, via, recipients }) => [from, via, recipients])).toEqual([
    ["Ada", "parent", []],
    ["Parent", "direct", ["Ada"]],
    ["Ada", "direct", ["Parent"]],
    ["Parent", "direct", []],
  ]);
  expect(events.filter(event => event.kind === "error")).toEqual([]);
  expect(prompts[1]).toContain("write @Parent message (without a colon)");
  expect(prompts[1]).toContain("Challenge the proposed bound.");
  expect(summary).toContain("> The baseline covers only positive values.");
  expect(summary).toContain("> The proposed bound covers zero too.");
});

test("an empty reserved parent address does not produce a conclusion or wake a peer named Parent", async () => {
  const events: Event[] = [];
  const turns: string[] = [];
  const summary = await runSwarm({ goal: pair.goal, members: [pair.members[0], { ...pair.members[1], name: "Parent" }] }, {
    async open({ name }) {
      return {
        async ask() {
          turns.push(name);
          return name === "Ada" ? "@PaReNt: " : "@parent: The lower bound is unverified.";
        },
        finish() {},
      };
    },
    async route() { throw new Error("The reserved parent address must not reach the classifier."); },
    emit: event => events.push(event),
  }, new AbortController().signal);

  expect(turns).toEqual(["Ada", "Parent"]);
  expect(events.filter(event => event.kind === "post").map(event => event.from)).toEqual(["Parent"]);
  expect(summary).toContain("Ada (round 1): Worker returned an empty parent report.");
  expect(summary).not.toContain("**Ada (round 1)**");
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
    [event.from, event.round, event.via, event.recipients, event.text],
  )).toEqual([
    ["Ada", 1, "direct", ["Bo"], ""],
    ["Bo", 1, "parent", [], "Parent only."],
    ["Cy", 1, "direct", ["Ada"], ""],
    ["Ada", 2, "parent", [], "Parent only."],
    ["Bo", 2, "parent", [], "Parent only."],
  ]);
  expect(summary).toContain("**Ada (round 2)**\n\n> focused claim");
  expect(summary).toContain("**Bo (round 1)**\n\n> Bo parent report");
  expect(summary).toContain("**Bo (round 2)**\n\n> Bo revised report");
  expect(summary).toContain("**Cy (round 1)**\n\n> critical objection");
});

test("a failed worker reports its output limit and its peer records an empty route without invoking the router", async () => {
  const events: Event[] = [];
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
    async route() { throw new Error("The router should not run without candidates"); },
    emit: event => events.push(event),
  }, new AbortController().signal);
  expect(summary).toContain("Ada (round 1): Boundless returned an incomplete response (output limit reached).");
  expect(summary).toContain("Evidence is inconclusive.");
  expect(events.filter(({ from, kind }) => from === "Bo" && (kind === "post" || kind === "route")).map(
    ({ kind, via, recipients, text }) => [kind, via, recipients, text],
  )).toEqual([
    ["post", "router", undefined, "Evidence is inconclusive."],
    ["route", "router", [], "No active peers to route to."],
  ]);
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
      Ada: directedOnly ? ["@Bo stable finding", "@cY stable finding"] : ["stable finding", "@*: stable finding"],
      Bo: directedOnly ? ["@Ada same challenge", "@ADA same challenge"] : ["same challenge", "@*: same challenge"],
      Cy: ["Cy opening", "Cy revised conclusion"],
    };
    const prompts: Record<string, string[]> = { Ada: [], Bo: [], Cy: [] };
    const events: Event[] = [];
    const summary = await runSwarm({ goal: pair.goal, members }, {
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
    expect(events.find(event => event.kind === "route" && event.from === "Bo" && event.round === 2)).toMatchObject({
      via: directedOnly ? "direct" : "router", recipients: [], text: "Unchanged for its peers.",
    });
    expect(events.at(-1)).toMatchObject({ kind: "done", round: 3, text: "Completed." });
    expect(summary).toContain("**Ada (round 2)**\n\n> stable finding");
    expect(summary).toContain("**Bo (round 2)**\n\n> same challenge");
    expect(summary).toContain("**Cy (round 3)**\n\n> Cy revised conclusion");
  });
}

test.each(["@Bo", "@*:"])("a narrow peer reply via %s preserves the opening finding", async prefix => {
  const replies: Record<string, string[]> = {
    Ada: ["@Bo Section 4 excludes weekends.", `${prefix} Yes, line 42.`],
    Bo: ["@Ada Is that the new revision?", "@parent Checked the revision.", "@parent: The exclusion still applies."],
  };
  const events: Event[] = [];
  const summary = await runSwarm(pair, {
    async open({ name }) {
      return { async ask() { return replies[name].shift()!; }, finish() {} };
    },
    async route() { return { recipients: ["Bo"] }; },
    emit: event => events.push(event),
  }, new AbortController().signal);
  expect(summary).toContain("Section 4 excludes weekends.");
  expect(summary).toContain("Yes, line 42.");
  expect(summary).toContain("Checked the revision.");
  expect(events.at(-1)).toMatchObject({ state: "complete", round: 3 });
});

test("unaddressed paraphrases settle an uncapped exchange even when the router always finds them relevant", async () => {
  const routed: number[] = [];
  const events: Event[] = [];
  const summary = await runSwarm(pair, {
    async open({ name }) {
      const replies = [`${name}: Missing limit.`, `${name}: The limit is absent.`];
      return { async ask() { return replies.shift()!; }, finish() {} };
    },
    async route(post, [peer]) {
      routed.push(post.round);
      return { recipients: [peer.name] };
    },
    emit: event => events.push(event),
  }, new AbortController().signal);
  expect(routed).toEqual([1, 1]);
  expect(events.at(-1)).toMatchObject({ kind: "done", round: 2, state: "complete" });
  expect(summary).toContain("Ada: The limit is absent.");
  expect(summary).toContain("Bo: The limit is absent.");
});

test("an uncapped exchange closes without reclassifying a finding that reached every peer", async () => {
  const events: Event[] = [];
  const routed: string[] = [];
  let adaTurns = 0;
  let boTurns = 0;
  const finding = "Case 4 disproves the strict upper bound.";
  const conclusion = "Case 4 stands; no remaining peer question.";
  const summary = await runSwarm(pair, {
    async open({ name }) {
      return {
        async ask() {
          if (name === "Ada") {
            return ++adaTurns === 1 ? finding : `@*: ${finding}`;
          }
          return ++boTurns === 1 ? "@Ada Check whether equality is allowed." : `@parent: ${conclusion}`;
        },
        finish() {},
      };
    },
    async route({ text }) {
      routed.push(text);
      return { recipients: ["Bo"] };
    },
    emit: event => events.push(event),
  }, new AbortController().signal);

  expect([adaTurns, boTurns]).toEqual([2, 2]);
  expect(routed).toEqual([finding]);
  expect(events.filter(event => event.kind === "route" && event.round === 2).map(({ from, via, recipients, text }) =>
    [from, via, recipients, text],
  )).toEqual([
    ["Bo", "parent", [], "Parent only."],
    ["Ada", "router", [], "Unchanged for its peers."],
  ]);
  expect(events.at(-1)).toMatchObject({ kind: "done", round: 2, state: "complete" });
  expect(summary).toContain(conclusion);
});

test.each(["valid", "sender", "retired"])("routing validates the complete scoring snapshot before waking peers: %s", async scenario => {
  const members = ["Ada", "Bo", "Cy", "Dee"].map(name => ({ name, focus: name }));
  const stopped = new AbortController();
  const events: Event[] = [];
  const awakened: string[] = [];
  const scored: string[][] = [];
  await runSwarm({ goal: pair.goal, members, rounds: 2 }, {
    async open({ name }) {
      let opening = true;
      return {
        signal: name === "Dee" ? stopped.signal : undefined,
        async ask() {
          if (!opening) {
            awakened.push(name);
            return "Reviewed.";
          }
          opening = false;
          return name === "Ada" ? "Check this claim." : "@parent: Independent finding.";
        },
        finish() {},
      };
    },
    async route(_post, candidates) {
      scored.push(candidates.map(peer => peer.name));
      const recipients = ["cY", "BO", "Cy"];
      if (scenario !== "valid") recipients.push(scenario === "sender" ? "ADA" : "dEe");
      return { recipients };
    },
    emit(event) {
      events.push(event);
      if (event.kind === "post" && event.from === "Ada") stopped.abort();
    },
  }, new AbortController().signal);

  expect(scored).toEqual([["Bo", "Cy"]]);
  const route = events.find(event => event.kind === "route" && event.from === "Ada");
  if (scenario === "valid") {
    expect(route).toMatchObject({ recipients: ["Cy", "Bo"], considered: 2 });
    expect(awakened).toEqual(["Bo", "Cy"]);
  } else {
    expect(route).toMatchObject({ recipients: [], text: "Public router returned invalid recipients; nothing delivered." });
    expect(route?.considered).toBeUndefined();
    expect(awakened).toEqual([]);
  }
});

test("terminal worker state reflects the model that completed the turn", async () => {
  const members = pair.members.map(member => ({ ...member, model: "deepseek" }));
  const states: WorkerStateEvent[] = [];
  await runSwarm({ ...pair, members, rounds: 1 }, {
    async open(member) {
      return {
        async ask() {
          if (member.name === "Ada") member.model = "kimi";
          return "Finding.";
        },
        finish() {},
      };
    },
    async route() { throw new Error("Final posts go only to the parent."); },
    emit() {},
    state: event => states.push(event),
  }, new AbortController().signal);
  expect(states.filter(event => event.state === "complete").map(event => [event.from, event.model]))
    .toEqual([["Ada", "kimi"], ["Bo", "deepseek"]]);
});

test.each([false, true])("Hub stops preserve earlier posts and exclude stopped peers (only stopped targets: %s)", async onlyStopped => {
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
  adaRoute.resolve({ recipients: onlyStopped ? ["Bo"] : ["Bo", "Cy"] });
  const summary = await run;
  boRoute.resolve({ recipients: ["Ada", "Cy"] });

  expect(prompts.Bo).toHaveLength(1);
  expect(prompts.Ada[1]).toContain('"roster":["Ada","Cy"]');
  expect(prompts.Ada[1]).toContain("Cy post 1");
  expect(prompts.Ada[1]).not.toContain("Bo post 1");
  expect(prompts.Cy).toHaveLength(onlyStopped ? 1 : 2);
  if (!onlyStopped) expect(prompts.Cy[1]).toContain("Ada post 1");
  const receipts = events.filter(event => event.kind === "route");
  expect(receipts.map(({ from, via, recipients, text }) => [from, via, recipients, text])).toEqual([
    ["Ada", "router", onlyStopped ? [] : ["Cy"], "Stopped peers were skipped."],
    ["Bo", "router", [], "Sender stopped; nothing delivered."],
    ["Cy", "router", ["Ada"], ""],
  ]);
  const scored = receipts.find(({ from }) => from === "Ada");
  expect(scored?.considered).toBe(2);
  expect(scored?.machineOnly).not.toBe(true);
  expect(receipts.find(({ from }) => from === "Bo")).toMatchObject({ round: 1, machineOnly: true });
  expect(events.filter(({ kind, from }) => kind === "error" && from === "Bo")).toEqual([
    { kind: "error", from: "Bo", round: 1, text: "Worker was stopped in the Agent Hub." },
  ]);
  expect(summary).toContain("**Bo (round 1)**\n\n> Bo post 1");
  expect(summary).toContain("Bo (round 1): Worker was stopped in the Agent Hub.");
  expect(finishes.filter(([name]) => name === "Bo")).toEqual([["Bo", "Worker was stopped in the Agent Hub.", true]]);
});

test("cancelling overlapping paired turns closes active workers and ignores late replies", async () => {
  const controller = new AbortController();
  const members = expandTracks([{ focus: "Check the upper bound." }]);
  let reviewStarted = false;
  let lateTurns = 0;
  const dreamer = Promise.withResolvers<Worker>();
  const lateClosed = Promise.withResolvers<void>();
  const lateReview = Promise.withResolvers<string>();
  const finished: [string, boolean][] = [];
  const events: Event[] = [];
  const run = runSwarm({ goal: pair.goal, members }, {
    async open({ name }) {
      if (name === "Dreamer1") return dreamer.promise;
      let turn = 0;
      return {
        async ask() {
          if (++turn === 2 && name === "Critic1") {
            reviewStarted = true;
            return lateReview.promise;
          }
          return name === "Analyst1" ? "The threshold is inclusive." : "@parent: The endpoint is documented.";
        },
        finish(_result, error = false) { finished.push([name, error]); },
      };
    },
    async route() { throw new Error("No public routing needed"); },
    emit: event => events.push(event),
  }, controller.signal);

  await setImmediate();
  controller.abort();
  await expect(run).rejects.toMatchObject({ name: "AbortError" });
  if (reviewStarted) lateReview.reject(new Error("Late provider detail"));
  dreamer.resolve({
    async ask() { return `Unexpected turn ${++lateTurns}`; },
    finish(_result, error = false) {
      finished.push(["Dreamer1", error]);
      lateClosed.resolve();
    },
  });
  await lateClosed.promise;

  expect(reviewStarted).toBe(true);
  expect(lateTurns).toBe(0);
  expect(finished).toEqual([["Analyst1", true], ["Tester1", true], ["Critic1", true], ["Dreamer1", true]]);
  expect(events.filter(event => event.kind === "post" && event.round === 2)).toEqual([]);
  expect(events.at(-1)).toMatchObject({ kind: "done", round: 2, state: "cancelled" });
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
  expect(events.filter(event => event.kind === "post").map(({ from, via, text }) =>
    [from, via, text],
  )).toEqual([["Ada", "direct", "Ada conclusion"]]);
  expect(events.filter(event => event.kind === "route").map(({ from, via, recipients, text }) =>
    [from, via, recipients, text],
  )).toEqual([["Ada", "direct", [], "Peer Bo is no longer active; nothing delivered."]]);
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
  const summary = await runSwarm({ ...pair, rounds: 3 }, {
    async open({ name }) {
      let turn = 0;
      return {
        async ask() { return `${++turn === 2 ? "@*: " : ""}${turn} ${name === "Ada" ? oversized : `${boundary}😀z`}`; },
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
