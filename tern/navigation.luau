local M = {}

M.tabs = { "feed", "agents", "routes", "timeline", "evidence" }
M.filters = {
	feed = { "stream", "posts", "routes", "blockers" },
	timeline = { "all", "posts", "routes", "lifecycle" },
	evidence = { "delivery", "posts", "blockers" },
}
local worker_filters = { "stream", "posts", "received_list", "sent_list" }
local edge_filters = { "routes" }
local TEXT_PAGE_BYTES = 12 * 1024

function M.choices(state)
	if state.tab == "feed" and state.focus then return worker_filters end
	if state.tab == "timeline" and state.edge then return edge_filters end
	return M.filters[state.tab]
end

local function reset(state)
	state.page, state.selected, state.inspect = 1, nil, false
	state.message_event, state.message_page, state.pin = nil, nil, nil
	state.target_event, state.target_page, state.preview = nil, nil, nil
end
M.reset = reset

function M.tab(state, tab)
	if not table.find(M.tabs, tab) or state.tab == tab then return false end
	state.tab, state.edge, state.find, state.matches = tab, nil, "", nil
	if tab ~= "feed" and tab ~= "timeline" then state.focus = nil end
	if not state.focus and not table.find(M.filters.feed, state.feed) then state.feed = "stream" end
	state.rail = false
	reset(state)
	return true
end

function M.filter(state, choice)
	local filters = M.choices(state)
	if not filters or not table.find(filters, choice) or state[state.tab] == choice then return false end
	state[state.tab] = choice
	reset(state)
	return true
end

function M.clear(state)
	if not state.focus and not state.edge then return false end
	state.focus, state.edge, state.feed, state.find, state.matches = nil, nil, "stream", "", nil
	reset(state)
	return true
end

function M.focus(state, worker)
	state.focus, state.edge, state.tab, state.feed = worker, nil, "feed", "stream"
	state.find, state.matches = "", nil
	state.rail = false
	reset(state)
end

function M.route(state, edge)
	state.focus, state.edge, state.tab, state.timeline = nil, edge, "timeline", "routes"
	reset(state)
end

-- Append-only projections are indexed while decoding. A pinned page holds
-- its upper bound, not just a row ID, so new traffic doesn't move its text.
local function source(state)
	local data, tab = state.data, state.tab
	if tab == "agents" then return data.agents, false end
	if tab == "routes" then return data.edges, false end
	if tab == "evidence" then return data[state.evidence], true end
	if state.edge then return state.edge.events, true end
	local filter = state[tab]
	local agent = state.focus
	if filter == "all" then filter = "events" end
	if agent and filter == "posts" then filter = "posts_list" end
	local items = (agent or data)[filter]
	if tab ~= "feed" or state.find == "" then return items, true end
	-- The original body and sender are immutable even when a receipt
	-- arrives later. Match only new records after the initial search.
	local index = state.matches
	if not index or index.source ~= items or index.term ~= state.find then
		index = { source = items, term = state.find, query = state.find:lower(), rows = {}, through = 0 }
		state.matches = index
	end
	for i = index.through + 1, #items do
		local event = items[i]
		local post = M.original(data, event)
		if event.from:lower():find(index.query, 1, true) or post.text:lower():find(index.query, 1, true) then
			table.insert(index.rows, event)
		end
	end
	index.through = #items
	return index.rows, true
end

function M.unseen(state)
	if not state.pin then return 0 end
	local events = source(state)
	return #events - state.pin
end

function M.hold(state)
	if not state.pin then
		local events = source(state)
		state.pin = #events
	end
end

function M.visible(state)
	local items, reverse = source(state)
	local size = if state.tab == "feed" then state.feed_size or 8 else 24
	local count = state.pin or #items
	local page = math.clamp(state.page, 1, math.max(1, math.ceil(count / size)))
	if state.selected then
		local lo, hi = 1, count
		while lo <= hi do
			local mid = math.floor((lo + hi) / 2)
			local id = items[mid].id
			if id == state.selected then
				page = math.ceil((if reverse then count - mid + 1 else mid) / size)
				break
			elseif id < state.selected then lo = mid + 1 else hi = mid - 1 end
		end
	end
	local first = (page - 1) * size + 1
	local last = math.min(count, first + size - 1)
	local visible = table.create(last - first + 1)
	local selected
	for i = first, last do
		local item = items[if reverse then count - i + 1 else i]
		table.insert(visible, item)
		if item.id == state.selected then selected = #visible end
	end
	return visible, selected, count, page, size
