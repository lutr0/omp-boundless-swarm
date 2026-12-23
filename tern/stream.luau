local ui = require("tern").ui
local nav = require("./navigation")
local projection = require("./feed")
local node, span = ui.node, ui.span
local M = {}

local filters = { stream = "Highlights", posts = "Posts", routes = "Routes", blockers = "Issues", received_list = "Inbox", sent_list = "Sent" }
local via = { direct = "Direct", router = "Relevance", parent = "Parent only" }
local event_label = { state = "Activity", start = "Wave started", done = "Wave ended", close = "Feed closed", error = "Issue", post = "Report", route = "Delivery" }
local words = { running = "Running", review = "Review", queued = "Queued", complete = "Complete", failed = "Failed", cancelled = "Cancelled", unconfirmed = "Unconfirmed" }
local tones = { running = "accent", review = "info", queued = "pending", complete = "success", failed = "error", cancelled = "warning" }

local function col(key, children, props)
	props = props or {}
	props.key, props.gap = key, props.gap or "xs"
	return node("col", props, children)
end

local function row(key, children, props)
	props = props or {}
	props.key, props.align, props.gap = key, "center", props.gap or "sm"
	return node("row", props, children)
end

local function text(key, content, role, lines)
	local props = { key = key, role = role, min = { w = 0 }, lines = lines }
	if type(content) == "table" then props.spans = content else props.text = content end
	return node("text", props)
end

local function label(key, str, role)
	return ui.el("span", { key = key, text = str, role = role })
end

local function button(key, str, act, primary)
	return ui.button(str, { key = key, actions = { click = act }, variant = if primary then "primary" else "quiet", size = "sm" })
end

local function stamp(at)
	return os.date("!%H:%M:%S", math.floor(at / 1000))
end

local function avatar(agent)
	local initials = if agent then agent.name:match("^[a-zA-Z0-9][a-zA-Z0-9]?") else nil
	local n = if agent then 1 + (agent.id - 1) % 6 else 0
	return ui.el("div", { key = "avatar", class = "sw-avatar sw-hue" .. n, text = if agent then (initials or "·"):upper() else "S" })
end

local function status(a)
	return node("badge", { key = "status", text = words[a.state] or "Seen", tone = tones[a.state] or "muted" })
end

function M.doing(a)
	local last, post, issue = a.last_state, a.last_post, a.last_problem
	if issue and issue.summary ~= "" and (not last or issue.id >= last.id) and (not post or issue.id > post.id) then
		return issue.summary
	end
	if a.state == "unconfirmed" then return "No final worker update" end
	if a.state == "cancelled" and last and last.state ~= "cancelled" then return "Run cancelled" end
	if last and last.summary ~= "" and a.state ~= "queued" and a.state ~= "review"
		and (a.state ~= "running" or last.text:match("^Using ")) then return last.summary end
	if a.state == "review" and post and post.summary ~= "" then return post.summary end
	if a.assignment then return a.assignment end
	if last and last.summary ~= "" then return last.summary end
	return if post and post.summary ~= "" then post.summary else "No activity reported"
end

local function identity(a)
	return (a.role or "Worker") .. (if a.model then " · " .. a.model else "")
end

local function person(key, a, selected, act)
	local activity = M.doing(a)
	local description = identity(a)
	return col(key, {
		row("title", {
			avatar(a),
			col("identity", {
				text("name", a.label, "sw-name", 1),
				text("meta", description, "sw-meta", 1),
			}, { grow = 1, min = { w = 0 }, gap = "none" }),
			status(a),
		}),
		text("work", activity, "sw-task", 2),
	}, { role = if selected then "sw-agent-current" else "sw-agent", actions = { click = act },
		aria = a.label .. ", " .. (words[a.state] or "Seen") .. ", " .. activity, title = description .. " · " .. activity })
end

