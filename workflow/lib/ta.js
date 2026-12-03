// Text Animator nodes inside a comp: find, describe, read, write.
// Everything runs as Lua in the comp (see fusion.js for why).
const { runLua } = require('./fusion');
const schema = require('../js/schema');

const FIND = `
local function __findTA(name)
  for _, x in pairs(comp:GetToolList(false)) do
    if x:GetAttrs().TOOLS_RegID == "${schema.TA_ID}" and (name == nil or x.Name == name) then return x end
  end
  return nil
end
local function __options(t, id)
  for _, inp in pairs(t:GetInputList()) do
    local a = inp:GetAttrs()
    if a.INPS_ID == id then
      local d = a.INPST_ComboControl_String or {}
      local r = {}
      local i = 1
      while d[i] ~= nil do r[i] = d[i]; i = i + 1 end
      return r
    end
  end
  return {}
end
`;

// The Text Animator nodes in a comp: [{ name, group }].
function listTools(comp) {
    return runLua(comp, FIND + `
local r = {}
for _, x in pairs(comp:GetToolList(false)) do
  if x:GetAttrs().TOOLS_RegID == "${schema.TA_ID}" then
    r[#r + 1] = { name = x.Name, group = x.ParentTool and x.ParentTool.Name or false }
  end
end
return r`);
}

// Labels, ranges and options of every input the panel uses, from a real node.
function describe(comp, toolName) {
    return runLua(comp, FIND + `
local t = __findTA(ARGS.tool)
if not t then error("no Text Animator node " .. tostring(ARGS.tool)) end
local want = {}
for _, n in ipairs(ARGS.inputs) do want[n] = true end
local r = {}
for _, inp in pairs(t:GetInputList()) do
  local a = inp:GetAttrs()
  if want[a.INPS_ID] then
    local opts = nil
    if a.INPST_ComboControl_String then
      opts = {}
      local i = 1
      while a.INPST_ComboControl_String[i] ~= nil do opts[i] = a.INPST_ComboControl_String[i]; i = i + 1 end
    end
    r[a.INPS_ID] = {
      label = a.INPS_Name, control = a.INPID_InputControl, type = a.INPS_DataType,
      min = a.INPN_MinScale, max = a.INPN_MaxScale, minAllowed = a.INPN_MinAllowed, maxAllowed = a.INPN_MaxAllowed,
      default = a.INPN_Default, integer = a.INPB_Integer or false, options = opts,
    }
  end
end
return r`, { tool: toolName, inputs: schema.INPUTS }, 15000);
}

// Current values: { input: value }, points as [x, y], plus fontFamily and
// fontStyle (the names behind the two font menus).
async function read(comp, toolName) {
    const v = await runLua(comp, FIND + `
local t = __findTA(ARGS.tool)
if not t then error("no Text Animator node " .. tostring(ARGS.tool)) end
local r = {}
for _, n in ipairs(ARGS.inputs) do
  local x = t:GetInput(n)
  if type(x) == "table" then x = { x[1] or 0, x[2] or 0 } end
  r[n] = x
end
local fonts = __options(t, "textFont")
local styles = __options(t, "textStyle")
-- The stored names win, as in the plugin (textFamily): a menu position can
-- be stale (another machine's list of fonts) while the name is what renders.
local function named(id) local ok, x = pcall(function() return t:GetInput(id) end); return ok and type(x) == "string" and x ~= "" and x or nil end
r.fontFamily = named("textFontName") or fonts[(r.textFont or 0) + 1] or ""
r.fontStyle = named("textStyleName") or styles[(r.textStyle or 0) + 1] or ""
-- The effect inside the title's group, if any (effects.js).
-- (A layer of a Fusion layout keeps it on its own node.)
local inLayout = t.ParentTool and string.sub(t.ParentTool.Name, 1, 18) == "TextAnimatorLayout"
r.effect = t:GetData("taPost") or (not inLayout and t.ParentTool and t.ParentTool:GetData("taPost")) or ""
-- A counter (counter() below): its settings, while its keys are there.
r.counter = (t.textString:GetConnectedOutput() ~= nil) and (t:GetData("taCounter") or { keyed = true }) or false
return r`, { tool: toolName, inputs: schema.INPUTS });
    return v;
}

