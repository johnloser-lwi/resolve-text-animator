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
r.fontFamily = fonts[(r.textFont or 0) + 1] or ""
r.fontStyle = styles[(r.textStyle or 0) + 1] or ""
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
local t = __findTA(ARGS.tool)
if not t then error("no Text Animator node " .. tostring(ARGS.tool)) end
if ARGS.undo == "both" or ARGS.undo == "begin" then comp:StartUndo(ARGS.label) end
local ok, err = pcall(function()
  local function pick(opts, want)
    if want == nil or want == "" then return nil end
    local w = string.lower(want)
    for i, o in ipairs(opts) do if string.lower(o) == w then return i - 1 end end
    return nil
  end
  for _, p in ipairs(ARGS.pairs) do
    if p[1] == "textString" then t:SetInput("textString", p[2]) end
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

function rank(n) {
    if (n === 'textString') return 0;
    if (n === 'textStyles') return 2;
    return 1;
}

module.exports = { listTools, describe, read, options, write };
