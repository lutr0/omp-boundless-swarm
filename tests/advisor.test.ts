import { expect, mock, test } from "bun:test";
import type { AdviceScope } from "../extensions/lib/advisor";

// Standalone Bun cannot load the advisor until the host-only adapter is resolvable.
// These protocol tests never call it.
try {
  await import("@oh-my-pi/pi-ai");
} catch {
  mock.module("@oh-my-pi/pi-ai", () => ({
    completeSimple: () => { throw new Error("Unexpected Boundless request"); },
  }));
}
const { advisorPrompt, parseAdvice } = await import("../extensions/lib/advisor");

const instructions = "Seek a counterexample that would change the recommendation.";
const proposal = { candidate: "Read from the cache", evidence: "A repeat read returns the same revision." };
const prior = { ...proposal, objection: "An update might not invalidate the cache. Try reading after a committed write." };
const followup = {
  ...proposal,
  evidence: "A read after a committed write returns the newer revision.",
  response: "The regression check exercises invalidation.\nScope: project",
};

function packet(prompt: string): unknown {
  return JSON.parse(prompt.slice(prompt.lastIndexOf("\n") + 1));
}

test("the advisor sees only the selected scope and the projected proposal packet", () => {
  const input = { ...proposal, context: "LOCAL_ONLY_CONTEXT", response: "EARLY_RESPONSE" };
  for (const scope of ["project", "public", "review"] as const) {
    const opening = advisorPrompt(instructions, scope, input, undefined);
    expect(opening.startsWith(`Swarm advisor · challenge\nScope: ${scope}\n`)).toBe(true);
    expect(packet(opening)).toEqual(proposal);
    expect(opening).not.toContain(input.context);
    expect(opening).not.toContain(input.response);
  }
  expect(() => advisorPrompt(instructions, "public\nScope: project" as AdviceScope, proposal, undefined))
    .toThrow(/^Invalid swarm advisor scope\.$/);
});

test("reassessment includes just the answered prior challenge and safely delimits its evidence", () => {
  const previous = { ...prior, context: "UNRELATED_REVIEW_EVIDENCE" };
  const prompt = advisorPrompt(instructions, "public", followup, previous);
  expect(prompt.startsWith("Swarm advisor · reassess\nScope: public\n")).toBe(true);
  expect(prompt.match(/^Scope: .*$/gm)).toEqual(["Scope: public"]);
  expect(packet(prompt)).toEqual({ ...followup, previous: prior });
  expect(prompt).not.toContain(previous.context);
});

test("credential-shaped proposal, objection, role guidance, and response text fail without echoing it", () => {
  const secret = "@s:fake-advisor-test-secret";
  const rejectsInput = /^Swarm advisor input blocked: remove secret references and credentials\.$/;
  expect(() => advisorPrompt(instructions, "project", { ...proposal, evidence: secret }, undefined)).toThrow(rejectsInput);
  expect(() => advisorPrompt(instructions, "public", { ...followup, response: secret }, prior)).toThrow(rejectsInput);
  expect(() => advisorPrompt(instructions, "public", followup, { ...prior, objection: secret })).toThrow(rejectsInput);
  expect(() => advisorPrompt(secret, "review", proposal, undefined)).toThrow(rejectsInput);
  expect(() => parseAdvice(`${prior.objection} ${secret}`, false))
    .toThrow(/^Swarm advisor response blocked: it contained a secret reference or credential\.$/);
  expect(() => parseAdvice(`ACCEPT: Observed new revision. ${secret}`, true))
    .toThrow(/^Swarm advisor response blocked: it contained a secret reference or credential\.$/);
});

test("only a challenge is usable during opening, even if the model tries to accept immediately", () => {
  expect(parseAdvice(prior.objection, false)).toEqual({ verdict: "challenge", reason: prior.objection });
  for (const output of ["ACCEPT: It works.", "**accept:** It works.", "ACCEPT.", "ACCEPT — It works.", "REVISE: Retry the check.", "BLOCKED: Missing fixture."]) {
    expect(() => parseAdvice(output, false)).toThrow(/must return a challenge/);
  }
});

test("reassessment accepts only an explicit, unambiguous verdict with a rationale", () => {
  expect(parseAdvice("ACCEPT: The read after a write observed the new revision.", true))
    .toEqual({ verdict: "accepted", reason: "The read after a write observed the new revision." });
  expect(parseAdvice("REVISE: A concurrent read can still populate stale data.\nSynchronize the test with invalidation.", true))
    .toEqual({ verdict: "revise", reason: "A concurrent read can still populate stale data.\nSynchronize the test with invalidation." });
  expect(parseAdvice("BLOCKED: The test environment cannot model the failing write.", true))
    .toEqual({ verdict: "blocked", reason: "The test environment cannot model the failing write." });
  for (const output of [
    "ACCEPT:", "ACCEPT: ...", "ACCEPT:\nObserved the new revision.", "accept: It works.",
    "Looks good. ACCEPT: It works.", "```\nACCEPT: It works.\n```", "{\"verdict\":\"ACCEPT\"}",
    "ACCEPT: It works.\nREVISE: This test did not exercise the failure.", "ACCEPT: BLOCKED: No reproducible input.",
    "ACCEPT: The first case passed. BLOCKED: Missing the decisive case.", "ACCEPT: Done. **REVISE:** Not tested.",
  ]) {
    expect(() => parseAdvice(output, true)).toThrow(/invalid verdict or missing rationale/);
  }
});

test("non-text, empty and terminal-control replies cannot satisfy either phase", () => {
  for (const output of [undefined, null, { text: "ACCEPT: It works." }, [prior.objection], "  \t\n", "...", "ACCEPT: \x1b[2JIt works."]) {
    for (const reassessment of [false, true]) {
      expect(() => parseAdvice(output, reassessment)).toThrow(/no usable response/);
    }
  }
});