// The option list of a choice input (font families, or the current family's
// styles).
function options(comp, toolName, input) {
    return runLua(comp, FIND + `
local t = __findTA(ARGS.tool)
if not t then error("no Text Animator node") end
return __options(t, ARGS.input)`, { tool: toolName, input }, 10000);
}

// Writes values. Fonts go by name through the two menus, the style name first
// (picking a family keeps the current style when the family has one of that
// name); textString before everything, textStyles after everything, because
// changing the text re-maps the styles to it.
//
// undo: 'both' wraps this write in one undo step; 'begin' / 'end' open and
// close a step that spans several writes (a drag); 'none' writes bare.
function write(comp, toolName, values, undo = 'both', label = 'Text Animator Layout') {
    const vals = Object.assign({}, values);
    const font = { family: vals.fontFamily, style: vals.fontStyle };
    delete vals.fontFamily; delete vals.fontStyle; delete vals.textFont; delete vals.textStyle;
    const names = Object.keys(vals).sort((a, b) => rank(a) - rank(b));
    const pairs = names.map((n) => [n, vals[n]]);
    return runLua(comp, FIND + `
-- The undo step opens before anything can fail and always closes, so a drag
-- never leaves one open (lib/undoguard.js).
if ARGS.undo == "both" or ARGS.undo == "begin" then comp:StartUndo(ARGS.label) end
local t = __findTA(ARGS.tool)
local ok, err = pcall(function()
  if not t then error("no Text Animator node " .. tostring(ARGS.tool)) end
  local function pick(opts, want)
    if want == nil or want == "" then return nil end
    local w = string.lower(want)
    for i, o in ipairs(opts) do if string.lower(o) == w then return i - 1 end end
    return nil
  end
  for _, p in ipairs(ARGS.pairs) do
    if p[1] == "textString" then
      -- Keyed text (a counter): a plain write would only add a key at
      -- the comp's current frame.
      if t.textString:GetConnectedOutput() ~= nil then
        error("This title counts: change its text with Counter (Quick Apply), or remove the counter first.")
      end
      t:SetInput("textString", p[2])
    end
  end
  if ARGS.font.family or ARGS.font.style then
    if ARGS.font.family then
      local i = pick(__options(t, "textFont"), ARGS.font.family)
      if i == nil then error("font not installed: " .. ARGS.font.family) end
      if ARGS.font.style then t:SetInput("textStyleName", ARGS.font.style) end
      t:SetInput("textFont", i)
    end
    if ARGS.font.style then
      local j = pick(__options(t, "textStyle"), ARGS.font.style)
      if j ~= nil then t:SetInput("textStyle", j) end
    end
  end
  for _, p in ipairs(ARGS.pairs) do
    if p[1] ~= "textString" then t:SetInput(p[1], p[2]) end
  end
end)
if ARGS.undo == "both" or ARGS.undo == "end" then comp:EndUndo(true) end
if not ok then error(err) end
return true`, { tool: toolName, pairs, font, undo, label });
}

