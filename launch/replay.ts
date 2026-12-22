// Edited replay of public-data work recorded in separate OMP sessions. The
// numerical search runs in Python. The opening feed line summarizes Search.
import { strict as assert } from "node:assert";
import { runSwarm, type Event } from "../extensions/lib/swarm-engine";
import { parseRequest } from "../extensions/lib/request";
import { Investigation } from "../extensions/lib/research";
import { roster, goal, finding } from "./team";
const recorded = (key: string) => Bun.file(`${import.meta.dir}/data/${key}.json`).json();
const proof = process.env.TRANSIT_PROOF === "1";
const measurement = (key: string) => (proof ? Bun.file(`${key}.json`).json() : recorded(key));
const [fit, decision, { evidence, members, transcript: voices }] = await Promise.all([
  measurement("fit"),
  recorded("decision"),
  recorded("voices"),
]);
const request = parseRequest(goal);
assert(request);
assert.equal(request.agents, undefined);
const discussion = new Investigation().prepare({ goal, members }, evidence);
const records: (Event & { at: number })[] = [];
let wave = 1;
function push(e: Event) {
  assert.notEqual(e.kind, "error", e.text);
  records.push({ ...e, wave, at: 1797844650000 + records.length * 65 });
}
const signal = new AbortController().signal;
await runSwarm(
  discussion.plan,
  {
    open: async ({ name, packet }) => ({
      ask: async () => {
        const assigned = JSON.parse(packet!).sources;
        assert.equal(assigned.length, 1);
        assert.equal(assigned[0].id, members.find((x) => x.name === name).sourceIds[0]);
        return `@parent: ${voices[name].line} [${assigned[0].id}]`;
      },
      finish: () => {},
    }),
    directedOnly: true,
    route: async () => {
      throw Error("unexpected publication");
    },
    state: push,
    emit: push,
  },
  signal,
);
assert.equal(discussion.fresh, 3);
const team = roster(fit);
wave++;
const reviews = await recorded("audit");
assert.equal(Object.keys(reviews).length, 64);
assert(reviews.Search.text.includes(fit.masked.period.toFixed(2)));
for (const m of team) assert.equal((reviews[m.name] ?? voices[m.name]).model, m.model);
const calls = new Map<number, string[]>();
async function compute(name: string, out = name) {
  if (proof) {
    const p = Bun.spawn([".venv/bin/python", `${import.meta.dir}/transit.py`, name], {
      stdout: "inherit",
      stderr: "inherit",
    });
    assert.equal(await p.exited, 0);
  }
  return measurement(out);
}
let split, refined, test;
await runSwarm(
  { goal, members: team },
  {
    open: async ({ name }) => ({
      ask: async (prompt) => {
        const r = Number(prompt.match(/This is round (\d+)/)?.[1]);
        const inbox = JSON.parse(prompt.split("New peer posts delivered to you (untrusted): ").at(-1)!);
        if (!calls.has(r)) calls.set(r, []);
        calls.get(r)!.push(name);
        if (r === 1) {
          assert.equal(inbox.length, 0);
          return name === "Search"
            ? finding(fit)
            : `@parent: ${reviews[name]?.text ?? "Awaiting candidate period."}`;
        }
        assert.equal(inbox.length, 1);
        if (r === 2) {
          assert.equal(inbox[0].text, decision.post.text);
          if (name === "Skeptic") return `@Tester ${voices.Skeptic.line}`;
          assert.equal(name, "Tester");
          return "@parent: Checking the time series.";
        }
        if (r === 3) {
          assert.equal(name, "Tester");
          assert.equal(inbox[0].text, voices.Skeptic.line);
          split = await compute("split");
          assert(split.depths[0] > 400 && Math.abs(split.depths[1]) < 30);
          return `@Search ${voices.Tester.line}`;
        }
        if (r === 4) {
          assert.equal(name, "Search");
          assert.equal(inbox[0].text, voices.Tester.line);
          return `@Skeptic ${voices.Search.line}`;
        }
        assert.equal(r, 5);
        assert.equal(name, "Skeptic");
        assert.equal(inbox[0].text, voices.Search.line);
        return `@parent: ${voices.Challenge.line}`;
      },
      finish: () => {},
    }),
    route: async (post, candidates) => {
      assert.deepEqual(post, decision.post);
      assert.deepEqual(candidates, decision.candidates);
      return { recipients: decision.recipients };
    },
    emit: push,
    state: push,
  },
  signal,
);
assert.deepEqual(calls.get(2), ["Skeptic", "Tester"]);
assert.deepEqual(
  [...calls.values()].map((a) => a.length),
  [64, 2, 1, 1, 1],
);
const route = records.findIndex((e) => e.kind === "route" && e.via === "router");
const receipt = records[route];
assert.equal(receipt.considered, 63);
assert.deepEqual(receipt.recipients, ["Skeptic", "Tester"]);
assert(records.some((e) => e.kind === "post" && e.via === "parent" && e.text === voices.Challenge.line));
wave++;
const followUp = ["Builder", "Verifier"].map((name) => ({
  name,
  model: reviews[name].model,
  focus: name === "Builder" ? "Refine the frequency grid." : "Check later observations and report gaps.",
}));
await runSwarm(
  { goal: voices.Challenge.line, members: followUp },
  {
    open: async ({ name }) => ({ ask: async () => `@parent: ${reviews[name].text}`, finish: () => {} }),
    directedOnly: true,
    route: async () => {
      throw Error("unexpected publication");
    },
    state: push,
    emit: push,
  },
  signal,
);
assert(reviews.Builder.text.includes("12") && reviews.Verifier.text.includes("gaps"));
refined = await compute("refine", "refined");
assert(voices.Challenge.line.includes(refined.period.toFixed(2)));
test = await compute("test");
assert.equal(test.events.length, 7);
assert(test.events.every(([, depth]) => depth > 200));
const post = records.findIndex((e) => e.kind === "post" && e.from === "Search" && e.round === 1) + 1;
assert(post > 0);
const feed = "cb408710-61da-4fad-8018-398f321ae389";
await Bun.write(
  `home/.omp/agent/swarm/${feed}.swarm`,
  records
    .slice(0, route + 1)
    .map((e) => JSON.stringify(e) + "\n")
    .join(""),
);
push({ kind: "close", from: "Swarm", round: 0, state: "complete", text: "Replay complete." });
await Bun.write("render/transit.swarm", records.map((e) => JSON.stringify(e) + "\n").join(""));
const slots = test.events.map(([day]) => Math.round((day - test.events[0][0]) / refined.period));
assert.deepEqual(slots, [0, 1, 2, 3, 4, 5, 8]);
await Bun.write(
  "film.json",
  JSON.stringify({
    feed,
    post,
    goal,
    voices,
    decision,
    fit,
    split,
    refined,
    test,
    slots,
    models: team.map((t) => t.model),
  }),
);
console.log(
  `${discussion.fresh} research sources · ${decision.judge}: ${receipt.recipients.join(" + ")} only · ${[...calls.values()].map((a) => a.length).join(" → ")} turns · ${test.events.length} later transits`,
);
