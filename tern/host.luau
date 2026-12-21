local tern = require("tern")
local feed = require("./feed")
local nav = require("./navigation")
local paths = require("./paths")
local view = require("./view")

local function read(state)
	local ok, bytes = pcall(tern.fs.read, state.path, feed.REGULAR_READ_BOUND)
	local unavailable = not ok
	local changed = state.read_error ~= unavailable
	state.read_error = unavailable
	if ok then
		local data, updated, reset = feed.update(state.data, bytes)
		state.data = data
		if reset then
			nav.clear(state)
			nav.reset(state)
		end
		changed = changed or updated
	end
	return changed
end

local function schedule(state, cx)
	if state.data.closed or state.timer then return end
	-- Tern does not offer range reads or file notifications to plugins.
	-- Keep small live streams responsive without repeatedly reading large ones at full rate.
	local delay = 650 + math.min(2850, #(state.data.bytes or "") / 8192)
	state.timer = tern.timer(if state.read_error then 1800 else delay, function()
		state.timer = nil
		if read(state) then cx:render() end
		schedule(state, cx)
	end)
end

local function top(cx)
	cx:frame({ { "scroll", "main.body", "start" } })
	return true
end

local function apply(state, cx, act, item_id)
	if act == "retry" then
		if state.path and not state.data.closed then read(state); schedule(state, cx); return true end
	elseif act == "clear" then
		if nav.clear(state) then return top(cx) end
	elseif act == "back" then
		if state.inspect then state.inspect = false; return top(cx) end
	elseif act == "text-first" or act == "text-last" then
		if nav.message_step(state, if act == "text-first" then 1 else math.huge, false) then return top(cx) end
	elseif act == "focus" or act == "route" then
		local entries, selected = nav.visible(state)
		local item = entries[selected or 1]
		if item and act == "focus" and state.tab == "agents" then nav.focus(state, item.name); return top(cx) end
		if item and act == "route" and state.tab == "routes" then nav.route(state, item); return top(cx) end
	elseif act == "choose" then
		if nav.choose(state, item_id) then
			return if view.wide(cx) then true else top(cx)
		end
	end
	return false
end

local browse_scroll = { page_up = "page-up", page_down = "page-down", home = "start", ["end"] = "end" }

tern.block.define("board", {
	font = "sans",
	init = function(cx, args)
		local path, id = paths.feed(args[1])
		if not paths.is_directory(cx.cwd) then path, id = nil, nil end
		local state = {
			path = path, id = id, invalid = path == nil, read_error = false,
			data = feed.new(), tab = "agents", timeline = "all", evidence = "delivery", page = 1,
		}
		if path then read(state); schedule(state, cx) end
		return state
	end,
	unmount = function(state)
		if state.timer then state.timer:cancel(); state.timer = nil end
	end,
	title = function(state)
		return if state.id then "Swarm · " .. state.id:sub(1, 8) else "Swarm Board"
	end,
	view = view.render,
	key = function(state, key, cx)
		if key.ctrl or key.meta or key.alt then return false end
		local name = key.name
		if name == "r" then return apply(state, cx, "retry") end
		if state.invalid then return false end
		if name == "tab" then
			local index = table.find(nav.tabs, state.tab) or 1
			local next_tab = nav.tabs[(index - 1 + (if key.shift then -1 else 1)) % #nav.tabs + 1]
			if nav.tab(state, next_tab) then return top(cx) end
		elseif name == "escape" then
			if state.inspect and not view.wide(cx) then return apply(state, cx, "back") end
			return apply(state, cx, "clear")
		elseif name == "up" or name == "k" then
			return nav.move(state, -1, view.wide(cx))
		elseif name == "down" or name == "j" then
			return nav.move(state, 1, view.wide(cx))
		elseif name == "enter" then
			if view.wide(cx) then
				if state.tab == "agents" then return apply(state, cx, "focus") end
				if state.tab == "routes" then return apply(state, cx, "route") end
			end
			if nav.enter(state) then return top(cx) end
		elseif name == "f" then
			local choices = nav.choices(state)
			if choices then
				local index = table.find(choices, state[state.tab]) or 1
				if nav.filter(state, choices[index % #choices + 1]) then return top(cx) end
			end
		elseif name == "[" or name == "]" then
			local _, _, _, page = nav.visible(state)
			if nav.page(state, page + (if name == "[" then -1 else 1)) then return top(cx) end
		elseif name == "," or name == "." or name == "<" or name == ">" then
			if not state.inspect and not view.wide(cx) then return false end
			local backwards = name == "," or name == "<"
			if key.shift or name == "<" or name == ">" then
				return apply(state, cx, if backwards then "text-first" else "text-last")
			end
			if nav.message_step(state, if backwards then -1 else 1, true) then return top(cx) end
		elseif browse_scroll[name] then
			cx:frame({ { "scroll", "main.body", browse_scroll[name] } })
			return false
		end
		return false
	end,
	event = function(state, ev, cx)
		if ev.ev == "action" then
			apply(state, cx, ev.act)
		elseif not state.invalid then
			if ev.ev == "select" then
				if ev.id == "main.tabs" and nav.tab(state, ev.item) then top(cx) end
				if ev.id == "main.body.panels.list.filter" and nav.filter(state, ev.item) then top(cx) end
				if ev.id == "main.body.panels.list.rows" then apply(state, cx, "choose", tonumber(ev.item)) end
			elseif ev.ev == "change" and type(ev.value) == "number" then
				if ev.id == "main.body.panels.list.pager" and nav.page(state, ev.value) then top(cx) end
				if (ev.id == "main.body.panels.detail.card.text-pages" or ev.id == "main.body.inspect.detail.card.text-pages")
					and nav.message_step(state, ev.value, false) then top(cx) end
			end
		end
	end,
})
