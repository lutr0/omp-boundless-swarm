import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { Type } from "@sinclair/typebox";
import { runSwarm, validatePlan } from "./lib/swarm-engine";
import { createFeed, showFeed, type Feed } from "./lib/swarm-feed";
import { jevKey, routePost } from "./lib/swarm-jev";
import { installSwarmSafety } from "./lib/swarm-safety";
import { boundlessKey, openWorker, resolveWorker } from "./lib/swarm-worker";
import { Investigation } from "./lib/research";
import { followThrough, instructions, maxWaves, parseRequest, usage, type Request } from "./lib/request";
import { installScouts } from "./lib/scouts";

const STATUS = "swarm";
const FEED_ENTRY = "omp-boundless-swarm.feed";
const FEED_USAGE = "/swarm-feed [id] [--split]";
const MAIN_ONLY = "The Boundless swarm is only available to the main agent.";
const OPT_IN = "Use /swarm <goal> to explicitly request a Boundless swarm.";
const ABLITERATED_OPT_IN = "The abliterated model requires explicit operator opt-in: use /swarm --abliterated <goal>.";

type Ticket = {
  sessionId: string;
  prefix: string;
  request: Request;
  investigation: Investigation;
  feed?: Feed;
  waves: number;
  reviewed: number;
  failed: boolean;
};

const sourceId = Type.String({ pattern: "^S[1-9][0-9]{0,7}$" });
const research = Type.Object({
  scope: Type.Union([Type.Literal("public"), Type.Literal("project")]),
  question: Type.String({ minLength: 1, maxLength: 500, description: "Neutral, decision-changing question and acceptance criteria shared by this wave." }),
  sources: Type.Array(Type.Object({
    id: sourceId,
    anchor: Type.String({ minLength: 1, maxLength: 512, description: "Public primary URL or approved relative project path:line." }),
    excerpt: Type.String({ minLength: 1, maxLength: 2000, description: "One screened primary excerpt, not worker prose." }),
  }, { additionalProperties: false }), { minItems: 1, maxItems: 16, description: "Only new evidence; never reassign an existing source ID." }),
  challenge: Type.Optional(Type.String({ minLength: 1, maxLength: 500, description: "OMIT on first wave in each scope. Only for a subsequent persistent wave in that scope, supply a new objection and decisive check." })),
}, { additionalProperties: false });

function latestUserRequestedSwarm(ctx: ExtensionContext, prefix: string): boolean {
  const branch = ctx.sessionManager.getBranch();
  for (let i = branch.length - 1; i >= 0; i--) {
    const entry = branch[i];
    if (entry?.type !== "message" || entry.message.role !== "user") continue;
    const content = entry.message.content;
    if (typeof content === "string") return content.startsWith(prefix);
    const first = content[0];
    return first?.type === "text" && first.text.startsWith(prefix);
  }
  return false;
}

function lastFeed(ctx: ExtensionContext): string | undefined {
  const sessionId = ctx.sessionManager.getSessionId();
  const entries = ctx.sessionManager.getEntries();
  for (let i = entries.length - 1; i >= 0; i--) {
    const entry = entries[i];
    if (entry?.type !== "custom" || entry.customType !== FEED_ENTRY) continue;
    const data = entry.data as { sessionId?: unknown; feedId?: unknown } | undefined;
    if (data?.sessionId === sessionId && typeof data.feedId === "string") return data.feedId;
  }
}

async function reportCommand(ctx: ExtensionContext, message: string, level: "info" | "error"): Promise<void> {
  if (ctx.mode === "print") {
    await Bun.write(level === "error" ? Bun.stderr : Bun.stdout, `${message}\n`);
  } else if (ctx.mode !== "json" && ctx.hasUI) {
    ctx.ui.notify(message, level);
  } else if (level === "error") {
    await Bun.write(Bun.stderr, `${message}\n`);
  }
}

