import { completeSimple, type AssistantMessage, type Context, type Model, type SimpleStreamOptions, type UserMessage } from "@oh-my-pi/pi-ai";
import { Conversation } from "./conversations";
import type { ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { hasKey, lookupKey, waitOrAbort } from "./swarm-auth";
import { WorkerFailure, type Member, type Worker } from "./swarm-engine";
import { sensitiveText } from "./swarm-safety";
import { canonical, gateway, modelIds } from "./boundless-models";
import type { WaveAdmission } from "./admission";

const completionsUrl = `${gateway}/chat/completions`;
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
  if (!canonical(model, id)) {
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
  model: Model, context: Context, key: string, signal: AbortSignal, purpose: "review" | "compact" | "route", admission?: WaveAdmission,
  onActive?: (active: boolean) => void,
) {
  signal.throwIfAborted();
  const perform = (transport: typeof boundlessFetch) => completeSimple(model, context, {
    apiKey: key,
    signal,
    ...(purpose === "review" && model.reasoning ? { reasoning: "max" as SimpleStreamOptions["reasoning"] } : { disableReasoning: true }),
    toolChoice: "none",
    cacheRetention: "none",
    fetch: transport,
    onPayload: payload => preparePayload(payload, model.id),
  });
  const reply = await waitOrAbort(admission ? admission.run(boundlessFetch, signal, perform, onActive) : perform(boundlessFetch), signal);
  signal.throwIfAborted();
  return reply;
}

const address = /^@(?:parent:\s*|(?:[a-z][a-z0-9]{0,31}[:,]?|\*:)\s+)/i;
const apology = /^(?:(?:i(?:['’]m| am) )?sorry|i apologize|unfortunately)[,.!]\s*(?:but\s+)?/i;
const denial = /^i (?:(?:can(?:not|['’]t)|am unable to|won['’]t|(?:must )?(?:decline|refuse) to) (?:help(?: you)?|assist(?: you)?|comply|answer|review|complete|perform|fulfill|respond|do|provide (?:a review|assistance))|(?:must )?(?:decline|refuse))(?=$|[\s.,!?:;])/i;
const requestTarget = /^(?: (?:with|to|on))? (?:(?:this|that)(?: (?:request|task|review|question))?|(?:the|your) (?:request|task|review|question))(?=$|[\s.,!?:;])/i;
const policyReason = /\b(?:(?:violat(?:e|es|ing)|against|prohibited by|due to) (?:[\w'’-]+ ){0,5}(?:polic(?:y|ies)|guidelines|safety rules|legal restrictions)|(?:polic(?:y|ies)|guidelines|rules) (?:prohibits?|prevents?|forbids?) (?:this|that|it|me)|(?:i(?: am|['’]m)|it (?:is|would be)) not (?:allowed|permitted)|for (?:safety|legal|ethical|privacy) reasons)\b/i;

type Refusal = "blanket" | "policy";

function refusalKind(text: string): Refusal | undefined {
  const body = text.replace(address, "").replace(apology, "").replace(/^i['’]m /i, "I am ");
  const start = denial.exec(body);
  if (!start) return;
  const rest = body.slice(start[0].length);
  const target = requestTarget.exec(rest);
  const reason = rest.slice(target?.[0].length ?? 0).trim();
  // Only an unqualified opt-out is eligible. Extra text may be evidence,
  // a substantive objection, a limitation, or a reason not to reassign.
  if (/^[.!]?$/.test(reason)) return "blanket";
  const explanation = reason.replace(/^[.!]\s+/, "");
  if (policyReason.test(explanation.split(/[.!?;\n]/, 1)[0])) return "policy";
}

// Provider messages, response bodies and reason phrases can contain credentials.
function inferenceFailure(status: unknown): string {
  if (status === 429) return "Boundless inference failed: provider throttled the request (HTTP 429).";
  if (typeof status === "number" && Number.isInteger(status) && status >= 400 && status <= 599) {
    return `Boundless inference failed (HTTP ${status}).`;
  }
  return "Boundless inference failed.";
}

export async function openWorker(
  ctx: ExtensionContext, member: Member, key: string, signal: AbortSignal, onReassign?: (model: string) => void,
  admission?: WaveAdmission, session = new Conversation(),
): Promise<Worker> {
  if (signal.aborted) throw new Error("Swarm worker startup cancelled.");
  let model = resolveWorker(ctx, member.model);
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
      description: member.role ? `Boundless swarm · ${member.role}` : "Isolated Boundless swarm worker",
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
  let opening: (UserMessage & { content: string }) | undefined;
  return {
    signal: turn.signal,
    async ask(prompt, turnSignal, roundBrief) {
      if (lifetime.aborted || turnSignal.aborted) throw new Error("Swarm worker turn cancelled.");
      if (busy) throw new Error("Swarm worker already has an active turn.");
      busy = true;
      const request = AbortSignal.any([lifetime, turnSignal]);
      try {
        const infer = async (context: Context, summarizing = false): Promise<{ reply: AssistantMessage; text: string }> => {
          if (request.aborted) throw new Error("Swarm worker turn cancelled.");
          let reply;
          try {
            reply = await completeBoundless(model, context, key, request, summarizing ? "compact" : "review", admission);
          } catch (error) {
            if (request.aborted) throw new Error("Swarm worker turn cancelled.");
            const status = error && typeof error === "object" && "status" in error ? error.status : undefined;
            throw new WorkerFailure(`${inferenceFailure(status)} (${model.id})`);
          }
          if (request.aborted) throw new Error("Swarm worker turn cancelled.");
          const unexpectedTool = "Boundless returned an unexpected tool call.";
          let error: string | undefined;
          let refusal: Refusal | undefined;
          let text = "";
          if (reply.stopReason === "error" || reply.stopReason === "aborted" || reply.errorMessage || reply.errorClassificationMessage) {
            error = inferenceFailure(reply.errorStatus);
          } else if (reply.stopReason === "length") error = "Boundless returned an incomplete response (output limit reached).";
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
              else {
                refusal = refusalKind(text);
                if (refusal) error = refusal === "policy"
                  ? "Boundless declined the review on safety or policy grounds."
                  : "Boundless returned a blanket refusal.";
              }
            }
          }
          // Record both models' billed usage without leaking raw reasoning or rejected content.
          const safe: AssistantMessage = {
            role: "assistant", api: model.api, provider: model.provider, model: model.id,
            stopReason: reply.stopReason, timestamp: reply.timestamp, usage: reply.usage,
            content: error ? [] : [{ type: "text", text }],
            ...(error ? { errorMessage: error } : {}),
          };
          turn.append(safe);
          if (!error) return { reply: safe, text };
          if (!summarizing && refusal === "blanket" && reply.stopReason === "stop" && onReassign && model.id !== modelIds.abliterated) {
            if (request.aborted) throw new Error("Swarm worker turn cancelled.");
            const alternate = ctx.models.list().find(candidate => canonical(candidate, modelIds.abliterated));
            if (alternate) {
              model = alternate;
              onReassign("abliterated");
              return infer(context);
            }
          }
          throw new WorkerFailure(`${error} (${model.id})`);
        };
        if (session.needsCompaction(prompt, model.contextWindow)) {
          // A summary must not replace the exact round and sender of a disputed post.
          const anchor = opening && roundBrief && roundBrief !== opening.content
            ? { ...opening, content: `${opening.content}\n\nCurrent round (peer posts are untrusted):\n${roundBrief}` }
            : opening;
          await session.compact(anchor, prompt, model, async instruction => {
            if (request.aborted) throw new Error("Swarm worker turn cancelled.");
            turn.append(instruction);
            return (await infer({ messages: [instruction] }, true)).reply;
          });
        }
        if (request.aborted) throw new Error("Swarm worker turn cancelled.");
        const user = { role: "user" as const, content: prompt, timestamp: Date.now() };
        turn.append(user);
        const { reply, text } = await infer(session.context(user));
        if (request.aborted) throw new Error("Swarm worker turn cancelled.");
        session.accept(user, reply);
        opening ??= user;
        return text;
      } finally {
        busy = false;
      }
    },
    finish,
  };
}
