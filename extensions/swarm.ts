import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { Type } from "@sinclair/typebox";
import { runSwarm, validatePlan } from "./lib/swarm-engine";
import { createFeed, openBoard, showFeed, type Feed } from "./lib/swarm-feed";
import { createDecision } from "./lib/decision";
import { delivered, explicitPrint, fromBridge, installKeyword, type Activation } from "./lib/activation";
import { Activity, installActivity } from "./lib/activity";
import { enterMode, hasDriver, verificationArgs, verify } from "./lib/control";
import { installBuilders } from "./lib/builders";
import { installCheckpoints, lastCheckpoint, type Handoff } from "./lib/checkpoints";
import { installSwarmSafety } from "./lib/swarm-safety";
import { boundlessKey, openWorker, resolveWorker } from "./lib/swarm-worker";
import { Investigation } from "./lib/research";
import { followThrough, instructions, parseRequest, usage, type Request } from "./lib/request";
import { installScouts } from "./lib/scouts";

const STATUS = "swarm";
const FEED_ENTRY = "omp-boundless-swarm.feed";
const FEED_USAGE = "/swarm-feed [id] [--split | --board]";
const MAIN_ONLY = "The Boundless swarm is only available to the main agent.";
const OPT_IN = "Use /swarm <goal> to explicitly request a Boundless swarm.";
const ABLITERATED_OPT_IN = "The abliterated model requires explicit operator opt-in: use /swarm --abliterated <goal>.";
const BLOCKED = "This swarm has a blocked checkpoint; no further dispatches are allowed.";

type Ticket = {
  sessionId: string;
  activation: Activation;
  request: Request;
  investigation: Investigation;
  handoff: Handoff;
  feed?: Feed;
  activity?: Activity;
  waves: number;
  reviewed: number;
  failed: boolean;
  lifetime: AbortController;
  deadline: number;
  timer?: ReturnType<ExtensionContext["setTimeout"]>;
  argv?: string[];
  repairs: number;
  repairProgress: boolean;
  verified: boolean;
  delivered?: boolean;
};

type TaskOutcome = {
  isolated?: boolean;
  aborted?: boolean;
  exitCode: number;
  output?: string;
  stderr?: string;
  error?: string;
  abortReason?: string;
  handedOffJobs?: { label: string }[];
};

function dispatchRefusal(ticket: Ticket | undefined): string | undefined {
  if (!ticket || ticket.failed) return OPT_IN;
  if (ticket.handoff.current?.verdict === "blocked") return BLOCKED;
}

function appliedTaskPatch(details: unknown, content: readonly { type: string; text?: string }[]): boolean {
  const results = (details as { results?: TaskOutcome[] } | undefined)?.results;
  if (!results?.some(result => result.isolated && !result.aborted && result.exitCode === 0 && !result.error)) return false;
  // OMP 19.8.6 reports integration in the native merge summary, not in
  // hasRootChanges. Worker text is inlined, so a worker can quote that tag.
  const tag = "<merge-summary>";
  if (results.some(result => result.output?.includes(tag) || result.stderr?.includes(tag) ||
      result.error?.includes(tag) || result.abortReason?.includes(tag) ||
      result.handedOffJobs?.some(job => job.label.includes(tag)))) return false;
  return content.some(part => part.type === "text" &&
    /<merge-summary>\s*(?:Applied patches: yes|Merged branch: \S+)[ \t]*(?:\r?\n|<\/merge-summary>)/.test(part.text ?? ""));
}

