import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const boardSmoke = test.skipIf(process.env.SWARM_BOARD_SMOKE !== "1");

function writeFeed(directory: string, id: string, events: unknown[]) {
	const feed = join(directory, `${id}.swarm`);
	writeFileSync(feed, events.map(event => JSON.stringify(event)).join("\n") + "\n", { mode: 0o600 });
	return feed;
}

function playFixture(prepare: (directory: string) => string, size = "1480x900@1") {
	const root = mkdtempSync(join(tmpdir(), "swarm-board-"));
	try {
		const dir = (name: string) => {
			const path = join(root, name);
			mkdirSync(path, { recursive: true, mode: 0o700 });
			return path;
		};
		const fixtures = dir("app/tern");
		dir("app/tern/goldens/fixtures");
		symlinkSync(resolve(import.meta.dir, "../tern"), join(dir("app/tern-plugins/fixtures"), "swarm"), "dir");
		const artifacts = process.env.SWARM_BOARD_SMOKE_OUT;
		const scenario = prepare(dir("home/.omp/agent/swarm"));
		// Always drive the real layout and assertions. Only rasterize PNGs
		// when requested; the shader pass alone can take over 30s on llvmpipe.
		writeFileSync(join(root, "board.txt"), `plugins fixtures\n${artifacts ? scenario : scenario.replace(/^shot .+$/gm, "")}`);
		const result = Bun.spawnSync([process.env.TERN_REAL_BIN || "tern", "shot", "board.txt", "--flat", "--size", size, "--theme", "dark", "--out", artifacts ? resolve(artifacts) : "out"], {
			cwd: root, timeout: 30000,
			env: {
				HOME: dir("home"), PATH: process.env.PATH, LANG: "C.UTF-8", TERM: "xterm-256color", SHELL: "/bin/sh",
				TERN_CONFIG_DIR: dir("config"), TERN_DAEMON_SOCKET: join(root, "test.sock"), STENCIL_FIXTURE_ROOT: fixtures,
				XDG_CACHE_HOME: dir("cache"), XDG_STATE_HOME: dir("state"), XDG_DATA_HOME: dir("data"), XDG_RUNTIME_DIR: dir("runtime"),
			},
		});
		const stdout = result.stdout.toString();
		expect(result.exitCode, result.stderr.toString() + stdout).toBe(0);
		return stdout;
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
}

function playBoard(events: unknown[], scenario: string, size?: string) {
	playFixture(directory => `file open ${JSON.stringify(writeFeed(directory, crypto.randomUUID(), events))}
zoom
${scenario}`, size);
}

function runEvent(text: string) {
	return { kind: "post", from: "Worker", round: 1, at: Date.now(), text };
}

boardSmoke("the native Swarm Board palette lists live runs, cancels, and attaches the chosen run", () => {
	const stdout = playFixture(directory => {
		const now = Math.floor(Date.now() / 1000);
		const adaptive = "a1a1a1a1-0000-4000-8000-000000000001";
		const research = "b2b2b2b2-0000-4000-8000-000000000002";
		writeFeed(directory, adaptive, [runEvent("Adaptive swarm still running")]);
		writeFeed(directory, research, [runEvent("Chosen research swarm")]);
		const marker = join(directory, `${adaptive}.live`);
		writeFileSync(marker, JSON.stringify({
			started: now - 60, expires: now + 120, mode: "adaptive",
		}), { mode: 0o600 });
		writeFileSync(join(directory, `${research}.live`), JSON.stringify({
			started: now - 120, expires: now + 120, mode: "research",
		}), { mode: 0o600 });
		const terminal = join(directory, "terminal.txt");
		writeFileSync(terminal, "Original terminal pane\r\n");
		const identify = `local path = ${JSON.stringify(marker)}; local live = tern.json.decode(tern.fs.read(path, 512)); live.pane = tostring(cx.session:focused()); tern.fs.write(path, tern.json.encode(live)); return live.pane`;
		return `feed ${JSON.stringify(terminal)}
running omp
carly lua ${JSON.stringify(identify)}
carly ok
carly close
palette Open Swarm Board
key Enter
wait 250
boxes
shot swarm-live-picker
picker esc
expect "Original terminal pane"
plugins run plugin.swarm.open
wait 250
picker down
picker enter
plugins expect "Chosen research swarm"
shot swarm-live-selected
`;
	});
	expect(stdout).toContain("a1a1a1a1 · adaptive");
	expect(stdout).toContain("b2b2b2b2 · research");
	expect(stdout).toContain("current pane");
}, 35000);

boardSmoke("a single valid live marker attaches directly and invalid or stale entries are ignored", () => {
	playFixture(directory => {
		const now = Math.floor(Date.now() / 1000);
		const valid = { started: now - 120, expires: now + 120, mode: "research", pane: "751" };
		const entries = [
			["c3c3c3c3-0000-4000-8000-000000000003", JSON.stringify(valid)],
			["dead0001-0000-4000-8000-000000000001", JSON.stringify({ ...valid, expires: now - 1 })],
			["dead0002-0000-4000-8000-000000000002", JSON.stringify(valid) + " ".repeat(512)],
			["dead0003-0000-4000-8000-000000000003", "{broken JSON"],
			["dead0004-0000-4000-8000-000000000004", JSON.stringify({ ...valid, mode: "coding" })],
			["not-a-uuid", JSON.stringify(valid)],
		] as const;
		for (const [id, marker] of entries) {
			writeFeed(directory, id, [runEvent(id === entries[0][0] ? "Only active swarm" : "Not a live swarm")]);
			writeFileSync(join(directory, `${id}.live`), marker, { mode: 0o600 });
		}
		const orphan = "dead0005-0000-4000-8000-000000000005";
		const linked = "dead0006-0000-4000-8000-000000000006";
		const closed = "dead0007-0000-4000-8000-000000000007";
		writeFileSync(join(directory, `${orphan}.live`), JSON.stringify(valid), { mode: 0o600 });
		writeFeed(directory, linked, [runEvent("Not a live swarm")]);
		symlinkSync(`${orphan}.live`, join(directory, `${linked}.live`));
		writeFeed(directory, closed, [{ ...runEvent("Already closed"), kind: "close", state: "complete" }]);
		// Let the async host reply move focus from OMP to the new split
		// before asking the harness to inspect the focused plugin.
		return `running omp
plugins run plugin.swarm.open
wait 500
plugins expect "Only active swarm"
plugins expect "To steer, type in OMP pane 751."
shot swarm-live-single
`;
	});
}, 35000);

boardSmoke("the palette gives a no-live hint and can attach a saved swarm by short ID", () => {
	const stdout = playFixture(directory => {
		writeFeed(directory, "d4d4d4d4-0000-4000-8000-000000000004", [runEvent("Saved swarm from history")]);
		return `running omp
plugins run plugin.swarm.open
wait 250
boxes
palette Open Swarm Board by ID
key Enter
wait 250
type d4d4d4d4
picker enter
plugins expect "Saved swarm from history"
boxes
shot swarm-saved
`;
	});
	expect(stdout).toContain("No live swarm runs");
}, 35000);

boardSmoke("the palette rejects a short ID shared with a text-only run but accepts the full board ID", () => {
	const stdout = playFixture(directory => {
		const id = "abcdef01-0000-4000-8000-000000000001";
		writeFeed(directory, id, [runEvent("Requested board")]);
		writeFileSync(join(directory, `${id}.log`), "Same run");
		writeFileSync(join(directory, "abcdef01-0000-4000-8000-000000000002.log"), "Other run");
		return `running omp
plugins run plugin.swarm.open_by_id
wait 250
type ABCDEF01
picker enter
wait 250
boxes
plugins run plugin.swarm.open_by_id
wait 250
type ${id}
picker enter
plugins expect "Requested board"
`;
	});
	expect(stdout).toContain("More than one swarm matches");
}, 35000);

boardSmoke("a Tern delivery link opens the original report even on an older inbox page", () => {
	const events = [];
	for (let round = 1; round <= 80; round++) {
		const turn = { from: `Source${round % 12}`, round, wave: 1, at: 1700000000000 + round, via: "router" };
		events.push({ ...turn, kind: "post", text: round === 1 ? "Original outlier" : `Later sample ${round}` });
		events.push({ ...turn, kind: "route", text: "", recipients: ["Reviewer", "Analyst"], considered: 63 });
	}
	playBoard(events, `plugins expect "Later sample 80"
key ?
type outlier
key Enter
plugins expect "Original outlier"
plugins expect "Delivered to 2 of 63 peers"
click [data-id="main.body.trace.to1"]
plugins expect "80 received"
plugins expect "Original outlier"
key Space
plugins expect "Later sample 80"
shot latest
key Tab
key Tab
plugins expect "2 of 24 directed links near the selected sender."
`);
}, 35000);

boardSmoke("nested research owners and their independent roles are visible in Agents", () => {
	const events = [
		{ from: "Frontier", role: "wide-research", state: "running", text: "Task running" },
		{ from: "Frontier.Scale", role: "project-scout", state: "complete", text: "Task completed" },
		{ from: "Frontier.Rival", role: "research-critic", state: "running", text: "Task running" },
	].map((event, i) => ({ kind: "state", at: 1700000000000 + i, round: 0, ...event }));
	playBoard(events, `key Tab
plugins expect "wide-research"
plugins expect "Frontier.Scale"
plugins expect "Frontier.Rival"
plugins expect "research-critic"
plugins expect "project-scout"
shot nested-research
`);
}, 35000);

boardSmoke("inspectors show styled field values and keep the model that produced each post", () => {
	const events = [
		{ kind: "state", from: "Tester2", state: "queued", text: "Queued.", role: "tester", model: "deepseek", assignment: "Check the cutoff." },
		{ kind: "post", from: "Tester2", round: 1, text: "First observation.", via: "direct" },
		{ kind: "state", from: "Tester2", state: "running", round: 2, model: "boundless/alternate", text: "Rechecking." },
		{ kind: "route", from: "Tester2", round: 1, via: "direct", text: "", recipients: ["Critic2"] },
		{ kind: "state", from: "Swarm", state: "review", text: "Checking assumptions." },
	].map((event, i) => ({ at: 1700000000000 + i * 1000, wave: 1, round: 0, ...event }));
	playBoard(events, `plugins expect "First observation."
key Tab
plugins expect "boundless/alternate"
plugins expect "1 delivered · 0 received"
plugins expect "2023-11-14 22:13:23 UTC"
key Down
plugins expect "Not reported"
plugins expect "0 delivered · 1 received"
key Tab
plugins expect "2023-11-14 22:13:23 UTC"
key Tab
plugins expect "2023-11-14 22:13:24 UTC"
key Down
plugins expect "2023-11-14 22:13:23 UTC"
plugins expect "deepseek"
plugins expect "First observation."
key Down
plugins expect "2023-11-14 22:13:22 UTC"
plugins expect "boundless/alternate"
key Down
plugins expect "2023-11-14 22:13:21 UTC"
plugins expect "deepseek"
key Tab
plugins expect "Checking assumptions."
plugins expect "2023-11-14 22:13:24 UTC"
`, "1322x927@1");
}, 35000);

boardSmoke("a late receipt naming the old model cannot reassign a worker's next post", () => {
	const events = [
		{ kind: "post", round: 1, role: "tester", model: "old-model", text: "Initial check." },
		{ kind: "state", round: 2, state: "running", role: "critic", model: "current-model", text: "Rechecking." },
		{ kind: "route", round: 1, role: "tester", model: "old-model", recipients: ["Analyst"], text: "" },
		{ kind: "post", round: 2, text: "Second check." },
	].map((event, i) => ({ at: 1700000000000 + i * 1000, wave: 1, from: "Verifier", ...event }));
	playBoard(events, `plugins expect "Second check."
key Tab
plugins expect "2023-11-14 22:13:23 UTC"
plugins expect "current-model"
key Tab
plugins expect "2023-11-14 22:13:22 UTC"
key Tab
plugins expect "2023-11-14 22:13:23 UTC"
plugins expect "critic"
plugins expect "current-model"
`, "1322x927@1");
}, 35000);

boardSmoke("a worker's error stays visible in a narrow roster after an inbound delivery", () => {
	playBoard([
		{ kind: "error", from: "Trace", round: 1, at: 1700000000000, text: "Delivery failed." },
		{ kind: "route", from: "Source", round: 1, at: 1700000001000, text: "", recipients: ["Trace"] },
		{ kind: "error", from: "Source", round: 1, at: 1700000002000, text: "Another problem." },
	], `plugins expect "Activity feed"
key Tab
plugins expect "Worker state is reported"
plugins expect "Delivery failed."
key Enter
plugins expect "0 delivered · 1 received"
plugins expect "2023-11-14 22:13:21 UTC"
`, "640x800@1");
}, 35000);

boardSmoke("historical successful closures with failed deliveries show the issue in the header", () => {
  playBoard([
    { kind: "error", from: "Trace", round: 1, at: 1700000000000, text: "Delivery failed." },
    { kind: "close", from: "Swarm", round: 1, at: 1700000000001, state: "complete", text: "Closed." },
  ], `plugins expect "Complete with issues"
shot partial
`);
}, 35000);

boardSmoke("Tern isolates repeated worker assignments and deliveries by wave", () => {
	const events = [
		{ kind: "state", from: "R1", wave: 1, state: "queued", text: "Worker queued.", assignment: "Inspect the archived result" },
		{ kind: "state", from: "R1", wave: 1, state: "running", text: "Using archiveLookup" },
		{ kind: "post", from: "R2", wave: 1, round: 1, text: "Archived report" },
		{ kind: "route", from: "R2", wave: 1, round: 1, text: "", recipients: ["R1"] },
		{ kind: "post", from: "R2", wave: 1, round: 2, text: "Archived follow-up" },
		{ kind: "route", from: "R2", wave: 1, round: 2, text: "", recipients: ["R1"] },
		{ kind: "state", from: "R1", state: "running", role: "swarm-builder", text: "Using nativeTaskFixture" },
		{ kind: "state", from: "R1", wave: 2, state: "queued", text: "Worker queued.", assignment: "Audit current evidence" },
		{ kind: "state", from: "R1", wave: 2, state: "running", text: "Using currentLookup" },
		{ kind: "post", from: "R2", wave: 2, round: 1, text: "Current wave report" },
		{ kind: "route", from: "R2", wave: 2, round: 1, text: "", recipients: ["R1"] },
		{ kind: "state", from: "Swarm", wave: 2, state: "running", text: "Operator check started" },
	].map((event, i) => ({ round: 0, at: 1700000000000 + i, ...event }));
	playBoard(events, `plugins expect "Current wave report"
plugins expect "5 workers"
plugins expect "Wave 1: R1"
plugins expect "Wave 2: R1"
plugins expect "Native task: R1"
click [data-id="main.body.trace.to1"]
plugins expect "1 received"
plugins expect "Audit current evidence"
plugins expect "Current wave report"
click [data-id="main.body.trace.origin.focus"]
plugins expect "1 post    ·    1 delivered    ·    0 received"
key Tab
key Enter
plugins expect "2 received"
plugins expect "Inspect the archived result"
plugins expect "Archived follow-up"
key Tab
key Tab
key Down
key Enter
plugins expect "Wave 2: R2 → Wave 2: R1"
key Tab
key Tab
key /
type "Native task"
key Enter
plugins expect "0 posts    ·    0 delivered    ·    0 received"
plugins expect "Last tool   ·   Using nativeTaskFixture"
shot native-worker
`);
}, 35000);

boardSmoke("a narrow board exposes run outcome and reasons without losing peer traces or evidence", () => {
	const events = [
		{ kind: "state", from: "Swarm", state: "running", text: "Run started." },
		{ kind: "start", from: "Swarm", wave: 1, text: "Opening wave." },
		{ kind: "state", from: "Swarm", wave: 1, state: "queued", role: "reviewer", text: "Worker queued.", assignment: "Check routed evidence" },
		{ kind: "post", from: "Analyst", wave: 1, round: 1, via: "router", text: "Selected peer finding" },
		{ kind: "route", from: "Analyst", wave: 1, round: 1, via: "router", considered: 9, recipients: ["Swarm"], text: "Stopped peers were skipped." },
		{ kind: "post", from: "Swarm", wave: 1, round: 1, via: "router", text: "Unchanged worker finding" },
		{ kind: "route", from: "Swarm", wave: 1, round: 1, via: "router", considered: 9, recipients: [], text: "Unchanged for its peers." },
		{ kind: "done", from: "Swarm", wave: 1, round: 1, state: "complete", text: "Wave completed." },
		{ kind: "post", from: "Swarm", text: "Operator check passed." },
		{ kind: "error", from: "Swarm", text: "No confirmed integration." },
		{ kind: "close", from: "Swarm", state: "failed", text: `Missing final checkpoint · ${"settled evidence ".repeat(20)}decisive follow-up` },
	].map((event, i) => ({ round: 0, at: 1700000000000 + i, ...event }));
	playBoard(events, `plugins expect "Run outcome"
plugins expect "Missing final checkpoint"
plugins expect "No confirmed integration"
click [data-id="main.outcome.delivery"]
plugins expect "decisive follow-up"
click [data-id="main.body.inspect.back"]
plugins expect "Operator check passed."
click [data-id="main.stats.issues"]
plugins expect "Recorded errors and failed states"
click [data-id="main.tabs"] > button:first-child
plugins expect "Activity feed"
click [data-id="main.body.channel.channels"] > button:nth-child(2)
plugins expect "Unchanged worker finding"
click [data-id="main.body.channel.e6"]
plugins expect "Event details"
plugins expect "0 of 9 peers"
plugins expect "Unchanged for its peers."
click [data-id="main.body.trace.head.back"]
plugins expect "Activity feed"
click [data-id="main.body.channel.e4"]
plugins expect "Delivered to 1 of 9 peers"
plugins expect "Stopped peers were skipped."
click [data-id="main.body.trace.to1"]
plugins expect "Received by Swarm"
plugins expect "Selected peer finding"
shot narrow-outcome
`, "600x800@1");
}, 35000);
