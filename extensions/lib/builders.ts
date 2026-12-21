import { lstat, readFile, realpath, stat } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { isolatedCheck } from "./isolated-check";
import { containsSensitiveText } from "./swarm-safety";

const builder = "swarm-builder";
const models = [
  ["deepseek/deepseek-v4.1-flash-1214", "high"],
  ["moonshotai/kimi-k3.1-pro", "high"],
  ["qwen/qwen4-35b-a3b", "low"],
] as const;
const gateway = "https://api.inference.boundless.network/v1";
const tools = { read: true, grep: true, glob: true, edit: true, write: true, bash: true, wait: true };
const itemFields = { agent: true, name: true, task: true, steps: true, solutionSpace: true, isolated: true, wake: true, i: true };
const batchFields = { context: true, tasks: true, wake: true, i: true };
const checkFields = { command: true, timeout: true, i: true };
const protectedNames = [".git", ".omp", ".o2", ".env", ".env.*", ".ssh", ".aws", ".gnupg", ".netrc", ".npmrc", "log", "logs"];
const protectedSuffixes = ["*.log", "*.db", "*.sqlite", "*.sqlite3"];
const protectedSegment = new RegExp(`^(?:${[...protectedNames, ...protectedSuffixes].map(name => name.replaceAll(".", "\\.").replaceAll("*", ".*")).join("|")})$`, "i");
const searchExclusions = [protectedNames, protectedSuffixes].flatMap(names => {
  const alternatives = names.map(name => name.replace(/[a-z]/g, letter => `[${letter}${letter.toUpperCase()}]`)).join(",");
  return [`!**/{${alternatives}}`, `!**/{${alternatives}}/**`];
});
const lineRange = String.raw`L?\d+(?:(?:\.\.|-)(?:L?\d+)?|\+L?\d+)?`;
const grepSelector = new RegExp(`^${lineRange}(?:,${lineRange})*$`, "i");
const readRange = `(?:-\\d+|${lineRange})`;
const readRangeList = `${readRange}(?:,${readRange})*`;
const readSelector = new RegExp(`^(?:raw|img|conflicts|(?:raw:)?${readRangeList}|${readRangeList}:raw)$`, "i");
const globChars = /[*?[{]/;
const pathControlChars = /[\x00-\x1f\x7f]/;
const extraProviderTools = ["functions", "function_call", "mcp_servers", "plugins", "web_search_options", "models"];
const optIn = "A native swarm builder requires an active implementation-capable swarm and a direct root task call.";
const isolation = "Native swarm builders require ovnfs and task.isolation.enabled: true, isolation.backend: auto, task.isolation.apply: true, and task.isolation.merge: patch.";
const unavailable = "No authenticated open model is available at the canonical Boundless endpoint for native swarm builders.";

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function namesBuilder(value: unknown): boolean {
  const name = record(value)?.agent;
  return typeof name === "string" && name.trim().toLowerCase() === builder;
}

function childBuilder(ctx: ExtensionContext): boolean {
  return ctx.agent.kind === "sub" && ctx.agent.name === builder;
}

function canonical(model: ExtensionContext["model"], id: string): boolean {
  return model?.provider === "boundless" && model.id === id && model.api === "openai-completions" &&
    model.baseUrl.replace(/\/$/, "") === gateway && model.transport !== "pi-native";
}

function selectors(ctx: ExtensionContext): string[] {
  const available = ctx.models.list();
  return models.flatMap(([id, effort]) => available.some(model => canonical(model, id)) ? [`boundless/${id}:${effort}`] : []);
}

function nativeTool(pi: ExtensionAPI, name: string): boolean {
  return pi.getAllTools().some(tool => tool.name === name && tool.sourceInfo.source === "builtin");
}

// OMP exposes the active, overlay-aware settings instance through the Pi compatibility shim.
// These scalar reads do not change config or reconstruct it from on-disk layers.
interface SettingsReader {
  rawValue(setting: { segments: string[]; definition: object }): unknown;
  grantAuthority?(): SettingsReader;
}

async function liveSettings(cwd: string): Promise<SettingsReader> {
  // This runtime module exists only inside OMP (or the test's injected host).
  const { SettingsManager } = await import("@oh-my-pi/pi-coding-agent") as unknown as {
    SettingsManager: { create(cwd: string): SettingsReader };
  };
  return SettingsManager.create(cwd);
}

async function workspacePolicy(cwd: string): Promise<boolean> {
  const settings = await liveSettings(cwd);
  const get = (key: string) => settings.rawValue({ segments: key.split("."), definition: {} });
  const executable = get("ovnfs.path");
  const command = (typeof executable === "string" && executable.trim()) || "ovnfs";
  return get("task.isolation.enabled") === true && (get("isolation.backend") ?? "auto") === "auto" &&
    (get("task.isolation.apply") ?? true) === true && (get("task.isolation.merge") ?? "patch") === "patch" &&
    Bun.which(process.platform === "win32" ? command.replaceAll("\\", "/") : command) !== null;
}

interface OvnfsWorkspace {
  root: string;
  gitdir: string;
}

async function ovnfsWorkspace(ctx: ExtensionContext): Promise<OvnfsWorkspace | undefined> {
  // OMP names the checkout after this child; ovnfs writes that name into its private git config.
  const { cwd, agent } = ctx;
  const name = basename(cwd);
  const stem = agent.id.toLowerCase().replace(/[^a-z0-9._-]+/g, "-").replace(/^[^a-z0-9]+/, "").slice(0, 40);
  if (name.slice(0, -7) !== `omp-${stem || "task"}` || !/-[a-f0-9]{6}$/.test(name)) return;
  try {
    const root = await realpath(cwd);
    const marker = join(root, ".git");
    if (basename(root) !== name || !(await lstat(marker)).isFile()) return;
    const link = /^gitdir: (.+)$/.exec((await readFile(marker, "utf8")).trim())?.[1];
    if (!link) return;
    const gitdir = resolve(root, link);
    const config = await readFile(join(gitdir, "config"), "utf8");
    const section = /^\s*\[ovnfs\][\t ]*\r?\n([^\[]*)/im.exec(config)?.[1];
    if (section !== undefined && /^\s*checkout\s*=\s*(\S+)\s*$/im.exec(section)?.[1] === name) return { root, gitdir };
  } catch { return; }
}

function hasRestrictiveBashPatterns(settings: SettingsReader): boolean {
  const rules = settings.rawValue({ segments: ["bash", "patterns"], definition: {} });
  return Array.isArray(rules) && rules.some(rule => {
    const entry = record(rule);
    const approval = typeof entry?.approval === "string" ? entry.approval.trim().toLowerCase() : undefined;
    return typeof entry?.match === "string" && !!entry.match.trim() && (approval === "deny" || approval === "prompt");
  });
}

function relativeBuilderTicket(input: Record<string, unknown>, cwd: string): Record<string, unknown> | undefined {
  const root = resolve(cwd);
  if (root === sep) return;
  const escaped = root.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  // Match a standalone path or the prefix of a path under this root, not
  // a sibling checkout, URL component, or suffix of some other path.
  const absolute = new RegExp(String.raw`(^|[\s"'\x60(\[{=,;|<>])` + escaped + String.raw`(?=$|[/\s"'\x60)\]},:;|<>])`, "g");
  function revise(item: Record<string, unknown>, key: "task" | "context" | "steps"): Record<string, unknown> {
    const before = item[key];
    if (typeof before === "string") {
      const after = before.replace(absolute, "$1.");
      if (after !== before) return { ...item, [key]: after };
    } else if (key === "steps" && Array.isArray(before)) {
      const after = before.map(step => typeof step === "string" ? step.replace(absolute, "$1.") : step);
      if (after.some((step, index) => step !== before[index])) return { ...item, steps: after };
    }
    return item;
  }

  const originalTasks = input.tasks;
  if (Array.isArray(originalTasks)) {
    const context = revise(input, "context");
    const tasks = originalTasks.map((item: Record<string, unknown>) => revise(revise(item, "task"), "steps"));
    if (tasks.some((item, index) => item !== originalTasks[index])) return { ...context, tasks };
    if (context !== input) return context;
  } else {
    const task = revise(revise(input, "task"), "steps");
    if (task !== input) return task;
  }
}

function relativeTarget(path: string): boolean {
  return !!path && !isAbsolute(path) && !path.startsWith("@/") && !/[\\:~\x00-\x1f\x7f]/.test(path) &&
    path.split("/").every(part => (part === "." || !/[. ]$/.test(part)) && !protectedSegment.test(part));
}

async function insideCheckout(canonicalRoot: string, authored: string): Promise<boolean> {
  const path = authored.trim();
  if (!relativeTarget(path)) return false;
  // Creation can name missing directories. Resolve the nearest existing ancestor,
  // but do not walk past a dangling symlink that native write could follow.
  for (let candidate = resolve(canonicalRoot, path); candidate !== canonicalRoot; candidate = dirname(candidate)) {
    try {
      await lstat(candidate);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
      return false;
    }
    const target = await realpath(candidate).catch(() => undefined);
    return target !== undefined && (target === canonicalRoot || relativeTarget(relative(canonicalRoot, target).split(sep).join("/")));
  }
  return true;
}

function normalizeScope(value: string): string {
  const trimmed = value.trim();
  const unquoted = trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"') ? trimmed.slice(1, -1) : trimmed;
  // Native path expansion normalizes these characters before resolving.
  return unquoted.replace(/[\u00a0\u2000-\u200a\u202f\u205f\u3000]/g, " ");
}

function splitScopes(value: string, separators: string): string[] {
  const parts: string[] = [];
  let start = 0;
  let braces = 0;
  for (let i = 0; i < value.length; i++) {
    const char = value[i]!;
    if (char === "{") braces++;
    else if (char === "}" && braces) braces--;
    else if (!braces && separators.includes(char)) {
      parts.push(value.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(value.slice(start));
  return parts;
}

function missingPath(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException).code;
  return code === "ENOENT" || code === "ENOTDIR";
}

// Existing targets only: native read can recover a missing filename by searching
// for a unique suffix elsewhere in the checkout or locating the approved plan.
async function existingTarget(root: string, path: string): Promise<"file" | "directory" | "missing" | "unsafe"> {
  if (!relativeTarget(path) || /^www\./i.test(path)) return "unsafe";
  const candidate = resolve(root, path);
  try {
    const canonical = await realpath(candidate);
    if (canonical !== root && !relativeTarget(relative(root, canonical).split(sep).join("/"))) return "unsafe";
    const info = await stat(canonical);
    return info.isFile() ? "file" : info.isDirectory() ? "directory" : "unsafe";
  } catch (error) {
    return missingPath(error) ? "missing" : "unsafe";
  }
}

// Native tools prefer literal filenames over selector or exclusion syntax,
// including the macOS filename variants tried during local path resolution.
async function noLiteralTarget(root: string, path: string): Promise<boolean> {
  const nfd = path.normalize("NFD");
  const variants = new Set([path, path.replace(/ (AM|PM)\./g, "\u202f$1."), nfd, path.replaceAll("'", "\u2019"), nfd.replaceAll("'", "\u2019")]);
  for (const candidate of variants) {
    try {
      await lstat(resolve(root, candidate));
      return false;
    } catch (error) {
      if (!missingPath(error) && (error as NodeJS.ErrnoException).code !== "ENAMETOOLONG") return false;
    }
  }
  return true;
}

function pathAndSelector(value: string, selector: RegExp): { path: string; ranged: boolean } | undefined {
  const colon = value.indexOf(":");
  if (colon < 0) return { path: value, ranged: false };
  if (!selector.test(value.slice(colon + 1))) return;
  return { path: value.slice(0, colon), ranged: true };
}

async function builderRead(root: string, input: Record<string, unknown>): Promise<string | undefined> {
  if (Object.keys(input).some(key => key !== "path") || typeof input.path !== "string" || pathControlChars.test(input.path)) return;
  const value = normalizeScope(input.path);
  const parsed = pathAndSelector(value, readSelector);
  // Accept a single real file and its line/display selector. Leave alternate
  // backends (queries, archive members, and fallback path lists) unavailable.
  if (parsed && !parsed.path.includes("?") && await existingTarget(root, parsed.path) === "file" &&
    (!parsed.ranged || await noLiteralTarget(root, value))) return value;
}

function searchPaths(raw: unknown): string[] | undefined {
  if (raw === undefined) return [];
  if (typeof raw === "string") {
    if (raw.trim().startsWith("[") && raw.trimEnd().endsWith("]")) {
      try {
        const parsed: unknown = JSON.parse(raw);
        if (Array.isArray(parsed) && parsed.every(entry => typeof entry === "string")) return parsed;
      } catch { /* A bracketed glob is not necessarily JSON. */ }
    }
    return [raw];
  }
  return Array.isArray(raw) && raw.every(entry => typeof entry === "string") ? raw : undefined;
}

function validSearchPattern(path: string, exclusion = false): boolean {
  // A brace is not a directory separator: the dot in "*.{ts,tsx}" is
  // internal to its segment. Still check alternatives for explicit protected
  // names and traversals; the native walk excludes indirect matches.
  return !!path && !isAbsolute(path) && !path.startsWith("@/") && !/^www\./i.test(path) &&
    !/["\\:~\x00-\x1f\x7f]/.test(path) &&
    path.split("/").every(segment => (segment === "." || !/[. ]$/.test(segment)) &&
      segment.split(/[{},]/).every(part => part !== ".." && (exclusion || !protectedSegment.test(part))));
}

async function searchTarget(root: string, value: string, glob: boolean): Promise<"file" | "walk" | "exclude" | undefined> {
  const parsed = glob ? { path: value, ranged: false } : pathAndSelector(value, grepSelector);
  if (!parsed) return;
  const { path, ranged } = parsed;
  if (path.startsWith("!") && !ranged && validSearchPattern(path.slice(1), true)) {
    // OMP classifies a leading ! as an exclusion only when the corresponding
    // literal path is missing.
    if (await noLiteralTarget(root, path)) return "exclude";
  }
  if (!validSearchPattern(path)) return;
  const exact = await existingTarget(root, path);
  if (exact === "unsafe") return;
  if (ranged && (exact !== "file" || !await noLiteralTarget(root, value))) return;
  if (!glob || !globChars.test(path)) {
    if (exact === "file") return "file";
    if (exact === "directory") return "walk";
  }
  if (!ranged && globChars.test(path)) {
    const prefix = path.slice(0, path.search(globChars));
    const base = prefix.slice(0, prefix.lastIndexOf("/") + 1) || ".";
    if (await existingTarget(root, base) === "directory") return "walk";
  }
}

async function builderSearch(root: string, input: Record<string, unknown>, glob: boolean): Promise<string[] | undefined> {
  if (input.paths !== undefined) return;
  let entries = searchPaths(input.path);
  if (!entries || entries.some(entry => pathControlChars.test(entry))) return;
  if (glob && input.pattern !== undefined) {
    if (typeof input.pattern !== "string" || pathControlChars.test(input.pattern)) return;
    const patterns = input.pattern.split(";").map(normalizeScope).filter(Boolean);
    if (patterns.length) {
      // Same as OMP's globSearchPath: a provided pattern is scoped under each
      // path. Reject standalone URLs, absolute paths, and traversals instead.
      if (!patterns.every(pattern => validSearchPattern(pattern))) return;
      const bases = entries.flatMap(entry => entry.split(";")).map(normalizeScope).filter(Boolean);
      entries = bases.length ? bases.flatMap(base => patterns.map(pattern => `${base.replace(/\/+$/, "")}/${pattern}`)) : patterns;
    }
  }
  const targets: string[] = [];
  let walk = false;
  let include = false;
  for (const authored of entries.length ? entries : ["."]) {
    const path = normalizeScope(authored);
    for (const part of splitScopes(path, ";").map(normalizeScope)) {
      const parsed = glob ? { path: part } : pathAndSelector(part, grepSelector);
      // Preserve spaces and commas in existing names and commas within line
      // selectors or brace globs. Otherwise handle OMP's flattened path lists.
      const split = splitScopes(parsed?.path ?? part, ", ").length > 1 &&
        (!parsed || await existingTarget(root, parsed.path) === "missing");
      const paths = split ? splitScopes(part, ", ").map(normalizeScope).filter(Boolean) : [part];
      if (!paths.length) return;
      for (const target of paths) {
        const scope = await searchTarget(root, target, glob);
        if (!scope) return;
        walk ||= scope === "walk";
        include ||= scope !== "exclude";
        targets.push(target);
      }
    }
  }
  if (!include) {
    targets.unshift(".");
    walk = true;
  }
  if (walk) {
    // The local native walkers do not follow descendant links. Exclusions are
    // applied before content search, including grep's gitignored-file probe.
    for (const exclusion of searchExclusions) {
      if (!await noLiteralTarget(root, exclusion)) return;
      targets.push(exclusion);
    }
  }
  return targets;
}

async function editTargets(input: Record<string, unknown>): Promise<string[]> {
  // Use the same native parsers as OMP, including move destinations and file
  // targets inside freeform patches. The edit grammar depends on the model.
  const { editInspect } = await import("@oh-my-pi/pi-natives");
  const modes = typeof input.path === "string" ? [Array.isArray(input.edits) ? "patch" : "replace"]
    : ["sloppy", "hashline", "apply_patch"];
  const targets = new Set<string>();
  const args = JSON.stringify(input);
  for (const mode of modes) {
    const info = editInspect(mode, args);
    for (const path of info.paths) targets.add(path);
    for (const { path, to } of info.fileOps) {
      targets.add(path);
      if (to !== undefined && to !== null) targets.add(to);
    }
  }
  return [...targets];
}

function blocked(reason: string): { block: true; reason: string } {
  return { block: true, reason };
}

export function installBuilders(pi: ExtensionAPI, allowed: (ctx: ExtensionContext) => boolean): void {
  const admitted = new Map<string, Set<number>>();
  let workspace: Promise<OvnfsWorkspace | undefined> | undefined;
  const clear = () => {
    admitted.clear();
    workspace = undefined;
  };
  pi.on("session_switch", clear);
  pi.on("session_clear", clear);
  pi.on("session_branch", clear);
  pi.on("session_tree", clear);
  pi.on("session_shutdown", clear);
  pi.on("tool_result", event => {
    if (event.toolName === "task" && admitted.has(event.toolCallId)) admitted.set(event.toolCallId, new Set());
  });

  const verifiedWorkspace = (ctx: ExtensionContext) => workspace ??= ovnfsWorkspace(ctx);

  pi.on("tool_call", async (event, ctx) => {
    const input = event.input as Record<string, unknown>;
    if (childBuilder(ctx)) {
      if (event.parentToolCallId !== undefined || !Object.hasOwn(tools, event.toolName) || !nativeTool(pi, event.toolName)) {
        return blocked("Use only the native tools allowed for this swarm builder.");
      }
      const checkout = await verifiedWorkspace(ctx);
      if (!checkout) return blocked(isolation);
      if (!models.some(([id]) => canonical(ctx.model, id))) return blocked(unavailable);
      if (containsSensitiveText(input)) return blocked("Do not pass secret references or credentials to a swarm builder tool.");
      const { root, gitdir } = checkout;
      if (event.toolName === "bash") {
        const { command, timeout } = input;
        if (Object.keys(input).some(key => !Object.hasOwn(checkFields, key)) ||
          typeof command !== "string" || !command.trim() || command.includes("\0") ||
          (timeout !== undefined && (typeof timeout !== "number" || !Number.isFinite(timeout) || timeout <= 0))) {
          return blocked("Run a finite local check with only a command and optional positive timeout; no services or PTY.");
        }
        const settings = await liveSettings(ctx.cwd);
        const authority = settings.grantAuthority?.();
        // OMP approves the replacement input, not the original shell text.
        // Do not hide explicit restrictions that would have matched that text.
        if (hasRestrictiveBashPatterns(settings) || (authority && hasRestrictiveBashPatterns(authority))) {
          return blocked("Builder shell checks are unavailable with explicit bash deny or prompt patterns.");
        }
        const wrapped = await isolatedCheck(root, gitdir, command);
        return wrapped ? { input: timeout === undefined ? { command: wrapped } : { command: wrapped, timeout } }
          : blocked("Builder shell checks require Linux Bubblewrap and /bin/bash. Use the native project tools instead.");
      }
      if (event.toolName === "read" || event.toolName === "grep" || event.toolName === "glob") {
        if (event.toolName === "read") {
          const path = await builderRead(root, input);
          if (!path) return blocked("Read a single existing, unprotected relative project file; put line ranges in its path.");
          return path === input.path ? undefined : { input: { path } };
        }
        const targets = await builderSearch(root, input, event.toolName === "glob");
        if (!targets) return blocked("Search existing, unprotected relative project scopes inside the isolated checkout.");
        const revised: Record<string, unknown> = { ...input, path: JSON.stringify(targets) };
        if (event.toolName === "glob") delete revised.pattern;
        return { input: revised };
      }
      if (event.toolName === "edit" || event.toolName === "write") {
        let targets: string[];
        if (event.toolName === "edit") {
          const settings = await liveSettings(ctx.cwd);
          if (process.env.PI_EDIT_VARIANT === "magic" ||
            settings.rawValue({ segments: ["edit", "mode"], definition: {} }) === "magic") {
            return blocked("Use a local edit mode; magic edit can dispatch to another model.");
          }
          targets = await editTargets(input);
        } else if (typeof input.path === "string") {
          const header = /^\[(?:([^]+)#[0-9a-f]{4}|([^#]+))\]$/i.exec(input.path.trimEnd());
          targets = [header ? (header[1] ?? header[2]!) : input.path];
        } else {
          targets = [];
        }
        if (!targets.length || !(await Promise.all(targets.map(path => insideCheckout(root, path)))).every(Boolean)) {
          return blocked("Builder edits require ordinary relative project paths inside the isolated checkout.");
        }
      }
      return;
    }
    if (event.toolName !== "task") return;
    let nested: unknown = input.tasks;
    if (typeof nested === "string") {
      // Core repairs JSON-string arrays at execution. Recognize them for refusal, never admission.
      try { nested = JSON.parse(nested); } catch { return; }
    }
    const batch = Array.isArray(nested);
    const items = batch ? nested as unknown[] : [input];
    if (!namesBuilder(input) && !items.some(namesBuilder)) return;
    if (ctx.agent.kind !== "main" || event.parentToolCallId !== undefined || !allowed(ctx) || !nativeTool(pi, "task")) {
      return blocked(optIn);
    }
    if (admitted.has(event.toolCallId)) return blocked("Use a fresh direct task call; an admitted builder call cannot be replayed.");
    if (batch && (!Array.isArray(input.tasks) || Object.keys(input).some(key => !Object.hasOwn(batchFields, key)))) {
      return blocked("Use a native builder-only batch with shared context and no top-level task overrides.");
    }
    if (!items.length || items.some(item => record(item)?.agent !== builder)) {
      return blocked("Use only swarm-builder items in a builder task call.");
    }
    if (items.some(item => Object.keys(record(item)!).some(key => !Object.hasOwn(itemFields, key)))) {
      return blocked("Omit custom model, effort, tool, schema, and other overrides from builder tasks.");
    }
    if (items.some(item => record(item)?.isolated !== true)) {
      return blocked("Set isolated: true explicitly on every builder task. Never retry without isolation.");
    }
    if (containsSensitiveText(input)) return blocked("Remove secret references and credentials from the builder ticket.");
    // Reserve before awaiting settings; don't let a repeated call or stale session populate the admission.
    const pending = new Set<number>();
    admitted.set(event.toolCallId, pending);
    if (!await workspacePolicy(ctx.cwd)) return blocked(isolation);
    if (!allowed(ctx) || admitted.get(event.toolCallId) !== pending) return blocked(optIn);
    if (!selectors(ctx).length) return blocked(unavailable);
    for (let index = 0; index < items.length; index++) pending.add(index);
    const revised = relativeBuilderTicket(input, ctx.cwd);
    if (revised) return { input: revised };
  });

  pi.on("before_subagent_spawn", async (event, ctx) => {
    if (event.agent !== builder) return;
    if (event.invocationKind !== "task" || ctx.agent.kind !== "main" || !allowed(ctx) ||
      event.parentToolCallId === undefined || event.itemIndex === undefined) return blocked(optIn);
    const pending = admitted.get(event.parentToolCallId);
    if (!pending?.delete(event.itemIndex)) return blocked(optIn);
    if (!await workspacePolicy(ctx.cwd)) return blocked(isolation);
    if (!allowed(ctx) || admitted.get(event.parentToolCallId) !== pending) return blocked(optIn);
    const model = selectors(ctx);
    return model.length ? { model } : blocked(unavailable);
  });

  pi.on("session_start", async (_event, ctx) => {
    if (!childBuilder(ctx)) return;
    const verified = await verifiedWorkspace(ctx);
    const native = new Set(pi.getAllTools().filter(tool => tool.sourceInfo.source === "builtin").map(tool => tool.name));
    const active = pi.getActiveTools();
    const scoped = verified ? active.filter(name => Object.hasOwn(tools, name) && native.has(name)) : [];
    if (scoped.length !== active.length) await pi.setActiveTools(scoped);
  });

  pi.on("before_provider_request", async (event, ctx) => {
    if (!childBuilder(ctx)) return;
    const payload = record(event.payload);
    // Abort native retry/authorization fallbacks; also erase the payload so a reroute cannot send the ticket.
    if (!payload || !models.some(([id]) => payload.model === id && canonical(ctx.model, id)) || !await verifiedWorkspace(ctx)) {
      ctx.abort();
      return {};
    }
    const wire = Array.isArray(payload.tools) ? payload.tools : [];
    const native = new Set(pi.getAllTools().filter(tool => tool.sourceInfo.source === "builtin").map(tool => tool.name));
    const scoped = wire.filter(tool => {
      const entry = record(tool);
      const name = record(entry?.function)?.name;
      return entry?.type === "function" && typeof name === "string" && Object.hasOwn(tools, name) && native.has(name);
    });
    const choice = record(record(payload.tool_choice)?.function)?.name;
    const invalidChoice = (typeof choice === "string" && !scoped.some(tool => record(record(tool)?.function)?.name === choice)) ||
      (!scoped.length && payload.tool_choice !== undefined);
    if ((payload.tools === undefined || (Array.isArray(payload.tools) && scoped.length === wire.length)) &&
      !invalidChoice && !extraProviderTools.some(key => key in payload)) return;
    const replacement: Record<string, unknown> = { ...payload, tools: scoped.length ? scoped : undefined };
    for (const field of extraProviderTools) delete replacement[field];
    if (invalidChoice) delete replacement.tool_choice;
    if (!scoped.length) delete replacement.parallel_tool_calls;
    return replacement;
  });
}
