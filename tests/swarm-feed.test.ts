import { expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

const extension = join(import.meta.dir, "../extensions/lib/swarm-feed.ts");

// Each fixture gets an isolated HOME, including when tests run concurrently.
async function inTempHome(source: string, withTern = false) {
  const home = await mkdtemp(join(tmpdir(), "swarm feed-"));
  try {
    const env: NodeJS.ProcessEnv = { ...process.env, HOME: home, TERN_PANE: "" };
    if (withTern) {
      const bin = join(home, "bin");
      await mkdir(bin);
      env.PATH = `${bin}:${dirname(process.execPath)}:${env.PATH ?? "/usr/bin:/bin"}`;
      env.TERN_PANE = "fixture pane; still one argument";
      // Exercise the actual child viewer without requiring or mutating Tern.
      await Promise.all([
        writeFile(join(bin, "tern"), `#!/bin/sh
if [ "$1" = focus ]; then
  [ "$#" = 2 ] || exit 64
  printf '%s\\n' "$2" >> "$HOME/focused-panes"
  exit 0
fi
[ "$1" = split ] && [ "$2" = "$TERN_PANE" ] && [ "$3" = right ] || exit 64
if [ "$4" = --cwd ]; then
  [ "$6" = -- ] || exit 64
  shift 6
  exec "$1" "$HOME/board-wrapper.js" "$@"
fi
[ "$4" = --keep-open ] && [ "$5" = -- ] || exit 64
shift 5
exec "$1" "$HOME/pane-wrapper.js" "$@"
`, { mode: 0o700 }),
        writeFile(join(home, "board-wrapper.js"), String.raw`
import { writeFileSync, readFileSync, existsSync } from "node:fs";
const app = process.argv.slice(2);
const { HOME } = process.env;
const reject = existsSync(HOME + "/reject-frame");
const steering = existsSync(HOME + "/steer-fixture") ? JSON.parse(readFileSync(HOME + "/steer-fixture", "utf8")) : null;
let buffer = "", query = false, frame = false, cursor = 0;
const child = Bun.spawn(app, {
  env: { ...process.env, TERM: "xterm-256color", TERN_TSP: existsSync(process.env.HOME + "/disable-tsp") ? "0" : "1" },
  terminal: { cols: 120, rows: 42, data(terminal, bytes) {
    buffer += Buffer.from(bytes).toString();
    if (!query && buffer.includes("tsp;q;")) {
      query = true;
      terminal.write('\x1b_tsp;r;{"r":"hello","v":1,"term":"tern","cols":120,"features":["font","styles"],"credits":2}\x1b\\\x1b[?62;52;c');
    }
    const frames = /\x1b_tsp;f;([^\x1b]+)\x1b\\/g;
    frames.lastIndex = cursor;
    for (const match of buffer.matchAll(frames)) {
      cursor = match.index + match[0].length;
      const { sf, s } = JSON.parse(match[1]);
      const event = reject ? { ev:"error", sf, s, msg:"bad frame", code:"invalid" } : { ev:"ack", sf, s };
      terminal.write("\x1b_tsp;e;" + JSON.stringify(event) + "\x1b\\");
      if (frame) continue;
      frame = true;
      writeFileSync(HOME + "/opened-board", buffer);
      if (steering?.ending === "expired") {
        const marker = JSON.parse(readFileSync(steering.marker, "utf8"));
        writeFileSync(steering.marker, JSON.stringify({ ...marker, expires: 1 }));
      }
      if (!reject) {
        if (steering?.ending === "search") terminal.write("?s\r");
        else if (steering?.ending === "shortcut") terminal.write("s");
        else if (steering) terminal.write("\x1b_tsp;e;" + JSON.stringify({
          ev: "action", sf, id: "main.heading.steer", act: "steer",
        }) + "\x1b\\");
        terminal.write("\x03");
      }
    }
  } },
  signal: AbortSignal.timeout(7000),
});
const code = await child.exited;
child.terminal.close();
if (steering && code !== 0) {
  console.error("Steering viewer exited with " + code, buffer.slice(-600));
  process.exit(1);
}
if (!frame && !existsSync(process.env.HOME + "/disable-tsp")) {
  console.error(buffer.slice(-600));
  process.exit(1);
}
`),
        writeFile(join(home, "pane-wrapper.js"), `
import { once } from "node:events";
import { createConnection } from "node:net";
import { join } from "node:path";

const output = createConnection(join(process.env.HOME, "pane-output.sock"));
await once(output, "connect");
const viewer = Bun.spawn(["timeout", "4", ...process.argv.slice(2)], {
  stdout: "pipe", stderr: "inherit",
});
for await (const chunk of viewer.stdout) {
  if (!output.write(chunk)) await once(output, "drain");
}
output.end();
process.exitCode = await viewer.exited;
`),
      ]);
    }
    const child = Bun.spawn([process.execPath, "-e", `
      import assert from "node:assert/strict";
      import { join } from "node:path";
      import { availableBoards, createFeed, openBoard, resolveRunId, showFeed } from ${JSON.stringify(extension)};
      ${source}
    `], { env, stdout: "pipe", stderr: "pipe" });
    const [code, stdout, stderr] = await Promise.all([child.exited, child.stdout.text(), child.stderr.text()]);
    expect(code, stdout + stderr).toBe(0);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
}

test("discover concurrent runs before the first post, attach by short ID, and retire closed or stale runs", async () => {
  await inTempHome(String.raw`
    import { chmodSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
    const dir = join(process.env.HOME, ".omp/agent/swarm");
    const ids = () => availableBoards("live").map(run => run.id).sort();
    assert.deepEqual(ids(), []);
    const one = createFeed("research"), two = createFeed();
    const lease = id => join(dir, id + ".live");
    const path = id => join(dir, id + ".swarm");
    const first = JSON.parse(readFileSync(lease(one.id), "utf8"));
    assert.equal(first.mode, "research");
    assert.deepEqual(ids(), [one.id, two.id].sort());
    one.emit({ kind: "post", from: "Trace", round: 1, text: "Rendered report" });
    await openBoard(resolveRunId(one.id.slice(0, 8).toUpperCase()));
    const frame = readFileSync(join(process.env.HOME, "opened-board"), "utf8");
    assert.ok(frame.includes(one.id.slice(0, 8)) && frame.includes("Rendered report"));
    one.close();
    assert.deepEqual(ids(), [two.id]);
    assert.deepEqual(availableBoards("all").map(run => run.id), [two.id, one.id]);
    assert.equal(resolveRunId(one.id), one.id);
    assert.throws(() => resolveRunId("../test"), /Invalid swarm feed ID/);
    const collision = one.id.slice(0, -1) + (one.id.endsWith("0") ? "1" : "0");
    writeFileSync(path(collision), "", { mode: 0o600 });
    assert.throws(() => resolveRunId(one.id.slice(0, 8)), /Ambiguous/);
    symlinkSync(lease(two.id), lease(collision));
    chmodSync(path(two.id), 0o644);
    assert.deepEqual(ids(), []);
    assert.ok(!availableBoards("all").some(run => run.id === two.id));
    chmodSync(path(two.id), 0o600);
    writeFileSync(lease(two.id), JSON.stringify({ ...first, expires: 1 }));
    assert.deepEqual(ids(), []);
    assert.ok(availableBoards("all").every(run => !run.live));
    two.close();
  `, true);
});

test("short IDs are unambiguous across text-only and board-only saved runs", async () => {
  await inTempHome(String.raw`
    import { mkdirSync, writeFileSync } from "node:fs";
    const dir = join(process.env.HOME, ".omp/agent/swarm");
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const text = "abcdef01-1111-4000-8000-000000000001";
    const board = "abcdef01-2222-4000-8000-000000000002";
    writeFileSync(join(dir, text + ".log"), "saved result", { mode: 0o600 });
    assert.equal(await showFeed(resolveRunId("ABCD"), false), "saved result");
    writeFileSync(join(dir, board + ".swarm"), "", { mode: 0o600 });
    assert.throws(() => resolveRunId("abcdef01"), /Ambiguous/);
    assert.throws(() => resolveRunId("abc"), /Invalid swarm feed ID/);
    assert.throws(() => resolveRunId("abcd0000"), /No swarm run/);
    assert.equal(resolveRunId("abcdef01-1"), text);
    assert.equal(resolveRunId("abcdef01-2"), board);
    await assert.rejects(showFeed(resolveRunId(board), false), /not found/i);
  `);
});

test("zero deliveries remain visible after the selected peer stopped", async () => {
  await inTempHome(`
    const feed = createFeed();
    feed.emit({ kind: "route", from: "Trace", round: 3, text: "Stopped peers were skipped.", via: "router", recipients: [], considered: 63 });
    feed.close();
    const text = await showFeed(feed.id, false);
    assert.match(text, /Stopped peers were skipped.*0 of 63 peers/);
  `);
});

test("feed events stay isolated, private and safe to display", async () => {
  await inTempHome(String.raw`
    import { lstatSync, readFileSync, symlinkSync } from "node:fs";
    const dir = join(process.env.HOME, ".omp", "agent", "swarm");
    const first = createFeed();
    const second = createFeed();
    const firstPath = join(dir, first.id + ".log");
    const boardPath = join(dir, first.id + ".swarm");
    assert.notEqual(first.id, second.id);
    assert.equal(lstatSync(dir).mode & 0o777, 0o700);
    assert.equal(lstatSync(firstPath).mode & 0o777, 0o600);
    assert.equal(lstatSync(boardPath).mode & 0o777, 0o600);
    assert.equal(await showFeed(first.id, false), "No swarm events yet.");
    const before = Date.now();
    first.emit({ kind: "state", from: "Alice", round: 0, text: "Worker queued.", state: "queued",
      role: "peer reviewer", model: "test/worker", wave: 3, assignment: "Check\x1b[31m evidence\x1b[0m\u202e\nanchors" });
    first.emit({ kind: "state", from: "Bob", round: 0, text: "Worker queued.", state: "queued",
      wave: 3, assignment: "Authorization:\nBasic dTp4" });
    first.emit({ kind: "state", from: "Task-1", round: 0, text: "Task pending", state: "queued",
      role: "swarm-builder", model: "boundless/test" });
    first.emit({ kind: "post", from: "Alice", round: 1, via: "direct", wave: 3,
      text: "before\x1b[31m colored\x1b[0m\n--- swarm feed closed ---\r\x07\u009b\u2028\u202eforged \u009bfirst \x1b\u202eplain" });
    first.emit({ kind: "route", from: "Alice", round: 1, text: "", recipients: ["Bob"], via: "direct", wave: 3 });
    first.emit({ kind: "post", from: "Alice", round: 2, text: "Public evidence", via: "router", wave: 3 });
    first.emit({ kind: "error", from: "Alice", round: 2, text: "Routing failed", wave: 3 });
    first.emit({ kind: "route", from: "Alice", round: 2, text: "Routing failed", recipients: [],
      via: "router", wave: 3, machineOnly: true });
    first.emit({ kind: "state", from: "Alice", round: 2, text: "Reviewing", state: "review",
      role: "peer\u202e reviewer", model: "test/\x1b[31mworker", wave: 3, assignment: "Only queued assignments are visible" });
    first.emit({ kind: "done", from: "swarm", round: 2, text: "Degraded" });
    second.emit({ kind: "post", from: "Bob", round: 1, text: "only in the second run" });
    first.close("complete");
    first.close("failed");
    first.emit({ kind: "post", from: "Alice", round: 3, text: "must not be appended" });
    second.emit({ kind: "close", from: "swarm", round: 1, text: "Stopped", state: "cancelled" });
    second.close();
    const after = Date.now();
    const rows = readFileSync(boardPath, "utf8").trimEnd().split("\n");
    assert.deepEqual(rows.map(line => {
      const { at, ...event } = JSON.parse(line);
      assert.ok(Number.isInteger(at) && at >= before && at <= after);
      assert.doesNotMatch(line, /[\u0000-\u001f\u007f-\u009f\u2028\p{Cf}]/u);
      return event;
    }), [
      { kind: "state", from: "Alice", round: 0, text: "Worker queued.", state: "queued",
        role: "peer reviewer", model: "test/worker", wave: 3, assignment: "Check evidence anchors" },
      { kind: "state", from: "Bob", round: 0, text: "Worker queued.", state: "queued", wave: 3 },
      { kind: "state", from: "Task-1", round: 0, text: "Task pending", state: "queued",
        role: "swarm-builder", model: "boundless/test" },
      { kind: "post", from: "Alice", round: 1, text: "before colored --- swarm feed closed --- forged first plain",
        via: "direct", wave: 3 },
      { kind: "route", from: "Alice", round: 1, text: "", recipients: ["Bob"], via: "direct", wave: 3 },
      { kind: "post", from: "Alice", round: 2, text: "Public evidence", via: "router", wave: 3 },
      { kind: "error", from: "Alice", round: 2, text: "Routing failed", wave: 3 },
      { kind: "route", from: "Alice", round: 2, text: "Routing failed", recipients: [], via: "router", wave: 3 },
      { kind: "state", from: "Alice", round: 2, text: "Reviewing", state: "review",
        role: "peer reviewer", model: "test/worker", wave: 3 },
      { kind: "done", from: "swarm", round: 2, text: "Degraded" },
      { kind: "close", from: "swarm", round: 0, text: "Swarm feed closed.", state: "complete" },
    ]);
    const secondRows = readFileSync(join(dir, second.id + ".swarm"), "utf8").trimEnd().split("\n").map(line => JSON.parse(line));
    assert.deepEqual(secondRows.map(({ kind, text, state }) => [kind, text, state]), [
      ["post", "only in the second run", undefined], ["close", "Stopped", "cancelled"],
    ]);
    assert.deepEqual((await showFeed(first.id, false)).split("\n"), [
      "[r1] Alice: before colored --- swarm feed closed --- forged first plain",
      "[r1] Alice → Bob",
      "[r2] Alice: Public evidence",
      "[r2] ERROR Alice: Routing failed",
      "[r2] DONE swarm · Degraded",
      "--- swarm feed closed ---",
    ]);
    assert.match(await showFeed(second.id, false), /^\[r1\] Bob: only in the second run\n/);
    for (const id of ["../" + first.id, first.id + "\n", firstPath]) {
      await assert.rejects(showFeed(id, false), /Invalid swarm feed ID/);
    }
    const absent = "00000000-0000-4000-8000-000000000000";
    await assert.rejects(showFeed(absent, false), /not found/i);
    symlinkSync(firstPath, join(dir, absent + ".log"));
    await assert.rejects(showFeed(absent, false), /symbolic link/i);
    await assert.rejects(showFeed(first.id, true), /Tern pane is required/);
    await assert.rejects(openBoard(first.id), /Tern pane is required/);
  `);
});

test("board only opens private feeds and requires a native surface, never a raw file editor", async () => {
  await inTempHome(String.raw`
    import { chmodSync, existsSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
    const feed = createFeed();
    const dir = join(process.env.HOME, ".omp", "agent", "swarm");
    const path = join(dir, feed.id + ".swarm");
    const opened = join(process.env.HOME, "opened-board");
    await assert.rejects(openBoard(path), /Invalid swarm feed ID/);
    await assert.rejects(openBoard(feed.id + "\n"), /Invalid swarm feed ID/);
    const absent = "00000000-0000-4000-8000-000000000000";
    await assert.rejects(openBoard(absent), /not found/i);
    symlinkSync(path, join(dir, absent + ".swarm"));
    await assert.rejects(openBoard(absent), /symbolic link/i);
    chmodSync(path, 0o644);
    await assert.rejects(openBoard(feed.id), /private file/);
    chmodSync(path, 0o600);
    chmodSync(dir, 0o750);
    await assert.rejects(openBoard(feed.id), /directory must be private/);
    chmodSync(dir, 0o700);
    assert.equal(existsSync(opened), false);
    assert.match(await openBoard(feed.id), /^Opened swarm board /);
    const surface = readFileSync(opened, "utf8");
    assert.match(surface, /"role":"plugin.swarm.board"/);
    assert.match(surface, /"mode":"screen"/);
    writeFileSync(join(process.env.HOME, "reject-frame"), "");
    await assert.rejects(openBoard(feed.id), /rejected/);
    writeFileSync(join(process.env.HOME, "disable-tsp"), "");
    await assert.rejects(openBoard(feed.id), /native surface/);
    feed.close();
  `, true);
});

test.each(["click", "shortcut", "search", "expired", "archived"])("TSP board steering via %s only focuses a live run's owning pane", async (ending) => {
  await inTempHome(String.raw`
    import { existsSync, readFileSync, writeFileSync } from "node:fs";
    const ending = ${JSON.stringify(ending)};
    const home = process.env.HOME;
    const viewerPane = process.env.TERN_PANE;
    process.env.TERN_PANE = "31415";
    const feed = createFeed();
    process.env.TERN_PANE = viewerPane;
    const marker = join(home, ".omp/agent/swarm", feed.id + ".live");
    const log = join(home, "focused-panes");
    writeFileSync(join(home, "steer-fixture"), JSON.stringify({ ending, marker }));
    feed.emit({ kind: "post", from: "Worker", round: 1, text: "Searchable report" });
    if (ending === "archived") {
      const lease = readFileSync(marker);
      feed.close();
      // Even with a leftover marker, a closed run cannot be steered.
      writeFileSync(marker, lease, { mode: 0o600 });
    }
    try {
      // The fixture's split command waits for the viewer to exit.
      await openBoard(feed.id);
      const surface = readFileSync(join(home, "opened-board"), "utf8");
      if (ending === "archived") assert.doesNotMatch(surface, /Steer in OMP/);
      else assert.match(surface, /Steer in OMP/);
      if (ending === "click" || ending === "shortcut") assert.equal(readFileSync(log, "utf8"), "31415\n");
      else assert.equal(existsSync(log), false);
    } finally {
      feed.close();
    }
  `, true);
});

test("reading a feed includes early evidence and complete large posts", async () => {
  await inTempHome(String.raw`
    const feed = createFeed();
    feed.emit({ kind: "post", from: "Alice", round: 1, text: "oldest item" });
    for (let i = 0; i < 20; i++) {
      feed.emit({ kind: "post", from: "Alice", round: 2, text: "item " + i + " " + "é".repeat(900) });
    }
    feed.close();
    const preview = await showFeed(feed.id, false);
    assert.ok(Buffer.byteLength(preview) > 16 * 1024);
    assert.doesNotMatch(preview, /\uFFFD/);
    assert.match(preview, /^\[r1\] Alice: oldest item\n\[r2\] Alice: item 0 é/);
    assert.match(preview, /\[r2\] Alice: item 19 é+\n--- swarm feed closed ---$/);
  `);
});

test.each(["close", "unlink", "abandon"])("Tern split follows future events and the viewer exits on %s", async (ending) => {
  await inTempHome(String.raw`
    import { once } from "node:events";
    import { unlinkSync, utimesSync } from "node:fs";
    import { createServer } from "node:net";
    const ending = ${JSON.stringify(ending)};
    const feed = createFeed();
    const path = join(process.env.HOME, ".omp", "agent", "swarm", feed.id + ".log");
    const server = createServer();
    const connected = once(server, "connection");
    server.listen(join(process.env.HOME, "pane-output.sock"));
    await once(server, "listening");
    const first = "[r1] Alice: before opening --- swarm feed closed ---\n";
    const second = "[r2] Bob: arrived live\n";
    feed.emit({ kind: "post", from: "Alice", round: 1, text: "before opening\n--- swarm feed closed ---" });
    const opened = showFeed(feed.id, true).then(result => ({ result }), error => ({ error }));
    async function whileOpen(pending, expected) {
      const event = await Promise.race([pending.then(value => ({ value })), opened]);
      if (event.error) throw event.error;
      if (event.result) assert.fail("Pane closed before " + expected);
      return event.value;
    }
    let socket;
    try {
      [socket] = await whileOpen(connected, "connecting its output");
      const chunks = socket.setEncoding("utf8")[Symbol.asyncIterator]();
      let output = "";
      async function waitFor(line) {
        while (!output.includes(line)) {
          const chunk = await whileOpen(chunks.next(), "showing: " + line);
          assert.ok(!chunk.done, "Pane output ended before showing: " + line);
          output += chunk.value;
        }
      }
      await waitFor(first);
      feed.emit({ kind: "post", from: "Bob", round: 2, text: "arrived live" });
      await waitFor(second);
      if (ending === "close") feed.close();
      else if (ending === "unlink") unlinkSync(path);
      else {
        const old = new Date("2000-01-01T00:00:00Z");
        utimesSync(path, old, old);
      }
      for (let chunk = await chunks.next(); !chunk.done; chunk = await chunks.next()) {
        output += chunk.value;
      }
      const outcome = await opened;
      if (outcome.error) throw outcome.error;
      assert.match(outcome.result, /Opened swarm feed/);
      assert.equal(output, first + second + (ending === "close" ? "--- swarm feed closed ---\n" : ""));
    } finally {
      feed.close();
      socket?.destroy();
      server.close();
    }
  `, true);
});
