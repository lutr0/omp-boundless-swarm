local tern = require("tern")
local nav = require("./navigation")
local stream = require("./stream")
local ui = tern.ui
local node, span = ui.node, ui.span

local M = {}

local state_words = {
	unconfirmed = { "Unconfirmed", "muted" },
	queued = { "Queued", "pending" }, running = { "Running", "accent" }, review = { "In review", "info" },
	complete = { "Complete", "success" }, failed = { "Failed", "error" }, cancelled = { "Cancelled", "warning" },
}
local event_words = {
	start = { "Wave start", "accent", "play" }, done = { "Wave end", "info", "stop" },
	post = { "Post", "muted", "message" }, route = { "Route", "info", "branch" },
	error = { "Error", "error", "warn" }, state = { "State", "muted", "activity" }, close = { "Closed", "muted", "lock" },
}
local tab_words = { feed = "Feed", agents = "Agents", timeline = "Timeline", routes = "Routes", evidence = "Evidence" }
local small_tabs = { feed = "Feed", agents = "Team", timeline = "Log", routes = "Routes", evidence = "Evidence" }
local filter_words = { all = "All", posts = "Posts", routes = "Routes", lifecycle = "State", delivery = "Delivery", blockers = "Issues" }
local context_notes = {
	agents = "Worker state is reported by the run. Select a worker to inspect its activity.",
	timeline = "Newest first · Select an event to read the original report.",
	routes = "Peer inbox deliveries, not acknowledgements. For all receipts use Feed → Routes; for parent-only reports use Feed → Posts.",
	delivery = "Coordinator reports, wave outcomes and the final run outcome. A wave ending does not close the run.",
	posts = "Worker and coordinator reports, not independently verified results.",
	blockers = "Recorded errors and failed states or waves. Later events may show a recovery.",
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

-- Tern kv accepts a string or a list of spans, not a bare styled span.
local function fact(label, value, tone)
	return { label, { span(tostring(value), tone or "mono") } }
end

local function time(at, full)
	return os.date(if full then "!%Y-%m-%d %H:%M:%S UTC" else "!%H:%M:%S", math.floor(at / 1000))
end

local function closed_state(data)
	local state = data.closed.state or data.run_state
	return if state == "complete" or state == "failed" or state == "cancelled" then state else nil
end

local function closed_status(data)
	local state = closed_state(data)
	if state == "complete" and #data.blockers > 0 then
		return { "Complete with issues", "warning", "Review recorded issues before relying on the result." }
	end
	if state then return state_words[state] end
	return { "Closed", "muted" }
end

local function header(state, cols)
	local data = state.data
	local status = if state.invalid then { "Invalid feed", "error" }
		elseif state.read_error then { "Unavailable", "warning" }
		elseif data.loading then { "Indexing", "pending" }
		elseif data.closed then closed_status(data)
		elseif state.pin then { "Live intake", "accent", "New events are still being indexed." }
		else { "Following", "accent", "Reading appended records. Producer liveness is not inferred." }
	local latest = data.events[#data.events]
	local title = { span("Swarm Board", "title") }
	if state.id and cols >= 60 then table.insert(title, span("   /   " .. state.id:sub(1, 8), "mono muted")) end
	local items = { text("title", title, nil, { grow = 1, wrap = "none" }) }
	if latest and cols >= 96 then
		local line = { span(time(latest.at, false) .. " UTC", "mono muted") }
		local reported = not data.closed and state_words[data.run_state]
		if reported then
			table.insert(line, span("    Last reported: ", "muted"))
			table.insert(line, span(reported[1], reported[2]))
		end
		table.insert(items, text("time", line, nil, { title = time(latest.at, true) }))
	end
	if state.pin then table.insert(items, badge("pin", "Pinned", "warning")) end
	table.insert(items, badge("phase", status[1], status[2], status[3]))
	if state.live_pane then
		if state.steering then
			table.insert(items, button("steer", "Steer in OMP", "steer", {
				size = "sm", keys = { "s" }, title = "Focus the owning OMP pane to type your steer",
			}))
		end
		if not state.steering or state.steer_failed then
			table.insert(items, text("steer-hint", "To steer, type in OMP pane " .. state.live_pane .. ".", "muted"))
		end
	end
	return row("heading", items, { align = "center", gap = "md", wrap = true, role = "sw-head" })
end

local function outcome(data)
	local event = data.closed
	local title, summary, tone
	if event then
		local status = closed_status(data)
		title, tone = "Run outcome", status[2]
		local legacy = event.summary == "Swarm feed closed." or event.summary == "Closed." or event.summary == ""
		if not legacy then
			summary = event.summary
		elseif not closed_state(data) then
			summary = "No final status recorded."
		end
	elseif data.boundary and data.boundary.kind == "done" and data.boundary.state then
		event = data.boundary
		local word = state_words[event.state]
		title, tone = if event.wave then "Wave " .. event.wave else "Wave", word[2]
		summary = word[1] .. (if event.summary == "" then "" else " · " .. event.summary)
	end
	local issue = data.last_issue
	if not summary and not issue and data.closed then
		local state = closed_state(data)
		if (state == "failed" or state == "cancelled") and data.boundary and data.boundary.kind == "done"
			and data.boundary.state == state and data.boundary.summary ~= "" then
			summary = data.boundary.summary
		elseif state == "failed" then summary = "No failure reason recorded." end
	end
	if not summary and not issue then return nil end

	local lines = {}
	if summary then
		table.insert(lines, text("summary", { span(title .. " · ", tone), span(summary) }, nil, { lines = 2 }))
	end
	if issue then
		table.insert(lines, text("issue", { span("Last recorded issue · ", "warning"), span(issue.summary) }, nil, { lines = 2 }))
	end
	return row("outcome", {
		col("copy", lines, { grow = 1, min = { w = 0 }, gap = "xs", role = "sw-outcome" }),
		button("delivery", "Details", if summary then "outcome:" .. event.id else "issues", { size = "sm", variant = "quiet", icon = "arrow-right" }),
	}, { align = "start" })
end

local function stats(data, cols)
	local function stat(key, value, title, tone)
		return text(key, { span(tostring(value), tone or "strong"), span(" " .. title, "muted") })
	end
	local latest = data.boundary
	local items = { stat("workers", #data.agents, if #data.agents == 1 then "worker" else "workers"), stat("active", data.active, "active", "accent") }
	if cols >= 64 then table.insert(items, stat("complete", data.completed, "complete", "success")) end
	if latest and latest.wave and cols >= 56 then
		table.insert(items, text("wave", { span("Wave ", "muted"), span(tostring(latest.wave), "strong") }))
	end
	if cols >= 48 then table.insert(items, stat("posts", #data.posts, if #data.posts == 1 then "post" else "posts")) end
	table.insert(items, stat("sent", data.route_count, if cols < 50 then "sent" elseif data.route_count == 1 then "delivery" else "deliveries"))
	if #data.blockers > 0 then
		table.insert(items, button("issues", #data.blockers .. (if #data.blockers == 1 then " issue" else " issues"),
			"issues", { size = "sm", variant = "quiet", tone = "error", title = "Recorded issue entries" }))
	end
	return row("stats", items, { gap = if cols < 65 then "sm" else "lg", align = "center", wrap = true })
end

local function tabs(state, compact)
	local data = state.data
	local counts = { feed = #data.stream, agents = #data.agents, timeline = #data.events, routes = #data.edges, evidence = #data[state.evidence] }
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

local function endpoint(name, worker)
	return if worker then worker.label else name
end

local function scope(state)
	local edge = state.edge
	if not state.focus and not edge then return nil end
	local label = if state.focus then state.focus.label
		else endpoint(edge.from, edge.sender) .. " → " .. endpoint(edge.to, edge.recipient)
	return row("scope", {
		text("name", { span("Focus  ", "muted"), span(label, "strong") }, nil, { grow = 1, min = { w = 0 }, lines = 2 }),
		button("clear", "Clear focus", "clear", { keys = { "esc" }, variant = "quiet", size = "sm", icon = "x" }),
	}, { align = "center", justify = "between" })
end

local columns = {
	agents = {
		{ id = "worker", head = "Worker", grow = 1, priority = 10 },
		{ id = "state", head = "State", priority = 9 },
		{ id = "work", head = "Current activity", grow = 2, priority = 5 },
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
	return if event.kind == "state" or event.kind == "done" or event.kind == "close" then event.state else nil
end

local function event_style(event)
	local kind = event_words[event.kind]
	local state = lifecycle_state(event)
	local word = state and state_words[state]
	if not word then return kind end
	local label = if event.kind == "done" then "Wave " .. word[1]:lower()
		elseif event.kind == "close" then "Run " .. word[1]:lower() else word[1]
	return { label, word[2], kind[3] }
end

local function list(state, entries, selection)
	local tab = state.tab
	local rows = table.create(#entries)
	local empty_text
	if tab == "agents" then
		empty_text = "No workers have reported yet."
		for _, item in ipairs(entries) do
			local status = state_words[item.state] or { "Observed", "muted" }
			local name = { span(item.label, "strong") }
			if item.role then table.insert(name, span("  ·  " .. item.role, "muted")) end
			table.insert(rows, { id = tostring(item.id), cells = { name,
				{ text = status[1], dot = status[2], tone = status[2] },
				stream.doing(item),
				tostring(item.posts) } })
		end
	elseif tab == "routes" then
		empty_text = "No directed delivery has been recorded."
		for _, item in ipairs(entries) do
			local path = { span(endpoint(item.from, item.sender), "strong"), span("  →  ", "dim"),
				span(endpoint(item.to, item.recipient), "strong") }
			table.insert(rows, { id = tostring(item.id), cells = { path, time(item.events[#item.events].at, false), tostring(#item.events) } })
		end
	else
		empty_text = if tab == "evidence" then "Nothing recorded in this view." else "No events match this scope and filter."
		for _, event in ipairs(entries) do
			local style = event_style(event)
			local summary = { span(endpoint(event.from, event.author), "strong") }
			if event.summary ~= "" then
				table.insert(summary, span("  ·  " .. event.summary, "muted"))
			elseif event.kind == "route" then
				local _, _, targets, channel = stream.delivery(state.data, event)
				local destination = if targets then " → " .. targets[1] .. (if #targets > 1 then " +" .. (#targets - 1) else "")
					else "  ·  " .. channel
				table.insert(summary, span(destination, "muted"))
			end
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
		heading, meta, icon = item.label, item.role or "Worker", "user"
		tone = status[2]
		local facts = {
			fact("State", status[1], status[2]),
			fact("Model", item.model or "Not reported"),
			fact("Posts", item.posts),
			fact("Routes", item.sent .. " delivered · " .. item.received .. " received"),
			fact("Last seen", time(item.last.at, true)),
		}
		if item.wave then table.insert(facts, fact("Wave", item.wave)) end
		table.insert(body, ui.kv(facts))
		if item.assignment then
			table.insert(body, ui.rule("Assignment"))
			table.insert(body, text("assignment", item.assignment))
		end
		if item.last_state and item.last_state.summary ~= "" then
			table.insert(body, text("activity", item.last_state.summary, "muted"))
		end
		if item.last_post and item.last_post.text ~= "" then
			table.insert(body, ui.rule("Latest report"))
			table.insert(body, text("report", item.last_post.summary, nil, { lines = 5 }))
		end
		if item.last_problem then
			table.insert(body, ui.rule("Last reported issue"))
			table.insert(body, text("issue", item.last_problem.summary, "error", { lines = 3 }))
		end
		action, button_name = "focus", "Open worker feed"
	elseif state.tab == "routes" then
		local last = item.events[#item.events]
		heading, meta, icon, tone = "Directed delivery", "Peer routing", "branch", "info"
		table.insert(body, ui.kv({
			{ "From", endpoint(item.from, item.sender) }, { "To", endpoint(item.to, item.recipient) },
			fact("Delivered", #item.events),
			fact("First seen", time(item.events[1].at, true)),
			fact("Last seen", time(last.at, true)),
		}))
		local original = nav.original(state.data, last)
		if original.text ~= "" then
			table.insert(body, ui.rule("Latest delivery"))
			table.insert(body, text("delivery", original.summary, nil, { lines = 5 }))
		end
		action, button_name = "route", "Inspect route events"
	else
		local kind = event_words[item.kind]
		heading, icon, tone = kind[1], kind[3], event_style(item)[2]
		meta = { span("#" .. item.id, "mono"), span("  ·  " .. endpoint(item.from, item.author), "muted") }
		local facts = { fact("Time", time(item.at, true)) }
		if item.round > 0 then table.insert(facts, fact("Round", item.round)) end
		if item.wave then table.insert(facts, fact("Wave", item.wave)) end
		local status = lifecycle_state(item)
		if status then table.insert(facts, fact("State", state_words[status][1], state_words[status][2])) end
		if item.role then table.insert(facts, { "Role", item.role }) end
		if item.model then table.insert(facts, fact("Model", item.model)) end
		local receipt
		if item.kind == "post" or item.kind == "route" then
			local original, route, targets, channel = stream.delivery(state.data, item)
			receipt = if route ~= original then route else nil
			table.insert(facts, { "Delivery", channel })
			local count = stream.recipient_count(route)
			if count then table.insert(facts, { "Peers", count }) end
			if targets then table.insert(facts, { "To", table.concat(targets, ", ") }) end
			local mode = (route and route.via) or original.via
			if mode then table.insert(facts, { "Via", stream.mode_name(mode) }) end
		end
		if item.assignment then table.insert(facts, { "Assignment", item.assignment }) end
		table.insert(body, ui.kv(facts))
		if receipt and receipt.text ~= "" then table.insert(body, text("receipt", receipt.text, "muted")) end
		local original = nav.original(state.data, item)
		table.insert(body, ui.rule(if original.kind == "post" then "Original post" else "Event text"))
		local message, page, pages = nav.message(state, original)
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
			if message == "" then "muted" else nil, { measure = "prose", role = "sw-body" }))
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
		local sender, recipient = link.sender, link.recipient
		local left, right = ids[sender], ids[recipient]
		local extra = (if left then 0 else 1) + (if right or recipient == sender then 0 else 1)
		if #links == max_edges or #names + extra > max_nodes then return false end
		if not left then
			table.insert(names, sender.label)
			ids[sender] = #names
		end
		if not right and recipient ~= sender then
			table.insert(names, recipient.label)
			ids[recipient] = #names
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
		for _, link in ipairs(selected.sender.links) do
			if #links == max_edges then break end
			if link ~= selected then add_edge(link) end
		end
	end

	local source = { "```mermaid", if wide then "flowchart LR" else "flowchart TB" }
	for index, name in ipairs(names) do
		-- Only short, inert aliases ever enter the chart source. Opaque IDs
		-- and numeric delivery counts supply all Mermaid syntax.
		local alias = if #name <= 18 and name:match("^[A-Za-z][A-Za-z0-9 _:%-]*$") then name else "Peer " .. index
		table.insert(source, string.format('p%d["%s"]', index, alias))
	end
	for _, link in ipairs(links) do
		table.insert(source, string.format("p%d -->|%d| p%d", ids[link.sender], #link.events, ids[link.recipient]))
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
	elseif #data.events == 0 and data.skipped > 0 then
		return empty("No valid events yet", "Waiting for the next complete record.", "warn", "warning")
	elseif #data.events == 0 then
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
	local cols = cx.cols or 0
	local children = { header(state, cols) }
	local data = state.data
	if not state.invalid then
		local result = outcome(data)
		if result then table.insert(children, result) end
		table.insert(children, stats(data, cols))
		table.insert(children, tabs(state, cols < 78))
	end
	if data.skipped > 0 or (state.read_error and #data.events > 0) then
		local warnings = {}
		if state.read_error then table.insert(warnings, "Feed unavailable; showing the last readable data.") end
		if data.skipped > 0 then table.insert(warnings, data.skipped .. " invalid record(s) skipped.") end
		table.insert(children, text("warning", table.concat(warnings, " "), "warning"))
	end
	if state.tab == "feed" and not state.invalid and #data.events > 0 then
		table.insert(children, stream.render(state, cx))
	else
		local panel, graph = content(state, wide)
		local body = if graph then { panel, graph } else { panel }
		table.insert(children, node("scroll", { key = "body", variant = "bar", grow = 1, basis = 0, min = { h = 0 } }, body))
	end
	local dock
	if not state.invalid then
		local compact = (cx.cols or 0) < 55
		local legend = {
			span("tab", "key"), span(" views  ", "muted"), span("↑↓", "key"), span(" choose  ", "muted"),
			span("enter", "key"), span(" inspect", "muted"),
		}
		local contextual = {}
		if state.tab == "feed" then
			table.insert(contextual, span("/", "key")); table.insert(contextual, span(" worker  ", "muted"))
			table.insert(contextual, span("?", "key")); table.insert(contextual, span(" find  ", "muted"))
			if state.pin or not data.closed then
				table.insert(contextual, span("space", "key")); table.insert(contextual, span(if state.pin then " latest  " else " pause  ", "muted"))
			end
		end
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
	return { main = col("main", children, { gap = "sm", grow = 1, basis = 0, min = { h = 0 } }), dock = dock }
end

function M.wide(cx)
	return (cx.cols or 0) >= 91
end

return M
