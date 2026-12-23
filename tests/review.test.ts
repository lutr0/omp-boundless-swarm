import { expect, test } from "bun:test";
import { DecisionReview } from "../extensions/lib/review";

const first = { candidate: "Retry on timeout", evidence: "Successful retry in the control" };
const challenge = { verdict: "challenge" as const, reason: "What if the acknowledgment was lost?" };
const second = { candidate: "Retry only with a stable key", evidence: "Two duplicate requests charged once", response: "Require an idempotent write" };
const accepted = { verdict: "accepted" as const, reason: "The new condition covers that failure." };

test("a rebuttal needs new substance and cannot reopen a prior claim by cycling", () => {
  const review = new DecisionReview();
  review.require("review");
  expect(() => review.prepare("review", second)).toThrow(/Omit response/);
  review.prepare("review", first).record(challenge);
  expect(() => review.prepare("review", { ...second, response: " " })).toThrow(/objection/);
  expect(() => review.prepare("review", { ...first, evidence: " Successful retry\n in the control ", response: "Trust me" })).toThrow(/already reviewed/);
  const retry = review.prepare("review", second);
  expect(retry.prior).toEqual({ ...first, objection: challenge.reason });
  retry.record({ verdict: "revise", reason: "Does the key survive a restart?" });
  expect(() => review.prepare("review", { ...first, response: "Revert" })).toThrow(/already reviewed/);
  const final = review.prepare("review", { ...second, evidence: "Restart and retry charged once", response: "Persist the key" });
  expect(final.prior?.objection).toContain("restart");
  final.record(accepted);
  expect(review.gap).toBeUndefined();
  expect(review.reminder()).toBeUndefined();
});

test("steering discards pending evidence, but cannot override a blocker", () => {
  const review = new DecisionReview();
  review.require("public");
  review.require("project");
  review.prepare("project", first).record(challenge);
  review.steered();
  expect(review.prepare("project", first).prior).toBeUndefined();
  expect(() => review.prepare("project", second)).toThrow(/Omit response/);
  review.prepare("project", first).record(challenge);
  review.prepare("project", second).record({ verdict: "blocked", reason: "No permission to observe the restart" });
  review.steered();
  expect(review.gap).toBe("advisor blocked (project)");
});

test("separate scopes, changed work and unresolved objections cannot borrow acceptance", () => {
  const review = new DecisionReview();
  review.require("project");
  review.require("public");
  review.prepare("project", first).record(challenge);
  const independent = review.prepare("public", first);
  expect(independent.prior).toBeUndefined();
  independent.record({ ...challenge, reason: "Does the API document retries?" });
  review.prepare("public", second).record(accepted);
  expect(review.gap).toContain("project");
  expect(() => review.prepare("public", first)).toThrow(/No outstanding/);
  review.changed();
  expect(review.prepare("public", first).prior).toBeUndefined();
  const reply = review.prepare("project", second);
  expect(reply.prior?.objection).toBe(challenge.reason);
  reply.record({ verdict: "blocked", reason: "Storage cannot persist a stable key." });
  expect(review.blocked).toBe(true);
  expect(review.reminder()).toBeUndefined();
  expect(() => review.prepare("public", first)).toThrow(/No outstanding/);
});