local function roster(state, compact)
	local data = state.data
	local rows, page, count, size = nav.roster(state)
	local items = {
		row("head", {
			label("name", "Workers", "sw-heading"),
			button("active", if state.active_only then "All · " .. #data.agents else "Active · " .. data.active, "active", state.active_only),
		}, { justify = "between" }),
		node("input", { key = "search", text = state.query, cursor = #(state.query), placeholder = "Find worker, role, model", aria = "Find a worker", icon = "search" }),
	}
	if compact then table.insert(items, button("back", "Back to feed", "back-feed")) end
	if state.query ~= "" then table.insert(items, button("reset", "Clear search", "reset-search")) end
	if count > size then table.insert(items, node("pager", { key = "workers", total = count, page = page, size = size, aria = "Workers" })) end
	for i, a in ipairs(rows) do
		local current = if state.rail then i == state.cursor else a == state.focus
		table.insert(items, person("a" .. a.id, a, current, "agent:" .. a.id))
	end
	if count == 0 then table.insert(items, text("empty", if #data.agents == 0 then "Waiting for workers" else "No matching workers", "sw-meta")) end
	return col("roster", items, { role = "sw-pane", gap = "sm" })
end

function M.mode_name(mode)
	return via[mode]
end

function M.delivery(data, event)
	local post = nav.original(data, event)
	local receipt = if event.kind == "route" then event else post.route_id and data.events[post.route_id]
	local targets = if receipt then receipt.recipients else post.recipients
	local mode = (receipt and receipt.via) or post.via
	if targets and #targets > 0 then return post, receipt, targets, if receipt then via[mode] or "Delivered" else "Reported targets" end
	if mode == "parent" or (not mode and post.kind == "post" and post.recipients) then return post, receipt, nil, "Parent only" end
	if receipt then return post, receipt, nil, "No peer delivery" end
	if post.kind == "post" and post.round > 0 then
		return post, nil, nil, if not data.closed and mode then "No receipt yet" else "No receipt"
	end
	return post, receipt, nil, event_label[event.kind]
end

function M.recipient_count(receipt)
	if not receipt or not receipt.recipients then return nil end
	local n = #receipt.recipients
	return if receipt.considered then string.format("%d of %d peers", n, receipt.considered)
		elseif n > 0 then tostring(n) else nil
end

local function route_line(sender, recipients, channel, compact)
	local parts = { span(sender, "strong") }
	if recipients then
		local visible = math.min(#recipients, if compact then 1 else 3)
		table.insert(parts, span("  →  ", "accent"))
		table.insert(parts, span(table.concat(recipients, ", ", 1, visible), "strong"))
		if #recipients > visible then table.insert(parts, span(" +" .. (#recipients - visible), "accent")) end
	elseif channel == "Parent only" then
		table.insert(parts, span("  →  Parent", "info"))
	end
	return parts
end

local function feed_item(data, event, selected, compact)
	local post, receipt, recipients, channel = M.delivery(data, event)
	local a = event.author
	local issue = event.kind == "error" or event.state == "failed"
	local meta = { span(channel, if issue then "error" elseif receipt and recipients then "accent" else "muted") }
	if receipt and receipt.considered then
		table.insert(meta, span("   " .. M.recipient_count(receipt), "muted"))
	end
	if event.wave then table.insert(meta, span("   W" .. event.wave, "mono muted")) end
	if event.round > 0 then table.insert(meta, span("  R" .. event.round, "mono muted")) end
	local heading = row("header", {
		col("path", { text("route", route_line(event.from, recipients, channel, compact), "sw-name", 2) }, { grow = 1, min = { w = 0 } }),
		label("time", stamp(event.at), "sw-clock"),
	})
	local summary = post.summary ~= "" and post.summary or (receipt and receipt.summary ~= "" and receipt.summary) or channel
	local copy = { heading, text("preview", summary, if issue then "sw-problem" else "sw-preview", if post.kind == "post" then 3 else 2) }
	if receipt and receipt ~= post and receipt.summary ~= "" then
		table.insert(copy, text("receipt", receipt.summary, "sw-task", 2))
	end
	table.insert(copy, text("meta", meta, "sw-meta", if compact then 2 else 1))
	return node("row", { key = "e" .. event.id, gap = "md", align = "start", actions = { click = "event:" .. event.id },
		role = if selected then "sw-event-current" else "sw-event", aria = "Inspect event " .. event.id .. " from " .. event.from }, {
		avatar(a), col("copy", copy, { grow = 1, min = { w = 0 } }),
	})
end

local function worker_summary(a)
	local items = {
		row("heading", { label("name", a.label, "sw-heading"), status(a) }, { justify = "between", wrap = true }),
		text("identity", identity(a), "sw-meta"),
		text("numbers", string.format("%d %s    ·    %d delivered    ·    %d received", a.posts, if a.posts == 1 then "post" else "posts", a.sent, a.received), "sw-meta"),
	}
	if a.assignment then table.insert(items, text("assignment", a.assignment, "sw-task")) end
	if a.last_tool then table.insert(items, text("tool", "Last tool   ·   " .. a.last_tool.summary .. "   ·   " .. stamp(a.last_tool.at), "sw-meta")) end
	return col("summary", items, { role = "sw-summary" })
end

local function feed(state, many, compact, rows, selected, count, page, size)
	local data = state.data
	local filters_list = {}
	for _, key in ipairs(nav.choices(state)) do table.insert(filters_list, { id = key, label = filters[key] }) end
	local controls = { label("label", if state.focus then "Worker activity" else "Activity feed", "sw-heading") }
	if compact and not state.focus then table.insert(controls, button("workers", "Workers", "workers")) end
	if state.focus then table.insert(controls, button("all", "All workers", "clear")) end
	if state.pin then
		local unread = nav.unseen(state)
		table.insert(controls, button("follow", if unread == 0 then "Latest" else unread .. " new  ↑", "latest", unread > 0))
	elseif not data.closed then table.insert(controls, button("hold", "Pause", "hold")) end
	local items = { row("head", controls, { justify = "between", wrap = true }) }
	local value = if state.searching == "feed" then state.draft else state.find
	table.insert(items, node("input", { key = "search", text = value, cursor = #value, icon = "search",
		placeholder = "Find text or sender · Enter to search", aria = "Find text or sender" }))
	if state.find ~= "" then
		local result = if count == 1 then "1 match" else count .. " matches"
		table.insert(items, button("clear-find", "Clear search · " .. result, "reset-find"))
	end
	if state.focus then table.insert(items, worker_summary(state.focus)) end
	table.insert(items, node("tabs", { key = "channels", variant = "segmented", active = state.feed, items = filters_list, aria = "Activity filter" }))
	if count > size then table.insert(items, node("pager", { key = "pages", total = count, page = page, size = size, aria = "Activity pages" })) end
	if #rows == 0 then
		table.insert(items, text("empty", if state.pin then "No activity on this page. Choose Latest to resume." else "No matching activity yet.", "sw-meta"))
	end
	for i, event in ipairs(rows) do
		table.insert(items, feed_item(data, event, i == selected or (many and not selected and event.id == state.preview), compact))
	end
	return col("channel", items, { role = "sw-pane", gap = "sm" })
end

local function inspector(state, event, many)
	local data = state.data
	local post, receipt, targets, channel = M.delivery(data, event)
	local rows = { label("label", if receipt and targets then "Delivery trace" else "Event details", "sw-heading") }
	if not many then table.insert(rows, button("back", "Back to feed", "back"))
	elseif state.pin then table.insert(rows, button("resume", "Unpin", "latest")) end
	local context = { "#" .. post.id, stamp(post.at) .. " UTC", channel }
	if post.wave then table.insert(context, "Wave " .. post.wave) end
	if post.round > 0 then table.insert(context, "Round " .. post.round) end
	local items = { row("head", rows, { justify = "between", wrap = true }),
		text("context", table.concat(context, "   ·   "), "sw-meta") }
	if state.focus and state.feed == "received_list" then
		table.insert(items, text("inbox", "Received by " .. state.focus.label, "sw-name"))
	end
	local author = post.author
	if author then
		table.insert(items, row("origin", { avatar(author), col("who", {
			text("name", author.label, "sw-name"),
			text("meta", if post.role or post.model then identity(post) else "Sender", "sw-meta"),
		}, { gap = "none", grow = 1, min = { w = 0 } }), button("focus", "Focus", "agent:" .. author.id) }, { role = "sw-origin" }))
	else table.insert(items, text("from", post.from, "sw-name")) end
	local count = M.recipient_count(receipt)
	if receipt and targets then
		table.insert(items, text("sent", string.format("Delivered to %s   ·   %s UTC", count, stamp(receipt.at)), "sw-caption"))
	elseif count then
		table.insert(items, text("sent", count .. " received this post", "sw-caption"))
	end
	if receipt and receipt ~= post and receipt.text ~= "" then
		table.insert(items, text("outcome", receipt.text, "sw-task"))
	end
	if targets and not receipt then
		table.insert(items, text("reported", table.concat(targets, ", "), "sw-meta"))
	end
	if targets and receipt then
		local size = 8
		local page = if state.target_event == event.id then state.target_page else 1
		if #targets > size then
			table.insert(items, node("pager", { key = "recipients", page = page, size = size, total = #targets, aria = "Recipients" }))
		end
		local wave = (receipt or post).wave
		for i = (page - 1) * size + 1, math.min(#targets, page * size) do
			local a = projection.worker(data, targets[i], wave)
			local name = if a then a.label else targets[i]
			local branch = label("branch", if i == #targets then "└─→" else "├─→", "sw-arrow")
			branch.p.min = { w = "4ch" }
			local line = { branch,
				col("who", { text("name", name, "sw-name"), text("note", if a then M.doing(a) else "No worker activity", "sw-meta", 2) },
					{ grow = 1, min = { w = 0 }, gap = "xs" }) }
			if a then table.insert(line, status(a)) end
			table.insert(items, row("to" .. i, line, { role = "sw-recipient", actions = if a then { click = "inbox:" .. a.id .. ":" .. receipt.id } else nil,
				title = if a then "Open " .. name .. "’s inbox" else nil }))
		end
	end
	if post.assignment then table.insert(items, text("assignment", post.assignment, "sw-task")) end
	local body, page, pages = nav.message(state, post)
	if body ~= "" then
		table.insert(items, ui.rule(if post.kind == "post" then "Original post" else "Event"))
		if pages > 1 then table.insert(items, node("pager", { key = "text-pages", page = page, pages = pages, aria = "Post pages" })) end
		table.insert(items, text("body", body, "sw-body"))
	end
	return col("trace", items, { role = "sw-pane", gap = "sm" })
end

function M.render(state, cx)
	local data = state.data
	local width = cx.cols or 0
	local side = width >= 96
	local many = width >= 155
	local rows, selected, count, page, size = nav.visible(state)
	local item = rows[selected or 1]
	-- In general highlights, skip bookkeeping but never displace a newer issue.
	if many and not selected and state.feed == "stream" and not state.focus and state.find == "" then
		for _, entry in ipairs(rows) do
			local _, receipt, targets = M.delivery(data, entry)
			if entry.kind == "error" or entry.state == "failed" or (receipt and targets) then item = entry; break end
		end
	end
	state.preview = if many and item then item.id else nil
	if not side and state.rail then return node("scroll", { key = "body", grow = 1, basis = 0 }, { roster(state, true) }) end
	if not many and state.inspect and item then
		return node("scroll", { key = "body", grow = 1, basis = 0 }, { inspector(state, item, false) })
	end
	local central = feed(state, many, not side, rows, selected, count, page, size)
	if not side then return node("scroll", { key = "body", grow = 1, basis = 0 }, { central }) end
	local panes = { roster(state), central }
	if many and item then table.insert(panes, inspector(state, item, true)) end
	return node("split", { key = "body", grow = 1, basis = 0, role = "sw-split",
		sizes = if #panes == 3 then { 0.24, 0.43, 0.33 } else { 0.35, 0.65 },
		min = if #panes == 3 then { "26ch", "38ch", "32ch" } else { "26ch", "38ch" } }, panes)
end

return M
