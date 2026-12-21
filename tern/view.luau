local tern = require("tern")
local nav = require("./navigation")
local ui = tern.ui
local node, span = ui.node, ui.span

local M = {}

local state_words = {
	queued = { "Queued", "pending" }, running = { "Running", "accent" }, review = { "In review", "info" },
	complete = { "Complete", "success" }, failed = { "Failed", "error" }, cancelled = { "Cancelled", "warning" },
}
local event_words = {
	start = { "Wave start", "accent", "play" }, done = { "Wave end", "info", "stop" },
	post = { "Post", "muted", "message" }, route = { "Route", "info", "branch" },
	error = { "Error", "error", "warn" }, state = { "State", "muted", "activity" }, close = { "Closed", "muted", "lock" },
}
local tab_words = { agents = "Agents", timeline = "Timeline", routes = "Routes", evidence = "Evidence" }
local small_tabs = { agents = "Agents", timeline = "Log", routes = "Routes", evidence = "Evidence" }
local filter_words = { all = "All", posts = "Posts", routes = "Routes", lifecycle = "State", delivery = "Delivery", blockers = "Blockers" }
local context_notes = {
	agents = "Worker state is reported by the run. Select a worker to inspect its activity.",
	timeline = "Newest first · Select an event to read the original report.",
	routes = "Directed deliveries between peers, grouped by sender and recipient.",
	delivery = "Run-level state and final delivery. Wave endings do not close the run.",
	posts = "Worker and coordinator reports, not independently verified test results.",
	blockers = "Recorded errors and failed states. Later events may show a recovery.",
}

local function row(key, children, props)
	props = props or {}
	props.key = key
	props.gap = props.gap or "sm"
	return node("row", props, children)
end

local function col(key, children, props)
	props = props or {}
	props.key = key
	props.gap = props.gap or "sm"
	return node("col", props, children)
end

local function text(key, content, token, props)
	props = props or {}
	props.key = key
	if type(content) == "table" then
		props.spans = content
	elseif token then
		props.spans = { span(content, token) }
	else
		props.text = content
	end
	return node("text", props)
end

local function button(key, label, act, props)
	props = props or {}
	props.key = key
	props.actions = { click = act }
	return ui.button(label, props)
end

local function badge(key, value, tone, title)
	return node("badge", { key = key, text = value, tone = tone, title = title })
end

local function empty(title, detail, icon, tone, children)
	return node("empty", { key = "empty", title = title, text = detail, icon = icon, tone = tone }, children)
end

local function number(value)
	return { span(tostring(value), "mono") }
end

local function time(at, full)
	return os.date(if full then "!%Y-%m-%d %H:%M:%S UTC" else "!%H:%M:%S", math.floor(at / 1000))
end

local function closed_status(data)
	local state = data.closed.state or data.run_state
	if state == "complete" or state == "failed" or state == "cancelled" then return state_words[state] end
	return { "Closed", "muted" }
end

