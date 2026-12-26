import { expect, test } from "bun:test";
import { Investigation, type Research } from "../extensions/lib/research";
import { runSwarm, type Plan } from "../extensions/lib/swarm-engine";
import { expandTracks } from "../extensions/lib/tracks";

const question = "Which proposal explains the controlled comparison?";
const challenge = "Would the finding persist with a different control group?";
const s1 = { id: "S1", anchor: "https://example.org/study#method", excerpt: "The groups used a common control." };
const s2 = { id: "S2", anchor: "https://example.org/study#result", excerpt: "The adjustment changed the sign of the result." };
const s3 = { id: "S3", anchor: s2.anchor, excerpt: "The cross-check used an independent sample." };

function wave(sources: Research["sources"], extras: Partial<Research> = {}): Research {
  return { scope: "public", question, sources, ...extras };
}

function pair(analyst: string[], skeptic: string[]): Plan {
  return {
    goal: "PROVISIONAL_VERDICT",
    rounds: 2,
    members: [
      { name: "Analyst", focus: "Compare model assumptions.", sourceIds: analyst },
      { name: "Skeptic", focus: "Do not accept PROVISIONAL_VERDICT.", sourceIds: skeptic },
    ],
  };
}

test("reordered evidence cannot mint a duplicate team; one-round tracks never promise peer turns", () => {
  const track = { focus: "Test NEXT input ?", sourceIds: ["S1", "S2"] };
  expect(() => expandTracks([track, { focus: " Test  next input ", sourceIds: ["S2", "S1"] }])).toThrow(/Duplicate/);
  const members = expandTracks([track, { ...track, sourceIds: ["S3"] }], 1);
  expect(members.every(member => member.handoff === undefined)).toBe(true);
  expect(new Set(members.map(member => member.name)).size).toBe(8);
  expect(() => expandTracks([{ focus: "  " }])).toThrow(/independent question/);
});

test("the first research mission still synthesizes with a critic pin, and the final track retains its question", () => {
  const pinned = new Investigation().prepare(pair(["S1"], ["S2"]), wave([s1, s2]), [{ role: "critic" }, { role: "analyst" }]);
  expect(pinned.plan.members[0].researchRole).toMatch(/strongest solution/i);
  expect(pinned.plan.members[1].researchRole).toMatch(/strongest falsifier/i);
  const members = expandTracks([{ focus: "Measure variance", sourceIds: ["S1"] }, { focus: "Compare baselines", sourceIds: ["S1"] }]);
  const result = new Investigation().prepare({ goal: question, members }, wave([s1]), members.map(m => ({ role: m.role! })), true);
  expect(result.plan.members.at(-1)?.focus).toBe("Compare baselines");
  expect(result.plan.members.at(-1)?.researchRole).toMatch(/strongest falsifier/i);
});

test("a blind wave gives each role only its own sources, preserving useful focuses and returning an index", () => {
  const input = pair(["S1"], ["S2"]);
  input.members.splice(1, 0, { name: "Comparer", focus: "Normalize the estimates.", sourceIds: ["S3"], model: "selected-model" });
  const prepared = new Investigation().prepare(input, wave([s1, s2, s3]));
  const { goal, members, rounds } = prepared.plan;
  const [analyst, comparer, skeptic] = members;

  expect(goal).toBe(question);
  expect(rounds).toBe(2);
  expect(analyst.focus).toBe(input.members[0].focus);
  expect(comparer.focus).toBe(input.members[1].focus);
  expect(skeptic.focus).not.toContain("PROVISIONAL_VERDICT");
  expect(analyst.researchRole).toMatch(/strongest solution/i);
  expect(comparer.researchRole).toMatch(/normalized facts/i);
  expect(skeptic.researchRole).toMatch(/independently.*strongest falsifier/i);
  for (const member of members) {
    expect(member.researchRole).toMatch(/evidence IDs.*unknowns.*reverse.*next check/i);
  }
  expect(JSON.parse(analyst.packet!)).toEqual({ scope: "public", sources: [s1] });
  expect(JSON.parse(comparer.packet!)).toEqual({ scope: "public", sources: [s3] });
  expect(JSON.parse(skeptic.packet!)).toEqual({ scope: "public", sources: [s2] });
  expect(comparer.model).toBe("selected-model");
  expect(analyst.model).toBeUndefined();
  expect(prepared.fresh).toBe(3);
  expect(prepared.total).toBe(3);
  expect(prepared.references).toBe(`S1: ${s1.anchor}\nS2: ${s2.anchor}\nS3: ${s3.anchor}`);
  expect(input.goal).toBe("PROVISIONAL_VERDICT");
  expect(input.members[0].packet).toBeUndefined();
});

