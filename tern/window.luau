local tern = require("tern")
local paths = require("./paths")

local function split(cx, target, directory, path)
	if not cx.layout:split(target, "right", { block = "swarm.board", args = { path }, cwd = directory }) then
		cx:toast("error", "Could not open Swarm Board", "The original pane or the host's Swarm Board plugin is unavailable.")
	end
end

local function focused(cx)
	local target = cx.session:focused()
	if not target then cx:toast("info", "Focus a pane before opening a Swarm Board") end
	return target
end

local function request(cx, data, receive)
	cx.hosts:send(nil, data, { timeout_ms = 5000 }):next(function(answer, err, cx)
		if err or answer.error then
			cx:toast("error", "Could not open Swarm Board", err or answer.error)
		else
			receive(answer, cx)
		end
	end)
end

tern.command({
	id = "open",
	title = "Open Swarm Board",
	description = "Attach to a live swarm on this host",
	icon = "diagram",
	run = function(cx)
		local target = focused(cx)
		if not target then return end
		request(cx, { op = "live" }, function(answer, cx)
			local runs = answer.runs
			if #runs == 0 then
				cx:toast("info", "No live swarm runs", "Start a swarm in OMP, or choose Open Swarm Board by ID for a saved run.")
			elseif #runs == 1 then
				split(cx, target, answer.directory, runs[1].path)
			else
				local items = {}
				local pane = tostring(target)
				for _, run in runs do
					local current = run.pane == pane
					local detail = tern.i18n.ago(run.started, { form = "prose", now = answer.now })
					if run.pane then detail ..= if current then " · current pane" else " · pane " .. run.pane end
					table.insert(items, {
						label = run.id:sub(1, 8) .. " · " .. run.mode,
						detail = detail, current = current, path = run.path,
					})
				end
				cx:pick({ items = items, placeholder = "Choose a live swarm", icon = "diagram", action = "open board" })
					:next(function(item, _, cx)
						if item then split(cx, target, answer.directory, item.path) end
					end)
			end
		end)
	end,
})

tern.command({
	id = "open_by_id",
	title = "Open Swarm Board by ID",
	description = "Open a saved swarm by its full or short ID",
	icon = "diagram",
	run = function(cx)
		if not focused(cx) then return end
		cx:prompt({ placeholder = "Swarm UUID or first 8 hex digits", icon = "diagram", action = "open board" })
			:next(function(id, _, cx)
				if not id then return end
				local target = focused(cx)
				if not target then return end
				request(cx, { op = "by-id", id = id:match("^%s*(.-)%s*$") }, function(answer, cx)
					split(cx, target, answer.directory, answer.path)
				end)
			end)
	end,
})

tern.route.open(function(req)
	-- Tern supplies the canonical path of an existing file. The host repeats
	-- the check against its own HOME before it can read anything.
	local path = paths.feed(req.path)
	if path then
		return { block = "swarm.board", args = { path } }
	end
	return nil
end)
