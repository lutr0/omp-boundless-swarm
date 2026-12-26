import { isMainThread } from "node:worker_threads";
import type { ExtensionContext, SubagentLifecyclePayload, SubagentProgressPayload } from "@oh-my-pi/pi-coding-agent";

// OMP task/session-observer-registry: these frames go to the spawning
// session's ExtensionAPI.events as well as the separate observability bus.
export const lifecycleChannel = "task:subagent:lifecycle";
export const progressChannel = "task:subagent:progress";
export const wideRole = /^wide-research(?:-open)?$/;
const childRole = /^(web-scout|project-scout|evidence-extractor|research-critic)(-open)?$/;
export const label = /^[A-Za-z][A-Za-z0-9_.-]{0,80}$/;
export const boundlessModel = /^boundless\/[a-z0-9./_-]{1,100}$/i;

function isChildRole(lead: string, child: string) {
  return childRole.test(child) && lead.endsWith("-open") === child.endsWith("-open");
}

export type Lifecycle = Pick<SubagentLifecyclePayload, "id" | "agent" | "status" | "sessionFile" | "index"> & {
  parentToolCallId: string;
};

export function lifecycle(value: unknown): Lifecycle | undefined {
  if (!value || typeof value !== "object") return;
  const { id, agent, status, parentToolCallId, sessionFile, index } = value as Lifecycle;
  if (typeof id !== "string" || typeof agent !== "string" || typeof parentToolCallId !== "string" ||
      !parentToolCallId || !Number.isInteger(index) || index < 0 ||
      (status !== "started" && status !== "completed" && status !== "failed" && status !== "aborted")) return;
  return { id, agent, status, parentToolCallId, sessionFile: typeof sessionFile === "string" ? sessionFile : undefined, index };
}

export type ChildProgress = { parentToolCallId: string; id: string; role: string; status: string; model?: string; tool?: string };
export function progress(value: unknown): ChildProgress | undefined {
  if (!value || typeof value !== "object") return;
  const { agent, parentToolCallId, progress } = value as SubagentProgressPayload;
  if (typeof agent !== "string" || !parentToolCallId || typeof parentToolCallId !== "string" ||
      !progress || typeof progress.id !== "string") return;
  const { id, status, resolvedModelIdentity, currentTool } = progress;
  if (status !== "pending" && status !== "running") return;
  return {
    parentToolCallId, id, role: agent, status,
    model: resolvedModelIdentity && boundlessModel.test(resolvedModelIdentity) ? resolvedModelIdentity : undefined,
    tool: currentTool && label.test(currentTool) ? currentTool : undefined,
  };
}

function directChild(parent: string, id: string) {
  return id.startsWith(`${parent}.`) && /^[A-Za-z0-9_][A-Za-z0-9_-]{0,80}$/.test(id.slice(parent.length + 1));
}

type Observer = {
  admit?(callId: string, role: string): void;
  lifecycle(frame: Lifecycle): void;
  progress(frame: ChildProgress): void;
  failed(callId: string): void;
};
type Identity = { id: string; role: string; parentId: string; sessionFile?: string };

class Subtree {
  readonly #dispatches = new Map<string, Set<string>>();
  readonly #jobs = new Map<string, string>();
  readonly #children = new Map<string, string>();
  readonly #terminal = new Set<string>();
  readonly #failed = new Set<string>();
  constructor(readonly identity: Identity, readonly observer: Observer) {}

  admit(callId: string, role: string) {
    if (!isChildRole(this.identity.role, role)) return false;
    let roles = this.#dispatches.get(callId);
    if (!roles) this.#dispatches.set(callId, roles = new Set());
    if (!roles.has(role)) {
      roles.add(role);
      this.observer.admit?.(callId, role);
    }
    return true;
  }

