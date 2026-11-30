// Running Lua inside a Fusion comp, through the Workflow Integration bridge.
//
// The bridge hands back comps whose methods work, but the tools they list come
// back as empty objects: no GetInput, no SetInput. comp.Execute(lua) does
// work, so every read and write of a tool runs as Lua inside the comp. Results
// come back through comp:SetData / comp.GetData as JSON text.
//
// Two quirks of the bridge, both handled here:
//   - Execute (and SetData) throw "Unknown object type detected for
//     key:result" whenever the call itself returns nothing, which is always.
//     The script has run by then; the error is ignored.
//   - Lua errors are invisible from outside, so the body runs under pcall and
//     the error comes back with the result.

const LUA_PRELUDE = `
local function __enc(v, seen)
  local t = type(v)
  if v == nil then return "null"
  elseif t == "boolean" then return v and "true" or "false"
  elseif t == "number" then
    if v ~= v or v == math.huge or v == -math.huge then return "null" end
    if math.floor(v) == v and math.abs(v) < 1e15 then return string.format("%d", v) end
    return string.format("%.17g", v)
  elseif t == "string" then
    return '"' .. v:gsub('[%c"\\\\]', function(c)
      if c == '"' then return '\\\\"' elseif c == '\\\\' then return '\\\\\\\\'
      elseif c == '\\n' then return '\\\\n' elseif c == '\\r' then return '\\\\r' elseif c == '\\t' then return '\\\\t'
      else return string.format('\\\\u%04x', c:byte()) end
    end) .. '"'
  elseif t == "table" then
    seen = seen or {}
    if seen[v] then return "null" end
    seen[v] = true
    local n, maxk, isarr = 0, 0, true
    for k in pairs(v) do
      n = n + 1
      if type(k) ~= "number" or k < 1 or math.floor(k) ~= k then isarr = false else if k > maxk then maxk = k end end
    end
    local parts = {}
    if isarr and maxk == n and n > 0 then
      for i = 1, n do parts[i] = __enc(v[i], seen) end
      seen[v] = nil
      return "[" .. table.concat(parts, ",") .. "]"
    end
    for k, x in pairs(v) do parts[#parts + 1] = __enc(tostring(k)) .. ":" .. __enc(x, seen) end
    seen[v] = nil
    return "{" .. table.concat(parts, ",") .. "}"
  end
  return "null"
end
`;

// A JS value as a Lua literal (for passing arguments into a script).
function toLua(v) {
    if (v === null || v === undefined) return 'nil';
    if (typeof v === 'boolean') return v ? 'true' : 'false';
    if (typeof v === 'number') return Number.isFinite(v) ? String(v) : '0';
    // Decimal escapes for anything special; Lua 5.1 has no \u escape. Other
    // characters, UTF-8 included, pass through as they are.
    if (typeof v === 'string') return '"' + v.replace(/[\\"\x00-\x1f\x7f]/g, (c) => '\\' + String(c.charCodeAt(0)).padStart(3, '0')) + '"';
    if (Array.isArray(v)) return '{' + v.map(toLua).join(',') + '}';
    if (typeof v === 'object') return '{' + Object.entries(v).map(([k, x]) => '[' + toLua(/^\d+$/.test(k) ? Number(k) : k) + ']=' + toLua(x)).join(',') + '}';
    return 'nil';
}

let seq = 0;

function swallow(e) {
    if (!/Unknown object type detected/.test(String(e && e.message || e))) throw e;
}

// Runs `body` (Lua, which may `return` a value) inside comp, with `args`
// available as the Lua table ARGS. Resolves to the returned value.
async function runLua(comp, body, args, timeoutMs = 5000) {
    const key = 'taLayoutR' + (++seq) + '_' + Date.now();
    const src = buildSource(key, body, args);
    try { await comp.Execute(src); } catch (e) { swallow(e); }
    // Execute can return before the script has finished (anything that calls
    // into tools runs later on Fusion's side), so the result is polled for.
    let text;
    const t0 = Date.now();
    for (;;) {
        try { text = await comp.GetData(key); } catch (e) { swallow(e); }
        if (typeof text === 'string' && text) break;
        if (Date.now() - t0 > timeoutMs) break;
        await new Promise((r) => setTimeout(r, Date.now() - t0 < 50 ? 2 : 10));
    }
    try { await comp.Execute(`comp:SetData(${toLua(key)}, nil)`); } catch (e) { swallow(e); }
    if (typeof text !== 'string' || !text) throw new Error('Lua script gave no result within ' + timeoutMs + ' ms (' + key + ')');
    const r = JSON.parse(text);
    if (!r.ok) throw new Error('Lua: ' + r.error);
    return r.value;
}

// The body travels as a string and is compiled with loadstring inside the
// comp, so a syntax error comes back as an error instead of a silent no-op.
function buildSource(key, body, args) {
    return LUA_PRELUDE +
        `ARGS = ${toLua(args || {})}\n` +
        `local __out\n` +
        `local __f, __cerr = (loadstring or load)(${toLua(body)}, "taLayout")\n` +
        `if not __f then __out = '{"ok":false,"error":' .. __enc("compile: " .. tostring(__cerr)) .. '}' else\n` +
        `  if setfenv and getfenv then setfenv(__f, getfenv(1)) end\n` +
        `  local __ok, __r = pcall(__f)\n` +
        `  if __ok then __out = '{"ok":true,"value":' .. __enc(__r) .. '}' else __out = '{"ok":false,"error":' .. __enc(tostring(__r)) .. '}' end\n` +
        `end\n` +
        `comp:SetData(${toLua(key)}, __out)\n`;
}

module.exports = { runLua, toLua, buildSource };