end

function M.page(state, requested)
	local _, _, count, page, size = M.visible(state)
	local next_page = math.clamp(requested, 1, math.max(1, math.ceil(count / size)))
	if page == next_page then return false end
	local pin = state.pin
	reset(state)
	state.page = next_page
	if state.tab == "feed" then state.pin = pin or count end
	return true
end

-- Roster filters inspect workers only, never the event log.
function M.roster(state)
	local data, query = state.data, state.query:lower()
	local all = data.agents
	if state.active_only or query ~= "" then
		local matches = {}
		for _, a in ipairs(all) do
			if (not state.active_only or data.active_agents[a.id]) and
				(query == "" or (a.label .. " " .. (a.role or "") .. " " .. (a.model or "")):lower():find(query, 1, true)) then
				table.insert(matches, a)
			end
		end
		all = matches
	end
	local size = state.rail_size or 8
	local page = math.clamp(state.rail_page, 1, math.max(1, math.ceil(#all / size)))
	local rows = {}
	for i = (page - 1) * size + 1, math.min(#all, page * size) do table.insert(rows, all[i]) end
	return rows, page, #all, size
end

function M.rail_move(state, delta)
	local rows, page, count, size = M.roster(state)
	local index = (page - 1) * size + math.clamp(state.cursor or 1, 1, math.max(1, #rows)) + delta
	if index < 1 or index > count then return false end
	state.rail_page, state.cursor = math.ceil(index / size), (index - 1) % size + 1
	return true
end

local function text_boundary(text, index)
	if index > #text then return #text + 1 end
	while text:byte(index) >= 128 and text:byte(index) < 192 do index -= 1 end
	return index
end

local function text_position(state, event)
	local page = if state.message_event == event.id then state.message_page else 1
	return page, math.max(1, math.ceil(#event.text / TEXT_PAGE_BYTES))
end

function M.message(state, event)
	local page, pages = text_position(state, event)
	if pages == 1 then return event.text, 1, 1 end
	local first = text_boundary(event.text, (page - 1) * TEXT_PAGE_BYTES + 1)
	local ending = text_boundary(event.text, page * TEXT_PAGE_BYTES + 1)
	return event.text:sub(first, ending - 1), page, pages
end

function M.original(data, event)
	return event.post_id and data.events[event.post_id] or event
end

function M.message_step(state, requested, relative)
	if state.tab == "agents" or state.tab == "routes" then return false end
	local visible, selected = M.visible(state)
	local item = if state.tab == "feed" and not selected and state.preview then state.data.events[state.preview] else visible[selected or 1]
	if not item then return false end
	local event = M.original(state.data, item)
	local page, pages = text_position(state, event)
	local target = math.clamp(if relative then page + requested else requested, 1, pages)
	if target == page then return false end
	if state.tab == "feed" then M.hold(state); state.inspect = true end
	state.selected = item.id
	state.message_event, state.message_page = event.id, target
	return true
end

function M.choose(state, id)
	local visible = M.visible(state)
	for _, item in ipairs(visible) do
		if item.id == id then
			if state.tab == "feed" then M.hold(state) end
			state.rail = false
			state.selected, state.inspect = id, true
			return true
		end
	end
	return false
end

function M.move(state, delta, default_selected)
	local visible, selected, _, page = M.visible(state)
	if #visible == 0 then return false end
	if default_selected and not selected then selected = 1 end
	local next_index = if selected then selected + delta else if delta > 0 then 1 else #visible
	if not visible[next_index] then
		if not M.page(state, page + delta) then return false end
		visible = M.visible(state)
		next_index = if delta > 0 then 1 else #visible
	end
	if state.tab == "feed" then M.hold(state) end
	state.selected = visible[next_index].id
	return true
end

function M.enter(state)
	local visible, selected = M.visible(state)
	local item = visible[selected or 1]
	if not item then return false end
	if state.inspect and state.tab == "agents" then
		M.focus(state, item)
	elseif state.inspect and state.tab == "routes" then
		M.route(state, item)
	else
		return M.choose(state, item.id)
	end
	return true
end

return M
