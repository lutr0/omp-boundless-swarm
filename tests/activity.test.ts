import { expect, test } from "bun:test";
import type { ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { Activity } from "../extensions/lib/activity";
import type { Event } from "../extensions/lib/swarm-engine";

const scout = "swarm-project";
const roster = ["ScoutA", "ScoutB"].map(name => ({ agent: scout, name }));

function fixture() {
  const events: Event[] = [];
  const snapshot = {
    running: [] as { id: string; type: string; agentId?: string; status: string }[],
    recent: [] as { id: string; type: string; agentId?: string; status: string }[],
  };
  const ctx = {
    getAsyncJobSnapshot: () => snapshot,
    setInterval: () => 1,
    clearTimer() {},
  } as unknown as ExtensionContext;
  const activity = new Activity(ctx, { id: "local", emit: event => events.push(event), close() {} });
  return { activity, events, snapshot };
}

test("a successful aggregate cannot credit a second receipt for the same worker", () => {
  const { activity, events, snapshot } = fixture();
  snapshot.recent.push(
    { id: "ScoutA", type: "task", agentId: "scouta", status: "completed" },
    { id: "ScoutA-2", type: "task", agentId: "scouta", status: "completed" },
  );
  activity.admit("batch", roster);
  activity.update("batch", { async: { jobId: "ScoutA", jobIds: ["ScoutA", "ScoutA-2"], state: "completed" } }, true);

  expect(activity.completedBatches).toBe(0);
  expect(activity.work(true)).toEqual([{
    state: "incomplete", expected: 2, assigned: ["ScoutA", "ScoutB"],
    workers: [{ name: "ScoutA", role: scout, state: "complete" }],
  }]);
  expect(events.find(event => event.kind === "error")?.text).toContain("1 native task outcome(s) unconfirmed");
  expect(activity.admit("retry", [roster[1]])).toBeUndefined();
});

test("a result cannot substitute an unexpected name or role for an assignment", () => {
  const { activity, events } = fixture();
  activity.admit("batch", roster);
  activity.update("batch", { results: [
    { id: "scouta", agent: scout, exitCode: 0 },
    { id: "ScoutB", agent: "swarm-web", exitCode: 0 },
    { id: "Unassigned", agent: scout, exitCode: 0 },
  ] }, true);

  expect(activity.completedBatches).toBe(0);
  expect(activity.work(true)[0]).toMatchObject({
    state: "incomplete", workers: [{ name: "scouta", role: scout, state: "complete" }],
  });
  expect(events.find(event => event.kind === "error")?.text).toContain("1 native task outcome(s) unconfirmed");
});

test("evicted receipts release a terminal batch as incomplete and preserve reported sibling success", () => {
  const { activity, snapshot } = fixture();
  snapshot.running.push({ id: "ScoutA-2", agentId: "ScoutA", type: "task", status: "running" });
  activity.admit("batch", roster);
  activity.update("batch", {
    async: { jobId: "ScoutA-2", state: "completed" },
    progress: [{ id: "ScoutA", agent: scout, status: "completed" }],
  }, true);
  expect(activity.pending).toBe(true);
  expect(activity.admit("contending", [roster[1]])).toContain("claimed");

  snapshot.running.length = 0;
  activity.refresh();
  expect(activity.work(true)[0]).toMatchObject({
    state: "incomplete", workers: [{ name: "ScoutA", role: scout, state: "complete" }],
  });
  expect(activity.completedBatches).toBe(0);
  expect(activity.admit("retry", [roster[1]])).toBeUndefined();
});

test.each([true, false])("a matching final result settles after eviction (result first: %s)", resultFirst => {
  const { activity, snapshot } = fixture();
  snapshot.running.push({ id: "ScoutA-2", agentId: "ScoutA", type: "task", status: "running" });
  activity.admit("batch", [roster[0]]);
  activity.update("batch", { async: { jobId: "ScoutA-2" } }, true);
  const finish = () => activity.update("batch", { results: [{ id: "scouta", agent: scout, exitCode: 0 }] }, true);
  if (resultFirst) finish();
  expect(activity.pending).toBe(true);
  snapshot.running.length = 0;
  activity.refresh();
  if (!resultFirst) {
    expect(activity.pending).toBe(true);
    finish();
  }
  expect(activity.pending).toBe(false);
  expect(activity.completedBatches).toBe(1);
  expect(activity.admit("next", [roster[0]])).toBeUndefined();
});

test("a sibling failure delivered after the launch receipt is retained", () => {
  const { activity, events, snapshot } = fixture();
  snapshot.recent.push({ id: "ScoutA-2", agentId: "ScoutA", type: "task", status: "completed" });
  activity.admit("batch", roster);
  activity.update("batch", { async: { jobId: "ScoutA-2" } }, true);
  activity.update("batch", { results: [{ id: "ScoutB", agent: scout, exitCode: 1 }] }, true);

  expect(activity.pending).toBe(false);
  expect(activity.completedBatches).toBe(0);
  expect(activity.work(true)[0].workers).toEqual([
    { name: "ScoutA", role: scout, state: "complete" },
    { name: "ScoutB", role: scout, state: "failed" },
  ]);
  expect(events.at(-1)).toMatchObject({ from: "ScoutB", state: "failed" });
});

test("admission checks for settled jobs before rejecting a reused work claim", () => {
  const { activity, snapshot } = fixture();
  const job = { id: "ScoutA-2", agentId: "scouta", type: "task", status: "running" };
  snapshot.running.push(job);
  activity.admit("batch", [roster[0]]);
  activity.update("batch", { async: { jobId: job.id } }, true);
  expect(activity.admit("competing", [roster[0]])).toContain("claimed");

  snapshot.recent.push({ ...snapshot.running.pop()!, status: "completed" });
  expect(activity.admit("retry", [roster[0]])).toBeUndefined();
  expect(activity.completedBatches).toBe(1);
  expect(activity.work(true)).toMatchObject([{ state: "active", assigned: ["ScoutA"] }]);
});

test("a failed aggregate retains batch-level failure after a late success update", () => {
  const { activity, events, snapshot } = fixture();
  const job = { id: "ScoutA-2", agentId: "scouta", type: "task", status: "running" };
  snapshot.running.push(job);
  activity.admit("batch", [roster[0]]);
  activity.update("batch", { async: { jobId: job.id, state: "failed" } }, true);
  snapshot.recent.push({ ...snapshot.running.pop()!, status: "completed" });
  activity.update("batch", { async: { jobId: job.id, state: "completed" } }, false);

  expect(activity.work(true)[0]).toMatchObject({
    state: "incomplete", workers: [{ name: "ScoutA", role: scout, state: "complete" }],
  });
  expect(events.at(-1)).toMatchObject({ kind: "error", text: "Native task batch failed; inspect the OMP result." });
});
