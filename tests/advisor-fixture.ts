export type AdvisorScope = "project" | "public" | "review";

export type FixtureMessage = { role: string; content?: unknown };
type Proposal = { candidate: string; evidence: string };
export type AdvicePlan = { opening: Proposal; objection: string; revision: Proposal & { response: string } };
export type ScopePlans = AdvicePlan | ((scope: AdvisorScope) => AdvicePlan);

type AdvisorTurn =
  | { kind: "request"; phase: "challenge" | "reassess"; text: string }
  | { kind: "reminder"; scope: AdvisorScope; text: string }
  | { kind: "result"; verdict: string; scope: AdvisorScope; text: string };

export function advisorTurn(messages: readonly FixtureMessage[]): AdvisorTurn | undefined {
  // Agent Hub can append a completion notice after the tool result. Only
  // inspect the current turn: never replay an old challenge after a stop.
  const last = messages.findLast(message => message.role === "assistant" || message.role === "tool" ||
    message.role === "toolResult" || JSON.stringify(message.content ?? "").includes("Swarm advisor"));
  const content = last?.content;
  const text = typeof content === "string" ? content : Array.isArray(content)
    ? content.map(part => part?.type === "text" ? part.text : "").join("\n") : "";
  const phase = /^Swarm advisor · (challenge|reassess)\b/.exec(text)?.[1];
  if (phase === "challenge" || phase === "reassess") return { kind: "request", phase, text };
  const result = last?.role === "tool" || last?.role === "toolResult"
    ? /\bAdvisor (challenge|revise|accepted|blocked) \[(project|public|review)\]/.exec(text) : null;
  if (result) return { kind: "result", verdict: result[1], scope: result[2] as AdvisorScope, text };
  const reminder = /(?:^|\n)Swarm advisor required: (project|public|review)\./.exec(text);
  if (reminder) return { kind: "reminder", scope: reminder[1] as AdvisorScope, text };
}

export function scriptedAdvice(
  turn: AdvisorTurn | undefined, tools: readonly unknown[] | undefined,
  plan: ScopePlans,
) {
  if (!turn) return;
  if (turn.kind === "request") {
    if (tools?.length) throw new Error("The advisor transport received tools");
    const scope = /^Scope: (project|public|review)$/m.exec(turn.text)?.[1] as AdvisorScope | undefined;
    if (!scope) throw new Error(`The advisor transport did not receive a scope: ${turn.text}`);
    const selected = typeof plan === "function" ? plan(scope) : plan;
    if (turn.phase === "challenge") return { content: selected.objection };
    if (!turn.text.includes(selected.revision.response) || !turn.text.includes(selected.objection)) {
      throw new Error(`The reassessment did not receive the objection and the revised reply: ${turn.text}`);
    }
    return { content: "ACCEPT: " + selected.revision.evidence };
  }
  if (turn.kind === "result" && turn.verdict === "accepted") return { content: "Advisor review complete." };
  if (turn.kind === "result" && turn.verdict !== "challenge") throw new Error(`Unexpected advisor result: ${turn.text}`);
  const selected = typeof plan === "function" ? plan(turn.scope) : plan;
  return { call: { scope: turn.scope, ...(turn.kind === "reminder" ? selected.opening : selected.revision) } };
}