test("readers can distinguish cited, unassigned and missing evidence without seeing anyone else's packet", async () => {
  const input = pair(["S1"], ["S2"]);
  input.members[0].handoff = "Skeptic";
  const { plan } = new Investigation().prepare(input, wave([s1, s2]));
  const prompts: string[] = [];
  const summary = await runSwarm(plan, {
    async open({ name }) {
      return { async ask(prompt) {
        if (name === "Analyst") return "Compare [S1, S2] with [S99].";
        prompts.push(prompt);
        return prompts.length === 1 ? "The S3 estimate changed [S2]." : "S2 is not comparable.";
      }, finish() {} };
    },
    // The skeptic's opening reaches no peers but still belongs in the synthesis.
    async route() { return { recipients: [] }; },
    emit() {},
  }, new AbortController().signal);
  expect(prompts[1]).toContain("assigned evidence: S2, S99");
  expect(prompts.join(" ")).not.toContain(s1.excerpt);
  expect(summary).toContain("assigned evidence: S2, S99");
  expect(summary).toContain("No bracketed source ID cited");
  expect(summary).toContain("**Skeptic (round 1)**\n\n> The S3 estimate changed [S2].");
  expect(summary).toContain("S2 is not comparable.");
  expect(summary).not.toContain(s1.anchor);
});

test("follow-ups use a new challenge and new evidence without resending earlier excerpts", () => {
  const investigation = new Investigation();
  investigation.prepare(pair(["S1"], ["S1"]), wave([s1]));

  expect(() => investigation.prepare(pair(["S1"], ["S2"]), wave([s2]))).toThrow(/follow-up challenge/i);
  expect(() => investigation.prepare(pair(["S1"], ["S2"]), wave([s2], { challenge: ` ${question.toUpperCase()}` }))).toThrow(/decision-changing/i);
  expect(() => investigation.prepare(pair(["S1"], ["S1"]), wave([s1], { challenge }))).toThrow(/distinct new source/i);

  const prepared = investigation.prepare(pair(["S1"], ["S2"]), wave([s2], { challenge }));
  expect(prepared.fresh).toBe(1);
  expect(prepared.total).toBe(2);
  expect(prepared.plan.goal).toBe(question);
  expect(JSON.parse(prepared.plan.members[0].packet!)).toEqual({ scope: "public", challenge, sources: [s1] });
  expect(JSON.parse(prepared.plan.members[1].packet!)).toEqual({ scope: "public", challenge, sources: [s2] });
  expect(prepared.plan.members[1].researchRole).toMatch(/adversarially test/i);
  expect(prepared.anchors).toEqual(new Map([["S1", s1.anchor], ["S2", s2.anchor]]));
  expect(prepared.references).toBe(`S1: ${s1.anchor}\nS2: ${s2.anchor}`);

  const repeated = challenge.toUpperCase().replaceAll(" ", "   ").replace("?", "!");
  expect(() => investigation.prepare(pair(["S1"], ["S3"]), wave([s3], { challenge: repeated }))).toThrow(/decision-changing/i);
  const latest = investigation.prepare(pair(["S2"], ["S3"]), wave([s1, s3], { challenge: "Is the sample independent?" }));
  expect([...latest.anchors.keys()]).toEqual(["S2", "S3"]);
});

