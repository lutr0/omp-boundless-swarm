local tern = require("tern")

local M = {}
-- Supplying a bound selects Tern's regular-file, final-component no-follow
-- reader. Use the largest exactly representable safe integer, not a feed cap.
M.REGULAR_READ_BOUND = 2 ^ 53 - 1

local kinds = { start = true, post = true, route = true, error = true, done = true, state = true, close = true }
local states = { queued = true, running = true, review = true, complete = true, failed = true, cancelled = true }
local active_states = { queued = true, running = true, review = true }
local route_modes = { direct = true, router = true, parent = true }
local discussion_chatter = {
	["Worker queued."] = true, ["Worker turn started."] = true,
	["Worker submitted a post."] = true, ["Worker complete."] = true,
}

local function integer(value, maximum)
	return type(value) == "number" and value >= 0 and value <= maximum and value % 1 == 0
end

local function cut(text, limit)
	if #text <= limit then return text end
	local stop = limit + 1
	while text:byte(stop) >= 128 and text:byte(stop) < 192 do stop -= 1 end
	return text:sub(1, stop - 1) .. "…"
end

local function escape_control(character)
	return string.format("⟦U+%04X⟧", utf8.codepoint(character))
end

local function clean(text)
	-- Keep control characters inspectable without treating them as ANSI or
	-- letting embedded direction changes reorder the surrounding interface.
	return (text:gsub("[%z\1-\8\11-\31\127]", escape_control):gsub("\194[\128-\159]", escape_control)
		:gsub("\226\128[\142\143\170-\174]", escape_control):gsub("\226\129[\166-\169]", escape_control)
		:gsub("\216\156", escape_control))
end

local function label(value)
	if type(value) ~= "string" then return nil end
	local text = clean(value):gsub("%s+", " "):match("^%s*(.-)%s*$")
	return if text ~= "" then text else nil
end

