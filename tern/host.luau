local tern = require("tern")
local feed = require("./feed")
local nav = require("./navigation")
local paths = require("./paths")
local view = require("./view")

local function read_marker(path, now)
	-- A bounded Tern read only opens regular files and rejects final symlinks.
	local read, bytes = pcall(tern.fs.read, path, 512)
	if not read then return nil end
	local parsed, marker = pcall(tern.json.decode, bytes)
	if not parsed or type(marker) ~= "table" then return nil end
	local started, expires, pane = marker.started, marker.expires, marker.pane
	if type(started) ~= "number" or type(expires) ~= "number"
		or not (started > 0 and started <= now and expires > now and expires <= now + 120)
		or started % 1 ~= 0 or expires % 1 ~= 0
		or (marker.mode ~= "research" and marker.mode ~= "adaptive")
		or (pane ~= nil and (type(pane) ~= "string" or #pane > 20 or not pane:match("^%d+$"))) then
		return nil
	end
	return marker
end

tern.on("message", function(ev)
	local data = ev.data
	if type(data) ~= "table" or (data.op ~= "live" and data.op ~= "by-id") then
		return { error = "Unknown Swarm Board request." }
	end
	local directory = paths.directory
	if not directory then return { error = "The host's home directory is unavailable." } end
	local query
	if data.op == "by-id" then
		query = data.id
		if type(query) ~= "string" or not (paths.feed(directory .. "/" .. query .. ".swarm")
			or (#query == 8 and query:match("^%x+$"))) then
			return { error = "Enter a full swarm UUID or its first 8 hex digits." }
		end
		query = query:lower()
	end

	local ok, names = pcall(tern.fs.list, directory)
	if not ok then
		if tern.fs.exists(directory) then return { error = "The swarm feed directory could not be read." } end
		names = {}
	end
	if query then
		local match
		for _, name in names do
			if name:sub(1, #query):lower() == query then
				-- Count distinct runs, including ones with only the text feed left.
				local path = paths.feed(directory .. "/" .. name:gsub("%.log$", ".swarm"))
				if path then
					if match and match ~= path then return { error = "More than one swarm matches. Enter the full UUID." } end
					match = path
				end
			end
		end
		if not match or not tern.fs.exists(match) then return { error = "No swarm board matches that ID on this host." } end
		return { directory = directory, path = match }
	end

	local now = os.time()
	local runs = tern.json.array()
	for _, name in names do
		if name:sub(-5) == ".live" then
			local prefix = directory .. "/" .. name:sub(1, -6)
			local path, id = paths.feed(prefix .. ".swarm")
			if path and tern.fs.exists(path) then
				local marker = read_marker(prefix .. ".live", now)
				if marker then
					table.insert(runs, { path = path, id = id, started = marker.started, mode = marker.mode, pane = marker.pane })
				end
			end
		end
	end
	table.sort(runs, function(a, b)
		if a.started == b.started then return a.id < b.id end
		return a.started > b.started
	end)
	return { directory = directory, now = now, runs = runs }
end)

local function read(state)
	local ok, bytes = true, state.data.bytes
	if not state.data.loading then ok, bytes = pcall(tern.fs.read, state.path, feed.REGULAR_READ_BOUND) end
	local unavailable = not ok
	local changed = state.read_error ~= unavailable
	state.read_error = unavailable
	if ok then
		local data, updated, reset = feed.update(state.data, bytes)
		state.data = data
		if reset then
			nav.clear(state)
			nav.reset(state)
			state.rail_page, state.cursor, state.active_only = 1, 1, false
			state.find, state.matches, state.searching, state.rail = "", nil, nil, false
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
	state.timer = tern.timer(if state.data.loading then 8 elseif state.read_error then 1800 else delay, function()
		state.timer = nil
		if read(state) then cx:render() end
		schedule(state, cx)
	end)
end

local function target(state, cx)
	if state.tab ~= "feed" or cx.cols < 96 or #state.data.events == 0 then return "main.body" end
	if state.rail then return "main.body.roster" end
	if state.inspect then return if cx.cols >= 155 then "main.body.trace" else "main.body" end
	return "main.body.channel"
end

local function top(cx, state)
	cx:frame({ { "scroll", if state then target(state, cx) else "main.body", "start" } })
	return true
end

local function search(state, cx, field)
	state.searching = field
	state.rail = field == "worker"
	if field then
		state.inspect = false
		state.draft = if field == "feed" then state.find else ""
		cx:render()
		local input = if state.rail then "main.body.roster.search" else "main.body.channel.search"
		cx:frame({ { "focus", input } })
	else
		cx:frame({ { "focus", tern.json.null } })
	end
	return true
end

local function find(state, value)
	state.find, state.matches = value, nil
	nav.reset(state)
	return true
end

local function query(state, value)
	state.query, state.rail_page, state.cursor = value, 1, 1
	return true
end

local function focus_worker(state, worker, receipt)
	nav.focus(state, worker)
	if receipt then
		query(state, "")
		state.active_only = false
		local index = worker.id
		local size = state.rail_size or 8
		state.rail_page, state.cursor = math.ceil(index / size), (index - 1) % size + 1
		state.feed = "received_list"
		nav.hold(state)
		state.selected, state.inspect = receipt, true
	end
	return true
end

local function feed_key(state, key, cx)
	local name = key.name
	if state.searching then
		local worker = state.searching == "worker"
		local value = if worker then state.query else state.draft
		if name == "escape" then
			if worker then query(state, "") end
			return search(state, cx, nil)
		elseif name == "enter" then
			search(state, cx, nil)
			if not worker then return find(state, value) end
			local workers = nav.roster(state)
			if workers[state.cursor] then focus_worker(state, workers[state.cursor]) end
			return true
		elseif name == "backspace" then
			value = value:sub(1, (utf8.offset(value, -1) or 1) - 1)
		elseif worker and (name == "up" or name == "down") then
			return nav.rail_move(state, if name == "up" then -1 else 1)
		elseif key.text then
			value ..= key.text:gsub("%c", "")
		else return false end
		if worker then return query(state, value) end
		state.draft = value
		return true
	end
	if name == "?" or (key.shift and name == "/") then return search(state, cx, "feed") end
	if name == "/" then return search(state, cx, "worker") end
	if name == "escape" then
		if state.rail then state.rail = false; return true end
		if state.inspect and cx.cols < 155 then state.inspect = false; return top(cx, state) end
		if state.pin then nav.reset(state); return top(cx, state) end
		if state.find ~= "" then return find(state, "") end
		if state.query ~= "" then return query(state, "") end
	elseif name == "home" and not state.inspect and not state.rail then
		nav.reset(state)
		return top(cx, state)
	elseif name == "end" and not state.inspect and not state.rail then
		if nav.page(state, math.huge) then return top(cx, state) end
		return false
	elseif name == "space" then
		if state.pin then nav.reset(state); return top(cx, state) end
		nav.hold(state)
		return true
	elseif name == "left" then
		state.rail, state.inspect = true, false
		return true
	elseif name == "right" and state.rail then
		state.rail = false
		return true
	elseif name == "enter" then
		if state.rail then
			local workers = nav.roster(state)
			local a = workers[state.cursor]
			if a then return focus_worker(state, a) end
			return false
		end
		if not state.selected and state.preview then return nav.choose(state, state.preview) end
		return nav.enter(state)
	elseif name == "up" or name == "down" or name == "j" or name == "k" then
		local delta = if name == "up" or name == "k" then -1 else 1
		if state.rail then
			if not nav.rail_move(state, delta) then return false end
			local workers = nav.roster(state)
			cx:frame({ { "reveal", "main.body.roster.a" .. workers[state.cursor].id, "nearest" } })
		else
			if not nav.move(state, delta, false) then return false end
			if state.inspect and cx.cols < 155 then return top(cx, state) end
			cx:frame({ { "reveal", "main.body.channel.e" .. state.selected, "nearest" } })
			if cx.cols >= 155 then cx:frame({ { "scroll", "main.body.trace", "start" } }) end
		end
		return true
	end
end

local function apply(state, cx, act, item_id)
	if state.searching then search(state, cx, false) end
	if act:match("^outcome:%d+$") then
		nav.tab(state, "evidence")
		nav.filter(state, "delivery")
		nav.reset(state)
		state.selected, state.inspect = tonumber(act:sub(9)), true
		return top(cx)
	elseif act == "issues" then
		nav.tab(state, "evidence")
		nav.filter(state, "blockers")
		return top(cx)
	elseif act == "reset-find" then
		return find(state, "")
	elseif act == "workers" or act == "back-feed" then
		state.rail = act == "workers"
		return true
	elseif act == "reset-search" then
		return query(state, "")
	elseif act == "hold" then
		nav.hold(state)
		return true
	elseif act == "latest" then
		nav.reset(state)
		return top(cx, state)
	elseif act == "active" then
		state.active_only, state.rail_page, state.cursor = not state.active_only, 1, 1
		state.rail = true
		return true
	elseif act:match("^event:%d+$") then
		if nav.choose(state, tonumber(act:sub(7))) then return top(cx, state) end
	elseif act:match("^agent:%d+$") then
		local worker = state.data.agents[tonumber(act:sub(7))]
		if worker then return focus_worker(state, worker) end
	elseif act:match("^inbox:") then
		local id, receipt_id = act:match("^inbox:(%d+):(%d+)$")
		local worker = state.data.agents[tonumber(id)]
		local receipt = state.data.events[tonumber(receipt_id)]
		if worker and receipt and receipt.kind == "route" and receipt.wave == worker.wave
			and receipt.recipients and table.find(receipt.recipients, worker.name) then
			focus_worker(state, worker, receipt.id)
			cx:render()
			if cx.cols >= 155 then cx:frame({ { "reveal", "main.body.channel.e" .. receipt.id, "nearest" } }) end
			return top(cx, state)
		end
	elseif act == "retry" then
		if state.path and not state.data.closed then read(state); schedule(state, cx); return true end
	elseif act == "clear" then
		if nav.clear(state) then return top(cx) end
	elseif act == "back" then
		if state.inspect then state.inspect = false; return top(cx) end
	elseif act == "text-first" or act == "text-last" then
		if nav.message_step(state, if act == "text-first" then 1 else math.huge, false) then return top(cx, state) end
	elseif act == "focus" or act == "route" then
		local entries, selected = nav.visible(state)
		local item = entries[selected or 1]
		if item and act == "focus" and state.tab == "agents" then nav.focus(state, item); return top(cx) end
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
			data = feed.new(), tab = "feed", feed = "stream", timeline = "all", evidence = "delivery", page = 1,
			query = "", find = "", rail_page = 1, cursor = 1,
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
		if state.tab == "feed" and #state.data.events > 0 then
			local handled = feed_key(state, key, cx)
			if handled ~= nil then return handled end
		end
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
				if nav.filter(state, choices[index % #choices + 1]) then return top(cx, state) end
			end
		elseif name == "[" or name == "]" then
			local _, _, _, page = nav.visible(state)
			if nav.page(state, page + (if name == "[" then -1 else 1)) then return top(cx, state) end
		elseif name == "," or name == "." or name == "<" or name == ">" then
			if not state.inspect and (if state.tab == "feed" then not state.preview else not view.wide(cx)) then return false end
			local backwards = name == "," or name == "<"
			if key.shift or name == "<" or name == ">" then
				return apply(state, cx, if backwards then "text-first" else "text-last")
			end
			if nav.message_step(state, if backwards then -1 else 1, true) then return top(cx, state) end
		elseif browse_scroll[name] then
			cx:frame({ { "scroll", target(state, cx), browse_scroll[name] } })
			return false
		end
		return false
	end,
	event = function(state, ev, cx)
		if ev.ev == "action" then
			apply(state, cx, ev.act)
		elseif not state.invalid then
			if ev.ev == "focus" and ev.id == "main.body.roster.search" then
				search(state, cx, "worker")
			elseif ev.ev == "focus" and ev.id == "main.body.channel.search" then
				search(state, cx, "feed")
			elseif ev.ev == "select" then
				if state.searching then search(state, cx, false) end
				if ev.id == "main.body.channel.channels" and nav.filter(state, ev.item) then top(cx, state) end
				if ev.id == "main.tabs" and nav.tab(state, ev.item) then top(cx) end
				if ev.id == "main.body.panels.list.filter" and nav.filter(state, ev.item) then top(cx) end
				if ev.id == "main.body.panels.list.rows" then apply(state, cx, "choose", tonumber(ev.item)) end
			elseif ev.ev == "change" and type(ev.value) == "number" then
				if ev.id == "main.body.roster.workers" then state.rail_page, state.cursor = ev.value, 1 end
				if ev.id == "main.body.channel.pages" and nav.page(state, ev.value) then top(cx, state) end
				if ev.id == "main.body.trace.recipients" then
					if not state.selected and state.preview then nav.choose(state, state.preview) end
					state.target_event, state.target_page = state.selected, ev.value
				end
				if ev.id == "main.body.trace.text-pages" and nav.message_step(state, ev.value, false) then top(cx, state) end
				if ev.id == "main.body.panels.list.pager" and nav.page(state, ev.value) then top(cx) end
				if (ev.id == "main.body.panels.detail.card.text-pages" or ev.id == "main.body.inspect.detail.card.text-pages")
					and nav.message_step(state, ev.value, false) then top(cx) end
			end
		end
	end,
})
