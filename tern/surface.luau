-- The daemon supplies these builders for plugin blocks. A program in a
-- split uses the same view tree and actions, serialized by the Tern SDK.
local function node(kind, props, children)
	return { k = kind, p = props, c = children }
end
local ui = {
	node = node,
	span = function(t, s) return { t = t, s = s } end,
	el = function(tag, props) props.tag = tag; return node("el", props) end,
	button = function(text, props) props.text = text; return node("button", props) end,
	md = function(text, props) props.text = text; return node("md", props) end,
	rule = function(label) return node("rule", { label = label }) end,
	card = function(head, children, props) props.head = head; return node("card", props, children) end,
	table = function(cols, rows, props)
		for _, row in ipairs(rows) do
			local cells = {}
			for i, column in ipairs(cols) do cells[column.id] = row.cells[i] end
			row.cells = cells
		end
		props.cols, props.rows = cols, rows
		return node("table", props)
	end,
	kv = function(pairs)
		local items = {}
		for _, pair in ipairs(pairs) do table.insert(items, { k = pair[1], v = pair[2] }) end
		return node("kv", { items = items })
	end,
}

-- Transmit a frame as a value, not hundreds of VM proxies retained for
-- the life of a live board. UI nodes contain only JSON data.
local null = {}
local escapes = { ['"'] = '\\"', ['\\'] = '\\\\' }
for n = 0, 31 do escapes[string.char(n)] = string.format("\\u%04x", n) end
local function quote(text)
	return '"' .. text:gsub('[%z\1-\31"\\]', escapes) .. '"'
end
local function encode(value)
	if value == null then return "null" end
	if type(value) == "string" then return quote(value) end
	if type(value) ~= "table" then return tostring(value) end
	local out = {}
	if #value > 0 or next(value) == nil then
		for i, item in ipairs(value) do out[i] = encode(item) end
		return "[" .. table.concat(out, ",") .. "]"
	end
	for key, item in pairs(value) do table.insert(out, quote(key) .. ":" .. encode(item)) end
	return "{" .. table.concat(out, ",") .. "}"
end

-- Only named event fields cross the boundary. JS lists start at zero.
local function decode(raw)
	if not parseRecord(raw) then return nil end
	local recipients
	if record.count then
		recipients = {}
		for i = 1, record.count do recipients[i] = recipient(i - 1) end
	end
	return { kind = record.kind, at = record.at, from = record.from, text = record.text,
		round = record.round, wave = record.wave, state = record.state, role = record.role,
		model = record.model, assignment = record.assignment, via = record.via,
		considered = record.considered, recipients = recipients }
end

local tick, delay
local tern = {
	ui = ui, now = function() return os.clock() * 1000 end,
	json = { decode = decode, null = null }, fs = { read = readBoard },
	runtime = { os = platform }, getenv = function() return home end,
	timer = function(ms, callback)
		delay, tick = ms, callback
		return { cancel = function() tick, delay = nil, nil end }
	end,
}
local modules = { tern = tern }
local function require(name) return assert(modules[name], name) end

-- Module definitions are inserted by the launcher, never feed contents.
-- @modules

local board = require("./board")
local state, ops, dirty, steer
local steering = { request = function() steer = true end }
local cx = {
	cwd = require("./paths").directory,
	frame = function(_, commands) for _, cmd in ipairs(commands) do table.insert(ops, cmd) end end,
	render = function() dirty = true end,
}
return function(cols, kind, id, pane)
	cx.cols, steering.pane = cols, pane
	ops, dirty, delay, steer = {}, false, nil, false
	if kind == "init" then
		state = board.init(cx, { cx.cwd .. "/" .. id .. ".swarm" }, nil, steering)
		assert(not state.invalid and not state.read_error, "Cannot read the selected swarm board")
		dirty = true
	elseif kind == "tick" then
		local callback = tick
		tick = nil
		if callback then callback() end
	elseif kind == "key" then
		dirty = board.key(state, input, cx) or dirty
	elseif kind == "event" then
		board.event(state, input, cx)
		dirty = true
	elseif kind == "steer-unavailable" then
		state.live_pane, state.steer_failed = pane, pane ~= nil
		dirty = true
	end
	return if dirty then encode(board.view(state, cx)) else nil, if #ops > 0 then encode(ops) else nil,
		delay, state.data.loading, steer, state.live_pane
end
