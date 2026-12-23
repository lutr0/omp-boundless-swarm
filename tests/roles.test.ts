import { afterEach, beforeEach, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { gateway, modelIds } from "../extensions/lib/boundless-models";
import { advisorProfile, describeRoles, discussionRoles, initializeRoles, loadRoles, nativeModel } from "../extensions/lib/roles";

let original: string | undefined;
let dir: string;
let file: string;
beforeEach(() => {
  original = process.env.PI_CODING_AGENT_DIR;
  dir = mkdtempSync(join(tmpdir(), "swarm-roles-"));
  process.env.PI_CODING_AGENT_DIR = dir;
  mkdirSync(join(dir, "swarm"), { mode: 0o700 });
  file = join(dir, "swarm/roles.yml");
  writeFileSync(file, "{}", { mode: 0o600 });
});
afterEach(() => {
  if (original === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = original;
  rmSync(dir, { recursive: true, force: true });
});

const model = { provider: "boundless", id: modelIds.kimi, api: "openai-completions", baseUrl: gateway };
const ctx = { models: {
  list: () => [model],
  resolve: (alias: string) => ({
    "@reader": model,
    "@foreign": { ...model, provider: "foreign" },
    "@redirect": { ...model, baseUrl: "https://example.org" },
    "@alternate": { ...model, id: modelIds.abliterated },
  })[alias],
} } as unknown as ExtensionContext;

test("the separate coordinator advisor honors pins without changing the reviewer roster", () => {
  expect(advisorProfile(ctx, loadRoles()).model).toBe("kimi");
  const minimal = { models: { ...ctx.models, list: () => [{ ...model, id: modelIds.deepseek }] } } as unknown as ExtensionContext;
  expect(advisorProfile(minimal, loadRoles()).model).toBe("deepseek");
  writeFileSync(file, 'advisor: {model: "@reader", instructions: "Check sample selection."}');
  expect(advisorProfile(ctx, loadRoles())).toEqual({ model: "kimi", instructions: "Check sample selection." });
  expect(discussionRoles(ctx, loadRoles(), 2, false).map(profile => profile.role)).toEqual(["analyst", "critic"]);
  writeFileSync(file, 'advisor: {model: "@foreign"}');
  expect(() => advisorProfile(ctx, loadRoles())).toThrow("Boundless");
});

test("automatic rosters inherit overrides and custom roles cannot replace native jobs", () => {
  writeFileSync(file, 'critic: {model: "@reader"}\nextractor: {instructions: Distinguish sample and population.}\nswarm-builder: {model: kimi}');
  const roles = loadRoles();
  const review = discussionRoles(ctx, roles, 3, false);
  expect(review.map(p => p.role)).toEqual(["analyst", "reviewer", "critic"]);
  expect(review[2].model).toBe("kimi");
  expect(review[2].instructions).toContain("counterexample");
  expect(discussionRoles(ctx, roles, 3, true)[1].instructions).toBe("Distinguish sample and population.");
  expect(describeRoles(ctx)).not.toContain("Distinguish sample and population.");
  expect(() => discussionRoles(ctx, roles, 3, false, ["analyst", "critic"])).toThrow("exactly");
  expect(() => discussionRoles(ctx, roles, 2, false, ["swarm-builder", "critic"])).toThrow("Unknown discussion role");
  expect(nativeModel(ctx, "swarm-builder")).toBe(modelIds.kimi);
  expect(nativeModel(ctx, "swarm-project")).toBeUndefined();
});

test("a tester can design a falsifier without claiming execution or acquiring native tools", () => {
  writeFileSync(file, 'tester: {model: "@reader"}');
  const [tester] = discussionRoles(ctx, loadRoles(), 2, false, ["tester", "critic"]);
  expect(tester.model).toBe("kimi");
  expect(tester.instructions).toContain("Do not claim to have executed it");
  writeFileSync(file, "tester: {tools: [bash]}");
  expect(loadRoles).toThrow();
});

test("large rosters assign first, middle and last roles without losing positional overrides", () => {
  writeFileSync(file, 'critic: {model: "@reader"}\nlatency: {instructions: Check tail latency.}');
  const roles = loadRoles();
  const automatic = discussionRoles(ctx, roles, 64, true);
  expect(automatic[0].role).toBe("analyst");
  expect(automatic.at(-1)?.role).toBe("critic");
  const checks = automatic.slice(1, -1).map(profile => profile.role);
  expect(new Set(checks)).toEqual(new Set(["extractor", "dreamer", "tester"]));
  expect(checks.filter(role => role === "dreamer").length).toBeGreaterThan(1);
  expect(automatic[63].model).toBe("kimi");

  const roster = ["critic", ...Array(62).fill("reviewer"), "latency"];
  const explicit = discussionRoles(ctx, roles, 64, false, roster);
  expect(explicit.map(profile => profile.role)).toEqual(roster);
  expect(explicit[0].model).toBe("kimi");
  expect(explicit[63].instructions).toBe("Check tail latency.");
});

test("native role pins allow abliterated only with a matching authenticated model and endpoint", () => {
  for (const spec of ["@missing", "@foreign", "@redirect"]) {
    writeFileSync(file, `critic: {model: "${spec}"}`);
    expect(() => discussionRoles(ctx, loadRoles(), 2, false)).toThrow("Boundless");
  }
  writeFileSync(file, 'swarm-project: {model: "@alternate"}');
  expect(() => nativeModel(ctx, "swarm-project")).toThrow("requires");
  const available = { models: { ...ctx.models, list: () => [{ ...model, id: modelIds.abliterated }] } } as unknown as ExtensionContext;
  expect(nativeModel(available, "swarm-project")).toBe(modelIds.abliterated);
});

test("an exposed role directory cannot be read or initialized", () => {
  chmodSync(join(dir, "swarm"), 0o755);
  expect(loadRoles).toThrow("private directory");
  rmSync(file);
  expect(initializeRoles).toThrow("private");
});

test("invalid and sensitive profiles fail closed without including their text in diagnostics", () => {
  for (const raw of ["[]", "critic: {tools: [bash]}", "swarm-web: {instructions: write files}",
    "critic: {instructions: '@s:private-fixture'}", "critic: {model: '__proto__'}", "critic: {model: '@bad/../../key'}",
    "critic: [private-fixture", "extra: {model: qwen}"]) {
    writeFileSync(file, raw);
    expect(loadRoles).toThrow();
    expect(loadRoles).not.toThrow(/private-fixture/);
  }
  rmSync(file);
  writeFileSync(join(dir, "other.yml"), "critic: {model: kimi}");
  symlinkSync(join(dir, "other.yml"), file);
  expect(loadRoles).toThrow("Cannot load");
});
