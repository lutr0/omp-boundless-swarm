import { once } from "node:events";
import { closeSync, fstatSync, readFileSync, readSync } from "node:fs";
import { createConnection } from "node:net";
import { homedir } from "node:os";
import { join } from "node:path";
import { connect, fromJson, InputParser, type Surface } from "@stencil-hq/tern";
import { LuauState } from "luau-web";
import { liveBoardPane, openBoardFile } from "../extensions/lib/swarm-feed";

// Load only the plugin's packaged modules. The same controller, projection,
// navigation, and view run in Tern's native plugin VM and in this PTY.
function source() {
  const read = (name: string) => readFileSync(join(import.meta.dir, `${name}.luau`), "utf8");
  const modules = ["paths", "feed", "navigation", "stream", "view", "board"]
    .map(name => `modules["./${name}"] = (function()\n${read(name)}\nend)()`).join("\n");
  return read("surface").replace("-- @modules", () => modules);
}

// The SDK consumes acks internally. Observe just the first exchange, so
// a rejected surface cannot be reported to OMP as an opened board.
async function firstFrame(board: Surface, render: () => Promise<void>) {
  const parser = new InputParser();
  const accepted = Promise.withResolvers<void>();
  function observe(chunk: Buffer) {
    for (const item of parser.feed(chunk)) {
      if (item.type !== "event") continue;
      const event = item.event;
      if (event.ev === "error") accepted.reject(new Error("Tern rejected the initial Swarm Board frame."));
      if (event.ev === "ack" && event.sf === board.id && event.s >= board.seq) accepted.resolve();
    }
  }
  process.stdin.on("data", observe);
  const timer = setTimeout(() => accepted.reject(new Error("No Tern window acknowledged the Swarm Board.")), 10000);
  try {
    await Promise.all([accepted.promise, render()]);
  } finally {
    clearTimeout(timer);
    process.stdin.off("data", observe);
  }
}

async function signal(socket: string, message: string) {
  const client = createConnection(socket);
  const finished = once(client, "close");
  client.end(message);
  await finished;
}

async function run(id: string, socket: string) {
  const fd = openBoardFile(id);
  let size = 0;
  let contents = "";
  let decoder = new TextDecoder();
  const readBoard = () => {
    const length = fstatSync(fd).size;
    if (length === size) return contents;
    if (length < size) {
      contents = "";
      size = 0;
      decoder = new TextDecoder();
    }
    const next = Buffer.allocUnsafe(length - size);
    const count = readSync(fd, next, 0, next.length, size);
    size += count;
    contents += decoder.decode(next.subarray(0, count), { stream: true });
    return contents;
  };
  // Reuse the two JS objects exposed to Luau. The interop layer keeps
  // every object that crosses the boundary until the VM is destroyed.
  const record: Record<string, unknown> = {};
  const input: Record<string, unknown> = {};
  let recipients: string[] = [];
  function parseRecord(line: string) {
    let row;
    try { row = JSON.parse(line); } catch { return false; }
    if (!row || typeof row !== "object" || (row.recipients !== undefined && !Array.isArray(row.recipients))) return false;
    for (const key of Object.keys(record)) delete record[key];
    for (const [key, value] of Object.entries(row)) {
      if (typeof value === "number" || typeof value === "string") record[key] = value;
    }
    recipients = row.recipients ?? [];
    if (row.recipients) record.count = recipients.length;
    return recipients.every(value => typeof value === "string");
  }
  const vm = await LuauState.createAsync({
    input, parseRecord, record, recipient: (index: number) => recipients[index],
    readBoard, home: homedir(), platform: process.platform,
  });
  const session = await connect({ app: "swarm-board" });
  if (!session) throw new Error("Tern did not negotiate a native surface. Enable native program surfaces in Tern.");
  let timer: ReturnType<typeof setTimeout> | undefined;
  const tern = Bun.which("tern");
  try {
    const [step] = await vm.loadstring(source(), "Swarm Board", true)();
    const board = session.open({ mode: "screen", role: "plugin.swarm.board", title: `Swarm · ${id.slice(0, 8)}`, font: "sans", closable: true });
    const css = readFileSync(join(import.meta.dir, "board.css"), "utf8");
    board.stylesheet("board", css.replaceAll("[data-surface='plugin.swarm.board'] ", ""));
    // A timer and an input can arrive together. Only one call may enter the
    // Luau VM at a time, including the conversion of the resulting view.
    let queue = Promise.resolve();
    let loading = false;
    let pane: string | undefined;
    function dispatch(kind: string, event?: object) {
      queue = queue.then(async () => {
        if (event) {
          for (const key of Object.keys(input)) delete input[key];
          Object.assign(input, event);
        }
        const cols = session!.caps.cols;
        const livePane = tern ? liveBoardPane(id) : undefined;
        const [viewFrame, ops, delay, pending, steer, shownPane] = await step(cols, kind, id, livePane);
        let frame = viewFrame;
        loading = pending;
        pane = shownPane ?? undefined;
        if (steer && tern) {
          // The marker can change while reading and indexing the feed.
          const target = liveBoardPane(id);
          let focused = false;
          if (target) {
            try {
              focused = await Bun.spawn([tern, "focus", target], {
                // Tern selects the window holding $TERN_PANE, even if the viewer is elsewhere.
                env: { ...process.env, TERN_PANE: target },
                stdin: "ignore", stdout: "ignore", stderr: "ignore", timeout: 3000,
              }).exited === 0;
            } catch {
              // The pane or its window can disappear while the board is open.
            }
          }
          if (!focused) {
            pane = target;
            [frame] = await step(cols, "steer-unavailable", id, target);
          }
        }
        if (frame) {
          const view = JSON.parse(frame);
          board.render({ main: fromJson(view.main), dock: view.dock && fromJson(view.dock) });
        }
        if (ops) board.send(JSON.parse(ops));
        if (delay) {
          const tick = () => {
            if (!loading && fstatSync(fd).size === size && (tern ? liveBoardPane(id) : undefined) === pane) timer = setTimeout(tick, delay);
            else dispatch("tick").catch(() => session!.close());
          };
          timer = setTimeout(tick, delay);
        }
      });
      return queue;
    }
    await firstFrame(board, () => dispatch("init"));
    await signal(socket, "ready");
    for await (const item of session) {
      if (item.type === "key") {
        if (item.key.ctrl && item.key.name === "c") break;
        await dispatch("key", item.key);
      } else if (item.event.ev === "gone" && item.event.ids.includes(board.id)) {
        break;
      } else if (item.event.ev === "error") {
        throw new Error("Tern rejected a board frame.");
      } else if (["resize", "action", "select", "change", "focus"].includes(item.event.ev)) {
        await dispatch("event", item.event);
      }
    }
    await queue;
  } finally {
    clearTimeout(timer);
    await session.close();
    vm.destroy();
    closeSync(fd);
  }
}

const [id, socket] = process.argv.slice(2);
try {
  await run(id, socket);
} catch (error) {
  const message = error instanceof Error ? error.message : "Swarm Board failed to start.";
  await signal(socket, message).catch(() => {});
  console.error(message);
  process.exitCode = 1;
}