  #owns(id: string, callId: string, role: string) {
    return this.#dispatches.get(callId)?.has(role) && directChild(this.identity.id, id);
  }

  lifecycle(frame: Lifecycle) {
    if (!this.#owns(frame.id, frame.parentToolCallId, frame.agent) || this.#terminal.has(frame.id)) return false;
    this.#children.set(frame.id, frame.parentToolCallId);
    if (frame.status !== "started") this.#terminal.add(frame.id);
    this.observer.lifecycle(frame);
    return true;
  }

  progress(frame: ChildProgress) {
    if (!this.#owns(frame.id, frame.parentToolCallId, frame.role) || this.#terminal.has(frame.id)) return;
    this.#children.set(frame.id, frame.parentToolCallId);
    this.observer.progress(frame);
  }

  fail(callId: string) {
    if (!this.#dispatches.has(callId) || this.#failed.has(callId)) return;
    this.#failed.add(callId);
    this.observer.failed(callId);
  }

  receipts(callId: string, jobIds: readonly string[]) {
    // A detached launch can issue its receipt before the actual spawn hook.
    // The receipt cannot cancel anything without the exact native child frame.
    for (const id of jobIds) this.#jobs.set(id, callId);
  }

  cancel(ctx: ExtensionContext) {
    if (!this.#jobs.size) return;
    for (const job of ctx.getAsyncJobSnapshot()?.running ?? []) {
      if (job.type !== "task" || !job.agentId || this.#terminal.has(job.agentId)) continue;
      const dispatch = this.#jobs.get(job.id);
      if (dispatch && this.#children.get(job.agentId) === dispatch) ctx.cancelAsyncJob(job.id);
    }
  }
}

// Prepared extensions share their module on the same thread. On another OMP
// worker, connect before the lead's first prompt, using the native session file
// as an opaque identity only. The path is neither read here nor sent to anyone.
function launchKey(identity: Identity) {
  if (!identity.sessionFile) return;
  return new Bun.CryptoHasher("sha256").update(JSON.stringify([
    identity.id, identity.role, identity.parentId, identity.sessionFile,
  ])).digest("hex");
}

function bridge(key: string) {
  const channel = new BroadcastChannel(`omp-swarm-lead:${process.pid}:${key}`);
  channel.unref();
  return channel;
}

const waitForPeerMs = 1000;
const discoveryName = `omp-swarm-lead-discovery:${process.pid}`;
type Identify = { type: "identify"; request: string; key: string; role: string };
type Discovery = Identify | { type: "unrelated"; request: string } | { type: "grant"; request: string; token: string };
let coordinator: BroadcastChannel | undefined;
const pendingLaunches = new Map<string, number>();
const waitingWorkers = new Map<string, Identify>();

function identify(worker: Identify) {
  const lead = local.get(worker.key);
  if (lead) {
    const token = lead.grant();
    if (token) coordinator?.postMessage({ type: "grant", request: worker.request, token } satisfies Discovery);
    return true;
  }
  if (pendingLaunches.has(worker.role)) return false;
  coordinator?.postMessage({ type: "unrelated", request: worker.request } satisfies Discovery);
  return true;
}

// An offloaded lead must get either its exact native launch grant or a
// definite rejection from main. A timeout cannot tell it from an unrelated
// lead, so never let an authorized lead start its model on one.
export function startLeadCoordinator(ctx: ExtensionContext) {
  if (!isMainThread || ctx.agent.kind !== "main" || coordinator) return;
  coordinator = new BroadcastChannel(discoveryName);
  coordinator.unref();
  coordinator.onmessage = ({ data }: MessageEvent<Discovery>) => {
    if (data?.type === "identify" && wideRole.test(data.role) && !identify(data)) waitingWorkers.set(data.request, data);
  };
}

export function expectLeadLaunch(role: string) {
  pendingLaunches.set(role, (pendingLaunches.get(role) ?? 0) + 1);
  return () => {
    const count = pendingLaunches.get(role);
    if (count === 1) pendingLaunches.delete(role);
    else if (count) pendingLaunches.set(role, count - 1);
    for (const [request, worker] of waitingWorkers) if (identify(worker)) waitingWorkers.delete(request);
  };
}
type Hello = { type: "available" } | { type: "hello"; request: string } | { type: "grant"; request: string; token: string };
type WireFrame = Omit<Lifecycle, "sessionFile">;
type Frame = { token: string } & (
  | { type: "spawn"; callId: string; role: string }
  | { type: "lifecycle"; frame: WireFrame }
  | { type: "progress"; frame: ChildProgress }
  | { type: "failed"; callId: string }
  | { type: "flush" | "flushed" | "cancel" | "close" }
);

// Session IDs bind the per-factory callbacks to the same native launch even
// when OMP moves a finished lifecycle to a parked or reused agent name.
const local = new Map<string, LeadLink>();
const remote = new Map<string, Subtree>();

export class LeadLink {
  readonly tree: Subtree;
  readonly #channel?: BroadcastChannel;
  readonly #key?: string;
  #token?: string;
  #drain?: (received: boolean) => void;
  #timer?: Timer;
  #drained = false;
  #active = true;
  context?: ExtensionContext;

  constructor(readonly identity: Identity, observer: Observer) {
    this.tree = new Subtree(identity, observer);
    const key = this.#key = launchKey(identity);
    if (!key) return;
    local.set(key, this);
    const channel = this.#channel = bridge(key);
    channel.onmessage = ({ data }: MessageEvent<Hello | Frame>) => {
      if (!data || typeof data !== "object") return;
      if (data.type === "hello") {
        const token = this.grant();
        if (token) channel.postMessage({ type: "grant", request: data.request, token } satisfies Hello);
        return;
      }
      if (!("token" in data) || data.token !== this.#token || !this.#token || this.#drained) return;
      switch (data.type) {
        case "spawn": this.tree.admit(data.callId, data.role); break;
        case "lifecycle": this.tree.lifecycle(data.frame); break;
        case "progress": this.tree.progress(data.frame); break;
        case "failed": this.tree.fail(data.callId); break;
        case "flushed": this.#finishFlush(true); break;
      }
    };
    channel.postMessage({ type: "available" } satisfies Hello);
  }

  grant() {
    if (!this.#active || this.context) return;
    return this.#token ??= crypto.randomUUID();
  }

  deactivate() {
    this.#active = false;
    if (this.#key && local.get(this.#key) === this) local.delete(this.#key);
  }

  #finishFlush(received: boolean) {
    clearTimeout(this.#timer);
    this.#drained = true;
    const done = this.#drain;
    this.#drain = undefined;
    done?.(received);
  }

  // The native root outcome arrives via a different IPC transport. Drain the
  // metadata channel before settling it, so a fast lead cannot outrun its
  // children's already-emitted terminal frames.
  flush(done: (received: boolean) => void) {
    if (!this.#token || this.#drained) return false;
    if (!this.#drain) {
      this.#drain = done;
      this.#channel?.postMessage({ type: "flush", token: this.#token } satisfies Frame);
      this.#timer = setTimeout(() => this.#finishFlush(false), waitForPeerMs);
    }
    return true;
  }

  cancel() {
    if (this.context) this.tree.cancel(this.context);
    if (this.#token) this.#channel?.postMessage({ type: "cancel", token: this.#token } satisfies Frame);
  }

  close() {
    this.deactivate();
    clearTimeout(this.#timer);
    this.#drain = undefined;
    if (this.#token) this.#channel?.postMessage({ type: "close", token: this.#token } satisfies Frame);
    this.#channel?.close();
    this.context = undefined;
  }
}

export function trackedLead(ctx: ExtensionContext) {
  const { kind, depth, id, name, parentId } = ctx.agent;
  if (kind !== "sub" || depth !== 1 || !parentId || !wideRole.test(name)) return;
  if (!isMainThread) return remote.get(ctx.sessionManager.getSessionId());
  const key = launchKey({ id, role: name, parentId, sessionFile: ctx.sessionManager.getSessionFile() });
  const lead = key ? local.get(key) : undefined;
  if (!lead) return;
  if (lead.context && lead.context.sessionManager.getSessionId() !== ctx.sessionManager.getSessionId()) return;
  lead.context = ctx;
  return lead.tree;
}

// False means the coordinator was absent or late, not that it said the lead
// was unrelated. Retry that case once before the first tool actually runs.
export async function connectWorkerLead(ctx: ExtensionContext) {
  if (isMainThread) return true;
  const { kind, depth, id, name: role, parentId } = ctx.agent;
  if (kind !== "sub" || depth !== 1 || !parentId || !wideRole.test(role)) return true;
  const identity = { id, role, parentId, sessionFile: ctx.sessionManager.getSessionFile() };
  const identityKey = launchKey(identity);
  if (!identityKey) return true;
  const channel = bridge(identityKey);
  const sessionId = ctx.sessionManager.getSessionId();
  const request = crypto.randomUUID();
  const hello = () => channel.postMessage({ type: "hello", request } satisfies Hello);
  let token: string | undefined;
  let tree: Subtree | undefined;
  const resolved = Promise.withResolvers<boolean>();
  const discovery = new BroadcastChannel(discoveryName);
  discovery.unref();
  let announced = false;
  const timer = setTimeout(() => {
    discovery.close();
    channel.close();
    // The exact identity announced itself. Do not run an enrolled lead
    // without the grant; let its owning task settle as incomplete instead.
    if (announced) ctx.abort();
    resolved.resolve(announced);
  }, waitForPeerMs);
  function accept(key: string) {
    if (token) return;
    token = key;
    clearTimeout(timer);
    tree = new Subtree(identity, {
      admit: (callId, role) => channel.postMessage({ type: "spawn", token: key, callId, role } satisfies Frame),
      lifecycle: ({ sessionFile: _, ...frame }) => channel.postMessage({ type: "lifecycle", token: key, frame } satisfies Frame),
      progress: frame => channel.postMessage({ type: "progress", token: key, frame } satisfies Frame),
      failed: callId => channel.postMessage({ type: "failed", token: key, callId } satisfies Frame),
    });
    remote.set(sessionId, tree);
    discovery.close();
    resolved.resolve(true);
  }
  discovery.onmessage = ({ data }: MessageEvent<Discovery>) => {
    if (!data || data.request !== request || token) return;
    if (data.type === "grant") accept(data.token);
    else if (data.type === "unrelated") {
      clearTimeout(timer);
      discovery.close();
      channel.close();
      resolved.resolve(true);
    }
  };
  channel.onmessage = ({ data }: MessageEvent<Hello | Frame>) => {
    if (!data || typeof data !== "object") return;
    if (data.type === "available" && !token) {
      announced = true;
      hello();
    }
    if (data.type === "grant" && data.request === request) accept(data.token);
    if (!("token" in data) || data.token !== token || !tree) return;
    if (data.type === "cancel") tree.cancel(ctx);
    if (data.type === "flush") {
      remote.delete(sessionId);
      channel.postMessage({ type: "flushed", token: data.token } satisfies Frame);
    }
    if (data.type === "close") {
      remote.delete(sessionId);
      channel.close();
    }
  };
  hello();
  discovery.postMessage({ type: "identify", request, key: identityKey, role } satisfies Identify);
  return resolved.promise;
}