// A counter: the text held at a new value on each frame, as keyframes on the
// node's Text (the plugin reads its text per frame). keys: [[compTime, text],
// ...] in time order; settings are kept on the node for the panel to edit
// later. One Resolve undo step.
//
// Text keys are a BezierSpline of Text values, as Fusion animates Text+.
// Anything there before is replaced. If Fusion will
// not animate this input, the error says so and nothing is changed.
function counter(comp, toolName, keys, settings) {
    return runLua(comp, FIND + `
local t = __findTA(ARGS.tool)
if not t then error("no Text Animator node " .. tostring(ARGS.tool)) end
local before = t:GetInput("textString")
comp:StartUndo("Counter")
local ok, err = pcall(function()
  local inp = t.textString
  if inp:GetConnectedOutput() ~= nil then inp:ConnectTo(nil) end
  t:AddModifier("textString", "BezierSpline")
  local out = inp:GetConnectedOutput()
  if out == nil then error("Fusion would not animate this title's Text (is the plugin up to date?)") end
  for _, k in ipairs(ARGS.keys) do t:SetInput("textString", k[2], k[1]) end
  -- Animating also keys the Text where the comp's time is, holding the text
  -- from before (on an edit, the old count's number there): the count would
  -- jump back to it. Only the counter's own keys may stay. DeleteKeyFrames
  -- takes one time (a start and end pair spares a key on the end); a key
  -- that will not go takes the count's text at its time instead.
  local sp = out:GetTool()
  pcall(function()
    local mine = {}
    for _, k in ipairs(ARGS.keys) do mine[k[1]] = true end
    local stray = {}
    for time in pairs(sp:GetKeyFrames() or {}) do
      if type(time) == "number" and not mine[time] then stray[#stray + 1] = time end
    end
    for _, time in ipairs(stray) do
      pcall(function() sp:DeleteKeyFrames(time) end)
      if (sp:GetKeyFrames() or {})[time] ~= nil then
        local v = ARGS.keys[1][2]
        for _, k in ipairs(ARGS.keys) do if k[1] <= time then v = k[2] end end
        t:SetInput("textString", v, time)
      end
    end
  end)
  t:SetData("taCounter", ARGS.settings)
end)
if not ok then
  local inp = t.textString
  if inp:GetConnectedOutput() ~= nil then inp:ConnectTo(nil) end
  t:SetInput("textString", before)
end
comp:EndUndo(true)
if not ok then error(err) end
return #ARGS.keys`, { tool: toolName, keys, settings }, 30000);
}

// Takes a counter off: the keys go, and the Text is left holding `text`.
function uncounter(comp, toolName, text) {
    return runLua(comp, FIND + `
local t = __findTA(ARGS.tool)
if not t then error("no Text Animator node " .. tostring(ARGS.tool)) end
comp:StartUndo("Remove counter")
local inp = t.textString
if inp:GetConnectedOutput() ~= nil then inp:ConnectTo(nil) end
t:SetInput("textString", ARGS.text)
t:SetData("taCounter", nil)
comp:EndUndo(true)
return true`, { tool: toolName, text }, 10000);
}

function rank(n) {
    if (n === 'textString') return 0;
    if (n === 'textStyles') return 2;
    return 1;
}

// --- Effect nodes: the TAPost_ chain after a title ------------------------
// The nodes sit at the top of the title's comp, between the title's group and
// MediaOut, and are added, rewired and deleted live, one small step at a time.
// The title's group itself is never touched: changing a comp by importing an
// edited copy of it (ImportFusionComp) leaves the Edit page inspector empty
// for that title until the project is reopened, and taking the group apart
// live crashed Resolve.
//
// Reads here look at attributes and connections, and read values only of
// ordinary settings -- never an image or mask input, which crashed Resolve.

