import type { ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { canonical, modelIds } from "./boundless-models";
import { nativeModel } from "./roles";

type NativeRole = Parameters<typeof nativeModel>[1];
const fallbackIds: readonly string[] = [modelIds.deepseek, modelIds.kimi, modelIds.qwen];

function selector(id: string): string {
  return `boundless/${id}:${id === modelIds.qwen ? "low" : "high"}`;
}

function pinError(role: NativeRole): string {
  return `Cannot select the model for ${role}. Check swarm/roles.yml for a valid authenticated Boundless model.`;
}

function isNativeModel(model: ExtensionContext["model"], id: unknown): boolean {
  return typeof id === "string" && fallbackIds.includes(id) && canonical(model, id);
}

export function nativeTaskModels(
  ctx: ExtensionContext,
  role: NativeRole,
  unavailable: string,
): { model: string[] } | { block: true; reason: string } {
  let pin: string | undefined;
  try {
    pin = nativeModel(ctx, role);
  } catch {
    return { block: true, reason: pinError(role) };
  }
  if (pin !== undefined) return { model: [selector(pin)] };
  const available = ctx.models.list();
  const model = fallbackIds.flatMap(id => available.some(entry => canonical(entry, id)) ? [selector(id)] : []);
  return model.length ? { model } : { block: true, reason: unavailable };
}

export function nativeRequestGate(ctx: ExtensionContext, role: NativeRole, id: unknown): "allow" | "scrub" | "abort" {
  let pin: string | undefined;
  try {
    pin = nativeModel(ctx, role);
  } catch {
    if (ctx.hasUI) ctx.ui.notify(pinError(role), "error");
    return "abort";
  }
  // A configured pin must stop the request, not just strip the payload and
  // allow the host to keep trying other models.
  if (pin !== undefined) return id === pin && canonical(ctx.model, pin) ? "allow" : "abort";
  return isNativeModel(ctx.model, id) ? "allow" : "scrub";
}
