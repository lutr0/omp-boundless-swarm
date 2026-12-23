import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import type { Feed } from "./swarm-feed";
import type { Event } from "./swarm-engine";

const rolePattern = /^swarm-(builder|project|web)$/;
const label = /^[A-Za-z][A-Za-z0-9_.-]{0,80}$/;
const phases = {
  pending: "queued", queued: "queued", running: "running", failed: "failed", completed: "complete", aborted: "cancelled", cancelled: "cancelled",
} as const satisfies Record<string, NonNullable<Event["state"]>>;

type State = typeof phases[keyof typeof phases];
type Worker = { id: string; agent: string; resolvedModelIdentity?: string };
type Progress = Worker & { status: string; currentTool?: string };
type Outcome = Worker & { status?: string; aborted?: boolean; exitCode: number; isolated?: boolean; hasRootChanges?: boolean; error?: string };
type Details = { progress?: Progress[]; results?: Outcome[]; async?: { jobId: string; jobIds?: string[]; state?: string } };
type Row = { id: string; role: string; model?: string; state: State; text: string; reportedComplete?: boolean };
type Item = { agent: string; name?: string; task?: string; steps?: string[] };
type TrackedJob = { agentId?: string; terminal?: State };
type Call = {
  claims: Set<string>; owners: Map<string, { name: string; role: string }>; unnamed: Map<string, number>;
  expected: number; rows: Map<string, Row>; jobs?: Map<string, TrackedJob>; final?: boolean; finalFailed?: boolean;
  failed?: boolean; mismatched?: boolean; role: string; requiresPatch: boolean; appliedPatch?: boolean; aggregate?: State;
};

function phase(status: string | undefined): State | undefined {
  return status !== undefined && Object.hasOwn(phases, status) ? phases[status as keyof typeof phases] : undefined;
}

function terminal(state: State) {
  return state === "complete" || state === "failed" || state === "cancelled";
}

function workerId(call: Call, jobId: string, job: TrackedJob): string | undefined {
  if (job.agentId !== undefined) return job.agentId;
  const key = jobId.toLowerCase();
  if (call.owners.has(key) || call.rows.has(key)) return key;
}

function coverage(call: Call) {
  const workers = new Set<string>();
  for (const [key, row] of call.rows) if (terminal(row.state)) workers.add(key);
  const identities = new Map<string, boolean>();
  let receipts = 0;
  let unlisted = 0;
  let mismatched = call.mismatched || (call.jobs?.size ?? 0) > call.expected;
  if (call.jobs) for (const [id, job] of call.jobs) {
    const key = workerId(call, id, job);
    if (key !== undefined) {
      const counted = identities.get(key);
      if (counted !== undefined) mismatched = true;
      else if (!call.owners.has(key) && !call.rows.has(key)) unlisted++;
      if (counted) continue;
      identities.set(key, job.terminal !== undefined);
    }
    if (!job.terminal) continue;
    receipts++;
    if (key !== undefined) workers.add(key);
  }
  let unnamed = 0;
  for (const open of call.unnamed.values()) unnamed += open;
  if (unlisted > unnamed) mismatched = true;

  let uncovered = 0;
  for (const id of call.owners.keys()) if (!workers.has(id)) uncovered++;
  for (const id of call.rows.keys()) if (!call.owners.has(id) && !workers.has(id)) uncovered++;
  // An opaque receipt can overlap a reported worker. Count it toward the
  // receipt total, never add it to the independently identified worker total.
  const missing = Math.max(uncovered, call.expected - Math.max(workers.size, receipts));
  return { missing, mismatched };
}

// Observe only this run's native tasks. Never copy tool arguments, paths, output,
// or another job's activity into the shareable view.
export class Activity {
  readonly #calls = new Map<string, Call>();
  readonly #ledger = new Map<string, Call>();
  readonly #claims = new Set<string>();
  #completed = 0;
  failed = false;
  #timer?: ReturnType<ExtensionContext["setInterval"]>;
  constructor(readonly ctx: ExtensionContext, readonly feed: Feed, readonly onSettled?: (role: string) => void) {}

