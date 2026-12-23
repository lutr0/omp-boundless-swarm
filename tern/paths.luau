local tern = require("tern")

local windows = tern.runtime.os == "windows"
local uuid = "^%x%x%x%x%x%x%x%x%-%x%x%x%x%-4%x%x%x%-[89aAbB]%x%x%x%-%x%x%x%x%x%x%x%x%x%x%x%x$"

local function path_form(path)
	if type(path) ~= "string" or path:find("%c") then return nil end
	if windows then
		path = path:gsub("\\", "/")
		if path:sub(1, 4) == "//?/" then path = path:sub(5) end
		if not path:match("^%a:/") then return nil end
		path = path:sub(1, 1):lower() .. path:sub(2)
	elseif path:sub(1, 1) ~= "/" then
		return nil
	end
	return path
end

local home = path_form(tern.getenv(windows and "USERPROFILE" or "HOME"))
local directory = home and home:gsub("/+$", "") .. "/.omp/agent/swarm"

local function feed(path)
	path = path_form(path)
	if not directory or not path or path:sub(1, #directory + 1) ~= directory .. "/" then return nil end
	local id = path:match("([^/]+)%.swarm$", #directory + 2)
	if id and id:match(uuid) and #path == #directory + 1 + #id + #".swarm" then
		return path, id
	end
	return nil
end

local function live_marker(path, now)
	-- The caller supplies a validated feed path. The bounded Tern read only
	-- opens regular files and rejects final symlinks.
	local read, bytes = pcall(tern.fs.read, path:sub(1, -7) .. ".live", 512)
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

return {
	directory = directory,
	feed = feed,
	live_marker = live_marker,
	is_directory = function(path) return directory ~= nil and path_form(path) == directory end,
}