test("scope changes start blind and do not carry forward another scope's sources", () => {
  const investigation = new Investigation();
  investigation.prepare(pair(["S1"], ["S1"]), wave([s1]));
  const project = { ...s2, anchor: "src/control comparison.ts:42" };
  expect(() => investigation.prepare(pair(["S2"], ["S2"]), wave([project], { scope: "project", challenge }))).toThrow(/blind.*omit research\.challenge/i);
  expect(() => investigation.prepare(pair(["S1"], ["S2"]), wave([project], { scope: "project" }))).toThrow(/current scope/i);

  const prepared = investigation.prepare(pair(["S2"], ["S2"]), wave([project], { scope: "project" }));
  expect(prepared.total).toBe(1);
  expect(prepared.references).toBe(`S2: ${project.anchor}`);
  expect(JSON.parse(prepared.plan.members[0].packet!)).toEqual({ scope: "project", sources: [project] });
  expect(() => investigation.prepare(pair(["S1"], ["S3"]), wave([s2, s3], { challenge }))).toThrow(/across scopes/i);
});

test("source identity is immutable, and rejected waves commit neither IDs nor challenges", () => {
  const investigation = new Investigation();
  const input = { ...s1 };
  investigation.prepare(pair(["S1"], ["S1"]), wave([input]));
  input.excerpt = "Changed after preparation.";

  expect(() => investigation.prepare(pair(["S2"], ["S2"]), wave([input, s2], { challenge }))).toThrow(/changed content/i);
  expect(() => investigation.prepare(pair(["S2"], ["S2"]), wave([{ ...s1, anchor: s2.anchor }, s2], { challenge }))).toThrow(/changed content/i);
  const relabelled = { ...s2, excerpt: ` ${s1.excerpt.replace("common control", "common\n control")} ` };
  expect(() => investigation.prepare(pair(["S1"], ["S2"]), wave([relabelled], { challenge })))
    .toThrow(/S2.*relabelled.*S1.*use S1 in sourceIds.*distinct new excerpt/);
  expect(() => investigation.prepare(pair(["S1"], ["S1"]), wave([s2], { challenge }))).toThrow(/assign every new/i);
  const prepared = investigation.prepare(pair(["S1"], ["S2"]), wave([{ ...s2, excerpt: "New evidence on retry." }], { challenge }));
  expect(JSON.parse(prepared.plan.members[0].packet!).sources).toEqual([s1]);
  expect(JSON.parse(prepared.plan.members[1].packet!).sources[0].excerpt).toBe("New evidence on retry.");
});

test("duplicate recovery keeps pending evidence, rolls back on rejection and hides other-scope IDs", () => {
  const investigation = new Investigation();
  const duplicate = { ...s2, excerpt: s1.excerpt };
  expect(() => investigation.prepare(pair(["S1"], ["S2"]), wave([s1, duplicate])))
    .toThrow(/S2.*use S1 in sourceIds.*Keep S1 in research.sources/);
  const retry = investigation.prepare(pair(["S1"], ["S1"]), wave([s1]));
  expect(retry.fresh).toBe(1);
  const project = { ...duplicate, anchor: "limit.ts:1" };
  expect(() => investigation.prepare(pair(["S2"], ["S2"]), wave([project], { scope: "project" })))
    .toThrow(/^Source S2 duplicates evidence from another scope\. Supply distinct evidence for this scope\.$/);
  const corrected = investigation.prepare(pair(["S2"], ["S2"]), wave([{ ...project, excerpt: "const limit = 10;" }], { scope: "project" }));
  expect(corrected.references).toBe("S2: limit.ts:1");
});

test("research requires complete, explicit, unique assignments rather than caller packets", () => {
  const investigation = new Investigation();
  const plan = pair(["S1"], ["S1"]);
  plan.members[0].packet = "";
  expect(() => investigation.prepare(plan, wave([s1]))).toThrow(/caller-supplied packets/i);
  expect(() => investigation.prepare(pair([], ["S1"]), wave([s1]))).toThrow(/explicitly assigned/i);
  expect(() => investigation.prepare(pair(["S1", "S1"], ["S1"]), wave([s1]))).toThrow(/valid and unique/i);
  expect(() => investigation.prepare(pair(["S1"], ["S1"]), wave([s1, s1]))).toThrow(/only once/i);
  expect(() => investigation.prepare(pair(["other"], ["other"]), wave([{ ...s1, id: "other" }]))).toThrow(/S1-style/i);
});