const FX = `
local P = "TAPost_"
local function isPost(t) return t ~= nil and string.sub(t.Name, 1, #P) == P end
local ta = comp:FindTool(ARGS.tool)
if not ta then error("This title has no " .. tostring(ARGS.tool) .. " node.") end
local group = ta.ParentTool
-- A layer of a Fusion layout (lib/layoutgroup.js): its chain runs from its own
-- node to its MultiMerge input, inside the group; the panel makes and deletes
-- those nodes by rebuilding the group, and this only wires them.
local layer = group ~= nil and string.sub(group.Name, 1, 18) == "TextAnimatorLayout"
-- The whole layout (ARGS.whole): a chain inside the group after its merge, on
-- the merged picture once; the panel points the group's output at its end.
local whole = layer and ARGS.whole and true or false
local mergeT
if layer then
  for _, c in pairs(group:GetChildrenList()) do
    if c:GetAttrs().TOOLS_RegID == "MultiMerge" then mergeT = c end
  end
end
if whole then layer = false end
local top = whole and mergeT or (layer and ta or (group or ta))     -- what gives the picture
local function src(t)
  local mi = t:FindMainInput(1)
  local o = mi and mi:GetConnectedOutput()
  return o and o:GetTool() or nil
end
local outs = {}
for _, t in pairs(comp:GetToolList(false)) do
  if t:GetAttrs().TOOLS_RegID == "MediaOut" then outs[#outs + 1] = t end
end
local sinkTool, sinkInput
if layer then
  for _, c in pairs(group:GetChildrenList()) do
    if c:GetAttrs().TOOLS_RegID == "MultiMerge" then
      for _, inp in pairs(c:GetInputList()) do
        local id = inp:GetAttrs().INPS_ID
        if id and id:match("^Layer%d+%.Foreground$") then
          local o = inp:GetConnectedOutput()
          local s, n = o and o:GetTool(), 0
          while isPost(s) and n < 100 do s = src(s); n = n + 1 end
          if s and s.Name == ta.Name then sinkTool, sinkInput = c, inp end
        end
      end
    end
  end
  if not sinkTool then error("This layer is not in its layout's merge.") end
end
local function sinkSrc()
  if layer then local o = sinkInput:GetConnectedOutput(); return o and o:GetTool() or nil end
  return outs[1] and src(outs[1])
end
local function sinkSet(t)
  if whole then return end
  if layer then sinkInput:ConnectTo(t:FindMainOutput(1)); return end
  for _, o in ipairs(outs) do o:FindMainInput(1):ConnectTo(t:FindMainOutput(1)) end
end
-- The chain in picture order: back from MediaOut (a layer: its merge
-- input), while the nodes are ours.
local function chain()
  if whole then
    -- Forward from the merge: each next one of ours in the group that takes
    -- its picture from the last.
    local r, prev, n = {}, top, 0
    while n < 100 do
      local nxt
      for _, c in pairs(group:GetChildrenList()) do
        if isPost(c) then local s = src(c); if s and s.Name == prev.Name then nxt = c end end
      end
      if not nxt then break end
      r[#r + 1] = nxt; prev = nxt; n = n + 1
    end
    return r
  end
  local r, s, n = {}, sinkSrc(), 0
  while isPost(s) and n < 100 do table.insert(r, 1, s); s = src(s); n = n + 1 end
  return r
end
-- Our nodes at the top of the comp, and whether any sit inside the group
-- (put there by an older version of the panel).
local function posts()
  if layer or whole then return chain(), false end
  local r, legacy = {}, false
  for _, t in pairs(comp:GetToolList(false)) do
    if isPost(t) then
      if t.ParentTool and group and t.ParentTool.Name == group.Name then legacy = true else r[#r + 1] = t end
    end
  end
  return r, legacy
end
local function relink(list)
  local prev = top
  for _, t in ipairs(list) do t:FindMainInput(1):ConnectTo(prev:FindMainOutput(1)); prev = t end
  sinkSet(prev)
end
local function label(l) if layer then ta:SetData("taPost", l) elseif group then group:SetData("taPost", l) end end
-- Changed by hand: a template's name gets " (edited)" (it is no longer that
-- template, but says where it came from); no name is "Custom".
local function edited()
  local cur = (layer and ta:GetData("taPost")) or (not layer and group and group:GetData("taPost")) or ""
  if cur == "" then return "Custom" end
  if cur == "Custom" or string.sub(cur, -9) == " (edited)" then return cur end
  return cur .. " (edited)"
end
local made_by_panel = layer or whole   -- nodes the panel makes and deletes
local function named(t, want)
  if comp:FindTool(want) == nil then t:SetAttrs({ TOOLS_Name = want }) end
end
local function fresh(base)
  local n = 1
  while comp:FindTool(P .. base .. n) do n = n + 1 end
  return P .. base .. n
end
local function make(id, existing)
  if made_by_panel then
    local t = existing and comp:FindTool(existing)
    if not t then error("The layout has no node " .. tostring(existing) .. " to wire in.") end
    return t
  end
  -- Add at -32768, -32768 (as from the toolbar), then move beside MediaOut.
  -- A Drop Shadow or Shadow added at real coordinates stops the Edit page
  -- redrawing on Inspector changes (Resolve 21.2.1, measured); moving it
  -- afterwards is fine. -32768 splices in after the selected node on the
  -- Fusion page, so clear the selection first; relink wires the chain.
  local x, y = 0, 0
  local fv = comp.CurrentFrame and comp.CurrentFrame.FlowView
  if fv and outs[1] then local p = fv:GetPosTable(outs[1]); if p then x, y = p[1] - 1, p[2] + 1 end end
  if fv then pcall(function() fv:Select() end) end
  pcall(function() comp:SetActiveTool(nil) end)
  local t = comp:AddTool(id, -32768, -32768)
  if not t then error("Fusion could not make a " .. tostring(id) .. " node. Is that Fuse or plugin installed?") end
  if fv then pcall(function() fv:SetPos(t, x, y) end) end
  return t
end
-- A change to the comp, as one Resolve undo step.
local function change(name, f)
  comp:StartUndo(name)
  comp:Lock()
  local ok, r = pcall(f)
  comp:Unlock()
  comp:EndUndo(true)
  if not ok then error(r, 0) end
  return r
end
local function find(name)
  local t = comp:FindTool(name)
  if not isPost(t) then error("No effect node " .. tostring(name) .. " on this title.") end
  return t
end
local op = ARGS.op

if op == "read" then
  local list = chain()
  local all, legacy = posts()
  local r, seen = {}, {}
  for _, t in ipairs(list) do
    local a = t:GetAttrs()
    r[#r + 1] = { name = t.Name, id = a.TOOLS_RegID, bypass = a.TOOLB_PassThrough or false }
    seen[t.Name] = true
  end
  if legacy and #list == 0 then
    -- inside the group: forward from the Text Animator node
    local inside = {}
    for _, t in pairs(comp:GetToolList(false)) do
      if isPost(t) and t.ParentTool and t.ParentTool.Name == group.Name then inside[#inside + 1] = t end
    end
    local prev, n = ta.Name, 0
    while n < 100 do
      local nxt = nil
      for _, t in ipairs(inside) do local s = src(t); if not seen[t.Name] and s and s.Name == prev then nxt = t end end
      if not nxt then break end
      local a = nxt:GetAttrs()
      r[#r + 1] = { name = nxt.Name, id = a.TOOLS_RegID, bypass = a.TOOLB_PassThrough or false }
      seen[nxt.Name] = true; prev = nxt.Name; n = n + 1
    end
  end
  for _, t in ipairs(all) do
    if not seen[t.Name] then
      local a = t:GetAttrs()
      r[#r + 1] = { name = t.Name, id = a.TOOLS_RegID, bypass = a.TOOLB_PassThrough or false, loose = true }
    end
  end
  return { nodes = r, legacy = legacy, layer = layer or whole, whole = whole, group = group and group.Name or false,
    merge = mergeT and mergeT.Name or false,
    label = (layer and ta:GetData("taPost")) or (not layer and group and group:GetData("taPost")) or false }

elseif op == "add" then
  return change("Add effect node", function()
    local list = chain()
    local t = make(ARGS.type, ARGS.existing)
    if not made_by_panel then named(t, fresh(ARGS.base)) end
    list[#list + 1] = t
    relink(list)
    label(edited())
    return t.Name
  end)

elseif op == "remove" then
  return change("Remove effect node", function()
    local t = find(ARGS.name)
    local list, keep = chain(), {}
    for _, x in ipairs(list) do if x.Name ~= t.Name then keep[#keep + 1] = x end end
    relink(keep)
    -- A layout's node goes when the panel rebuilds the group.
    if not made_by_panel then t:Delete() end
    label(#keep > 0 and edited() or nil)
    return true
  end)

elseif op == "relinkChain" then
  -- A layout's chain after a rebuild: these nodes, in this order.
  return change("Effect nodes", function()
    local list = {}
    for _, n in ipairs(ARGS.names or {}) do local t = comp:FindTool(n); if t then list[#list + 1] = t end end
    relink(list)
    label(#list > 0 and (ARGS.label or edited()) or nil)
    return true
  end)

elseif op == "clear" then
  -- A layer: its chain taken off the line (the panel deletes it in a rebuild).
  return change("Remove effect", function()
    local names = {}
    for _, t in ipairs(chain()) do names[#names + 1] = t.Name end
    relink({})
    label(nil)
    return names
  end)

elseif op == "move" then
  return change("Move effect node", function()
    local t = find(ARGS.name)
    local list, keep = chain(), {}
    for _, x in ipairs(list) do if x.Name ~= t.Name then keep[#keep + 1] = x end end
    local at = math.max(1, math.min(#keep + 1, (ARGS.to or 0) + 1))
    table.insert(keep, at, t)
    relink(keep)
    label(edited())
    return true
  end)

elseif op == "bypass" then
  return change("Bypass effect node", function()
    find(ARGS.name):SetAttrs({ TOOLB_PassThrough = ARGS.on and true or false })
    label(edited())
    return true
  end)

elseif op == "label" then
  label(ARGS.label)
  return true

elseif op == "edited" then
  -- A node's settings changed by hand (main.js nodeWrite).
  local l = edited()
  label(l)
  return l

elseif op == "set" then
  -- A whole effect (a template's nodes) in place of what is there; no nodes
  -- takes the effect out.
  return change(ARGS.label and ("Effect: " .. ARGS.label) or "Remove effect", function()
    relink({})
    if not made_by_panel then
      local all = posts()
      for _, t in ipairs(all) do t:Delete() end
    end
    local made = {}
    for _, n in ipairs(ARGS.nodes or {}) do
      local t = make(n.type, n.existing)
      if not made_by_panel then named(t, P .. n.name) end
      made[n.name] = t
      for _, kv in ipairs(n.values) do pcall(function() t:SetInput(kv[1], kv[2]) end) end
      if n.bypass then t:SetAttrs({ TOOLB_PassThrough = true }) end
    end
    for _, n in ipairs(ARGS.nodes or {}) do
      for _, l in ipairs(n.links) do
        local a, b = made[n.name], made[l[2]]
        if a and b then pcall(function() a:ConnectInput(l[1], b) end) end
      end
    end
    local head, tail = made[ARGS.head], made[ARGS.tail]
    if head and tail then
      local hi = (ARGS.headInput and head[ARGS.headInput]) or head:FindMainInput(1)
      hi:ConnectTo(top:FindMainOutput(1))
      sinkSet(tail)
    end
    label(head and ARGS.label or nil)
    local names = {}
    for k, t in pairs(made) do names[k] = t.Name end
    return names
  end)
end
error("Unknown effect step " .. tostring(op))`;

