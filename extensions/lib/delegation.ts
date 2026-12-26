// An orchestration policy, not a shell sandbox. Account at tool admission,
// including calls batched in one turn, rather than counting assistant turns.
const investigation = /^(read|find|grep|glob|web_search|ast_grep|lsp)$/;
const coordination = /^(agent|proc|help|skill|omp):\/\/|^git:\/\/(?:status|diff(?:\/[^;?]*)?)(?:\?|$)/;
const setup = /^(?:pwd|recall --help|git(?: -C [\w./-]+)? (?:status|diff|rev-parse)(?: (?:--(?:short|branch|porcelain|stat|cached|staged|name-only|name-status|show-toplevel|abbrev-ref|verify|quiet)?|-s|-b|[\w./@][\w./~@{}^:+-]*))*)$/;
const fetchRemote = /^git(?: -C [\w./-]+)?(?: -c protocol\.version=0)? fetch(?: origin)?$/;
const check = /^(?:(?:bun|npm|pnpm|yarn|deno)(?: run)? (?:test|check|typecheck|lint)|(?:cargo|go) test|(?:python3? -m )?pytest|tsc --noEmit)(?: [\w./:@=,+-]+)*$/;

export function coordinating(tool: string, input: Record<string, unknown>) {
  const path = typeof input.path === "string" ? input.path : "";
  return tool === "write" && path.startsWith("agent://") ||
    tool === "read" && !path.includes(";") && coordination.test(path) ||
    tool === "bash" && typeof input.command === "string" && setup.test(input.command.trim());
}

export function mutating(tool: string, input: Record<string, unknown>) {
  if (tool === "lsp") {
    const { action, apply } = input;
    return action === "request" || action === "code_actions" && apply === true ||
      (action === "rename" || action === "rename_file") && apply !== false;
  }
  return tool === "edit" || tool === "ast_edit" || tool === "write" && !coordinating(tool, input);
}

export class Delegation {
  #solo = 0;
  #targets = new Set<string>();
  #rechecks = new Set<string>();

  // Only fresh, settled evidence buys another scoping pass. A failed tool,
  // queued task, status check or repeated discussion cannot reset the counter.
  settled(independentScope?: string, sources?: readonly { anchor: string }[]) {
    this.#solo = 0;
    if (independentScope) this.#rechecks.delete(independentScope);
    if (sources) for (const source of sources) this.#targets.add(source.anchor);
  }

  requireRecheck(scope: string) {
    this.#rechecks.add(scope);
  }

  get gap() {
    const scope = this.#rechecks.values().next().value;
    return scope && `Independent follow-up outstanding (${scope}). Dispatch a fresh check in this scope before resubmitting advice.`;
  }

  check(tool: string, input: Record<string, unknown>, ready: boolean, readOnly: boolean) {
    const path = typeof input.path === "string" ? input.path : "";
    if (coordinating(tool, input) || tool === "read" && this.#targets.has(path)) return;
    if (mutating(tool, input)) {
      if (readOnly) return "This run is read-only. Do not edit or dispatch builders.";
      if (ready) return;
    } else if (tool === "bash" || tool === "eval") {
      const command = typeof input.command === "string" ? input.command.trim() : "";
      if (readOnly) return "This run is read-only. Use scoped inspection tools, not shell execution or eval.";
      if (tool === "bash" && fetchRemote.test(command)) return;
      if (ready && tool === "bash" && check.test(command)) return;
      if (ready) return this.#explore();
    } else if (investigation.test(tool)) {
      return this.#explore();
    } else return;
    return "Delegate before execution: obtain a review wave or two independent worker results first. Give disjoint implementation to isolated builders. If delegation is not permitted, report the blocker.";
  }

  #explore() {
    if (this.#solo >= 3) return "Three direct investigations used. Delegate the next distinct checks or join outstanding workers. Do not repeat settled work. If blocked or at an operator limit, report the gap.";
    this.#solo++;
  }
}