local function header(state, narrow)
	local data = state.data
	local status = if state.invalid then { "Invalid feed", "error" }
		elseif state.read_error then { "Unavailable", "warning" }
		elseif data.closed then closed_status(data)
		else { "Following", "accent", "Reading this file for new events; the producer may no longer be running." }
	local latest = data.events[#data.events]
	local subtitle = { span(if state.id then state.id:sub(1, 8) else "Read-only viewer", "mono muted") }
	if latest then
		table.insert(subtitle, span("  ·  Last event ", "muted"))
		table.insert(subtitle, span(time(latest.at, false) .. " UTC", "mono muted"))
	elseif state.id then
		table.insert(subtitle, span("  ·  Read-only viewer", "muted"))
	end
	local reported = not data.closed and state_words[data.run_state]
	local line = reported and { span("Last reported: ", "muted"), span(reported[1], reported[2]) }
	if line and not narrow then
		table.insert(subtitle, "  ·  ")
		for _, part in ipairs(line) do table.insert(subtitle, part) end
	end
	local identity = {
		text("title", "Swarm Board", "title"),
		text("meta", subtitle, nil, { title = if latest then time(latest.at, true) .. " · " .. state.id else state.id, wrap = "none" }),
	}
	if line and narrow then table.insert(identity, text("reported", line, nil, { wrap = "none" })) end
	return row("heading", {
		col("identity", identity, { gap = "none", grow = 1, min = { w = 0 } }),
		badge("phase", status[1], status[2], status[3]),
	}, { justify = "between", align = "center", gap = if narrow then "xs" else "md" })
end

local function stats(data, narrow)
	local complete = 0
	for _, a in ipairs(data.agents) do if a.state == "complete" then complete += 1 end end
	local boundary = data.boundary
	local items = {
		{ label = "Workers", value = number(#data.agents), sub = tostring(complete) .. " complete" },
		{ label = "Wave", value = if boundary then number(boundary.wave or (if boundary.round > 0 then boundary.round else "—")) else "—",
			sub = if boundary then (if boundary.kind == "done" then "Wave ended" else "Wave started") else "No wave yet" },
	}
	if not narrow then
		table.insert(items, { label = "Deliveries", value = number(data.route_count), sub = tostring(#data.edges) .. " directed links" })
		table.insert(items, { label = "Alerts", value = number(#data.blockers), sub = "Reported issues", tone = if #data.blockers > 0 then "error" else nil })
	end
	return node("stats", { key = "stats", items = items })
end

local function tabs(state, compact)
	local data = state.data
	local counts = { agents = #data.agents, timeline = #data.events, routes = #data.edges, evidence = #data.blockers }
	local items = {}
	for _, id in ipairs(nav.tabs) do
		table.insert(items, { id = id, label = (if compact then small_tabs else tab_words)[id],
			badge = if not compact and counts[id] > 0 then tostring(counts[id]) else nil })
	end
	return node("tabs", { key = "tabs", items = items, active = state.tab })
end

local function filters(state)
	local choices = nav.choices(state)
	if not choices then return nil end
	local items = {}
	for _, value in ipairs(choices) do
		local label = if state.tab == "evidence" and value == "posts" then "Reports" else filter_words[value]
		table.insert(items, { id = value, label = label })
	end
	return node("tabs", { key = "filter", variant = "segmented", active = state[state.tab], items = items, aria = "Event filter" })
end

local function scope(state)
	if not state.focus and not state.edge then return nil end
	local label = if state.focus then state.focus else state.edge.from .. " → " .. state.edge.to
	return row("scope", {
		text("name", { span("Focus  ", "muted"), span(label, "strong") }, nil, { grow = 1, wrap = "none" }),
		button("clear", "Clear focus", "clear", { keys = { "esc" }, variant = "quiet", size = "sm", icon = "x" }),
	}, { align = "center", justify = "between" })
end

local columns = {
	agents = {
		{ id = "worker", head = "Worker", grow = 1, priority = 10 },
		{ id = "state", head = "State", priority = 9 },
		{ id = "posts", head = "Posts", align = "end", mono = true, priority = 2 },
	},
	routes = {
		{ id = "path", head = "Directed route", grow = 1, priority = 10 },
		{ id = "last", head = "Last (UTC)", mono = true, priority = 1 },
		{ id = "count", head = "Sent", align = "end", mono = true, priority = 9 },
	},
	events = {
		{ id = "at", head = "UTC", mono = true, priority = 4 },
		{ id = "event", head = "Event", priority = 9 },
		{ id = "summary", head = "From · summary", grow = 1, priority = 10 },
	},
}

local function lifecycle_state(event)
	return if event.kind == "state" or event.kind == "close" then event.state else nil
end

local function event_style(event)
	local kind = event_words[event.kind]
	local state = lifecycle_state(event)
	local word = state and state_words[state]
	return if word then { word[1], word[2], kind[3] } else kind
end

local function list(state, entries, selection)
	local tab = state.tab
	local rows = table.create(#entries)
	local empty_text
	if tab == "agents" then
		empty_text = "No workers have reported yet."
		for _, item in ipairs(entries) do
			local status = state_words[item.state] or { "Observed", "muted" }
			local name = { span(item.name, "strong") }
			if item.role then table.insert(name, span("  ·  " .. item.role, "muted")) end
			table.insert(rows, { id = tostring(item.id), cells = { name,
				{ text = status[1], dot = status[2], tone = status[2] }, tostring(item.posts) } })
		end
	elseif tab == "routes" then
		empty_text = "No directed delivery has been recorded."
		for _, item in ipairs(entries) do
			local path = { span(item.from, "strong"), span("  →  ", "dim"), span(item.to, "strong") }
			table.insert(rows, { id = tostring(item.id), cells = { path, time(item.events[#item.events].at, false), tostring(#item.events) } })
		end
	else
		empty_text = if tab == "evidence" then "Nothing recorded in this view." else "No events match this scope and filter."
		for _, event in ipairs(entries) do
			local style = event_style(event)
			local summary = { span(event.from, "strong") }
			if event.summary ~= "" then table.insert(summary, span("  ·  " .. event.summary, "muted")) end
			table.insert(rows, { id = tostring(event.id), cells = {
				time(event.at, false), { text = style[1], dot = style[2], tone = style[2] }, summary,
			} })
		end
	end
	local result = ui.table(columns[tab] or columns.events, rows, {
		selectable = true, selected = selection and tostring(selection.id), empty = empty_text,
	})
	result.p.key = "rows"
	return result
end

local function details(state, item, wide, keyboard)
	local body = {}
	local heading, meta, icon, tone, action, button_name
	if state.tab == "agents" then
		local status = state_words[item.state] or { "Observed", "muted" }
		heading, meta, icon = item.name, item.role or "Worker", "user"
		tone = status[2]
		local facts = {
			{ "State", span(status[1], status[2]) },
			{ "Model", span(item.model or "Not reported", "mono") },
			{ "Routes", span(item.sent .. " sent · " .. item.received .. " received", "mono") },
			{ "Last seen", span(time(item.last.at, true), "mono") },
		}
		table.insert(body, ui.kv(facts))
		if item.last_post and item.last_post.text ~= "" then
			table.insert(body, ui.rule("Latest report"))
			table.insert(body, text("report", item.last_post.summary, nil, { lines = 5 }))
		end
		if item.last_problem then
			table.insert(body, ui.rule("Last reported issue"))
			table.insert(body, text("issue", item.last_problem.summary, "error", { lines = 3 }))
		end
		action, button_name = "focus", "Focus timeline"
	elseif state.tab == "routes" then
		local last = item.events[#item.events]
		heading, meta, icon, tone = "Directed delivery", "Peer routing", "branch", "info"
		table.insert(body, ui.kv({
			{ "From", item.from }, { "To", item.to }, { "Delivered", number(#item.events) },
			{ "First seen", span(time(item.events[1].at, true), "mono") },
			{ "Last seen", span(time(last.at, true), "mono") },
		}))
		if last.text ~= "" then
			table.insert(body, ui.rule("Latest delivery"))
			table.insert(body, text("delivery", last.summary, nil, { lines = 5 }))
		end
		action, button_name = "route", "Inspect route events"
	else
		local kind = event_words[item.kind]
		heading, icon, tone = kind[1], kind[3], event_style(item)[2]
		meta = { span("#" .. item.id, "mono"), span("  ·  " .. item.from, "muted") }
		local facts = { { "Time", span(time(item.at, true), "mono") } }
		if item.round > 0 then table.insert(facts, { "Round", number(item.round) }) end
		if item.wave then table.insert(facts, { "Wave", number(item.wave) }) end
		local status = lifecycle_state(item)
		if status then table.insert(facts, { "State", span(state_words[status][1], state_words[status][2]) }) end
		if item.role then table.insert(facts, { "Role", item.role }) end
		if item.model then table.insert(facts, { "Model", span(item.model, "mono") }) end
		if item.recipients and #item.recipients > 0 then table.insert(facts, { "To", table.concat(item.recipients, ", ") }) end
		table.insert(body, ui.kv(facts))
		table.insert(body, ui.rule(if item.kind == "post" then "Reported text" else "Event text"))
		local message, page, pages = nav.message(state, item)
		if pages > 1 then
			table.insert(body, node("pager", { key = "text-pages", page = page, pages = pages, aria = "Event text pages" }))
			table.insert(body, row("text-controls", {
				text("text-keys", { span(", .", "key"), span(" turn text page", "muted") }),
				row("jumps", {
					button("first", "First", "text-first", { keys = { "<" }, size = "sm", variant = "quiet", disabled = page == 1 }),
					button("last", "Last", "text-last", { keys = { ">" }, size = "sm", variant = "quiet", disabled = page == pages }),
				}, { gap = "xs" }),
			}, { align = "center", justify = "between", wrap = true }))
		end
		table.insert(body, text("message", if message ~= "" then message else "No additional text recorded.",
			if message == "" then "muted" else nil, { measure = "prose" }))
	end
	local card = ui.card(heading, body, { key = "card", meta = meta, icon = icon, tone = tone })
	local children = { card }
	if action then
		table.insert(children, row("actions", {
			button("primary", button_name, action, { keys = if keyboard then { "enter" } else nil, size = "sm", variant = "primary", icon = "arrow-right" }),
		}, { justify = "end" }))
	end
	return col("detail", children, if wide then { basis = 0.46, min = { w = "34ch" }, max = { w = "56ch" } } else nil)
end

local function route_graph(data, selected, wide)
	if not selected then return nil end
	local max_nodes, max_edges = if wide then 6 else 4, if wide then 12 else 6
	local names, ids, links = {}, {}, {}

	local function add_edge(link)
		local left, right = ids[link.from], ids[link.to]
		local extra = (if left then 0 else 1) + (if right or link.to == link.from then 0 else 1)
		if #links == max_edges or #names + extra > max_nodes then return false end
		if not left then
			table.insert(names, link.from)
			ids[link.from] = #names
		end
		if not right and link.to ~= link.from then
			table.insert(names, link.to)
			ids[link.to] = #names
		end
		table.insert(links, link)
		return true
	end

	local focused = #data.edges > max_edges
	if not focused then
		for _, link in ipairs(data.edges) do
			if not add_edge(link) then focused = true; break end
		end
	end
	if focused then
		table.clear(names); table.clear(ids); table.clear(links)
		add_edge(selected)
		for _, link in ipairs(data.edges) do
			if #links == max_edges then break end
			if link ~= selected and (link.from == selected.from or link.to == selected.from) then
				add_edge(link)
			end
		end
	end

	local source = { "```mermaid", if wide then "flowchart LR" else "flowchart TB" }
	for index, name in ipairs(names) do
		-- Only short, inert aliases ever enter the chart source. Opaque IDs
		-- and numeric delivery counts supply all Mermaid syntax.
		local alias = if #name <= 18 and name:match("^[A-Za-z][A-Za-z0-9 _%-]*$") then name else "Peer " .. index
		table.insert(source, string.format('p%d["%s"]', index, alias))
	end
	for _, link in ipairs(links) do
		table.insert(source, string.format("p%d -->|%d| p%d", ids[link.from], #link.events, ids[link.to]))
	end
	table.insert(source, "```")
	local diagram = ui.md(table.concat(source, "\n"), { run = false })
	diagram.p.key = "graph"
	diagram.p.aria = "Directed peer communication graph"
	local caption = if focused
		then string.format("%d of %d directed links near the selected sender. The table shows all links.", #links, #data.edges)
		else "Arrows show direction; each number is the recorded delivery count."
	return col("topology", {
		ui.rule("Communication graph"),
		text("caption", caption, "muted"),
		diagram,
	}, { gap = "xs" })
end

local function content(state, wide)
	local data = state.data
	if state.invalid then
		return empty("This is not a Swarm feed", "Open a UUIDv4 .swarm file directly inside ~/.omp/agent/swarm.", "shield-alert", "error")
	elseif state.read_error and #data.events == 0 then
		return empty("Could not read the feed", "It must be a readable, regular file, not a symbolic link.", "warn", "error", {
			button("retry", "Retry", "retry", { icon = "repeat", keys = { "r" } }),
		})
	elseif #data.events == 0 and data.skipped == 0 then
		return col("waiting", {
			node("shimmer", { key = "watch", text = "Waiting for the first event…" }),
			text("sub", "The board updates as complete records are appended.", "muted"),
			node("skeleton", { key = "shape", variant = "rows", count = 3 }),
		}, { gap = "md" })
	end
	local entries, selected, count, page, size = nav.visible(state)
	local item = entries[selected or 1]
	if not wide and state.inspect and item then
		return col("inspect", {
			button("back", "Back to " .. tab_words[state.tab]:lower(), "back", { icon = "back", keys = { "esc" }, size = "sm", variant = "quiet" }),
			details(state, item, false, true),
		})
	end
	local note = context_notes[if state.tab == "evidence" then state.evidence else state.tab]
	local list_children = {}
	local filter = filters(state)
	if filter then table.insert(list_children, filter) end
	local focused = if state.tab == "timeline" then scope(state) else nil
	if focused then table.insert(list_children, focused) end
	table.insert(list_children, text("hint", note, "muted"))
	table.insert(list_children, list(state, entries, if wide or selected then item else nil))
	if count > size then
		table.insert(list_children, node("pager", { key = "pager", total = count, page = page, size = size }))
	end
	local master = col("list", list_children, { grow = 1, basis = 0, min = { w = 0 } })
	local graph = if state.tab == "routes" then route_graph(data, item, wide) else nil
	if wide and item then
		return row("panels", { master, details(state, item, true, true) }, { align = "start", gap = "lg" }), graph
	end
	return row("panels", { master }, { align = "start" }), graph
end

function M.render(state, cx)
	local wide = M.wide(cx)
	local children = { header(state, not wide) }
	local data = state.data
	if not state.invalid then
		table.insert(children, stats(data, not wide))
		table.insert(children, tabs(state, (cx.cols or 0) < 65))
	end
	if data.skipped > 0 or (state.read_error and #data.events > 0) then
		local warnings = {}
		if state.read_error then table.insert(warnings, "Feed unavailable; showing the last readable data.") end
		if data.skipped > 0 then table.insert(warnings, data.skipped .. " invalid record(s) skipped.") end
		table.insert(children, text("warning", table.concat(warnings, " "), "warning"))
	end
	local panel, graph = content(state, wide)
	local body = if not graph then { panel } elseif wide then { graph, panel } else { panel, graph }
	table.insert(children, node("scroll", { key = "body", variant = "bar", grow = 1, basis = 0, min = { h = 0 } }, body))
	local dock
	if not state.invalid then
		local compact = (cx.cols or 0) < 55
		local legend = {
			span("tab", "key"), span(" views  ", "muted"), span("↑↓", "key"), span(" choose  ", "muted"),
			span("enter", "key"), span(" inspect", "muted"),
		}
		local contextual = {}
		if nav.choices(state) then
			table.insert(contextual, span("f", "key")); table.insert(contextual, span(" filter  ", "muted"))
		end
		table.insert(contextual, span("[ ]", "key")); table.insert(contextual, span(" pages  ", "muted"))
		table.insert(contextual, span("esc", "key")); table.insert(contextual, span(" back", "muted"))
		if compact then
			dock = col("dock", { text("keys", legend), text("context", contextual) }, { gap = "xs" })
		else
			table.insert(legend, "   ")
			for _, key in ipairs(contextual) do table.insert(legend, key) end
			dock = col("dock", { text("keys", legend) })
		end
	end
	return { main = col("main", children, { gap = "md" }), dock = dock }
end

function M.wide(cx)
	return (cx.cols or 0) >= 91
end

return M
