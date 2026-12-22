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

return {
	directory = directory,
	feed = feed,
	is_directory = function(path) return directory ~= nil and path_form(path) == directory end,
}
