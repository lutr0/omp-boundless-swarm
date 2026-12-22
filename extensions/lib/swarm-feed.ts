import { randomUUID } from "node:crypto";
import {
  closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, readSync,
  renameSync, rmSync, unlinkSync, writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import type { Event, TerminalState } from "./swarm-engine";
import { sensitiveText } from "./swarm-safety";

export interface Feed {
  id: string;
  emit: (event: Event) => void;
  close: (state?: TerminalState, summary?: string) => void;
}

const FEED_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const FEED_DIR = ".omp/agent/swarm";
const CLOSED = "--- swarm feed closed ---";
const READ_FLAGS = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
const ABANDONED_AFTER_MS = 10 * 60 * 1000;

// Run with Bun in the pane. Read only appended bytes; the close line doubles
// as the end-of-stream marker even when the run did not emit a done event.
const VIEW_FEED = `
import { closeSync, fstatSync, openSync, readSync } from "node:fs";
import { once } from "node:events";
const [path, closed] = process.argv.slice(-2);
const fd = openSync(path, ${READ_FLAGS});
try {
  const bytes = Buffer.allocUnsafe(8192);
  const decoder = new TextDecoder();
  let position = 0;
  let pending = "";
  while (true) {
    const count = readSync(fd, bytes, 0, bytes.length, position);
    if (!count) {
      const stat = fstatSync(fd);
      if (stat.size <= position && (stat.nlink === 0 || Date.now() - stat.mtimeMs >= ${ABANDONED_AFTER_MS})) break;
      // File notifications can coalesce the final append; poll only at EOF.
      await Bun.sleep(150);
      continue;
    }
    position += count;
    pending += decoder.decode(bytes.subarray(0, count), { stream: true });
    const end = pending.lastIndexOf("\\n");
    if (end === -1) continue;
    const complete = pending.slice(0, end + 1);
    pending = pending.slice(end + 1);
    if (!process.stdout.write(complete)) await once(process.stdout, "drain");
    if (complete === closed + "\\n" || complete.endsWith("\\n" + closed + "\\n")) break;
  }
} finally {
  closeSync(fd);
}
`;

const DISPLAY_BOUNDARY = /[\u0080-\u009f\p{Cf}]+/u;

function display(text: string): string {
  // C1 and format controls are separators, not part of an escape sequence.
  const plain = DISPLAY_BOUNDARY.test(text)
    ? text.split(DISPLAY_BOUNDARY).map(part => Bun.stripANSI(part)).join(" ")
    : Bun.stripANSI(text);
  return plain.replace(/[\s\p{Cc}]+/gu, " ").trim();
}

function render(event: Event): string | undefined {
  const round = event.round > 0 ? `[r${event.round}] ` : "";
  const { from, text } = event;
  switch (event.kind) {
    case "start": return `${round}START ${from}${text ? ` · ${text}` : ""}`;
    case "post": return `${round}${from}: ${text}`;
    case "route": {
      const count = event.considered === undefined ? "" : ` · ${event.recipients?.length ?? 0} of ${event.considered} peers received`;
      if (!event.recipients?.length && text) return `${round}${from} · ${text}${count}`;
      return `${round}${from} → ${event.recipients?.join(", ") || "nobody"}${count}${text ? ` · ${text}` : ""}`;
    }
    case "error": return `${round}ERROR ${from}: ${text}`;
    case "done": return `${round}DONE ${from}${text ? ` · ${text}` : ""}`;
    case "state":
    case "close": return undefined;
  }
}

export function assertPrivateDirectory(dir: string): void {
  const stat = lstatSync(dir);
  if (!stat.isDirectory() || (stat.mode & 0o077) !== 0 || stat.uid !== process.getuid!()) {
    throw new Error("Swarm feed directory must be private and owned by the current user");
  }
}

// Tern reads these small leases on demand, not the contents of every board.
function announce(dir: string, id: string, mode: "research" | "adaptive") {
  const path = join(dir, `${id}.live`);
  const staging = `${path}.tmp`;
  const pane = /^\d{1,20}$/.test(process.env.TERN_PANE ?? "") ? process.env.TERN_PANE : undefined;
  const started = Math.floor(Date.now() / 1000);
  function renew() {
    const expires = Math.floor(Date.now() / 1000) + 120;
    const fd = openSync(staging, "wx", 0o600);
    try {
      try {
        writeFileSync(fd, JSON.stringify({ started, expires, mode, pane }));
      } finally {
        closeSync(fd);
      }
      renameSync(staging, path);
    } catch (error) {
      rmSync(staging, { force: true });
      throw error;
    }
  }
  renew();
  const timer = setInterval(() => {
    // Discovery must not kill an active coordinator on a transient I/O error.
    try { renew(); } catch { /* the previous lease expires automatically */ }
  }, 30_000);
  timer.unref();
  return () => {
    clearInterval(timer);
    try { rmSync(path, { force: true }); } catch { /* expires after a crash or lost write access */ }
  };
}

export function createFeed(mode: "research" | "adaptive" = "adaptive"): Feed {
  const dir = resolve(homedir(), FEED_DIR);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  assertPrivateDirectory(dir);
  const id = randomUUID();
  const logPath = join(dir, `${id}.log`);
  const log = openSync(logPath, "ax", 0o600);
  let board: number;
  let retire: () => void;
  const boardPath = join(dir, `${id}.swarm`);
  try {
    board = openSync(boardPath, "ax", 0o600);
    try {
      retire = announce(dir, id, mode);
    } catch (error) {
      closeSync(board);
      unlinkSync(boardPath);
      throw error;
    }
  } catch (error) {
    try {
      closeSync(log);
    } finally {
      unlinkSync(logPath);
    }
    throw error;
  }

  let closed = false;
  function emit({ kind, from, round, text, recipients, considered, state, role, model, wave, via, assignment, machineOnly }: Event): void {
    if (closed) return;
    const focus = kind === "state" && state === "queued" && assignment !== undefined ? display(assignment) : undefined;
    const row: Event & { at: number } = {
      at: Date.now(), kind, from: display(from), round, text: display(text),
      recipients: recipients?.map(display), considered, state, role: role === undefined ? undefined : display(role),
      model: model === undefined ? undefined : display(model), wave,
      via: (kind === "post" || kind === "route") && (via === "direct" || via === "router" || via === "parent") ? via : undefined,
      assignment: focus && !sensitiveText(focus) ? focus : undefined,
    };
    const ndjson = `${JSON.stringify(row)}\n`;
    if (kind !== "close") {
      const line = !machineOnly ? render(row) : undefined;
      if (line !== undefined) writeFileSync(log, `${line}\n`);
      writeFileSync(board, ndjson);
      return;
    }

    closed = true;
    retire();
    try {
      writeFileSync(log, machineOnly ? `${CLOSED}\n` : `${row.text}\n${CLOSED}\n`);
    } finally {
      try {
        writeFileSync(board, ndjson);
      } finally {
        try {
          closeSync(log);
        } finally {
          closeSync(board);
        }
      }
    }
  }
  return {
    id,
    emit,
    close: (state, summary) => emit({ kind: "close", from: "swarm", round: 0,
      text: summary ?? "Swarm feed closed.", state, machineOnly: !summary }),
  };
}

function feedPath(id: string, extension: "log" | "swarm"): string {
  if (id.length !== 36 || !FEED_ID.test(id)) throw new Error("Invalid swarm feed ID");
  return resolve(homedir(), FEED_DIR, `${id}.${extension}`);
}

function openPrivateFeed(id: string, path: string): number {
  let fd: number;
  try {
    assertPrivateDirectory(dirname(path));
    fd = openSync(path, READ_FLAGS);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") throw new Error(`Swarm feed not found: ${id}`);
    if ((error as NodeJS.ErrnoException).code === "ELOOP") throw new Error("Swarm feed must not be a symbolic link");
    throw error;
  }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || (stat.mode & 0o077) !== 0 || stat.uid !== process.getuid!()) {
      throw new Error("Swarm feed must be a private file owned by the current user");
    }
    return fd;
  } catch (error) {
    closeSync(fd);
    throw error;
  }
}

