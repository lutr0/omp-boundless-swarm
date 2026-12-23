import type { Advice, AdviceScope, Proposal } from "./advisor";

type Exchange = {
  prior?: { candidate: string; evidence: string; objection: string };
  seen?: Set<bigint>;
  verdict?: Advice["verdict"];
  reminded?: boolean;
};

function fingerprint({ candidate, evidence }: Proposal) {
  const normalize = (text: string) => text.trim().replace(/\s+/g, " ");
  return Bun.hash.xxHash64(JSON.stringify([normalize(candidate), normalize(evidence)]));
}

// The parent is the only place where public, project and ordinary review
// findings meet. An advisor receives one explicit packet and its own objection.
export class DecisionReview {
  readonly #scopes = new Map<AdviceScope, Exchange>();

  require(scope: AdviceScope) {
    const current = this.#scopes.get(scope);
    if (!current || current.verdict === "accepted") this.#scopes.set(scope, {});
  }

  changed() {
    // Patches invalidate approvals, not outstanding objections.
    for (const scope of this.#scopes.keys()) this.require(scope);
  }

  steered() {
    // Permission to share the previous packet may have been withdrawn.
    for (const [scope, item] of this.#scopes) {
      if (item.verdict !== "blocked") this.#scopes.set(scope, {});
    }
  }

  get blocked() {
    return this.#scopes.values().some(item => item.verdict === "blocked");
  }

  get gap(): string | undefined {
    let pending: AdviceScope | undefined;
    for (const [scope, item] of this.#scopes) {
      if (item.verdict === "blocked") return `advisor blocked (${scope})`;
      if (item.verdict !== "accepted") pending ??= scope;
    }
    if (pending) return `advisor review outstanding (${pending})`;
  }

  reminder() {
    if (this.blocked) return;
    for (const [scope, item] of this.#scopes) {
      if (item.verdict === "accepted" || item.reminded) continue;
      item.reminded = true;
      const next = item.prior
        ? "Run the discriminating check or narrow the claim. Return a response addressing the objection with the revised candidate and new evidence."
        : "Submit the strongest current candidate and the specific observations backing it. Omit response on the first call.";
      return { scope, text: `Swarm advisor required: ${scope}. Call swarm_advice directly for this scope. ${next} Use a screened, self-contained brief only. Do not mix scopes, forward raw outputs or exceed approvals. If stopped or genuinely blocked, report the gap and finish.` };
    }
  }

  prepare(scope: AdviceScope, proposal: Proposal) {
    const item = this.#scopes.get(scope);
    if (!item || item.verdict === "accepted" || this.blocked) throw new Error("No outstanding advisor review for this scope.");
    if (!proposal.candidate.trim() || !proposal.evidence.trim()) throw new Error("Supply a screened proposal and concrete observations.");
    if (item.prior && !proposal.response?.trim()) throw new Error("Address the outstanding objection in response.");
    if (!item.prior && proposal.response?.trim()) throw new Error("Omit response until the advisor issues a challenge.");
    const digest = fingerprint(proposal);
    if (item.seen?.has(digest)) throw new Error("This claim and evidence were already reviewed. Test the objection or revise the claim.");
    return {
      prior: item.prior,
      record: (answer: Advice) => {
        item.verdict = answer.verdict;
        item.reminded = false;
        if (answer.verdict === "challenge" || answer.verdict === "revise") {
          (item.seen ??= new Set()).add(digest);
          item.prior = { candidate: proposal.candidate, evidence: proposal.evidence, objection: answer.reason };
        } else {
          item.seen = undefined;
          item.prior = undefined;
        }
      },
    };
  }
}
