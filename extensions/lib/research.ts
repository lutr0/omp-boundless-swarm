import { isPublicUrl } from "./scouts";
import { validatePlan, type Plan } from "./swarm-engine";
import { sensitiveText } from "./swarm-safety";

type Source = { id: string; anchor: string; excerpt: string };
export type Research = {
  scope: "public" | "project";
  question: string;
  sources: Source[];
  challenge?: string;
};

type Scope = Research["scope"];
type ScopedSource = { scope: Scope; source: Source };
type ScopeLedger = { questions: Set<string>; references: string[] };

const sourceId = /^S[1-9][0-9]{0,7}$/;
const projectPath = /^[\p{L}\p{M}\p{N}._@+ -]+$/u;

function screenedText(value: unknown, label: string): string {
  if (typeof value !== "string" || !value.trim()) {
    throw new Error(`Research ${label} must be nonempty text.`);
  }
  if (sensitiveText(value)) throw new Error("Research evidence must not contain secret references or credentials.");
  return value;
}

function excerptKey(text: string, scope: Scope): string {
  // Indentation and spaces inside literals can change program behavior.
  if (scope === "project") return text.replaceAll("\r\n", "\n");
  return text.normalize("NFC").replace(/\s+/g, " ").trim();
}

function questionKey(text: string): string {
  return text.normalize("NFKC").toLowerCase().replace(/\s+/g, " ").trim().replace(/[.!?]+$/, "").trimEnd();
}

function projectAnchor(anchor: string): boolean {
  const colon = anchor.lastIndexOf(":");
  if (colon < 1 || !/^[1-9][0-9]*$/.test(anchor.slice(colon + 1))) return false;
  return anchor.slice(0, colon).split("/").every(part =>
    part !== "." && part !== ".." && part === part.trim() && projectPath.test(part),
  );
}

function readSource(input: Source, scope: Scope): Source {
  if (typeof input?.id !== "string" || !sourceId.test(input.id)) {
    throw new Error("Research source IDs must be S1-style positive numbers.");
  }
  const anchor = screenedText(input.anchor, "source anchor");
  if (!(scope === "public" ? isPublicUrl(anchor) : projectAnchor(anchor))) {
    throw new Error(scope === "public"
      ? "Public research anchors must be credential-free HTTP(S) URLs with public hosts."
      : "Project research anchors must be safe relative path:line references.");
  }
  return { id: input.id, anchor, excerpt: screenedText(input.excerpt, "source excerpt") };
}

function mission(index: number, skeptic: boolean, followup: boolean, profile?: string): string {
  const role = index === 0 ? "Synthesize the strongest solution from your evidence."
    : skeptic || profile === "critic" ? "Independently identify the strongest falsifier. Test it against the excerpts; report its effect rather than a hypothetical objection the evidence already rules out."
    : profile === "dreamer" ? "Propose a competing hypothesis. Cite the observation that motivates it; never cite speculation as a source."
    : profile === "tester" ? "Design a discriminating test against the baseline and challenge any proposal you receive."
    : profile === "analyst" ? "Synthesize the strongest solution from your evidence."
    : "Compare normalized facts, matching units, baselines and conditions.";
  return `${role}${followup ? " Adversarially test the supplied challenge." : ""} Cite evidence IDs inline in square brackets using only assigned excerpts. Tie each decisive claim to what the excerpt actually establishes. Distinguish unknowns from negative results. If uncertainty could reverse the decision, name the next check.`;
}

