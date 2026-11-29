// Validate every type, score and mapping before any write: Redis Lua errors do not roll back writes.
// KEYS: legacy ranks, ID ranks, imported scores, legacy owners, immutable backup, activation marker.
export const MIGRATE_RANKING_SCRIPT = `
local expectedTypes = {'zset', 'zset', 'hash', 'hash', 'string', 'string'}
for i, expected in ipairs(expectedTypes) do
  local actual = redis.call('TYPE', KEYS[i]).ok
  if actual ~= 'none' and actual ~= expected then return {'error', 'key_type'} end
end
if redis.call('ZCARD', KEYS[1]) > 10000 or redis.call('ZCARD', KEYS[2]) > 20000 then return {'error', 'size'} end
if redis.call('HLEN', KEYS[3]) ~= redis.call('HLEN', KEYS[4]) then return {'error', 'import_state'} end
local activated = redis.call('EXISTS', KEYS[6]) == 1
if not activated and (redis.call('ZCARD', KEYS[2]) > 0 or redis.call('HLEN', KEYS[3]) > 0) then return {'error', 'import_state'} end
if activated and redis.call('EXISTS', KEYS[5]) == 0 then return {'error', 'backup_missing'} end
local raw = redis.call('ZRANGE', KEYS[1], 0, -1, 'WITHSCORES')
local expectedRaw, mappings = cjson.decode(ARGV[1]), cjson.decode(ARGV[2])
if ARGV[3] ~= 'refresh' then
  if #raw ~= #expectedRaw then return {'error', 'stale'} end
  for i, value in ipairs(raw) do if tostring(value) ~= tostring(expectedRaw[i]) then return {'error', 'stale'} end end
end
if ARGV[3] == 'refresh' and redis.call('EXISTS', KEYS[6]) == 0 then return {'error', 'inactive'} end
local function integer(value)
  local number = tonumber(value)
  return number and number >= 0 and number <= 9007199254740991 and number == math.floor(number)
end
local ranks, total = {}, 0
local current = redis.call('ZRANGE', KEYS[2], 0, -1, 'WITHSCORES')
for i = 1, #current, 2 do
  if not integer(current[i+1]) then return {'error', 'score'} end
  ranks[current[i]] = tonumber(current[i+1]); total = total + tonumber(current[i+1])
end
local seen, owners, imported, delta, legacyTotal = {}, {}, {}, {}, 0
local function increase(id, amount)
  delta[id] = (delta[id] or 0) + amount
end
for i = 1, #raw, 2 do
  local path, score = raw[i], tonumber(raw[i+1])
  if #path > 2048 or not integer(raw[i+1]) then return {'error', 'score'} end
  local id = mappings[path] or ('legacy_' .. redis.sha1hex(path))
  local previousValue = redis.call('HGET', KEYS[3], path)
  local previous = previousValue or '0'
  if not integer(previous) or tonumber(previous) > score then return {'error', 'legacy_modified'} end
  local owner = redis.call('HGET', KEYS[4], path)
  if (previousValue and not owner) or (owner and not previousValue) then return {'error', 'import_state'} end
  if owner and owner ~= id and string.sub(owner, 1, 7) ~= 'legacy_' then id = owner end
  if owner and owner ~= id then increase(owner, -tonumber(previous)); increase(id, tonumber(previous)) end
  increase(id, score - tonumber(previous)); total = total + score - tonumber(previous)
  if owner ~= id or tonumber(previous) ~= score then owners[path], imported[path] = id, raw[i+1] end
  seen[path] = true
  legacyTotal = legacyTotal + score
end
for _, path in ipairs(redis.call('HKEYS', KEYS[3])) do if not seen[path] then return {'error', 'legacy_modified'} end end
for id, amount in pairs(delta) do if not integer((ranks[id] or 0) + amount) then return {'error', 'score'} end end
if not integer(total) or not integer(legacyTotal) then return {'error', 'score'} end
if ARGV[3] == 'preview' then return {'preview', string.format('%.0f', total), string.format('%.0f', legacyTotal), redis.call('GET', KEYS[6]) or ''} end
if redis.call('EXISTS', KEYS[5]) == 0 then
  redis.call('SET', KEYS[5], cjson.encode({version=2, registry=ARGV[4], createdAt=ARGV[5], legacy=raw, stable=current}), 'NX')
end
for id, amount in pairs(delta) do
  if amount ~= 0 then redis.call('ZINCRBY', KEYS[2], string.format('%.0f', amount), id) end
  if (ranks[id] or 0) + amount == 0 then redis.call('ZREM', KEYS[2], id) end
end
for path, id in pairs(owners) do
  redis.call('HSET', KEYS[3], path, imported[path]); redis.call('HSET', KEYS[4], path, id)
end
redis.call('SET', KEYS[6], ARGV[4], 'NX')
return {'completed', string.format('%.0f', total), string.format('%.0f', legacyTotal), redis.call('GET', KEYS[6]), redis.call('ZREVRANGE', KEYS[2], 0, -1, 'WITHSCORES')}
`;
