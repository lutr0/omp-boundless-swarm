import type { ExtensionContext } from "@oh-my-pi/pi-coding-agent";

export async function waitOrAbort<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  const aborted = Promise.withResolvers<never>();
  const onAbort = () => aborted.reject(new Error("Swarm worker cancelled."));
  signal.addEventListener("abort", onAbort, { once: true });
  try {
    if (signal.aborted) onAbort();
    return await Promise.race([aborted.promise, work]);
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
}

export function hasKey(key: string | undefined): key is string {
  const value = key?.trim();
  return !!value && value !== "N/A";
}

export async function lookupKey(
  ctx: ExtensionContext, provider: string, baseUrl: string, name: string, signal?: AbortSignal,
): Promise<string> {
  if (signal?.aborted) throw new Error(`${name} credential lookup cancelled.`);
  const deadline = AbortSignal.timeout(10_000);
  const lookup = signal ? AbortSignal.any([signal, deadline]) : deadline;
  let key: string | undefined;
  try {
    key = await waitOrAbort(ctx.modelRegistry.getApiKeyForProvider(provider, undefined, { baseUrl, signal: lookup }), lookup);
    lookup.throwIfAborted();
  } catch {
    if (!lookup.aborted) throw new Error(`${name} credential lookup failed.`);
    throw new Error(deadline.aborted && lookup.reason === deadline.reason
      ? `${name} credential lookup timed out.`
      : `${name} credential lookup cancelled.`);
  }
  if (!hasKey(key)) throw new Error(`No ${name} credential is available in OMP.`);
  return key;
}
