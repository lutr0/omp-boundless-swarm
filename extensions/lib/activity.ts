import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import type { Feed } from "./swarm-feed";
import type { Event } from "./swarm-engine";

const rolePattern = /^swarm-(builder|project|web)$/;
const label = /^[A-Za-z][A-Za-z0-9_.-]{0,80}$/;
const phases = {
  pending: "queued", running: "running", failed: "failed", completed: "complete", aborted: "cancelled", cancelled: "cancelled",
} as const satisfies Record<string, NonNullable<Event["state"]>>;

type State = typeof phases[keyof typeof phases];
type Progress = { id: string; agent: string; status: string; currentTool?: string; resolvedModelIdentity?: string };
type Outcome = Progress & { aborted?: boolean; exitCode: number; isolated?: boolean; hasRootChanges?: boolean; error?: string };
type Details = { progress?: Progress[]; results?: Outcome[]; async?: { jobId: string; jobIds?: string[] } };
type Row = { id: string; role: string; model?: string; state: State; text: string };
type Call = { rows: Map<string, Row>; jobs?: Map<string, boolean>; final?: boolean; observed?: boolean };

function phase(status: string): State | undefined {
  return Object.hasOwn(phases, status) ? phases[status as keyof typeof phases] : undefined;
}

function terminal(state: State) {
  return state === "complete" || state === "failed" || state === "cancelled";
}

// Observe only this run's native tasks. Never copy tool arguments, paths, output,
// or another job's activity into the shareable view.
export class Activity {
  readonly #calls = new Map<string, Call>();
  failed = false;
  #timer?: ReturnType<ExtensionContext["setInterval"]>;
  constructor(readonly ctx: ExtensionContext, readonly feed: Feed) {}

  admit(id: string): boolean {
    if (this.#calls.has(id)) return false;
    this.#calls.set(id, { rows: new Map() });
    return true;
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

  #observe(call: Call, progress: Progress, state: State, text: string) {
    const { id, agent, resolvedModelIdentity: model } = progress;
    if (!rolePattern.test(agent) || !label.test(id)) return;
    let row = call.rows.get(id);
    if (row && terminal(row.state) && !terminal(state)) return;
    if (!row) {
      row = { id, role: agent, state, text: "" };
      call.rows.set(id, row);
    }
    if (model && /^boundless\/[a-z0-9./_-]{1,100}$/i.test(model)) row.model = model;
    if (terminal(state)) call.observed = true;
    this.#post(state, text, row);
  }

  #settle(id: string, call: Call) {
    if (!call.final || !call.observed) return;
    if (call.jobs) for (const done of call.jobs.values()) if (!done) return;
    for (const row of call.rows.values()) if (!terminal(row.state)) return;
    this.#calls.delete(id);
  }

  update(id: string, details: Details | undefined, final: boolean, failed = false) {
    const call = this.#calls.get(id);
    if (!call || call.final) return;
    for (const row of details?.progress ?? []) {
      const state = phase(row.status);
      if (!state) continue;
      const tool = row.currentTool;
      this.#observe(call, row, state, state === "running" && tool && label.test(tool) ? `Using ${tool}` : `Task ${row.status}`);
    }
    if (final) {
      call.final = true;
      if (failed) {
        this.failed = true;
        call.observed = true;
        this.feed.emit({ kind: "error", from: "Swarm", round: 0, text: "Native task failed; inspect the OMP result." });
      }
      for (const result of details?.results ?? []) {
        const reported = phase(result.status);
        const status = result.aborted || reported === "cancelled" ? "cancelled" :
          result.error || result.exitCode !== 0 || reported === "failed" ? "failed" : "completed";
        const patch = result.isolated && status === "completed"
          ? result.hasRootChanges ? " · patch produced; integration unconfirmed" : " · check isolated result"
          : "";
        this.#observe(call, result, phases[status], `Task ${status}${patch}`);
      }
    }
    const async = details?.async;
    if (async) {
      // Only explicit job IDs from this admitted call confer ownership; progress rows may be absent.
      const jobs = call.jobs ??= new Map();
      for (const jobId of async.jobIds?.length ? async.jobIds : [async.jobId]) {
        if (jobId && !jobs.has(jobId)) jobs.set(jobId, false);
      }
    }
    if (call.jobs) this.refresh();
    else this.#settle(id, call);
  }

  refresh() {
    const snapshot = this.#calls.values().some(call => call.jobs?.values().some(done => !done))
      ? this.ctx.getAsyncJobSnapshot() : undefined;
    let pending = false;
    for (const [id, call] of this.#calls) {
      if (!call.jobs) continue;
      for (const [jobId, done] of call.jobs) {
        if (done) continue;
        const job = snapshot?.running.find(item => item.id === jobId) ?? snapshot?.recent.find(item => item.id === jobId);
        const state = job?.type === "task" ? phase(job.status) : undefined;
        if (job?.type === "task" && state && terminal(state)) {
          const row = job.agentId ? call.rows.get(job.agentId) : undefined;
          // Preserve detailed result text, but never let a complete row hide a failed or cancelled job.
          if (!row || !terminal(row.state) || (row.state === "complete" && state !== "complete")) {
            this.#post(state, `Task ${job.status}`, row);
          }
          call.observed = true;
          call.jobs.set(jobId, true);
        } else {
          pending = true;
        }
      }
      this.#settle(id, call);
    }
    if (pending && this.#timer === undefined) this.#timer = this.ctx.setInterval(() => this.refresh(), 500);
    else if (!pending) this.#clearTimer();
  }

  #clearTimer() {
    if (this.#timer === undefined) return;
    this.ctx.clearTimer(this.#timer);
    this.#timer = undefined;
  }

  get pending() { return this.#calls.size > 0; }

  stop(cancel: boolean) {
    this.refresh();
    this.#clearTimer();
    const state = cancel ? "cancelled" : "failed";
    const text = cancel ? "Task cancelled · worker outcome unconfirmed" : "Task outcome unconfirmed; check Agent Hub";
    for (const call of this.#calls.values()) {
      let unresolved = !call.final || !call.observed;
      if (call.jobs) for (const [jobId, done] of call.jobs) {
        if (done) continue;
        unresolved = true;
        if (cancel) this.ctx.cancelAsyncJob(jobId);
      }
      let posted = false;
      for (const row of call.rows.values()) {
        if (terminal(row.state)) continue;
        this.#post(state, text, row);
        posted = true;
      }
      if (unresolved && !posted) this.#post(state, text);
    }
    this.#calls.clear();
  }
}

export function installActivity(pi: ExtensionAPI, get: (ctx: ExtensionContext) => Activity | undefined) {
  pi.on("tool_execution_update", (event, ctx) => {
    const result = event.partialResult;
    if (event.toolName === "task" && result && typeof result === "object" && "details" in result) {
      get(ctx)?.update(event.toolCallId, result.details as Details | undefined, false);
    }
  });
  pi.on("tool_result", (event, ctx) => {
    if (event.toolName === "task") get(ctx)?.update(event.toolCallId, event.details as Details | undefined, true, event.isError);
  });
}