// One step on a title's effect chain (see FX above):
//   { op: 'read' }                       -> { nodes: [{ name, id, bypass, loose? }], legacy, label }
//   { op: 'add', type, base }            -> the new node's name
//   { op: 'remove', name } | { op: 'move', name, to } | { op: 'bypass', name, on }
//   { op: 'set', nodes, head, tail, headInput, label }   a whole template (nodes: [] takes it out)
//   { op: 'clear' }                      a layer's chain off the line -> its node names
// On a layer of a Fusion layout, 'add' and 'set' wire nodes the panel has made
// (existing: their names) and 'remove' leaves the node for the panel to delete.
//   { op: 'label', label }
function effects(comp, tool, step) {
    return runLua(comp, FX, Object.assign({ tool }, step), 15000);
}

// A node's controls: the ordinary settings, with their labels, ranges,
// options and values.
function nodeControls(comp, node) {
    return runLua(comp, `
local t = comp:FindTool(ARGS.node)
if not t then error("no node " .. tostring(ARGS.node)) end
local TYPES = { Number = true, Point = true, Text = true, FuID = true }
local CONTROLS = { SliderControl = true, ScrewControl = true, CheckboxControl = true, ComboControl = true,
  ColorControl = true, OffsetControl = true, TextEditControl = true, MultiButtonControl = true,
  ComboIDControl = true, MultiButtonIDControl = true }
local function list(d) local r = {} if type(d) == "table" then local i = 1 while d[i] ~= nil do r[i] = d[i]; i = i + 1 end end return r end
local r = {}
for i, inp in pairs(t:GetInputList()) do
  local a = inp:GetAttrs()
  -- (INPB_IC_Visible reads true for the inputs Fusion hides.)
  if TYPES[a.INPS_DataType] and CONTROLS[a.INPID_InputControl] and a.INPB_IC_Visible ~= true then
    local e = { i = i, id = a.INPS_ID, name = a.INPS_Name, control = a.INPID_InputControl, type = a.INPS_DataType,
      min = a.INPN_MinScale, max = a.INPN_MaxScale, minAllowed = a.INPN_MinAllowed, maxAllowed = a.INPN_MaxAllowed,
      default = a.INPN_Default, integer = a.INPB_Integer or false, page = a.INPI_IC_ControlPage,
      group = a.INPI_IC_ControlGroup, gid = a.INPI_IC_ControlID,
      options = list(a.INPST_ComboControl_String or a.INPST_MultiButtonControl_String),
      ids = list(a.INPIDT_ComboControl_ID or a.INPIDT_MultiButtonControl_ID) }
    local v = t:GetInput(a.INPS_ID)
    if type(v) == "table" then v = { v[1] or 0, v[2] or 0 } end
    e.value = v
    r[#r + 1] = e
  end
end
table.sort(r, function(x, y) return x.i < y.i end)
return r`, { node }, 15000);
}