test("public anchors reject non-public hosts, credential URLs and malformed authorities", () => {
  for (const anchor of [
    "file:///review.txt", "https:///example.org", "https://reader@example.org/report",
    "https://example.org/report?access_token=placeholder", "https://example.org/#id_token=placeholder",
    "https://localhost./report", "http://8.8.8.8/", "https://[2606:4700::1111]/",
    "https://service.internal/report", "https://printer/report", "http://0x7f000001/report",
    "http://10.0.0.1/report", "http://100.64.0.1/report", "http://172.31.0.1/report",
    "http://192.168.0.1/report", "https://[::ffff:127.0.0.1]/report", "https://[fc00::1]/report",
    "https://[2001::1]/report", "https://[3fff::1]/report", "https://example.org\\private/report",
  ]) {
    expect(() => new Investigation().prepare(pair(["S1"], ["S1"]), wave([{ ...s1, anchor }]))).toThrow(/public hosts/i);
  }
  for (const anchor of ["https://journal.example.org./study?version=2#section", "https://example.org/about"]) {
    const prepared = new Investigation().prepare(pair(["S1"], ["S1"]), wave([{ ...s1, anchor }]));
    expect(prepared.references).toBe(`S1: ${anchor}`);
  }
});

test("a change in control-flow indentation is new project evidence", () => {
  const investigation = new Investigation();
  const before = { id: "S1", anchor: "before.py:1", excerpt: "if valid:\n  stage()\ncommit()" };
  const after = { id: "S2", anchor: "after.py:1", excerpt: "if valid:\n  stage()\n  commit()" };
  investigation.prepare(pair(["S1"], ["S1"]), wave([before], { scope: "project" }));
  const next = investigation.prepare(pair(["S1"], ["S2"]), wave([after], { scope: "project", challenge }));
  expect(next.total).toBe(2);
});

test("project anchors reject paths outside relative path:line syntax", () => {
  for (const anchor of [
    "/src/file.ts:10", "../file.ts:10", "src/../file.ts:10", "src/./file.ts:10",
    "C:/file.ts:10", "src\\file.ts:10", "src/%2e%2e/file.ts:10", "src//file.ts:10",
    "src/file.ts:0", "src/file.ts:10\nextra", "https://example.org/file.ts:10",
  ]) {
    expect(() => new Investigation().prepare(pair(["S1"], ["S1"]), wave([{ ...s1, anchor }], { scope: "project" }))).toThrow(/relative path:line/i);
  }
});

test("screening covers secret references in every kind of input", () => {
  const marker = "@s:" + "sample_reference";
  const plan = pair(["S1"], ["S1"]);
  const checked = new Investigation();
  expect(() => checked.prepare(plan, wave([s1], { question: marker }))).toThrow(/secret references/i);
  expect(() => checked.prepare(plan, wave([{ ...s1, excerpt: marker }]))).toThrow(/secret references/i);
  expect(() => checked.prepare(plan, wave([{ ...s1, anchor: `${s1.anchor}${marker}` }]))).toThrow(/secret references/i);
  checked.prepare(plan, wave([s1]));
  expect(() => checked.prepare(pair(["S1"], ["S2"]), wave([s2], { challenge: marker }))).toThrow(/secret references/i);
});

test("large evidence sets retain all assigned sources without exposing them to other members", () => {
  const sources = Array.from({ length: 17 }, (_, i) => ({
    id: `S${i + 1}`, anchor: s1.anchor, excerpt: `${i}: ${'"'.repeat(1_000)}`,
  }));
  const investigation = new Investigation();
  const ids = sources.slice(0, 16).map(source => source.id);
  expect(() => investigation.prepare(pair(["S1"], ["S1"]), wave([]))).toThrow(/at least one/i);
  const prepared = investigation.prepare(pair(ids, ["S17"]), wave(sources));
  expect(prepared.fresh).toBe(17);
  expect(JSON.parse(prepared.plan.members[0].packet!).sources).toEqual(sources.slice(0, 16));
  expect(JSON.parse(prepared.plan.members[1].packet!).sources).toEqual([sources[16]]);
});
