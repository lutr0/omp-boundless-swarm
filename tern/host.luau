local tern = require("tern")
local paths = require("./paths")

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
				local marker = paths.live_marker(path, now)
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

tern.block.define("board", require("./board"))