// Sets ordinary settings of one effect node (by input name).
function nodeWrite(comp, node, values, undo = 'both', label = 'Effect') {
    const pairs = Object.entries(values);
    return runLua(comp, `
-- The undo step opens and closes whatever happens (lib/undoguard.js).
local t = comp:FindTool(ARGS.node)
if ARGS.undo == "both" or ARGS.undo == "begin" then comp:StartUndo(ARGS.label) end
local ok, err = pcall(function()
  if t then for _, p in ipairs(ARGS.pairs) do t:SetInput(p[1], p[2]) end end
end)
if ARGS.undo == "both" or ARGS.undo == "end" then comp:EndUndo(true) end
if not ok then error(err) end
return t ~= nil`, { node, pairs, undo, label });
}

// The values of named settings of one effect node (ids from nodeControls,
// so ordinary settings only).
function nodeValues(comp, node, ids) {
    return runLua(comp, `
local t = comp:FindTool(ARGS.node)
if not t then return false end
local r = {}
for _, id in ipairs(ARGS.ids) do
  local v = t:GetInput(id)
  if type(v) == "table" then v = { v[1] or 0, v[2] or 0 } end
  r[id] = v
end
return r`, { node, ids });
}

// Every node Fusion has: [{ id, name, category }] (from the registry, not a comp).
function nodeTypes(comp) {
    return runLua(comp, `
local f = fu or fusion
local r = {}
for _, reg in pairs(f:GetRegList(1)) do
  local a = reg:GetAttrs()
  if a.REGS_ID and not a.REGB_Hide then r[#r + 1] = { id = a.REGS_ID, name = a.REGS_Name or a.REGS_ID, category = a.REGS_Category or "" } end
end
return r`, {}, 20000);
}

// Whether the comp has a Fusion frame: it has been open on the Fusion page
// since Resolve started. A Drop Shadow made by script in a comp without one
// stops the Edit page redrawing that clip on Inspector changes until the
// project is reopened (Resolve 21.2.1, measured); made with one, it is fine.
function hasFrame(comp) {
    return runLua(comp, 'return comp.CurrentFrame ~= nil', {}, 5000);
}

module.exports = { listTools, describe, read, options, write, counter, uncounter, effects, nodeControls, nodeWrite, nodeValues, nodeTypes, hasFrame };