function runFiles() {
  const dir = resolve(homedir(), FEED_DIR);
  try {
    assertPrivateDirectory(dir);
    return readdirSync(dir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
}

export function liveBoards() {
  const runs: { id: string; started: number; label: string }[] = [];
  const now = Math.floor(Date.now() / 1000);
  const buffer = Buffer.allocUnsafe(513);
  for (const name of runFiles()) {
    if (!name.endsWith(".live")) continue;
    const id = name.slice(0, -5);
    if (!FEED_ID.test(id)) continue;
    try {
      const fd = openPrivateFeed(id, resolve(homedir(), FEED_DIR, name));
      let n: number;
      try { n = readSync(fd, buffer, 0, buffer.length, 0); } finally { closeSync(fd); }
      if (n === buffer.length) continue;
      const { started, expires, mode, pane } = JSON.parse(buffer.toString("utf8", 0, n));
      if (!Number.isSafeInteger(started) || started <= 0 || started > now || !Number.isSafeInteger(expires) ||
          expires <= now || expires > now + 120 || (mode !== "adaptive" && mode !== "research") ||
          (pane !== undefined && (typeof pane !== "string" || !/^\d{1,20}$/.test(pane)))) continue;
      closeSync(openPrivateFeed(id, feedPath(id, "swarm")));
      const origin = pane === process.env.TERN_PANE && pane ? " · this pane" : "";
      const label = `${id} · ${mode} · ${new Date(started * 1000).toLocaleTimeString()}${origin}`;
      runs.push({ id, started, label });
    } catch {
      // Concurrent close, invalid lease or unsafe file: never offer it.
    }
  }
  return runs.sort((a, b) => b.started - a.started || a.id.localeCompare(b.id));
}

export function resolveRunId(input: string): string {
  const prefix = input.toLowerCase();
  if (FEED_ID.test(prefix)) return prefix;
  if (prefix.length < 4 || prefix.length >= 36 || !/^[a-f0-9-]+$/.test(prefix)) {
    throw new Error("Invalid swarm feed ID. Use the full ID or at least four leading characters.");
  }
  // Both commands must pick the same run, even if one sidecar is missing.
  let match: string | undefined;
  for (const file of runFiles()) {
    if (!file.startsWith(prefix) || !(file.endsWith(".swarm") || file.endsWith(".log"))) continue;
    const id = file.slice(0, file.lastIndexOf("."));
    if (!FEED_ID.test(id)) continue;
    if (match && match !== id) throw new Error(`Ambiguous swarm ID ${prefix}. Use a longer ID.`);
    match = id;
  }
  if (!match) throw new Error(`No swarm run matches ${prefix}.`);
  return match;
}

export async function showFeed(id: string, split: boolean): Promise<string> {
  const path = feedPath(id, "log");
  const block = split ? process.env.TERN_PANE : undefined;
  if (split && !block) throw new Error("A Tern pane is required for --split; omit --split to read the feed here");
  const fd = openPrivateFeed(id, path);
  try {
    if (!block) return readFileSync(fd, "utf8").trimEnd() || "No swarm events yet.";
  } finally {
    closeSync(fd);
  }
  const tern = Bun.which("tern");
  if (!tern) throw new Error("Tern CLI is unavailable; omit --split to read the feed here");
  const bun = Bun.which("bun");
  if (!bun) throw new Error("Bun is required for a live Tern feed; omit --split to read the feed here");
  const child = Bun.spawn([tern, "split", block, "right", "--keep-open", "--", bun, "-e", VIEW_FEED, "--", path, CLOSED], {
    stdin: "ignore", stdout: "ignore", stderr: "pipe",
  });
  const [code, stderr] = await Promise.all([child.exited, child.stderr.text()]);
  if (code !== 0) throw new Error(`Could not open Tern swarm feed (exit ${code})${stderr ? `: ${display(stderr).slice(0, 500)}` : ""}`);
  return `Opened swarm feed ${id} in a Tern split.`;
}

export async function openBoard(id: string): Promise<string> {
  const path = feedPath(id, "swarm");
  if (!process.env.TERN_PANE) throw new Error("A Tern pane is required to open the swarm board");
  const tern = Bun.which("tern");
  if (!tern) throw new Error("Tern CLI is unavailable; use the text swarm feed instead");
  const listing = Bun.spawn([tern, "plugin", "list", "--json"], {
    stdin: "ignore", stdout: "pipe", stderr: "pipe",
  });
  const [listCode, stdout, listError] = await Promise.all([listing.exited, listing.stdout.text(), listing.stderr.text()]);
  if (listCode !== 0) {
    throw new Error(`Could not check Tern plugins (exit ${listCode})${listError ? `: ${display(listError).slice(0, 500)}` : ""}`);
  }
  let result: { plugins?: unknown } | null;
  try {
    result = JSON.parse(stdout);
  } catch {
    throw new Error("Tern did not return a valid plugin list");
  }
  if (!Array.isArray(result?.plugins)) throw new Error("Tern did not return a valid plugin list");
  if (!result.plugins.some(plugin => plugin?.id === "swarm" && plugin.status === "ready")) {
    throw new Error("Tern's swarm plugin is not ready; install or enable it, or use the text swarm feed instead");
  }

  closeSync(openPrivateFeed(id, path));
  const child = Bun.spawn([tern, "open", "--split", "right", path], {
    stdin: "ignore", stdout: "ignore", stderr: "pipe",
  });
  const [code, stderr] = await Promise.all([child.exited, child.stderr.text()]);
  if (code !== 0) throw new Error(`Could not open Tern swarm board (exit ${code})${stderr ? `: ${display(stderr).slice(0, 500)}` : ""}`);
  return `Opened swarm board ${id} in a Tern split.`;
}
