import { randomUUID } from "node:crypto";
import {
  closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readSync, writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { Event } from "./swarm-engine";

export interface Feed {
  id: string;
  emit: (event: Event) => void;
  close: () => void;
}

const FEED_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const FEED_DIR = ".omp/agent/swarm";
const CLOSED = "--- swarm feed closed ---";
const RECENT_BYTES = 16 * 1024;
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

function render(event: Event): string {
  const round = event.round > 0 ? `[r${event.round}] ` : "";
  const from = display(event.from);
  const text = display(event.text);
  switch (event.kind) {
    case "start": return `${round}START ${from}${text ? ` · ${text}` : ""}`;
    case "post": return `${round}${from}: ${text}`;
    case "route":
      if (!event.recipients?.length && text) return `${round}${from} · ${text}`;
      return `${round}${from} → ${event.recipients?.map(display).join(", ") || "nobody"}${text ? ` · ${text}` : ""}`;
    case "error": return `${round}ERROR ${from}: ${text}`;
    case "done": return `${round}DONE ${from}${text ? ` · ${text}` : ""}`;
  }
}

function assertPrivateDirectory(dir: string): void {
  const stat = lstatSync(dir);
  if (!stat.isDirectory() || (stat.mode & 0o077) !== 0 || stat.uid !== process.getuid!()) {
    throw new Error("Swarm feed directory must be private and owned by the current user");
  }
}

export function createFeed(): Feed {
  const dir = join(homedir(), FEED_DIR);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  assertPrivateDirectory(dir);
  const id = randomUUID();
  const fd = openSync(join(dir, `${id}.log`), "ax", 0o600);
  let closed = false;
  return {
    id,
    emit(event) {
      if (!closed) writeFileSync(fd, `${render(event)}\n`);
    },
    close() {
      if (closed) return;
      closed = true;
      try {
        writeFileSync(fd, `${CLOSED}\n`);
      } finally {
        closeSync(fd);
      }
    },
  };
}

export async function showFeed(id: string, split: boolean): Promise<string> {
  if (id.length !== 36 || !FEED_ID.test(id)) throw new Error("Invalid swarm feed ID");
  const block = split ? process.env.TERN_PANE : undefined;
  if (split && !block) throw new Error("A Tern pane is required for --split; omit --split to read the feed here");
  const dir = join(homedir(), FEED_DIR);
  const path = join(dir, `${id}.log`);
  let fd: number;
  try {
    assertPrivateDirectory(dir);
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
    if (!block) {
      // Read one byte past the bound to discard a potentially split first line.
      const start = Math.max(0, stat.size - RECENT_BYTES - 1);
      const bytes = Buffer.allocUnsafe(stat.size - start);
      const length = readSync(fd, bytes, 0, bytes.length, start);
      const firstNewline = bytes.subarray(0, length).indexOf(0x0a);
      const text = bytes.toString("utf8", start ? (firstNewline < 0 ? length : firstNewline + 1) : 0, length).trimEnd();
      return text || "No swarm events yet.";
    }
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
