import type { UserMessage } from "@oh-my-pi/pi-ai";
import type { ComposerDecoration, ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { instructions, parseRequest, type Request } from "./request";

// Match ordinary lowercase prose, not paths, identifiers, markup or quoted code.
const word = /(?<![\p{L}\p{N}_./\\@#-])(?<!::)swarm(?![\p{L}\p{N}_/\\(-]|\.[\p{L}\p{N}_-])/gu;
const inline = /(`+)[\s\S]*?\1|<([a-zA-Z][\w-]*)\b[^>]*>[\s\S]*?<\/\2\s*>|<[^>]*>|\b[a-z]+:\/\/\S+|\[[^\]]*\]\([^)]*\)/g;
const indented = /^(?: {4}| {0,3}\t)/;
const blank = (value: string) => " ".repeat(value.length);
const gradient = { stops: ["#ffb74a", "#ffc874", "#41d7b2", "#67c7ff", "#afa1ff"], periodMs: 1800 };

export function swarmRanges(text: string): ComposerDecoration[] {
  if (!text.includes("swarm") || /^\s*[/!]/.test(text)) return [];
  let fence = "";
  const prose = text.split("\n").map(line => {
    if (indented.test(line)) return blank(line);
    if (fence) {
      const close = line.trim();
      if (close.startsWith(fence) && !close.split(fence[0]).join("")) fence = "";
      return blank(line);
    }
    const open = /^\s*(`{3,}|~{3,})/.exec(line);
    if (open) fence = open[1];
    return fence || /^\s*>/.test(line) ? blank(line) : line;
  }).join("\n").replace(inline, blank);
  return Array.from(prose.matchAll(word), match => ({
    from: match.index, to: match.index + 5, s: "accent", fx: "shimmer", gradient,
  }));
}

export function explicitPrint(text: string, argv = process.argv): boolean {
  return ["-p", "--print"].includes(argv.at(-2) ?? "") && argv.at(-1) === text && !argv.includes("--", 2);
}

export function fromBridge(): boolean {
  return !!(process.env.PI_TOOL_CALL_ID || process.env.PI_TOOL_BRIDGE_SESSION);
}

export type Activation = { kind: "command" | "keyword" | "ratchet"; text: string };

// OMP also uses steering for agent-to-agent IRC. Only a native operator
// interjection continues the original grant; a follow-up starts a new turn.
export function operatorSteer(message: UserMessage): boolean {
  return message.steering === true && message.attribution === "user" && !message.synthetic;
}

export function delivered(ctx: ExtensionContext, activation: Activation): boolean {
  const branch = ctx.sessionManager.getBranch();
  for (let i = branch.length - 1; i >= 0; i--) {
    const entry = branch[i];
    if (entry?.type === "reset_boundary") return false;
    if (entry?.type !== "message") continue;
    const message = entry.message;
    if (message.role !== "user" && !(activation.kind === "ratchet" && message.role === "developer")) continue;
    if (activation.kind !== "ratchet" && message.role === "user" && operatorSteer(message)) continue;
    const first = typeof message.content === "string" ? message.content : message.content[0];
    const text = typeof first === "string" ? first : first?.type === "text" ? first.text : undefined;
    return activation.kind === "command" ? !!text?.startsWith(activation.text) : text === activation.text;
  }
  return false;
}

// Mirroring native keywords with a hidden notice keeps the original prompt,
// including attachments and other native keywords. Never parse flags in prose.
export function installKeyword(pi: ExtensionAPI, begin: (ctx: ExtensionContext, activation: Activation, request: Request) => boolean): void {
  let pending: { id: string; text: string; ratchet: boolean } | undefined;
  let printed = false;
  let remove: (() => void) | undefined;
  pi.on("session_start", (_event, ctx) => {
    if (ctx.agent.kind === "main" && process.env.OMP_SWARM_KEYWORD !== "off") {
      remove?.();
      remove = ctx.ui.composer?.addDecorator(swarmRanges);
    }
  });
  pi.on("session_shutdown", () => { remove?.(); pending = undefined; });
  pi.on("input", (event, ctx) => {
    pending = undefined;
    if (event.source === "extension" || ctx.agent.kind !== "main" || !ctx.isIdle() || fromBridge()) return;
    const ratchet = /^\s*\/ratchet\s+swarm\s+\S/.test(event.text);
    if (ratchet || swarmRanges(event.text).length) {
      pending = { id: ctx.sessionManager.getSessionId(), text: event.text.trim(), ratchet };
    }
  });
  pi.on("before_agent_start", (event, ctx) => {
    const input = pending;
    pending = undefined;
    if (event.reason !== "prompt" || ctx.agent.kind !== "main" || fromBridge() || process.env.OMP_SWARM_KEYWORD === "off") return;
    const text = event.prompt;
    const ratchet = !!input?.ratchet;
    if (input && input.id === ctx.sessionManager.getSessionId()) {
      if (ratchet ? !text.includes(`<ratchet-request>\n${input.text.replace(/^\/ratchet\s+/, "")}\n</ratchet-request>`) : text !== input.text) return;
    } else {
      if (printed || (ctx.mode !== "print" && ctx.mode !== "json") || !explicitPrint(text) || !swarmRanges(text).length) return;
      printed = true;
    }
    const tools = pi.getActiveTools();
    if (!tools.includes("swarm")) return;
    const request = parseRequest(`-- ${text}`)!;
    request.readOnly = ctx.sessionModes?.getState().plan.status === "active";
    if (!begin(ctx, { kind: ratchet ? "ratchet" : "keyword", text }, request)) return;
    return { message: {
      customType: "swarm-notice", attribution: "user" as const, display: false,
      content: `Swarm keyword: if the user only mentions the feature or declines delegation, do not dispatch. Otherwise:\n${instructions(request, tools, ratchet)}`,
    } };
  });
}
