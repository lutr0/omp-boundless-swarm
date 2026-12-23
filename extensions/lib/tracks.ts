import type { Member } from "./swarm-engine";

type Track = { focus: string; sourceIds?: string[] | null };

// Each track is one explicitly shared question. Never expand a private packet
// or copy evidence from the other tracks to make a larger panel.
export function expandTracks(tracks: readonly Track[], rounds?: number | null): Member[] {
  const seen = new Set<string>();
  const members: Member[] = [];
  for (const track of tracks) {
    const focus = track.focus.trim();
    const question = focus.normalize("NFKC").toLowerCase().replace(/\s+/g, " ").replace(/[.!?]+$/, "").trimEnd();
    if (!question) throw new Error("Give each track an independent question.");
    const key = JSON.stringify([question, track.sourceIds?.toSorted() ?? []]);
    if (seen.has(key)) throw new Error("Duplicate swarm track. Assign a different question or evidence set.");
    seen.add(key);
    const id = seen.size;
    const shared = { focus, sourceIds: track.sourceIds ?? undefined };
    members.push(
      { ...shared, name: `Analyst${id}`, role: "analyst", handoff: rounds === 1 ? undefined : `Critic${id}` },
      { ...shared, name: `Dreamer${id}`, role: "dreamer", handoff: rounds === 1 ? undefined : `Tester${id}` },
      { ...shared, name: `Tester${id}`, role: "tester" },
      { ...shared, name: `Critic${id}`, role: "critic" },
    );
  }
  return members;
}