const sourceId = Type.String({ pattern: "^S[1-9][0-9]{0,7}$" });
const research = Type.Object({
  scope: Type.Union([Type.Literal("public"), Type.Literal("project")]),
  question: Type.String({ minLength: 1, description: "Neutral, decision-changing question and acceptance criteria shared by this wave." }),
  sources: Type.Array(Type.Object({
    id: sourceId,
    anchor: Type.String({ minLength: 1, description: "Public primary URL or approved relative project path:line." }),
    excerpt: Type.String({ minLength: 1, description: "One screened primary excerpt, not worker prose." }),
  }, { additionalProperties: false }), { minItems: 1, description: "Only new evidence; never reassign an existing source ID." }),
  challenge: Type.Optional(Type.String({ minLength: 1, description: "OMIT on first wave in each scope. Only for a subsequent persistent wave in that scope, supply a new objection and decisive check." })),
}, { additionalProperties: false });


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
  let directCommand: string | undefined;

  function currentConsent(ctx: ExtensionContext) {
    const ticket = consent;
    if (ticket && ticket.sessionId === ctx.sessionManager.getSessionId() && delivered(ctx, ticket.activation)) return ticket;
  }

  function finish(ctx: ExtensionContext, ticket: Ticket, cancelled = false) {
    if (consent !== ticket) return;
    consent = undefined;
    if (ticket.timer) ctx.clearTimer(ticket.timer);
    ticket.lifetime.abort();
    active?.abort();
    ticket.activity?.stop(cancelled);
    const failed = ticket.failed || ticket.handoff.current?.verdict === "blocked" || (ticket.request.verify && !ticket.verified) ||
      ticket.activity?.pending || ticket.activity?.failed;
    ticket.feed?.close(cancelled ? "cancelled" : failed ? "failed" : "complete");
    if (ctx.hasUI) ctx.ui.setStatus(STATUS, undefined);
  }

  function begin(ctx: ExtensionContext, activation: Activation, request: Request, argv?: string[], handoff: Handoff = {}) {
    if (consent || active) return false;
    const duration = request.minutes ? request.minutes * 60_000 : Infinity;
    const ticket: Ticket = {
      sessionId: ctx.sessionManager.getSessionId(), activation, request, argv, handoff,
      investigation: new Investigation(), waves: 0, reviewed: 0, failed: false,
      deadline: Date.now() + duration, lifetime: new AbortController(), repairs: 0, repairProgress: false, verified: false,
    };
    consent = ticket;
    if (Number.isFinite(duration)) ticket.timer = ctx.setTimeout(() => {
      if (ticket !== consent) return;
      const ownsTurn = currentConsent(ctx) === ticket;
      ticket.feed?.emit({ kind: "error", round: 0, from: "Swarm", text: "Swarm time limit reached." });
      finish(ctx, ticket, true);
      if (ownsTurn && !ctx.isIdle()) ctx.abort();
    }, duration);
    return true;
  }

  function feedFor(ctx: ExtensionContext, ticket: Ticket) {
    if (ticket.feed) return ticket.feed;
    const feed = ticket.feed = createFeed();
    pi.appendEntry(FEED_ENTRY, { sessionId: ticket.sessionId, feedId: feed.id });
    const { request } = ticket;
    feed.emit({ kind: "state", from: "Swarm", round: 0, state: "running",
      text: [ticket.activation.kind, request.research ? "research" : "review", request.readOnly || ticket.activation.kind === "ratchet" ? "read only" : "automatic team", request.minutes && `${request.minutes} min`].filter(Boolean).join(" · ") });
    if (ctx.hasUI) ctx.ui.setStatus(STATUS, `Swarm · ${feed.id.slice(0, 8)}`);
    if (request.board || (process.env.OMP_SWARM_BOARD === "auto" && process.env.TERN_PANE)) {
      void openBoard(feed.id).catch(error => {
        if (consent === ticket) void reportCommand(ctx, `Board unavailable: ${error.message}. Use /swarm-feed ${feed.id}`, "error");
      });
    }
    return feed;
  }

  // Queued and steered user turns run this hook too, including when their
  // text matches the old keyword. Revoke before considering a fresh opt-in.
  pi.on("before_agent_start", (event, ctx) => {
    if (event.reason === "prompt" && consent?.activation.kind === "keyword") finish(ctx, consent, true);
  });
  installKeyword(pi, begin);
  installScouts(pi, ctx => {
    const ticket = currentConsent(ctx);
    return !!ticket && !dispatchRefusal(ticket) && ticket.request.research && !active && ticket.waves < ticket.request.waves;
  });
  installBuilders(pi, ctx => {
    const ticket = currentConsent(ctx);
    return !!ticket && !dispatchRefusal(ticket) && ticket.activation.kind !== "ratchet" && !ticket.request.readOnly &&
      ctx.sessionModes?.getState().plan.status !== "active" && !active;
  });
  installCheckpoints(pi, ctx => {
    const ticket = currentConsent(ctx);
    return ctx.agent.kind === "main" && ticket?.request.persistent && !ticket.failed && !active ? ticket : undefined;
  });
  installActivity(pi, ctx => ctx.agent.kind === "main" ? consent?.activity : undefined);

  pi.on("message_start", (event, ctx) => {
    const ticket = consent;
    if (ticket?.activation.kind !== "command" || ticket.delivered || event.message.role !== "user" ||
        ctx.sessionManager.getSessionId() !== ticket.sessionId) return;
    const first = typeof event.message.content === "string" ? event.message.content : event.message.content[0];
    const text = typeof first === "string" ? first : first?.type === "text" ? first.text : undefined;
    if (text?.startsWith(ticket.activation.text)) ticket.delivered = true;
  });

  pi.on("session_stop", async (event, ctx) => {
    const ticket = currentConsent(ctx);
    if (!ticket) {
      if (consent && consent.activation.kind !== "command") finish(ctx, consent, true);
      return;
    }
    const last = event.last_assistant_message;
    const interrupted = event.signal.aborted || last?.role !== "assistant" || last.stopReason !== "stop";
    const { request } = ticket;
    ticket.activity?.refresh();
    if (interrupted || ticket.failed || active || ctx.hasPendingMessages() || ticket.activity?.pending || hasDriver(ctx)) {
      if (ticket.activation.kind !== "command" || interrupted) finish(ctx, ticket, interrupted);
      return;
    }
    // Only one reconsideration per completed wave. OMP goal/loop, queued
    // human input, aborts and unjoined workers always take precedence.
    if (request.persistent && !request.goalMode && ticket.handoff.current?.verdict !== "blocked" &&
        ticket.waves > ticket.reviewed && ticket.waves < request.waves) {
      ticket.reviewed = ticket.waves;
      ticket.feed?.emit({ kind: "state", state: "review", from: "Swarm", round: 0, wave: ticket.waves, text: "Testing the strongest objection" });
      return {
        continue: true,
        additionalContext: `Persistent swarm quality check. Respect stop requests and limits. ${followThrough(request.waves - ticket.waves)} If verified, finish without repeating the report.`,
      };
    }
    if (ticket.argv && !ticket.verified) {
      const feed = feedFor(ctx, ticket);
      feed.emit({ kind: "state", state: "running", from: "Swarm", round: 0, text: "Running operator check" });
      const signal = AbortSignal.any([event.signal, ticket.lifetime.signal]);
      const result = await verify(pi, ctx.cwd, ticket.argv, signal, ticket.deadline - Date.now());
      if (signal.aborted || currentConsent(ctx) !== ticket) return;
      ticket.verified = result.passed;
      const canRepair = result.repair && !request.readOnly && ctx.sessionModes?.getState().plan.status !== "active" &&
        !dispatchRefusal(ticket) && !ctx.hasPendingMessages();
      const stalled = canRepair && ticket.repairs > 0 && !ticket.repairProgress;
      const message = stalled
        ? `${result.message} Swarm stopped unverified: the check still failed without repair progress.`
        : result.message;
      feed.emit({ kind: result.passed ? "post" : "error", from: "Swarm", round: 0, text: message });
      if (canRepair && !stalled) {
        ticket.repairProgress = false;
        ticket.repairs++;
        return { continue: true, additionalContext: `${message} Repair attempt ${ticket.repairs}. Inspect the changed behavior and fix the cause within scope. Do not alter the check. Stop on a real blocker.` };
      }
      await reportCommand(ctx, message, result.passed ? "info" : "error");
    }
    finish(ctx, ticket);
  });

  pi.on("tool_result", (event, ctx) => {
    const { toolName } = event;
    if (event.isError || ctx.agent.kind !== "main" || (toolName !== "edit" && toolName !== "write" && toolName !== "task")) return;
    const ticket = currentConsent(ctx);
    if (!ticket?.repairs || ticket.repairProgress || !pi.getAllTools().some(tool => tool.name === toolName && tool.sourceInfo.source === "builtin")) return;
    if (toolName === "task" && !appliedTaskPatch(event.details, event.content)) return;
    ticket.repairProgress = true;
  });

  pi.on("tool_call", (event, ctx) => {
    if (event.toolName === "task" && ctx.agent.kind === "main") {
      const items = Array.isArray(event.input.tasks) ? event.input.tasks : [event.input];
      if (!items.some(item => typeof item?.agent === "string" && /^swarm-(builder|project|web)$/.test(item.agent))) return;
      const ticket = currentConsent(ctx);
      const reason = dispatchRefusal(ticket);
      if (!ticket || reason) return { block: true, reason: reason ?? OPT_IN };
      const activity = ticket.activity ??= new Activity(ctx, feedFor(ctx, ticket));
      if (!activity.admit(event.toolCallId)) return { block: true, reason: "Duplicate swarm dispatch." };
      return;
    }
    if (event.toolName !== "swarm") return;
    if (ctx.agent.kind !== "main") return { block: true, reason: MAIN_ONLY };
    const ticket = currentConsent(ctx);
    const reason = dispatchRefusal(ticket);
    if (!ticket || reason || ticket.waves >= ticket.request.waves) return { block: true, reason: reason ?? OPT_IN };
  });

  function reset(ctx: ExtensionContext) {
    if (consent) finish(ctx, consent, true);
  }
  pi.on("session_switch", (_event, ctx) => reset(ctx));
  pi.on("session_branch", (_event, ctx) => reset(ctx));
  pi.on("session_tree", (_event, ctx) => reset(ctx));
  pi.on("session_clear", (_event, ctx) => reset(ctx));
  pi.on("session_shutdown", (_event, ctx) => reset(ctx));
  pi.on("input", (event, ctx) => {
    directCommand = event.source !== "extension" && ctx.agent.kind === "main" && ctx.isIdle()
      ? /^\/swarm\s+([\s\S]+)$/.exec(event.text.trim())?.[1] : undefined;
    if (event.source !== "extension" && consent && (ctx.isIdle() || consent.activation.kind === "keyword") &&
        !/^\/swarm-feed(?:\s|$)/.test(event.text.trimStart())) reset(ctx);
  });

  // Register only in main sessions rather than changing any child's tool list.
  pi.on("session_start", (_event, session) => {
    if (session.agent.kind !== "main") return;
    pi.registerTool({
      name: "swarm",
      label: "Boundless swarm",
      description: `Only for an active swarm keyword or ${usage}. Dispatch tool-free Boundless reviewers. Automatically dispatch separate native task swarm-builder with isolated:true for requested implementation unless read-only. Research requires research.sources and member.sourceIds instead of packets; the last member independently challenges. Screen evidence; posts and focuses can reach the configured decision provider unless open or project-only. Returns advisory conclusions, sources and feed ID.`,
      loadMode: "essential",
      deferrable: false,
      parameters: Type.Object({
        goal: Type.String({ minLength: 1, description: "Screened shared goal and concrete success criteria." }),
        members: Type.Array(Type.Object({
          name: Type.String({ pattern: "^[A-Za-z][A-Za-z0-9]{0,31}$" }),
          focus: Type.String({ minLength: 1, description: "This member's independent assignment." }),
          packet: Type.Optional(Type.String({ description: "Screened evidence for this member only." })),
          sourceIds: Type.Optional(Type.Array(sourceId, { minItems: 1, description: "Research only: cite same-scope source IDs assigned to this worker." })),
          model: Type.Optional(Type.Union([
            Type.Literal("deepseek"), Type.Literal("kimi"), Type.Literal("ergo"),
            Type.Literal("glm"), Type.Literal("qwen"), Type.Literal("abliterated"),
          ], { description: "Exact Boundless alias; defaults to deepseek. Use abliterated only when the operator passed --abliterated and this member needs it." })),
        }, { additionalProperties: false }), { minItems: 2, maxItems: 8 }),
        rounds: Type.Optional(Type.Integer({ minimum: 1, description: "Defaults to 3. Stops earlier when no one has new messages." })),
        research: Type.Optional(research),
      }, { additionalProperties: false }),
      async execute(_toolCallId, plan, signal, onUpdate, ctx) {
        if (ctx.agent.kind !== "main") throw new Error(MAIN_ONLY);
        if (active) throw new Error("A swarm is already running in this OMP session.");
        const ticket = currentConsent(ctx);
        const reason = dispatchRefusal(ticket);
        if (!ticket || reason) throw new Error(reason ?? OPT_IN);
        const { request } = ticket;
        const limit = request.waves;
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
        const runSignal = AbortSignal.any([controller.signal, ticket.lifetime.signal, ...(signal ? [signal] : [])]);
        let feed: Feed | undefined;
        let engineStarted = false;
        try {
          feed = feedFor(ctx, ticket);
          const { id: feedId, emit: record } = feed;
          const emit: Feed["emit"] = event => record({ ...event, wave });
          const notice = `Swarm feed: ${feedId}\nRead: /swarm-feed ${feedId}\nTern board: /swarm-feed ${feedId} --board`;
          const progress = Number.isFinite(limit) ? `${wave}/${limit}` : `${wave}`;
          if (ctx.hasUI) ctx.ui.setStatus(STATUS, `Swarm · wave ${progress} · ${plan.members.length} reviewers`);
          onUpdate?.({ content: [{ type: "text", text: notice }], details: { feedId } });

          runSignal.throwIfAborted();
          for (const member of plan.members) resolveWorker(ctx, member.model);
          const workerKey = await boundlessKey(ctx, runSignal);
          const decision = await createDecision(ctx, directedOnly, runSignal);
          runSignal.throwIfAborted();
          emit({ kind: "state", state: "running", from: "Swarm", round: 0, text: `Wave ${progress} · ${decision.label}` });
          if (prepared) emit({
            kind: "post", round: 0, from: `Wave ${wave}`,
            text: `${plan.research!.scope} · ${prepared.fresh} new excerpts · ${prepared.total} in scope · ${plan.research!.challenge ?? plan.research!.question}`,
          });
          engineStarted = true;
          const summary = await runSwarm(prepared?.plan ?? plan, {
            open: member => openWorker(ctx, member, workerKey, runSignal),
            directedOnly: decision.directedOnly,
            route: decision.route,
            emit, state: emit,
          }, runSignal);
          runSignal.throwIfAborted();
          if (request.persistent && plan.research) {
            ticket.handoff.sources = new Map(plan.research.sources.map(source => [source.id, source.anchor]));
            ctx.addAdditionalContext?.(followThrough(limit - wave));
          }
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
          active = undefined;
          if (consent === ticket && ctx.hasUI) ctx.ui.setStatus(STATUS, `Swarm · ${ticket.failed ? "failed" : "reviewing"} · wave ${wave}`);
        }
      },
    });
  });

  pi.registerCommand("swarm", {
    description: `Review, investigate or implement: ${usage}`,
    handler: async (rawArgs, ctx) => {
      const headless = ctx.mode === "print" || ctx.mode === "json";
      const refuse = (message: string) => reportCommand(ctx, message, "error");
      if (ctx.agent.kind !== "main") return refuse(MAIN_ONLY);
      if (fromBridge() || (headless && !explicitPrint(`/swarm ${rawArgs}`))) return refuse(OPT_IN);
      const direct = directCommand === rawArgs;
      directCommand = undefined;
      const request = parseRequest(rawArgs);
      if (!request) return refuse(`Usage: ${usage}`);
      if (!headless && !direct) return refuse("Submit /swarm directly from the composer.");
      if (ctx.sessionModes?.getState().plan.status === "active") request.readOnly = true;
      if (!ctx.isIdle() || consent || active) return refuse("Wait for the current OMP turn before running /swarm.");
      const tools = pi.getActiveTools();
      const previous = request.resume ? lastCheckpoint(ctx) : undefined;
      if (request.resume && !previous) return refuse("No saved swarm comparison on this session branch.");
      let argv: string[] | undefined;
      try {
        argv = verificationArgs(request);
      } catch (error) {
        return refuse(error instanceof Error ? error.message : "Could not configure operator verification.");
      }
      const activation: Activation = { kind: "command", text: `Boundless swarm request: ${crypto.randomUUID()}\n` };
      if (!begin(ctx, activation, request, argv, { previous })) return refuse("A swarm is already running.");
      const ticket = consent!;
      let rollbackGoal: (() => Promise<void>) | undefined;
      try {
        if (request.board || request.verify) feedFor(ctx, ticket);
        rollbackGoal = await enterMode(ctx, request);
        ticket.lifetime.signal.throwIfAborted();
        await pi.sendUserMessage(`${activation.text}${request.goal}\n\n${instructions(request, tools)}`);
      } catch (error) {
        ticket.failed = true;
        let message = error instanceof Error ? error.message : "Could not start swarm mode.";
        if (rollbackGoal && !ticket.delivered && !delivered(ctx, activation)) {
          try {
            await rollbackGoal();
          } catch (rollbackError) {
            message += ` Could not drop the unstarted swarm goal: ${rollbackError instanceof Error ? rollbackError.message : String(rollbackError)}`;
          }
        }
        return refuse(message);
      } finally {
        finish(ctx, ticket);
      }
    },
  });

  pi.registerCommand("swarm-feed", {
    description: `Read a local swarm feed or tail it in a Tern split: ${FEED_USAGE}`,
    handler: async (rawArgs, ctx) => {
      if (ctx.agent.kind !== "main") return reportCommand(ctx, MAIN_ONLY, "error");
      const args = rawArgs.trim().split(/\s+/).filter(Boolean);
      const split = args.at(-1) === "--split";
      const board = args.at(-1) === "--board";
      if (split || board) args.pop();
      const [id] = args;
      if (args.length > 1 || id?.startsWith("-")) return reportCommand(ctx, `Usage: ${FEED_USAGE}`, "error");
      const feedId = id ?? lastFeed(ctx);
      if (!feedId) return reportCommand(ctx, "No swarm feed in this session. Pass a feed ID or run /swarm <goal>.", "error");
      try {
        await reportCommand(ctx, await (board ? openBoard(feedId) : showFeed(feedId, split)), "info");
      } catch (error) {
        await reportCommand(ctx, error instanceof Error ? error.message : String(error), "error");
      }
    },
  });
}
