local feed = require("./feed")
local M = {}

M.tabs = { "agents", "timeline", "routes", "evidence" }
M.filters = {
	timeline = { "all", "posts", "routes", "lifecycle" },
	evidence = { "delivery", "posts", "blockers" },
}
local PAGE_SIZE = 24
local TEXT_PAGE_BYTES = 12 * 1024

local edge_filters = { "all", "routes" }

function M.choices(state)
	return if state.tab == "timeline" and state.edge then edge_filters else M.filters[state.tab]
end

local function reset(state)
	state.page = 1
	state.selected = nil
	state.inspect = false
	state.message_event = nil
	state.message_page = nil
end
M.reset = reset

function M.tab(state, tab)
	if not table.find(M.tabs, tab) or state.tab == tab then return false end
	state.tab = tab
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
	if state.focus or state.edge then
		state.focus = nil
		state.edge = nil
		reset(state)
		return true
	end
	return false
end

function M.focus(state, name)
	state.focus = name
	state.edge = nil
	state.tab = "timeline"
	state.timeline = "all"
	reset(state)
end

function M.route(state, edge)
	state.focus = nil
	state.edge = edge
	state.tab = "timeline"
	state.timeline = "routes"
	reset(state)
end

function M.visible(state)
	local data = state.data
	local tab = state.tab
	local source
	local reverse = false
	if tab == "agents" then
		source = data.agents
	elseif tab == "routes" then
		source = data.edges
	elseif tab == "evidence" then
		source = data[state.evidence]
		reverse = true
	else
		local filter = state.timeline
		source = if filter == "all" then data.events else data[filter]
		reverse = true
		if state.edge or state.focus then
			if state.edge then
				source = if filter == "all" or filter == "routes" then state.edge.events else {}
			else
				local matching = {}
				for _, event in ipairs(source) do
					if feed.involves(event, state.focus) then table.insert(matching, event) end
				end
				source = matching
			end
		end
	end
	local count = #source
	local page = math.clamp(state.page, 1, math.max(1, math.ceil(count / PAGE_SIZE)))
	if state.selected then
		-- All these projections retain event/worker/link insertion order.
		-- Keep an inspection pinned when live appends move its row to another page.
		local lo, hi = 1, count
		while lo <= hi do
			local mid = math.floor((lo + hi) / 2)
			local id = source[mid].id
			if id == state.selected then
				page = math.ceil((if reverse then count - mid + 1 else mid) / PAGE_SIZE)
				break
			elseif id < state.selected then lo = mid + 1
			else hi = mid - 1 end
		end
	end
	local first = (page - 1) * PAGE_SIZE + 1
	local last = math.min(count, first + PAGE_SIZE - 1)
	local visible = table.create(last - first + 1)
	local selected
	for i = first, last do
		local item = source[if reverse then count - i + 1 else i]
		table.insert(visible, item)
		if item.id == state.selected then selected = #visible end
	end
	return visible, selected, count, page, PAGE_SIZE
end

function M.page(state, requested)
	local _, _, count, page, size = M.visible(state)
	local next_page = math.clamp(requested, 1, math.max(1, math.ceil(count / size)))
	if page == next_page then return false end
	reset(state)
	state.page = next_page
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

function M.message_step(state, requested, relative)
	if state.tab ~= "timeline" and state.tab ~= "evidence" then return false end
	local visible, selected = M.visible(state)
	local event = visible[selected or 1]
	if not event then return false end
	local page, pages = text_position(state, event)
	local target = math.clamp(if relative then page + requested else requested, 1, pages)
	if target == page then return false end
	state.selected = event.id
	state.message_event = event.id
	state.message_page = target
	return true
end

function M.choose(state, id)
	local visible = M.visible(state)
	for _, item in ipairs(visible) do
		if item.id == id then
			state.selected = id
			state.inspect = true
			return true
		end
	end
	return false
end

function M.move(state, delta, default_selected)
	local visible, selected = M.visible(state)
	if #visible == 0 then return false end
	if default_selected and not selected then selected = 1 end
	local next_index = if selected then selected + delta else if delta > 0 then 1 else #visible
	if not visible[next_index] then return false end
	state.selected = visible[next_index].id
	return true
end

function M.enter(state)
	local visible, selected = M.visible(state)
	local item = visible[selected or 1]
	if not item then return false end
	if state.inspect and state.tab == "agents" then
		M.focus(state, item.name)
	elseif state.inspect and state.tab == "routes" then
		M.route(state, item)
	else
		state.selected = item.id
		state.inspect = true
	end
	return true
end

return M
