import { realpath, stat } from "node:fs/promises";
import { isAbsolute, relative, resolve, sep } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { containsSensitiveText, sensitiveText } from "./swarm-safety";

type Role = "swarm-web" | "swarm-project";
const models = [
  ["deepseek/deepseek-v4.1-flash-1214", "high"],
  ["moonshotai/kimi-k3.1-pro", "high"],
  ["qwen/qwen4-35b-a3b", "low"],
] as const;
const gateway = "https://api.inference.boundless.network/v1";
const extraProviderTools = ["functions", "function_call", "mcp_servers", "plugins", "web_search_options", "models"];
const optIn = "Native swarm scouts require an active main-session /swarm --research request and a direct task call.";
const unavailable = "No authenticated open model is available at the canonical Boundless endpoint for native swarm scouts.";
const controls = /[\x00-\x1f\x7f-\x9f]/;
const nonPublicSuffix = /\.(?:alt|arpa|corp|example|home|internal|intra|intranet|invalid|lan|local|localdomain|localhost|onion|private|test)$/;
const authParam = /^(?:(?:access|refresh|id|session|oauth)[_-]?token|token|api[_-]?key|auth(?:orization)?|credential|key|client[_-]?secret|password|passwd|secret|sig(?:nature)?|x-amz-.+|x-goog-.+)$/i;

