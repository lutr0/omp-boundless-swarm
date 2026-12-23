import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";

const SECRET_BLOCK = "Swarm blocked: remove secret references and credentials from the plan.";
const NESTED_BLOCK = "Swarm blocked: invoke the swarm tool directly, not through another tool.";
// OMP's keyed and short wire placeholders; also reject explicit saved-secret references.
const secretReference = /\$\$(?:[A-Z0-9]+_)?[A-Z0-9]{4,}(?::[ULCM])?\$\$|@s:[A-Za-z0-9_-]+/;
const credentialShapes = [
  // Allow Markdown emphasis before a prefix without treating underscores inside identifiers as boundaries.
  /(?<![\w-])_*(?:gh[opusr]_[\w*]{36,}|github_pat_[\w*]{36,}|glpat-[\w*-]{20,}|sk-(?:(?:proj|ant)-[\w*-]{36,}|[\w*-]{48,}))(?![\w*-])/i,
  /(?<![\w-])(?:AKIA|ASIA)[A-Z0-9]{16}(?![\w-])|(?<![\w-])AIza[A-Za-z0-9_-]{30,}(?![\w-])/,
  /(?<![\w-])(?:xox[abprs]-[A-Za-z0-9-]{10,}|(?:npm|hf)_[A-Za-z0-9]{30,}|(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{20,}|whsec_[A-Za-z0-9]{20,}|SG\.[\w-]{22}\.[\w-]{43})(?![\w-])/,
  /(?<![\w-])eyJ[\w-]{10,}\.eyJ[\w-]{10,}\.[\w-]{10,}(?![\w-])|\bBearer\s+[A-Za-z0-9._~+/=-]{20,}/i,
  /(?<![\w-])_*(?:proxy-)?authorization:[ \t*_`]*basic[ \t]+[*_`]*[A-Za-z0-9+/]{2}(?:[A-Za-z0-9+/]{2}|[A-Za-z0-9+/]=|==)/i,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----|\b[a-z][a-z\d+.-]*:\/\/[^/:@?#\s]*:[^/@?#\s]+@/i,
];

export function sensitiveText(value: unknown): boolean {
  return typeof value === "string" && (secretReference.test(value) || credentialShapes.some(pattern => pattern.test(value)));
}

export function containsSensitiveText(input: unknown): boolean {
  // Read raw JSON strings, not their escaped representations, and cover nested
  // evidence and source IDs without a second list of fields tied to the schema.
  const pending = [input];
  const seen = new Set<object>();
  while (pending.length) {
    const value = pending.pop();
    if (sensitiveText(value)) return true;
    if (typeof value !== "object" || value === null || seen.has(value)) continue;
    seen.add(value);

    for (const key in value) {
      if (!Object.hasOwn(value, key)) continue;
      if (sensitiveText(key)) return true;
      pending.push((value as Record<string, unknown>)[key]);
    }
  }
  return false;
}

export function installSwarmSafety(pi: ExtensionAPI): (input: unknown) => void {
  // Direct model calls expose their input before restoration. A nested call may
  // already contain arbitrary plaintext restored for its enclosing tool.
  pi.on("tool_call", (event, ctx) => {
    if (event.toolName !== "swarm" && event.toolName !== "swarm_advice") return;
    if (event.parentToolCallId !== undefined) return { block: true, reason: NESTED_BLOCK };
    if (ctx.agent.kind === "main" && containsSensitiveText(event.input)) {
      return { block: true, reason: SECRET_BLOCK };
    }
  });
  return input => {
    if (containsSensitiveText(input)) throw new Error(SECRET_BLOCK);
  };
}
