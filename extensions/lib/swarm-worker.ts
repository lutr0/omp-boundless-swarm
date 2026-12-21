import { completeSimple, type Context, type Model, type UserMessage } from "@oh-my-pi/pi-ai";
import type { ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { hasKey, lookupKey, waitOrAbort } from "./swarm-auth";
import { WorkerFailure, type Member, type Worker } from "./swarm-engine";
import { sensitiveText } from "./swarm-safety";

const gateway = "https://api.inference.boundless.network/v1";
const completionsUrl = `${gateway}/chat/completions`;
const modelIds: Readonly<Record<string, string>> = {
  deepseek: "deepseek/deepseek-v4.1-flash-1214",
  kimi: "moonshotai/kimi-k3.1-pro",
  ergo: "amazon/ergo",
  glm: "z-ai/glm-5.3-flash",
  qwen: "qwen/qwen4-35b-a3b",
  abliterated: "boundless/deepseek-v4.1-flash-1214-abliterated",
};
const startupMs = 10_000;

type AgentTurn = Parameters<Parameters<NonNullable<ExtensionContext["startAgent"]>>[1]>[0];


export function isBoundlessJudgeAlias(alias: string): boolean {
  return alias !== "abliterated" && Object.hasOwn(modelIds, alias);
}

export function resolveWorker(ctx: ExtensionContext, alias = "deepseek"): Model {
  if (!Object.hasOwn(modelIds, alias)) throw new Error(`Unknown swarm model alias: ${alias}`);
  const id = modelIds[alias];
  const model = ctx.models.list().find(candidate => candidate.provider === "boundless" && candidate.id === id);
  if (!model) throw new Error(`Authenticated Boundless model unavailable: ${id}`);
  if (model.baseUrl.replace(/\/$/, "") !== gateway || model.api !== "openai-completions" || model.transport === "pi-native") {
    throw new Error(`Swarm model must use the canonical Boundless chat endpoint: ${id}`);
  }
  return model;
}

export function boundlessKey(ctx: ExtensionContext, signal?: AbortSignal): Promise<string> {
  return lookupKey(ctx, "boundless", gateway, "Boundless", signal);
}

function boundlessFetch(input: string | URL | Request, init?: RequestInit): Promise<Response> {
  const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
  if (url !== completionsUrl) throw new Error("Refused an inference request outside the canonical Boundless endpoint.");
  return fetch(input, { ...init, redirect: "error" });
}

function preparePayload(payload: unknown, modelId: string): void {
  const wire = payload as { model?: string; max_tokens?: number; max_completion_tokens?: number; tools?: unknown[] };
  if (wire.model !== modelId || wire.tools?.length) {
    throw new Error("The Boundless adapter could not enforce the selected model and no-tools constraint.");
  }
  // The adapter may fill these from a catalog default even without a request cap.
  delete wire.max_tokens;
  delete wire.max_completion_tokens;
}

export async function completeBoundless(
  model: Model, context: Context, key: string, signal: AbortSignal,
) {
  signal.throwIfAborted();
  const reply = await waitOrAbort(completeSimple(model, context, {
    apiKey: key,
    signal,
    disableReasoning: true,
    toolChoice: "none",
    cacheRetention: "none",
    fetch: boundlessFetch,
    onPayload: payload => preparePayload(payload, model.id),
  }), signal);
  signal.throwIfAborted();
  return reply;
}

export async function openWorker(ctx: ExtensionContext, member: Member, key: string, signal: AbortSignal): Promise<Worker> {
  if (signal.aborted) throw new Error("Swarm worker startup cancelled.");
  const model = resolveWorker(ctx, member.model);
  if (!hasKey(key)) throw new Error("No Boundless credential is available in OMP.");
  if (!ctx.startAgent) throw new Error("This OMP host does not support Agent Hub workers.");

  const ready = Promise.withResolvers<AgentTurn>();
  const done = Promise.withResolvers<boolean>();
  const finished = new AbortController();
  function finish(_result: string, error = false): void {
    if (finished.signal.aborted) return;
    finished.abort();
    done.resolve(error);
  }

  const deadline = AbortSignal.timeout(startupMs);
  const startup = AbortSignal.any([signal, deadline]);
  let close: (() => void) | undefined;
  let turn: AgentTurn;
  try {
    const registered = ctx.startAgent({
      name: member.name,
      agent: "swarm",
      description: "Isolated Boundless swarm worker",
      task: "Process screened swarm packets",
      model: `boundless/${model.id}`,
    }, async hub => {
      ready.resolve(hub);
      if (await waitOrAbort(done.promise, AbortSignal.any([signal, hub.signal]))) {
        throw new Error("Swarm worker failed.");
      }
      return "Swarm worker finished.";
    }).then(handle => {
      // The tool may stop waiting before the host finishes registering the worker.
      if (finished.signal.aborted) handle.close();
      else close = () => handle.close();
    });
    [turn] = await waitOrAbort(Promise.all([ready.promise, registered]), startup);
    if (startup.aborted) throw new Error("Swarm worker startup cancelled.");
    if (turn.signal.aborted) throw new Error("Swarm worker was stopped in the Agent Hub.");
  } catch (error) {
    finish("", true);
    close?.();
    if (deadline.aborted) throw new Error("Timed out opening a swarm worker in the Agent Hub.");
    if (signal.aborted) throw new Error("Swarm worker startup cancelled.");
    throw error;
  }

  const lifetime = AbortSignal.any([signal, turn.signal, finished.signal]);
  let busy = false;
  return {
    signal: turn.signal,
    async ask(prompt, turnSignal) {
      if (lifetime.aborted || turnSignal.aborted) throw new Error("Swarm worker turn cancelled.");
      if (busy) throw new Error("Swarm worker already has an active turn.");
      busy = true;
      const request = AbortSignal.any([lifetime, turnSignal]);
      try {
        const user: UserMessage = { role: "user", content: prompt, timestamp: Date.now() };
        turn.append(user);
        let reply;
        try {
          reply = await completeBoundless(model, { messages: [user] }, key, request);
        } catch {
          if (request.aborted) throw new Error("Swarm worker turn cancelled.");
          throw new WorkerFailure(`Boundless inference failed. (${model.id})`);
        }
        const unexpectedTool = "Boundless returned an unexpected tool call.";
        let error: string | undefined;
        let text = "";
        if (reply.stopReason === "error" || reply.stopReason === "aborted") error = "Boundless inference failed.";
        else if (reply.stopReason === "length") error = "Boundless returned an incomplete response (output limit reached).";
        else if (reply.stopReason === "toolUse") error = unexpectedTool;
        else {
          for (const block of reply.content) {
            if (block.type === "toolCall") {
              error = unexpectedTool;
              break;
            }
            if (block.type === "text") text += text ? `\n${block.text}` : block.text;
          }
          if (!error) {
            text = text.trim();
            if (!text) error = "Boundless returned no text.";
            else if (sensitiveText(text)) error = "Boundless response blocked: it contained a secret reference or credential-shaped text.";
          }
        }
        // The Hub needs billed usage and screened text, not raw reasoning, tool calls, or provider diagnostics.
        turn.append({
          role: "assistant", api: model.api, provider: model.provider, model: model.id,
          stopReason: reply.stopReason, timestamp: reply.timestamp, usage: reply.usage,
          content: error ? [] : [{ type: "text", text }],
          ...(error ? { errorMessage: error } : {}),
        });
        if (error) throw new WorkerFailure(`${error} (${model.id})`);
        return text;
      } finally {
        busy = false;
      }
    },
    finish,
  };
}
