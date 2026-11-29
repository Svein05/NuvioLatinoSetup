import fengari from 'fengari';
import { createHash } from 'node:crypto';

const { lua, lauxlib, lualib, to_luastring, to_jsstring } = fengari;

function push(state, value) {
  if (value === null || value === undefined || value === false) lua.lua_pushboolean(state, false);
  else if (typeof value === 'string') lua.lua_pushstring(state, to_luastring(value));
  else if (typeof value === 'number') lua.lua_pushnumber(state, value);
  else if (typeof value === 'boolean') lua.lua_pushboolean(state, value);
  else {
    lua.lua_newtable(state);
    for (const [key, item] of Object.entries(value)) {
      push(state, Array.isArray(value) ? Number(key) + 1 : key); push(state, item); lua.lua_settable(state, -3);
    }
  }
}

function read(state, position) {
  const index = lua.lua_absindex(state, position), type = lua.lua_type(state, index);
  if (type === lua.LUA_TSTRING) return to_jsstring(lua.lua_tolstring(state, index));
  if (type === lua.LUA_TNUMBER) return lua.lua_tonumber(state, index);
  if (type === lua.LUA_TBOOLEAN) return Boolean(lua.lua_toboolean(state, index));
  if (type !== lua.LUA_TTABLE) return null;
  const entries = [];
  lua.lua_pushnil(state);
  while (lua.lua_next(state, index)) { entries.push([read(state, -2), read(state, -1)]); lua.lua_pop(state, 1); }
  const length = lua.lua_rawlen(state, index);
  return entries.every(([key]) => Number.isInteger(key) && key >= 1 && key <= length)
    ? Array.from({ length }, (_, offset) => entries.find(([key]) => key === offset + 1)?.[1]) : Object.fromEntries(entries);
}

function expose(state, name, functions) {
  lua.lua_newtable(state);
  for (const [key, callback] of Object.entries(functions)) {
    lua.lua_pushjsfunction(state, current => {
      try { push(current, callback(Array.from({ length: lua.lua_gettop(current) }, (_, index) => read(current, index + 1)))); return 1; }
      catch (error) { return lauxlib.luaL_error(current, to_luastring(error.message)); }
    });
    lua.lua_setfield(state, -2, to_luastring(key));
  }
  lua.lua_setglobal(state, to_luastring(name));
}

/** Execute the actual production Lua, with a deterministic local Redis command boundary.
 * Fengari uses Lua 5.3; this is not a live Redis/Upstash acceptance test. */
function evaluate(command, call) {
  const [, script, count, ...values] = command, state = lauxlib.luaL_newstate();
  lualib.luaL_openlibs(state);
  push(state, values.slice(0, count)); lua.lua_setglobal(state, to_luastring('KEYS'));
  push(state, values.slice(count).map(String)); lua.lua_setglobal(state, to_luastring('ARGV'));
  expose(state, 'redis', { call, sha1hex: ([value]) => createHash('sha1').update(value).digest('hex') });
  expose(state, 'cjson', { decode: ([value]) => JSON.parse(value), encode: ([value]) => JSON.stringify(value) });
  try {
    if (lauxlib.luaL_dostring(state, to_luastring(script)) !== lua.LUA_OK) throw new Error(read(state, -1));
    return read(state, -1);
  } finally { lua.lua_close(state); }
}

function sortedCommand(typed, [operation, key, ...args]) {
  const set = typed(key, 'zset', ['ZADD', 'ZINCRBY'].includes(operation));
  if (operation === 'ZCARD') return set?.size || 0;
  if (operation === 'ZSCORE') return set?.has(args[0]) ? String(set.get(args[0])) : false;
  if (operation === 'ZREM') return Number(set?.delete(args[0]) || 0);
  if (operation === 'ZADD') { set.set(args[1], Number(args[0])); return 1; }
  if (operation === 'ZINCRBY') { const score = (set.get(args[1]) || 0) + Number(args[0]); set.set(args[1], score); return String(score); }
  let entries = [...(set?.entries() || [])].sort((a, b) => a[1] - b[1] || (a[0] < b[0] ? -1 : Number(a[0] > b[0])));
  if (operation === 'ZREVRANGE') entries.reverse();
  entries = entries.slice(Number(args[0]), Number(args[1]) === -1 ? undefined : Number(args[1]) + 1);
  return args[2] === 'WITHSCORES' ? entries.flatMap(([member, score]) => [member, String(score)]) : entries.map(([member]) => member);
}

export function createLuaRedis() {
  const records = new Map(), calls = [];
  let clock = 0;
  function get(key) {
    const entry = records.get(key);
    if (entry?.expiresAt <= clock) { records.delete(key); return undefined; }
    return entry;
  }
  function typed(key, type, create = false) {
    const entry = get(key);
    if (entry && entry.type !== type) throw new Error('WRONGTYPE');
    if (!entry && create) records.set(key, { type, data: type === 'string' ? '' : new Map() });
    return get(key)?.data;
  }
  function stringCommand([operation, key, ...args]) {
    if (operation === 'GET') return typed(key, 'string') ?? false;
    if (operation === 'SET') {
      if (args.includes('NX') && get(key)) return false;
      const expires = args.indexOf('EX');
      records.set(key, { type: 'string', data: String(args[0]), ...(expires < 0 ? {} : { expiresAt: clock + Number(args[expires + 1]) * 1000 }) });
      return { ok: 'OK' };
    }
    const value = Number(typed(key, 'string') || 0) + 1;
    if (!Number.isSafeInteger(value)) throw new Error('Invalid integer');
    const previous = get(key); records.set(key, { ...previous, type: 'string', data: String(value) }); return value;
  }
  function hashCommand([operation, key, ...args]) {
    const hash = typed(key, 'hash', operation === 'HSET');
    if (operation === 'HLEN') return hash?.size || 0;
    if (operation === 'HKEYS') return [...(hash?.keys() || [])];
    if (operation === 'HGET') return hash?.get(args[0]) ?? false;
    if (operation === 'HGETALL') return [...(hash?.entries() || [])].flat();
    const added = hash.has(args[0]) ? 0 : 1; hash.set(args[0], String(args[1])); return added;
  }
  function call(command) {
    const [operation, key, ...args] = command;
    if (operation === 'EVAL') return evaluate(command, call);
    if (operation === 'TYPE') return { ok: get(key)?.type || 'none' };
    if (operation === 'EXISTS') return Number(Boolean(get(key)));
    if (operation === 'DEL') return Number(records.delete(key));
    if (operation === 'EXPIRE') { if (!get(key)) return 0; get(key).expiresAt = clock + Number(args[0]) * 1000; return 1; }
    if (operation === 'TTL') return !get(key) ? -2 : get(key).expiresAt === undefined ? -1 : Math.ceil((get(key).expiresAt - clock) / 1000);
    if (['GET', 'SET', 'INCR'].includes(operation)) return stringCommand(command);
    if (operation.startsWith('H')) return hashCommand(command);
    if (operation.startsWith('Z')) return sortedCommand(typed, command);
    throw new Error('Unsupported synthetic Redis command: ' + operation);
  }
  const redis = async command => { calls.push(command); return call(command); };
  return { redis, call, calls, advance: milliseconds => { clock += milliseconds; },
    snapshot: () => JSON.stringify([...records].map(([key, value]) => [key, { ...value, data: value.data instanceof Map ? [...value.data] : value.data }])) };
}
