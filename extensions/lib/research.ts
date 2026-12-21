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
const maxPacket = 24_000;
const projectPath = /^[\p{L}\p{M}\p{N}._@+ -]+$/u;

function screenedText(value: unknown, max: number, label: string): string {
  if (typeof value !== "string" || value.length > max || !value.trim()) {
    throw new Error(`Research ${label} must be nonempty text of at most ${max} characters.`);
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
  const anchor = screenedText(input.anchor, 512, "source anchor");
  if (!(scope === "public" ? isPublicUrl(anchor) : projectAnchor(anchor))) {
    throw new Error(scope === "public"
      ? "Public research anchors must be credential-free HTTP(S) URLs with public hosts."
      : "Project research anchors must be safe relative path:line references.");
  }
  return { id: input.id, anchor, excerpt: screenedText(input.excerpt, 2_000, "source excerpt") };
}

function mission(index: number, skeptic: boolean, followup: boolean): string {
  const role = index === 0 ? "Synthesize the strongest solution from your evidence."
    : skeptic ? "Independently identify the strongest falsifier; do not assume a provisional answer."
    : "Compare normalized facts, matching units, baselines and conditions.";
  return `${role}${followup ? " Adversarially test the supplied challenge." : ""} Cite evidence IDs; distinguish unknowns; say what would reverse your view and name the next check.`;
}

export class Investigation {
  readonly #sources = new Map<string, ScopedSource>();
  readonly #excerpts = new Set<string>();
  readonly #scopes: Record<Scope, ScopeLedger> = {
    public: { questions: new Set(), references: [] },
    project: { questions: new Set(), references: [] },
  };

  prepare(plan: Plan, research: Research): { plan: Plan; fresh: number; total: number; references: string } {
    validatePlan(plan);
    const scope = research?.scope;
    if (scope !== "public" && scope !== "project") throw new Error("Select one research scope: public or project.");
    const ledger = this.#scopes[scope];
    const question = screenedText(research.question, 500, "question").trim();
    const questionId = questionKey(question);
    if (!questionId) throw new Error("Research needs a substantive question.");
    const followup = ledger.questions.size !== 0;
    let challenge: string | undefined;
    let challengeId: string | undefined;
    if (followup) {
      challenge = screenedText(research.challenge, 500, "follow-up challenge").trim();
      challengeId = questionKey(challenge);
      if (!challengeId || challengeId === questionId || ledger.questions.has(challengeId)) {
        throw new Error("A follow-up needs a new decision-changing challenge, not a repeated question or challenge.");
      }
    } else if (research.challenge !== undefined) {
      throw new Error("The first wave in each research scope must start blind, without a challenge or provisional answer.");
    }
    if (!Array.isArray(research.sources) || research.sources.length < 1 || research.sources.length > 16) {
      throw new Error("A research wave needs 1 to 16 source excerpts.");
    }

    const waveIds = new Set<string>();
    const pending = new Map<string, Source>();
    const pendingExcerpts = new Set<string>();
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
      if (this.#excerpts.has(key) || pendingExcerpts.has(key)) {
        throw new Error("A research source excerpt cannot be relabelled with a different ID.");
      }
      pending.set(source.id, source);
      pendingExcerpts.add(key);
    }
    if (pending.size === 0) throw new Error("A research wave needs at least one distinct new source excerpt.");

    const assignedFresh = new Set<string>();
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
        const fresh = pending.get(id);
        if (fresh) {
          sources.push(fresh);
          assignedFresh.add(id);
        } else {
          const previous = this.#sources.get(id);
          if (previous?.scope !== scope) throw new Error("A research member can only reference known sources from the current scope.");
          sources.push(previous.source);
        }
      }
      const skeptic = index === plan.members.length - 1;
      const focus = skeptic && !followup
        ? "Identify the strongest falsifier for the research question."
        : screenedText(member.focus, 300, "member focus");
      const packet = JSON.stringify({ scope, challenge, sources });
      if (packet.length > maxPacket) throw new Error("A research packet exceeds 24000 characters; divide the assigned evidence across members.");
      return {
        name: member.name,
        ...(member.model === undefined ? {} : { model: member.model }),
        focus,
        researchRole: mission(index, skeptic, followup),
        packet,
      };
    });
    if (assignedFresh.size !== pending.size) throw new Error("Assign every new research source to at least one member.");

    // Commit only after the full wave and every packet have passed validation.
    for (const [id, source] of pending) {
      this.#sources.set(id, { scope, source });
      ledger.references.push(`${id}: ${source.anchor}`);
    }
    for (const key of pendingExcerpts) this.#excerpts.add(key);
    ledger.questions.add(questionId);
    if (challengeId) ledger.questions.add(challengeId);
    return {
      plan: { goal: question, ...(plan.rounds === undefined ? {} : { rounds: plan.rounds }), members },
      fresh: pending.size,
      total: ledger.references.length,
      references: ledger.references.join("\n"),
    };
  }
}