export class Investigation {
  readonly #sources = new Map<string, ScopedSource>();
  readonly #excerpts = new Map<string, string>();
  readonly #scopes: Record<Scope, ScopeLedger> = {
    public: { questions: new Set(), references: [] },
    project: { questions: new Set(), references: [] },
  };

  prepare(plan: Plan, research: Research, profiles?: readonly { role: string }[], tracks = false) {
    validatePlan(plan);
    const scope = research?.scope;
    if (scope !== "public" && scope !== "project") throw new Error("Select one research scope: public or project.");
    const ledger = this.#scopes[scope];
    const question = screenedText(research.question, "question").trim();
    const questionId = questionKey(question);
    if (!questionId) throw new Error("Research needs a substantive question.");
    const followup = ledger.questions.size !== 0;
    let challenge: string | undefined;
    let challengeId: string | undefined;
    if (followup) {
      challenge = screenedText(research.challenge, "follow-up challenge").trim();
      challengeId = questionKey(challenge);
      if (!challengeId || challengeId === questionId || ledger.questions.has(challengeId)) {
        throw new Error("A follow-up needs a new decision-changing challenge, not a repeated question or challenge.");
      }
    } else if (research.challenge !== undefined) {
      throw new Error(`The first ${scope} research wave must start blind. Omit research.challenge or set it to null; do not supply a provisional answer.`);
    }
    if (!Array.isArray(research.sources) || !research.sources.length) {
      throw new Error("A research wave needs at least one source excerpt.");
    }

    const waveIds = new Set<string>();
    const pending = new Map<string, Source>();
    const pendingExcerpts = new Map<string, string>();
    for (const input of research.sources) {
      const source = readSource(input, scope);
      if (waveIds.has(source.id)) throw new Error("A research source ID may appear only once per wave.");
      waveIds.add(source.id);
      const previous = this.#sources.get(source.id);
      if (previous) {
        if (previous.scope !== scope || previous.source.anchor !== source.anchor || previous.source.excerpt !== source.excerpt) {
          throw new Error("A research source ID cannot be reused with changed content or across scopes.");
        }
        continue;
      }
      const key = excerptKey(source.excerpt, scope);
      const original = pendingExcerpts.get(key) ?? this.#excerpts.get(key);
      if (original) {
        const previousScope = this.#sources.get(original)?.scope;
        if (previousScope && previousScope !== scope) {
          throw new Error(`Source ${source.id} duplicates evidence from another scope. Supply distinct evidence for this scope.`);
        }
        const fix = previousScope ? "Supply at least one distinct new excerpt." : `Keep ${original} in research.sources.`;
        throw new Error(`Source ${source.id} is a relabelled excerpt of ${original}. Remove ${source.id} from research.sources and use ${original} in sourceIds. ${fix}`);
      }
      pending.set(source.id, source);
      pendingExcerpts.set(key, source.id);
    }
    if (pending.size === 0) throw new Error("A research wave needs at least one distinct new source excerpt.");

    const anchors = new Map<string, string>();
    const members = plan.members.map((member, index) => {
      if (member.packet !== undefined) throw new Error("Research members must use sourceIds, not caller-supplied packets.");
      if (!Array.isArray(member.sourceIds) || member.sourceIds.length === 0) {
        throw new Error("Every research member needs explicitly assigned source IDs.");
      }
      const assigned = new Set<string>();
      const sources: Source[] = [];
      for (const id of member.sourceIds) {
        if (typeof id !== "string" || !sourceId.test(id) || assigned.has(id)) {
          throw new Error("A research member's source IDs must be valid and unique.");
        }
        assigned.add(id);
        let source = pending.get(id);
        if (!source) {
          const previous = this.#sources.get(id);
          if (previous?.scope !== scope) throw new Error("A research member can only reference known sources from the current scope.");
          source = previous.source;
        }
        sources.push(source);
        anchors.set(id, source.anchor);
      }
      const skeptic = index === plan.members.length - 1;
      // Explicit last-member instructions can disclose the proposed answer.
      // Tracks carry the neutral team question, not a custom critic brief.
      const focus = skeptic && !followup && !tracks
        ? "Identify the strongest falsifier for the research question."
        : screenedText(member.focus, "member focus");
      const packet = JSON.stringify({ scope, challenge, sources });
      return {
        name: member.name,
        ...(member.handoff === undefined ? {} : { handoff: member.handoff }),
        ...(member.model === undefined ? {} : { model: member.model }),
        focus,
        sourceIds: member.sourceIds,
        researchRole: mission(index, skeptic, followup, profiles?.[index]?.role),
        packet,
      };
    });
    for (const id of pending.keys()) {
      if (!anchors.has(id)) throw new Error("Assign every new research source to at least one member.");
    }

    // Commit only after the full wave and every packet have passed validation.
    for (const [id, source] of pending) {
      this.#sources.set(id, { scope, source });
      ledger.references.push(`${id}: ${source.anchor}`);
    }
    for (const [key, id] of pendingExcerpts) this.#excerpts.set(key, id);
    ledger.questions.add(questionId);
    if (challengeId) ledger.questions.add(challengeId);
    return {
      plan: { goal: question, ...(plan.rounds === undefined ? {} : { rounds: plan.rounds }), members },
      fresh: pending.size,
      total: ledger.references.length,
      anchors,
      references: ledger.references.join("\n"),
    };
  }
}