local function decode(raw)
	local ok, v = pcall(tern.json.decode, raw)
	if not ok or type(v) ~= "table" or type(v.kind) ~= "string" or not kinds[v.kind]
		or not integer(v.at, 253402300799999) or not integer(v.round, 2147483647)
		or type(v.text) ~= "string" then return nil end
	local from = label(v.from)
	if not from or (v.state ~= nil and (type(v.state) ~= "string" or not states[v.state]))
		or (v.wave ~= nil and not integer(v.wave, 2147483647)) then return nil end
	local recipients
	if v.recipients ~= nil then
		if type(v.recipients) ~= "table" then return nil end
		recipients = {}
		local seen = {}
		for index, value in pairs(v.recipients) do
			local recipient = label(value)
			if not integer(index, #v.recipients) or index == 0 or not recipient then return nil end
			if not seen[recipient] then
				seen[recipient] = true
				table.insert(recipients, recipient)
			end
		end
	end
	local text = clean(v.text)
	local via = if (v.kind == "post" or v.kind == "route") and type(v.via) == "string" and route_modes[v.via]
		then v.via else nil
	local assignment = if v.kind == "state" and v.state == "queued" and v.wave ~= nil
		then label(v.assignment) else nil
	return {
		at = v.at, kind = v.kind, from = from, round = v.round, wave = v.wave,
		text = text, summary = label(cut(text, 240)) or "", recipients = recipients,
		considered = if via == "router" and recipients and integer(v.considered, M.REGULAR_READ_BOUND)
			and v.considered >= #recipients then v.considered else nil,
		state = v.state, role = label(v.role), model = label(v.model), via = via, assignment = assignment,
	}
end

function M.new()
	return {
		bytes = nil, cursor = 1, skipped = 0,
		events = {}, posts = {}, routes = {}, lifecycle = {}, blockers = {}, delivery = {}, stream = {},
		agents = {}, waves = {}, first_named = {}, edges = {}, route_count = 0,
		active = 0, completed = 0, active_agents = {},
	}
end

-- Native tasks are not attached to a discussion wave.
local NO_WAVE = -1

local function wave_scope(data, wave)
	local key = wave or NO_WAVE
	local scope = data.waves[key]
	if not scope then
		scope = { wave = wave, agents = {}, outgoing = {}, pending_posts = {} }
		data.waves[key] = scope
	end
	return scope
end

function M.worker(data, name, wave)
	local scope = data.waves[wave or NO_WAVE]
	return scope and scope.agents[name]
end

local function qualified_name(a)
	return (if a.wave then "Wave " .. a.wave else "Native task") .. ": " .. a.name
end

local function agent(data, scope, name)
	local a = scope.agents[name]
	if not a then
		a = {
			id = #data.agents + 1, name = name, label = name, wave = scope.wave, posts = 0, sent = 0, received = 0,
			events = {}, posts_list = {}, routes = {}, lifecycle = {}, stream = {},
			sent_list = {}, received_list = {},
		}
		scope.agents[name] = a
		local first = data.first_named[name]
		if first then
			if first.label == name then first.label = qualified_name(first) end
			a.label = qualified_name(a)
		else
			data.first_named[name] = a
		end
		table.insert(data.agents, a)
	end
	return a
end

local function pair_receipt(scope, event)
	local by_round = scope.pending_posts[event.from]
	if event.kind == "post" then
		if not by_round then by_round = {}; scope.pending_posts[event.from] = by_round end
		by_round[event.round] = event
		return
	end

	-- A receipt belongs to the latest preceding post for this turn, once.
	local post = by_round and by_round[event.round]
	if post then
		by_round[event.round] = nil
		event.post_id = post.id
		post.route_id = event.id
		return post
	end
end

local function update_state(data, a, event)
	local state = event.state
	if state and state ~= a.state then
		local active = active_states[state]
		if active ~= active_states[a.state] then
			if active then
				data.active += 1
				data.active_agents[a.id] = a
			else
				data.active -= 1
				data.active_agents[a.id] = nil
			end
		end
		if a.state == "complete" then data.completed -= 1 end
		if state == "complete" then data.completed += 1 end
		a.state = state
	end
	if state == "queued" then a.assignment = event.assignment end
	a.last_state = event
end

local function link_worker(worker, edge)
	if not worker.links then worker.links = {} end
	table.insert(worker.links, edge)
end

local function deliver(data, scope, event, a)
	table.insert(data.routes, event)
	table.insert(a.routes, event)
	local recipients = event.recipients
	if not recipients or #recipients == 0 then return end

	a.sent += #recipients
	a.last_sent = event
	table.insert(a.sent_list, event)
	data.route_count += #recipients
	local outgoing = scope.outgoing[event.from]
	if not outgoing then outgoing = {}; scope.outgoing[event.from] = outgoing end
	for _, to in ipairs(recipients) do
		local b = agent(data, scope, to)
		b.received += 1
		b.last = event
		b.last_received = event
		table.insert(b.received_list, event)
		if b ~= a then
			table.insert(b.events, event)
			table.insert(b.routes, event)
			-- The receipt locates the inbound post but keeps the feed in delivery order.
			table.insert(b.stream, event)
		end
		local edge = outgoing[to]
		if not edge then
			edge = { id = #data.edges + 1, from = event.from, to = to, sender = a, recipient = b, events = {} }
			outgoing[to] = edge
			table.insert(data.edges, edge)
			link_worker(a, edge)
			if b ~= a then link_worker(b, edge) end
		end
		table.insert(edge.events, event)
	end
end

local function add(data, event)
	event.id = #data.events + 1
	table.insert(data.events, event)
	local kind = event.kind
	local scope = wave_scope(data, event.wave)
	-- Swarm is also a legal worker name. Coordinator states carry no worker
	-- identity; coordinator posts/errors are round-zero records, outside worker turns.
	local coordinator = event.from:lower() == "swarm"
	local control = kind == "start" or kind == "done" or kind == "close"
		or (kind == "post" and event.round == 0 and (coordinator or event.from:match("^Wave %d+$") ~= nil))
		or (coordinator and kind == "state" and not (event.role or event.model or event.assignment
			or (event.wave ~= nil and (event.round > 0 or discussion_chatter[event.text]))))
		or (coordinator and kind == "error" and event.round == 0 and event.wave == nil)
	local a = if control then nil else agent(data, scope, event.from)
	local original
	if kind == "route" or kind == "post" then original = pair_receipt(scope, event) end
	if a then
		event.author = a
		-- A receipt describes its original turn, not a worker reassignment.
		if original then
			event.role = event.role or original.role
			event.model = event.model or original.model
		else
			a.role = event.role or a.role
			a.model = event.model or a.model
			event.role, event.model = a.role, a.model
		end
		a.last = event
		table.insert(a.events, event)
	end
	local visible = true
	if kind == "post" then
		table.insert(data.posts, event)
		if a then
			a.posts += 1
			a.last_post = event
			table.insert(a.posts_list, event)
		end
		if coordinator and control then table.insert(data.delivery, event) end
	elseif kind == "route" then
		deliver(data, scope, event, a)
		visible = event.post_id == nil
	elseif kind == "state" then
		table.insert(data.lifecycle, event)
		if a then
			table.insert(a.lifecycle, event)
			update_state(data, a, event)
			local using_tool = event.text:match("^Using %S") ~= nil
			if using_tool then a.last_tool = event end
			visible = using_tool or event.state == "failed" or event.state == "cancelled"
				or (event.wave == nil and event.round == 0 and not discussion_chatter[event.text])
		else
			data.run_state = event.state or data.run_state
			table.insert(data.delivery, event)
		end
	elseif kind == "start" or kind == "done" then
		table.insert(data.lifecycle, event)
		if kind == "done" then table.insert(data.delivery, event) end
		data.boundary = event
	elseif kind == "close" then
		table.insert(data.lifecycle, event)
		table.insert(data.delivery, event)
		data.closed = event
		-- Cleanup can finish after the feed has closed, without a worker state event.
		local state = if event.state == "cancelled" then "cancelled" else "unconfirmed"
		for _, worker in pairs(data.active_agents) do
			worker.state = state
		end
		table.clear(data.active_agents)
		data.active = 0
	end
	if kind == "error" and control then table.insert(data.delivery, event) end
	if kind == "error" or ((kind == "state" or kind == "done") and event.state == "failed") then
		table.insert(data.blockers, event)
		if event.summary ~= "" and kind ~= "done" then data.last_issue = event end
		if a then a.last_problem = event end
	end
	if visible then
		table.insert(data.stream, event)
		if a then table.insert(a.stream, event) end
	end
end

function M.update(data, bytes)
	local reset = false
	if data.bytes == bytes then
		if not data.loading then return data, false, false end
	else
		reset = data.bytes ~= nil and (#bytes < #data.bytes or bytes:find(data.bytes, 1, true) ~= 1)
		if reset then data = M.new() end
		data.bytes = bytes
	end
	local changed = reset
	local was_loading = data.loading
	data.loading = nil
	local started, lines = tern.now(), 0
	while not data.closed do
		local ending = bytes:find("\n", data.cursor, true)
		if not ending then break end -- A writer may not have finished the record yet.
		if lines == 256 then
			if tern.now() - started > 35 then
				data.loading = true
				break
			end
			lines = 0
		end
		if ending > data.cursor then
			local event = decode(bytes:sub(data.cursor, ending - 1))
			if event then add(data, event) else data.skipped += 1 end
			changed = true
		end
		data.cursor = ending + 1
		lines += 1
	end
	-- No further polling takes place after close; the window keeps the projection only.
	if data.closed then data.bytes = nil end
	return data, changed or data.loading ~= was_loading, reset
end

return M