export default function swarm(pi: ExtensionAPI): void {
  const assertSafe = installSwarmSafety(pi);
  let consent: Ticket | undefined;
  let active: AbortController | undefined;

  function currentConsent(ctx: ExtensionContext) {
    const ticket = consent;
    if (ticket && ticket.sessionId === ctx.sessionManager.getSessionId() && latestUserRequestedSwarm(ctx, ticket.prefix)) {
      return ticket;
    }
  }
  installScouts(pi, ctx => {
    const ticket = currentConsent(ctx);
    return !!ticket && ticket.request.research && !ticket.failed && !active &&
      ticket.waves < (ticket.request.persistent ? maxWaves : 1);
  });

  // Reassess once per successful wave, not once per assistant message. An
  // unchanged result, failure, cancellation or a new user request ends the loop.
  pi.on("session_stop", (event, ctx) => {
    const ticket = currentConsent(ctx);
    const last = event.last_assistant_message;
    if (!ticket?.request.persistent || ticket.failed || event.signal.aborted || active ||
        last?.role !== "assistant" || last.stopReason !== "stop" ||
        ticket.waves === ticket.reviewed || ticket.waves >= maxWaves) return;
    ticket.reviewed = ticket.waves;
    return {
      continue: true,
      additionalContext: `Persistent swarm quality check. Respect all stop requests and limits. ${followThrough(maxWaves - ticket.waves)} If the work is already verified, finish concisely without repeating the report.`,
    };
  });
  pi.on("tool_call", (event, ctx) => {
    if (event.toolName !== "swarm") return;
    if (ctx.agent.kind !== "main") return { block: true, reason: MAIN_ONLY };
    const ticket = currentConsent(ctx);
    if (!ticket || ticket.failed || ticket.waves >= (ticket.request.persistent ? maxWaves : 1)) {
      return { block: true, reason: OPT_IN };
    }
  });

  function reset(ctx: ExtensionContext) {
    const ticket = consent;
    consent = undefined;
    active?.abort();
    ticket?.feed?.close();
    if (ctx.hasUI) ctx.ui.setStatus(STATUS, undefined);
  }
  pi.on("session_switch", (_event, ctx) => reset(ctx));
  pi.on("session_branch", (_event, ctx) => reset(ctx));
  pi.on("session_shutdown", (_event, ctx) => reset(ctx));

  // Register only in main sessions rather than changing any child's tool list.
  pi.on("session_start", (_event, session) => {
    if (session.agent.kind !== "main") return;
    pi.registerTool({
      name: "swarm",
      label: "Boundless swarm",
      description: `Only for ${usage}. Dispatch one scoped wave of tool-free Boundless workers. Research requires research.sources and member.sourceIds instead of packets; the first member synthesizes, the last independently challenges. Use only screened evidence; posts and focuses can reach TypeSafe unless open or project-only. Returns advisory conclusions, source references and feed ID.`,
      loadMode: "essential",
      deferrable: false,
      parameters: Type.Object({
        goal: Type.String({ minLength: 1, maxLength: 8000, description: "Screened shared goal and concrete success criteria." }),
        members: Type.Array(Type.Object({
          name: Type.String({ pattern: "^[A-Za-z][A-Za-z0-9]{0,31}$" }),
          focus: Type.String({ minLength: 1, maxLength: 300, description: "This member's independent assignment." }),
          packet: Type.Optional(Type.String({ maxLength: 24000, description: "Screened evidence for this member only." })),
          sourceIds: Type.Optional(Type.Array(sourceId, { minItems: 1, maxItems: 16, description: "Research only: cite same-scope source IDs assigned to this worker." })),
          model: Type.Optional(Type.Union([
            Type.Literal("deepseek"), Type.Literal("kimi"), Type.Literal("ergo"),
            Type.Literal("glm"), Type.Literal("qwen"), Type.Literal("abliterated"),
          ], { description: "Exact Boundless alias; defaults to deepseek. Use abliterated only when the operator passed --abliterated and this member needs it." })),
        }, { additionalProperties: false }), { minItems: 2, maxItems: 8 }),
        rounds: Type.Optional(Type.Integer({ minimum: 2, maximum: 4, description: "Defaults to 3." })),
        research: Type.Optional(research),
      }, { additionalProperties: false }),
      async execute(_toolCallId, plan, signal, onUpdate, ctx) {
        if (ctx.agent.kind !== "main") throw new Error(MAIN_ONLY);
        if (active) throw new Error("A swarm is already running in this OMP session.");
        const ticket = currentConsent(ctx);
        if (!ticket || ticket.failed) throw new Error(OPT_IN);
        const { sessionId, request } = ticket;
        const limit = request.persistent ? maxWaves : 1;
        if (ticket.waves >= limit) throw new Error(OPT_IN);
        signal?.throwIfAborted();
        assertSafe(plan);
        validatePlan(plan);
        if (request.research !== !!plan.research || (!request.research && plan.members.some(member => member.sourceIds))) {
          throw new Error(request.research ? "Provide research and member sourceIds for this request." : "Research requires /swarm --research.");
        }
        if (!request.abliterated && plan.members.some(member => member.model === "abliterated")) {
          throw new Error(ABLITERATED_OPT_IN);
        }
        if (!ctx.startAgent) throw new Error("This OMP session does not support Agent Hub jobs.");
        const prepared = plan.research && ticket.investigation.prepare(plan, plan.research);
        const directedOnly = request.open || plan.research?.scope === "project";
        const wave = ++ticket.waves;
        const controller = new AbortController();
        active = controller;
        const runSignal = signal ? AbortSignal.any([controller.signal, signal]) : controller.signal;
        let feed: Feed | undefined;
        let engineStarted = false;
        try {
          feed = ticket.feed ??= createFeed();
          const { id: feedId, emit } = feed;
          const notice = `Swarm feed: ${feedId}\nRead: /swarm-feed ${feedId}\nTail in Tern: /swarm-feed ${feedId} --split`;
          if (wave === 1) pi.appendEntry(FEED_ENTRY, { sessionId, feedId });
          if (ctx.hasUI) ctx.ui.setStatus(STATUS, `Swarm ${feedId}`);
          onUpdate?.({ content: [{ type: "text", text: notice }], details: { feedId } });

          runSignal.throwIfAborted();
          for (const member of plan.members) resolveWorker(ctx, member.model);
          const workerKey = await boundlessKey(ctx, runSignal);
          const routerKey = directedOnly ? undefined : await jevKey(ctx, runSignal);
          runSignal.throwIfAborted();
          if (prepared) emit({
            kind: "post", round: 0, from: `Wave ${wave}`,
            text: `${plan.research!.scope} · ${prepared.fresh} new excerpts · ${prepared.total} in scope · ${plan.research!.challenge ?? plan.research!.question}`,
          });
          engineStarted = true;
          const summary = await runSwarm(prepared?.plan ?? plan, {
            open: member => openWorker(ctx, member, workerKey, runSignal),
            directedOnly,
            route: (post, candidates, routeSignal) => {
              if (!routerKey) throw new Error("Public routing not authorized.");
              return routePost(post, candidates, routerKey, routeSignal);
            },
            emit,
          }, runSignal);
          runSignal.throwIfAborted();
          if (request.persistent) ctx.addAdditionalContext?.(followThrough(limit - wave));
          const text = [notice, prepared?.references, summary].filter(Boolean).join("\n\n");
          return { content: [{ type: "text", text }], details: { feedId, wave } };
        } catch (error) {
          ticket.failed = true;
          if (!feed) throw error;
          const cancelled = runSignal.aborted;
          const message = cancelled ? "Swarm cancelled." : error instanceof Error ? error.message : String(error);
          if (!cancelled || !engineStarted) feed.emit({ kind: "error", round: 0, from: "Swarm", text: message });
          throw new Error(`${message}\nSwarm feed: ${feed.id}`);
        } finally {
          try {
            if (ticket.failed || wave === limit) feed?.close();
          } finally {
            active = undefined;
            if (ctx.hasUI && ctx.sessionManager.getSessionId() === sessionId) ctx.ui.setStatus(STATUS, undefined);
          }
        }
      },
    });
  });

  pi.registerCommand("swarm", {
    description: `Run a review or evidence-driven research swarm: ${usage}`,
    handler: async (rawArgs, ctx) => {
      const headless = ctx.mode === "print" || ctx.mode === "json";
      const refuse = (message: string) => reportCommand(ctx, message, "error");
      if (ctx.agent.kind !== "main") return refuse(MAIN_ONLY);
      if (process.env.PI_TOOL_CALL_ID || process.env.PI_TOOL_BRIDGE_SESSION) return refuse(OPT_IN);
      const request = parseRequest(rawArgs);
      if (!request) return refuse(`Usage: ${usage}`);
      // Stdin and files also reach prompt(). Require the explicit final print
      // flag and command pair, never a matching value elsewhere in argv.
      if (headless) {
        const argv = process.argv;
        const printFlag = argv.at(-2);
        if ((printFlag !== "-p" && printFlag !== "--print") || argv.at(-1) !== `/swarm ${rawArgs}` ||
          argv.includes("--", 2)) return refuse(OPT_IN);
      }
      if (!ctx.isIdle() || consent) return refuse("Wait for the current OMP turn before running /swarm.");

      // Authorization belongs to this one native command and its delivered user
      // message, not to arbitrary text expanded by another command or later replay.
      const ticket: Ticket = {
        sessionId: ctx.sessionManager.getSessionId(),
        prefix: `Boundless swarm request: ${crypto.randomUUID()}\n`,
        request, investigation: new Investigation(), waves: 0, reviewed: 0, failed: false,
      };
      consent = ticket;
      try {
        await pi.sendUserMessage(`${ticket.prefix}${request.goal}\n\n${instructions(request)}`);
      } finally {
        if (consent === ticket) consent = undefined;
        ticket.feed?.close();
      }
    },
  });

  pi.registerCommand("swarm-feed", {
    description: `Read a local swarm feed or tail it in a Tern split: ${FEED_USAGE}`,
    handler: async (rawArgs, ctx) => {
      if (ctx.agent.kind !== "main") return reportCommand(ctx, MAIN_ONLY, "error");
      const args = rawArgs.trim().split(/\s+/).filter(Boolean);
      const split = args.at(-1) === "--split";
      if (split) args.pop();
      const [id] = args;
      if (args.length > 1 || id?.startsWith("-")) return reportCommand(ctx, `Usage: ${FEED_USAGE}`, "error");
      const feedId = id ?? lastFeed(ctx);
      if (!feedId) return reportCommand(ctx, "No swarm feed in this session. Pass a feed ID or run /swarm <goal>.", "error");
      try {
        await reportCommand(ctx, await showFeed(feedId, split), "info");
      } catch (error) {
        await reportCommand(ctx, error instanceof Error ? error.message : String(error), "error");
      }
    },
  });
}
