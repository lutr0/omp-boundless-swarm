import type { Member } from "../extensions/lib/swarm-engine";
export const goal = "Find a second planet around Kepler-10.";
export const models = ["qwen", "deepseek", "glm", "kimi"];
const audits = [
  "Confirm telescope target identifier in FITS header",
  "Check timestamps for monotonic order",
  "Measure the median interval between consecutive observations",
  "Count duplicate timestamps",
  "Count spacecraft quality flags",
  "Count valid photometry samples",
];
export function roster(fit: any): Member[] {
  const members: Member[] = [];
  for (const [quarter, checks] of Object.entries(fit.audit) as [string, any[]][]) {
    for (const [j, value] of checks.entries())
      members.push({
        name: `Q${quarter}Check${j + 1}`,
        model: models[members.length % 4],
        focus: `${audits[j]} for quarter ${quarter}.`,
        packet: `${fit.checks[j]}: ${value}`,
      });
  }
  return [
    ...members,
    {
      name: "Archive",
      model: "glm",
      focus: "Identify the original telescope archive and its dataset identifier.",
    },
    {
      name: "Skeptic",
      model: "kimi",
      focus:
        "Challenge the candidate orbital period. Is the proposed repetition an alias of the actual planet period?",
    },
    {
      name: "Tester",
      model: "qwen",
      focus: "Test the proposed period against repeated transit dips. Do the odd and even events agree?",
    },
    {
      name: "Search",
      model: "deepseek",
      focus: "Report the strongest long-period peak left after excluding the known short-period transits.",
    },
  ];
}
export const finding = (fit: any) =>
  `I masked the first planet. A dip repeats every ${fit.masked.period.toFixed(2)} days.`;