  admit(id: string, items: readonly Item[], context?: string): string | undefined {
    if (this.#ledger.has(id)) return "Duplicate swarm dispatch.";
    const claims = new Set<string>();
    const owners: Call["owners"] = new Map();
    const unnamed: Call["unnamed"] = new Map();
    for (const item of items) {
      const name = item.name?.trim();
      if (name) {
        const key = name.toLowerCase();
        const owner = `owner:${key}`;
        if (claims.has(owner)) return "Assign distinct names within a swarm batch.";
        claims.add(owner);
        if (label.test(name)) owners.set(key, { name, role: item.agent });
      }
      if (!name || !label.test(name)) unnamed.set(item.agent, (unnamed.get(item.agent) ?? 0) + 1);
      if (item.agent === "swarm-builder") {
        const key = `edit:${Bun.hash.xxHash64(JSON.stringify([context, item.task?.trim(), item.steps]))}`;
        if (claims.has(key)) return "Duplicate edit assignment. Give each builder a distinct slice.";
        claims.add(key);
      }
    }
    // A worker may have finished since the last snapshot poll. Refresh only
    // on contention, then reserve the entire dispatch synchronously or not at all.
    const claimed = (claim: string) => this.#claims.has(claim);
    if (claims.values().some(claimed)) {
      this.refresh();
      if (claims.values().some(claimed)) return "Work already claimed. Check swarm_work and join the existing owner instead of duplicating it.";
    }
    for (const claim of claims) this.#claims.add(claim);
    const call: Call = {
      claims, owners, unnamed, rows: new Map(), role: items[0].agent,
      requiresPatch: items.some(item => item.agent === "swarm-builder"), expected: items.length,
    };
    this.#ledger.set(id, call);
    this.#calls.set(id, call);
  }

  work(outstanding: boolean) {
    this.refresh();
    const batches = [];
    for (const [id, call] of this.#ledger) {
      const state = this.#calls.has(id) ? "active" : call.failed ? "incomplete" : "settled";
      if (outstanding && state === "settled") continue;
      batches.push({
        state, expected: call.expected, assigned: Array.from(call.owners.values(), owner => owner.name),
        workers: Array.from(call.rows.values(), row => ({ name: row.id, role: row.role, state: row.state })),
        ...(call.requiresPatch && { batchPatch: call.appliedPatch ? "applied, not verified" : "unconfirmed" }),
      });
    }
    return batches;
  }

  #post(state: State, text: string, row?: Row) {
    if (row) {
      if (row.state === state && row.text === text) return;
      row.state = state;
      row.text = text;
    }
    if (state === "failed" || state === "cancelled") this.failed = true;
    this.feed.emit({ kind: "state", state, role: row?.role, from: row?.id ?? "Swarm", text, round: 0, model: row?.model });
  }

