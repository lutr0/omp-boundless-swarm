local tern = require("tern")
local paths = require("./paths")

tern.route.open(function(req)
	-- Tern supplies the canonical path of an existing file. The host repeats
	-- the check against its own HOME before it can read anything.
	local path = paths.feed(req.path)
	if path then
		return { block = "swarm.board", args = { path } }
	end
	return nil
end)
