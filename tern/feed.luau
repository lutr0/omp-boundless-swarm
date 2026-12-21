local tern = require("tern")

local M = {}
-- Supplying a bound selects Tern's regular-file, final-component no-follow
-- reader. Use the largest exactly representable safe integer, not a feed cap.
M.REGULAR_READ_BOUND = 2 ^ 53 - 1

local kinds = { start = true, post = true, route = true, error = true, done = true, state = true, close = true }
local states = { queued = true, running = true, review = true, complete = true, failed = true, cancelled = true }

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
	return {
		at = v.at, kind = v.kind, from = from, round = v.round, wave = v.wave,
		text = text, summary = label(cut(text, 240)) or "", recipients = recipients,
		state = v.state, role = label(v.role), model = label(v.model),
	}
end

function M.new()
	return {
		bytes = nil, cursor = 1, skipped = 0,
		events = {}, posts = {}, routes = {}, lifecycle = {}, blockers = {}, delivery = {},
		agents = {}, by_name = {}, edges = {}, by_sender = {}, route_count = 0,
	}
end

local function agent(data, name)
	if name:lower() == "swarm" then return nil end
	local a = data.by_name[name]
	if not a then
		a = { id = #data.agents + 1, name = name, posts = 0, sent = 0, received = 0 }
		data.by_name[name] = a
		table.insert(data.agents, a)
	end
	return a
end

local function add(data, event)
	event.id = #data.events + 1
	table.insert(data.events, event)
	local kind = event.kind
	-- Wave boundaries and round-zero source ledgers describe the run, not a worker.
	local control = kind == "start" or kind == "done" or kind == "close"
		or (kind == "post" and event.round == 0 and event.from:match("^Wave %d+$") ~= nil)
	local a = if control then nil else agent(data, event.from)
	if a then
		a.role = event.role or a.role
		a.model = event.model or a.model
		a.last = event
	end
	if kind == "post" then
		table.insert(data.posts, event)
		if a then a.posts += 1; a.last_post = event end
	elseif kind == "route" then
		table.insert(data.routes, event)
		for _, to in ipairs(event.recipients or {}) do
			local b = agent(data, to)
			if a then a.sent += 1 end
			if b then b.received += 1; b.last = event end
			local outgoing = data.by_sender[event.from]
			if not outgoing then outgoing = {}; data.by_sender[event.from] = outgoing end
			local edge = outgoing[to]
			if not edge then
				edge = { id = #data.edges + 1, from = event.from, to = to, events = {} }
				outgoing[to] = edge
				table.insert(data.edges, edge)
			end
			table.insert(edge.events, event)
			data.route_count += 1
		end
	elseif kind == "state" then
		table.insert(data.lifecycle, event)
		if a then
			a.state = event.state or a.state
			a.last_state = event
		else
			data.run_state = event.state or data.run_state
			table.insert(data.delivery, event)
		end
	elseif kind == "start" or kind == "done" then
		table.insert(data.lifecycle, event)
		data.boundary = event
	elseif kind == "close" then
		table.insert(data.lifecycle, event)
		table.insert(data.delivery, event)
		data.closed = event
	end
	if kind == "error" or ((kind == "state" or kind == "close") and event.state == "failed") then
		table.insert(data.blockers, event)
		if a then a.last_problem = event end
	end
end

function M.update(data, bytes)
	if data.bytes == bytes then return data, false, false end
	local reset = data.bytes ~= nil and (#bytes < #data.bytes or bytes:find(data.bytes, 1, true) ~= 1)
	if reset then data = M.new() end
	data.bytes = bytes
	local changed = reset
	while not data.closed do
		local ending = bytes:find("\n", data.cursor, true)
		if not ending then break end -- A writer may not have finished the record yet.
		if ending > data.cursor then
			local event = decode(bytes:sub(data.cursor, ending - 1))
			if event then add(data, event) else data.skipped += 1 end
			changed = true
		end
		data.cursor = ending + 1
	end
	-- No further polling takes place after close; the window keeps the projection only.
	if data.closed then data.bytes = nil end
	return data, changed, reset
end

function M.involves(event, name)
	return event.from == name or (event.recipients and table.find(event.recipients, name) ~= nil)
end

return M