  #observe(call: Call, worker: Worker, state: State, text: string) {
    const { id, agent, resolvedModelIdentity: model } = worker;
    if (!label.test(id)) return;
    const key = id.toLowerCase();
    const owner = call.owners.get(key);
    const capacity = call.unnamed.get(agent) ?? 0;
    let row = call.rows.get(key);
    if (!rolePattern.test(agent) || (owner ? owner.role !== agent : row ? row.role !== agent : !capacity)) {
      call.mismatched = true;
      return;
    }
    if (row && (row.state === "failed" || row.state === "cancelled" ||
      (row.state === "complete" && !terminal(state)) || (row.state === "running" && state === "queued"))) return row;
    if (!row) {
      if (!owner) call.unnamed.set(agent, capacity - 1);
      row = { id, role: agent, state, text: "" };
      call.rows.set(key, row);
    }
    if (model && /^boundless\/[a-z0-9./_-]{1,100}$/i.test(model)) row.model = model;
    if (state === "failed" || state === "cancelled") call.failed = true;
    this.#post(state, text, row);
    return row;
  }

  #release(call: Call) {
    for (const claim of call.claims) this.#claims.delete(claim);
    call.claims.clear();
  }

  #settle(id: string, call: Call, live = false) {
    if (!call.final || live) return;
    if (call.aggregate) {
      // A terminal batch receipt corroborates individual completion reports
      // after listed jobs are terminal or evicted. It doesn't fill roster gaps.
      for (const row of call.rows.values()) {
        if (!terminal(row.state) && row.reportedComplete) this.#post("complete", "Task completed", row);
      }
    } else if (call.jobs?.values().some(job => !job.terminal)) return;
    const { missing, mismatched } = coverage(call);
    // A primary-only launch receipt can precede late sibling evidence.
    if (missing && call.jobs && !call.aggregate && !call.finalFailed && !mismatched) return;

    this.#calls.delete(id);
    this.#release(call);
    for (const row of call.rows.values()) {
      if (!terminal(row.state)) this.#post("failed", "Task outcome unconfirmed; check Agent Hub", row);
    }
    const noPatch = call.requiresPatch && !call.appliedPatch;
    if (missing || mismatched || call.failed || noPatch) {
      this.failed = true;
      call.failed = true;
      let message: string | undefined;
      if (missing) message = `${missing} native task outcome(s) unconfirmed; inspect Agent Hub before reassigning missing work.`;
      else if (mismatched) message = "Native task receipts did not match the assignments; inspect Agent Hub.";
      else if (noPatch) message = "No confirmed patch application for this batch; inspect the isolated results.";
      else if (call.aggregate && call.aggregate !== "complete" && !call.finalFailed &&
          !call.rows.values().some(row => row.state === "failed" || row.state === "cancelled") &&
          !call.jobs?.values().some(job => job.terminal && job.terminal !== "complete")) {
        message = "Native task batch failed; inspect the OMP result.";
      }
      if (message) this.feed.emit({ kind: "error", from: "Swarm", round: 0, text: message });
      return;
    }
    this.#completed++;
    this.onSettled?.(call.role);
  }

  update(id: string, details: Details | undefined, final: boolean, failed = false, appliedPatch?: () => boolean) {
    const call = this.#calls.get(id);
    if (!call) return;
    const async = details?.async;
    if (async) {
      const jobs = call.jobs ??= new Map<string, TrackedJob>();
      // Only native dispatch receipts confer ownership. Never infer a job ID
      // from a progress row: even an exact name can belong to another call.
      for (const jobId of async.jobIds?.length ? async.jobIds : [async.jobId]) {
        if (jobId && !jobs.has(jobId)) jobs.set(jobId, {});
      }
      const aggregate = phase(async.state);
      if (aggregate && terminal(aggregate)) {
        if (!call.aggregate || call.aggregate === "complete") call.aggregate = aggregate;
        if (aggregate !== "complete") this.failed = call.failed = true;
      }
    }
    for (const row of details?.progress ?? []) {
      const state = phase(row.status);
      if (!state) continue;
      // A worker can report completion before its job or patch has settled.
      // Keep that report as evidence, not a visible terminal state.
      if (state === "complete") {
        const known = call.rows.get(row.id.toLowerCase());
        const observed = known?.role === row.agent ? known : this.#observe(call, row, "queued", "Awaiting task result");
        if (observed) observed.reportedComplete = true;
        continue;
      }
      const tool = row.currentTool;
      this.#observe(call, row, state, state === "running" && tool && label.test(tool) ? `Using ${tool}` : `Task ${row.status}`);
    }
    if (final) {
      call.final = true;
      if (failed && !call.finalFailed) {
        call.finalFailed = this.failed = call.failed = true;
        this.feed.emit({ kind: "error", from: "Swarm", round: 0, text: "Native task failed; inspect the OMP result." });
      }
      let checkedPatch = false;
      for (const result of details?.results ?? []) {
        const reported = phase(result.status);
        const status = result.aborted || reported === "cancelled" ? "cancelled" :
          result.error || result.exitCode !== 0 || (result.status !== undefined && reported !== "complete") ? "failed" : "completed";
        if (result.isolated) call.requiresPatch = true;
        if (result.isolated && status === "completed" && !call.appliedPatch && !checkedPatch && appliedPatch) {
          checkedPatch = true;
          call.appliedPatch = appliedPatch();
        }
        const patch = result.isolated && status === "completed"
          ? call.appliedPatch ? " · batch patch applied; verify combined changes"
            : result.hasRootChanges ? " · patch produced; integration unconfirmed" : " · check isolated result"
          : "";
        this.#observe(call, result, phases[status], `Task ${status}${patch}`);
      }
    }
    if (call.jobs) this.refresh();
    else this.#settle(id, call);
  }

  refresh() {
    if (!this.#calls.values().some(call => call.jobs)) return;
    const snapshot = this.ctx.getAsyncJobSnapshot();
    const byId = new Map<string, { agentId?: string; status: string }>();
    for (const list of [snapshot?.recent, snapshot?.running]) {
      for (const job of list ?? []) if (job.type === "task") byId.set(job.id, job);
    }
    let pending = false;
    for (const [id, call] of this.#calls) {
      if (!call.jobs) continue;
      let live = false;
      for (const [jobId, tracked] of call.jobs) {
        const job = tracked.terminal ? undefined : byId.get(jobId);
        // Keep the worker identity and outcome after a collision-suffixed job
        // leaves recent history.
        tracked.agentId ??= job?.agentId?.toLowerCase();
        const key = workerId(call, jobId, tracked);
        let row = key === undefined ? undefined : call.rows.get(key);
        // An explicit result can outlive the job snapshot. A mere completion
        // progress update is nonterminal, and a live job still owns its claim.
        const state = tracked.terminal ?? phase(job?.status) ??
          (!job && row && terminal(row.state) ? row.state : undefined);
        if (!row && state && key !== undefined) {
          // A fast job can finish before its first progress row. Only expose
          // the roster name and role supplied by this dispatch.
          const owner = call.owners.get(key);
          if (owner) row = this.#observe(call, { id: owner.name, agent: owner.role }, state, `Task ${job?.status ?? state}`);
        }
        if (state && terminal(state)) {
          if ((!row && !tracked.terminal) || (row && (!terminal(row.state) || (row.state === "complete" && state !== "complete")))) {
            this.#post(state, `Task ${state === "complete" ? "completed" : state}`, row);
          }
          tracked.terminal = state;
          if (state !== "complete") call.failed = true;
        } else {
          live ||= job !== undefined;
          if (state === "running" && row?.state === "queued") this.#post(state, "Task running", row);
        }
      }
      this.#settle(id, call, live);
      pending ||= this.#calls.has(id);
    }
    if (pending && this.#timer === undefined) this.#timer = this.ctx.setInterval(() => this.refresh(), 500);
    else if (!pending) this.#clearTimer();
    return snapshot?.running;
  }

  get hasBackgroundWork() { return this.#ledger.values().some(call => call.jobs !== undefined); }

  #clearTimer() {
    if (this.#timer === undefined) return;
    this.ctx.clearTimer(this.#timer);
    this.#timer = undefined;
  }

  get pending() { return this.#calls.size > 0; }

  get completedBatches(): number { return this.#completed; }

  stop(cancel: boolean) {
    const running = this.refresh();
    const live = cancel && running && new Set(running.filter(job => job.type === "task").map(job => job.id));
    this.#clearTimer();
    const state = cancel ? "cancelled" : "failed";
    const text = cancel ? "Task cancelled · worker outcome unconfirmed" : "Task outcome unconfirmed; check Agent Hub";
    for (const call of this.#calls.values()) {
      call.failed = true;
      this.failed = true;
      const { missing, mismatched } = coverage(call);
      let unresolved = !call.final || !!missing || mismatched;
      if (call.jobs) for (const [jobId, job] of call.jobs) {
        if (job.terminal) continue;
        unresolved = true;
        if (live && live.has(jobId)) this.ctx.cancelAsyncJob(jobId);
      }
      let posted = false;
      for (const row of call.rows.values()) {
        if (terminal(row.state)) continue;
        this.#post(state, text, row);
        posted = true;
      }
      if (unresolved && !posted) this.#post(state, text);
      this.#release(call);
    }
    this.#calls.clear();
  }
}

export function installActivity(
  pi: ExtensionAPI,
  get: (ctx: ExtensionContext) => Activity | undefined,
  appliedPatch: (details: unknown, content: readonly { type: string; text?: string }[]) => boolean,
) {
  pi.on("tool_execution_update", (event, ctx) => {
    const result = event.partialResult;
    if (event.toolName === "task" && result && typeof result === "object" && "details" in result) {
      get(ctx)?.update(event.toolCallId, result.details as Details | undefined, false);
    }
  });
  pi.on("tool_result", (event, ctx) => {
    if (event.toolName === "task") {
      get(ctx)?.update(event.toolCallId, event.details as Details | undefined, true, event.isError,
        () => appliedPatch(event.details, event.content));
    }
  });
}
