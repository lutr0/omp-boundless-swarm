import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import type { Request } from "./request";

export function verificationArgs(request: Request, raw = process.env.OMP_SWARM_VERIFY_JSON): string[] | undefined {
  if (!request.verify) return;
  const invalid = "--verify requires OMP_SWARM_VERIFY_JSON: a nonempty JSON argv array set by the operator.";
  let args: unknown;
  try { args = JSON.parse(raw ?? ""); } catch { throw new Error(invalid); }
  if (!Array.isArray(args) || !args.every(value => typeof value === "string" && !value.includes("\0")) || !args[0]?.trim()) throw new Error(invalid);
  return args;
}

export function hasDriver(ctx: ExtensionContext): boolean {
  const state = ctx.sessionModes?.getState();
  return !!state && (state.goal.status !== "inactive" || state.loop.status !== "inactive");
}

export async function enterMode(ctx: ExtensionContext, request: Request): Promise<(() => Promise<void>) | undefined> {
  if (hasDriver(ctx) && (request.persistent || request.goalMode || request.verify)) {
    throw new Error("Finish the current goal or loop before starting another continuation or verification driver.");
  }
  if (!request.goalMode) return;
  const modes = ctx.sessionModes;
  if (!modes) throw new Error("--goal requires interactive OMP with native mode control.");
  const sessionId = ctx.sessionManager.getSessionId();
  const result = await modes.set({ mode: "goal", action: "enter", objective: request.goal, tokenBudget: request.tokenBudget });
  if (!result.ok) throw new Error(result.message);
  if (!result.changed) throw new Error("Could not enter native Goal mode.");
  const entered = result.state.goal;
  return async () => {
    if (ctx.sessionManager.getSessionId() !== sessionId) return;
    const goal = modes.getState().goal;
    if (goal.status !== entered.status || goal.objective !== entered.objective || goal.tokenBudget !== entered.tokenBudget) return;
    const dropped = await modes.set({ mode: "goal", action: "drop" });
    if (!dropped.ok) throw new Error(dropped.message);
  };
}

export type Check = { message: string } & (
  { passed: boolean; repair: false } | { passed: false; repair: true }
);

// No model-controlled command, shell interpolation, environment changes or raw
// command output. A timeout/spawn failure is not a negative test assertion.
export async function verify(pi: ExtensionAPI, cwd: string, argv: string[], signal: AbortSignal, remainingMs: number): Promise<Check> {
  const stopped: Check = { passed: false, repair: false, message: "Operator check interrupted or unavailable; no verified result." };
  if (signal.aborted || remainingMs <= 0) return stopped;
  try {
    const result = await pi.exec(argv[0], argv.slice(1), { cwd, timeout: Math.min(remainingMs, 20_000), signal });
    if (result.killed || signal.aborted || result.code < 0 || [126, 127].includes(result.code)) return stopped;
    if (result.code === 0) return { passed: true, repair: false, message: "Operator check passed (exit 0)." };
    return { passed: false, repair: true, message: `Operator check failed (exit ${result.code}).` };
  } catch { return stopped; }
}