/** A syntactic gate for anonymous HTTP(S) targets, not a DNS or redirect policy. */
export function isPublicUrl(value: string): boolean {
  if (!/^https?:\/\//i.test(value) || /[\s\\;]/u.test(value) || controls.test(value) || /%(?:0[\da-f]|1[\da-f]|7f)/i.test(value)) return false;
  // Inspect the authority too: URL removes empty userinfo and accepts noncanonical slashes.
  const authority = /^https?:\/\/([^/?#]+)/i.exec(value)?.[1];
  if (!authority || /[@%]/.test(authority)) return false;
  let url: URL;
  try {
    url = new URL(value);
    if (sensitiveText(decodeURIComponent(value))) return false;
  } catch { return false; }
  const host = url.hostname.replace(/\.$/, "");
  if (url.username || url.password || url.port || host.length > 253 || nonPublicSuffix.test(host)) return false;
  // WHATWG URL normalizes alternate IPv4 spellings before this DNS-name check.
  if (!/^(?:[a-z\d](?:[a-z\d-]{0,61}[a-z\d])?\.)+[a-z](?:[a-z\d-]{0,61}[a-z\d])$/i.test(host)) return false;
  for (const params of [url.searchParams, new URLSearchParams(url.hash.slice(1))]) {
    for (const [key, value] of params) if (authParam.test(key) || sensitiveText(key) || sensitiveText(value)) return false;
  }
  return true;
}

function roleOf(value: unknown): Role | undefined {
  return value === "swarm-web" || value === "swarm-project" ? value : undefined;
}

function childRole(ctx: ExtensionContext): Role | undefined {
  return ctx.agent.kind === "sub" ? roleOf(ctx.agent.name) : undefined;
}

function permits(role: Role, tool: unknown): boolean {
  return tool === "read" || (role === "swarm-web" && tool === "web_search");
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function canonical(model: ExtensionContext["model"], id: string): boolean {
  return model?.provider === "boundless" && model.id === id && model.api === "openai-completions" &&
    model.baseUrl.replace(/\/$/, "") === gateway && model.transport !== "pi-native";
}

function selectors(ctx: ExtensionContext): string[] {
  const available = ctx.models.list();
  return models.flatMap(([id, effort]) => available.some(model => canonical(model, id)) ? [`boundless/${id}:${effort}`] : []);
}

function publicQuery(value: unknown): boolean {
  if (typeof value !== "string" || !value.trim() || controls.test(value)) return false;
  for (const [url] of value.matchAll(/\b[a-z][\w+.-]*:\/\/[^\s"'<>]+/gi)) if (!isPublicUrl(url)) return false;
  for (const match of value.matchAll(/\bsite:\s*["']?([^\s"'()]+)/gi)) {
    const site = match[1]!;
    if (!isPublicUrl(/^https?:\/\//i.test(site) ? site : `https://${site}`)) return false;
  }
  return true;
}

const lineRange = String.raw`(?:L?[1-9]\d*(?:(?:-|\.\.)(?:L?[1-9]\d*)?|\+[1-9]\d*)?|-[1-9]\d*)`;
const ranges = `${lineRange}(?:,:?${lineRange})*`;
const lineSelector = new RegExp(`:(?:raw(?::${ranges})?|${ranges}(?::raw)?)$`, "i");
const restrictedSegment = /^(?:\.git|\.omp|\.ssh|\.aws|\.gnupg|\.netrc|\.npmrc|\.env(?:\..*)?|logs?)$|\.(?:log|sqlite3?|db3?|bndb|idb|i64)(?:\.|$)/i;

function plainPath(value: string): boolean {
  return !!value && value === value.trim() && !isAbsolute(value) && !controls.test(value) &&
    !/[\\:;?*<>|~]/.test(value) && value.split("/").every(part =>
      part && !part.endsWith(".") && !part.endsWith(" ") && !restrictedSegment.test(part));
}

async function projectFile(path: string, cwd: string): Promise<boolean> {
  const input = path.startsWith("./") ? path.slice(2) : path;
  const file = input.replace(lineSelector, "");
  if (!plainPath(file)) return false;
  try {
    const root = await realpath(cwd);
    // Native read prefers exact filenames, even when they look like selectors.
    if (input !== file && await realpath(resolve(root, input)).then(() => true, () => false)) return false;
    const target = await realpath(resolve(root, file));
    return plainPath(relative(root, target).split(sep).join("/")) && (await stat(target)).isFile();
  } catch { return false; }
}

function blocked(reason: string): { block: true; reason: string } {
  return { block: true, reason };
}

export function installScouts(pi: ExtensionAPI, allowed: (ctx: ExtensionContext) => boolean): void {
  // Only the resolved items of an admitted task call may spawn. In particular,
  // an eval workpool cannot bypass the same-role and per-batch limits.
  const admitted = new Map<string, { role: Role; remaining: Set<number> }>();
  pi.on("session_switch", () => admitted.clear());
  pi.on("session_clear", () => admitted.clear());
  pi.on("session_branch", () => admitted.clear());

  pi.on("tool_call", (event, ctx) => {
    const child = childRole(ctx);
    const input = event.input;
    if (child) {
      if (event.parentToolCallId !== undefined || !permits(child, event.toolName)) return blocked("Tool is outside this swarm scout's role.");
      if (containsSensitiveText(input)) return blocked("Remove secret references and credentials from scout requests.");
      if (event.toolName === "web_search") {
        if (!publicQuery(input.query)) return blocked("Use a public search query without private or local targets.");
      } else if (typeof input.path !== "string") {
        return blocked("A scout read requires one path.");
      } else if (child === "swarm-web") {
        if (!isPublicUrl(input.path)) return blocked("Only anonymous public HTTP(S) reads are allowed for this scout.");
      } else {
        return projectFile(input.path, ctx.cwd).then(ok => ok ? undefined : blocked("Use a relative ordinary project file without a query or traversal."));
      }
      return;
    }
    if (event.toolName !== "task") return;
    const items = Array.isArray(input.tasks) ? input.tasks : [input];
    let role: Role | undefined;
    for (const item of items) {
      role = roleOf(record(item)?.agent);
      if (role) break;
    }
    if (!role) return;
    if (ctx.agent.kind !== "main" || event.parentToolCallId !== undefined || !allowed(ctx)) return blocked(optIn);
    if (containsSensitiveText(input)) return blocked("Remove secret references and credentials from the scout brief.");
    if (items.length > 8 || items.some(item => record(item)?.agent !== role)) return blocked("Use a single scout role per task batch, with at most eight scouts.");
    if (items.some(item => {
      const entry = record(item);
      return entry?.isolated || (Array.isArray(entry?.tools) && entry.tools.length > 0);
    })) return blocked("Native swarm scouts cannot use isolated copies or additional tools.");
    if (!selectors(ctx).length) return blocked(unavailable);
    admitted.set(event.toolCallId, { role, remaining: new Set(items.keys()) });
  });

  pi.on("before_subagent_spawn", (event, ctx) => {
    const role = roleOf(event.agent);
    if (!role) return;
    if (ctx.agent.kind !== "main" || !allowed(ctx) || event.parentToolCallId === undefined || event.itemIndex === undefined) return blocked(optIn);
    const admission = admitted.get(event.parentToolCallId);
    if (admission?.role !== role || !admission.remaining.delete(event.itemIndex)) return blocked(optIn);
    if (!admission.remaining.size) admitted.delete(event.parentToolCallId);
    const model = selectors(ctx);
    if (!model.length) return blocked(unavailable);
    return { model };
  });

  pi.on("session_start", async (_event, ctx) => {
    const role = childRole(ctx);
    if (!role) return;
    const active = pi.getActiveTools();
    const scoped = active.filter(name => permits(role, name));
    if (scoped.length !== active.length) await pi.setActiveTools(scoped);
  });

  pi.on("before_provider_request", (event, ctx) => {
    const role = childRole(ctx);
    if (!role) return;
    const payload = record(event.payload);
    // Core may try a fallback after routing; do not forward scout content to it.
    if (!payload || !models.some(([id]) => payload.model === id && canonical(ctx.model, id))) return {};
    const permitsWireTool = (tool: unknown) => {
      const entry = record(tool);
      return entry?.type === "function" && permits(role, record(entry.function)?.name);
    };
    const tools = Array.isArray(payload.tools) ? payload.tools : [];
    const unexpectedTools = payload.tools !== undefined && (!Array.isArray(payload.tools) || !tools.every(permitsWireTool));
    const scopedTools = unexpectedTools ? tools.filter(permitsWireTool) : tools;
    const choice = record(record(payload.tool_choice)?.function)?.name;
    const invalidChoice = (typeof choice === "string" && !scopedTools.some(tool => record(record(tool)?.function)?.name === choice)) ||
      (!scopedTools.length && payload.tool_choice !== undefined);
    if (!unexpectedTools && !invalidChoice && !extraProviderTools.some(key => key in payload)) return;
    const scoped: Record<string, unknown> = { ...payload, tools: scopedTools.length ? scopedTools : undefined };
    for (const key of extraProviderTools) delete scoped[key];
    if (invalidChoice) delete scoped.tool_choice;
    if (!scopedTools.length) delete scoped.parallel_tool_calls;
    return scoped;
  });
}
