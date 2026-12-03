// The Fusion side of the layout panel: a Text Animator Layout group in the
// comp of the clip the Fusion page shows. Inside it, a transparent source
// (the frame's size) feeds one Text Animator node per layer, all stacked by a
// MultiMerge that the group puts out:
//
//     TAL_Source --> TAL_1 ... TAL_n --> TAL_Merge --> (group output)
//
// A layer is a node. Its id, uid and key alike, is "<clip uid>#<node>", so the
// panel's reads and writes (ta.js, by node name in the clip's comp) work on it
// unchanged, and the clip operations (move, length, remove...) know it is not
// a timeline clip. Its time on the timeline is the node's active range (the
// bar in Fusion's Keyframes view), mapped from comp frames; the plugin is
// told the same range (layerStart, layerLength), since a node in a comp has
// no clip of its own to time its animation from. Its track is its place in
// the MultiMerge: 1 at the bottom.
//
// Scripts cannot put a node inside an existing group (see the memory notes):
// a group is built from .setting text by AddSettingAction, which works only
// while the Fusion page shows that comp. Adding or removing layers therefore
// saves the group to a file, edits the text, deletes the group and builds it
// again where it was, links and order and ranges put back. Our nodes are laid
// out in the group the same way every time: the source on the left, the
// layers in one column with the top layer first, the merge on the right.
const fs = require('fs');
const path = require('path');
const { runLua } = require('./fusion');
const schema = require('../js/schema');

const PREFIX = 'TextAnimatorLayout';
const FAR = 1e8;   // an active range past this is "always"

// Flow positions inside the group (pixels: a node is 110 x 33).
const COL_X = 0, SRC_X = -165, MERGE_X = 165, ROW = 49.5;

const LUA_FIND = `
local function __layout(want)
  for _, g in pairs(comp:GetToolList(false, "GroupOperator")) do
    if g.Name:sub(1, ${PREFIX.length}) == "${PREFIX}" and (want == nil or g.Name == want) then return g end
  end
  return nil
end
local function __parts(g)
  local r = { ta = {}, merge = nil, source = nil }
  for _, c in pairs(g:GetChildrenList()) do
    local a = c:GetAttrs()
    if a.TOOLS_RegID == "${schema.TA_ID}" then r.ta[#r.ta + 1] = c
    elseif a.TOOLS_RegID == "MultiMerge" and not r.merge then r.merge = c
    elseif a.TOOLS_RegID == "Background" and c.Name:sub(1, 10) == "TAL_Source" then r.source = c end
  end
  return r
end
-- Layer number (Layer<n>.Foreground) -> node name, and the stacking order:
-- position (0 = bottom) -> layer number.
local function __stack(m)
  local byNum = {}
  if not m then return byNum, {} end
  for _, inp in pairs(m:GetInputList()) do
    local id = inp:GetAttrs().INPS_ID
    local n = id and id:match("^Layer(%d+)%.Foreground$")
    if n then
      -- The layer behind any effect nodes on its way to the merge.
      local co = inp:GetConnectedOutput()
      local s, k = co and co:GetTool(), 0
      while s and s:GetAttrs().TOOLS_RegID ~= "${schema.TA_ID}" and k < 100 do
        local mi = s:FindMainInput(1)
        local o = mi and mi:GetConnectedOutput()
        s = o and o:GetTool()
        k = k + 1
      end
      if s then byNum[tonumber(n)] = s.Name end
    end
  end
  local order = {}
  local lo = m:GetInput("LayerOrder")
  if type(lo) == "table" then
    -- Fusion adds a "__flags" entry to such tables: numbers only.
    for k, v in pairs(lo) do
      local kn, vn = tonumber(k), tonumber(v)
      if kn and vn then order[kn + 1] = vn end
    end
  end
  if #order == 0 then
    local nums = {}
    for n in pairs(byNum) do nums[#nums + 1] = n end
    table.sort(nums)
    order = nums
  end
  return byNum, order
end
`;

// The layout in a comp: { group, merge, source, layers: [{ tool, track,
// rs, re, ls, ll, pass }] } with track 1 at the bottom, or null when there is
// none. rs/re: the active range (end inclusive); ls/ll: the layer start and
// length the plugin times the animation from.
const LUA_READ = `
local function __read(g)
local p = __parts(g)
local byNum, order = __stack(p.merge)
local pos = {}
for i, n in ipairs(order) do if byNum[n] then pos[byNum[n]] = i end end
local layers = {}
for _, t in ipairs(p.ta) do
  local a = t:GetAttrs()
  layers[#layers + 1] = { tool = t.Name, track = pos[t.Name] or 0,
    rs = a.TOOLNT_EnabledRegion_Start and a.TOOLNT_EnabledRegion_Start[1] or -${FAR * 10},
    re = a.TOOLNT_EnabledRegion_End and a.TOOLNT_EnabledRegion_End[1] or ${FAR * 10},
    ls = t:GetInput("layerStart") or -1, ll = t:GetInput("layerLength") or 0,
    pass = a.TOOLB_PassThrough and true or false }
end
return { group = g.Name, merge = p.merge and p.merge.Name or false, source = p.source and p.source.Name or false, layers = layers }
end
`;

async function find(comp, want) {
    return runLua(comp, LUA_FIND + LUA_READ + `
local g = __layout(ARGS.want)
if not g then return false end
return __read(g)`, { want: want || null });
}

// Every layout in a comp (or those named), in the node view's order of names:
// [{ group, merge, source, layers }]. And which are selected in Fusion's node
// view: a layout group itself, or any node inside one.
async function findAll(comp, wants) {
    const r = await runLua(comp, LUA_FIND + LUA_READ + `
local want = nil
if ARGS.wants then want = {} for _, n in ipairs(ARGS.wants) do want[n] = true end end
local out = {}
for _, g in pairs(comp:GetToolList(false, "GroupOperator")) do
  if g.Name:sub(1, ${PREFIX.length}) == "${PREFIX}" and (want == nil or want[g.Name]) then out[#out + 1] = __read(g) end
end
table.sort(out, function(a, b) return a.group < b.group end)
return out`, { wants: wants || null });
    return Array.isArray(r) ? r : [];
}

async function selectedLayouts(comp) {
    const r = await runLua(comp, `
local hit, n = {}, 0
for _, t in pairs(comp:GetToolList(true)) do
  local x, k = t, 0
  while x and k < 20 do
    if x:GetAttrs().TOOLS_RegID == "GroupOperator" and x.Name:sub(1, ${PREFIX.length}) == "${PREFIX}" then
      if not hit[x.Name] then hit[x.Name] = true; n = n + 1 end
      break
    end
    x = x.ParentTool
    k = k + 1
  end
end
local r = {}
for name in pairs(hit) do r[#r + 1] = name end
table.sort(r)
return r`);
    return Array.isArray(r) ? r : [];
}

// A layer's settled box: the plugin lays the text out and writes it to
// layoutBox when layoutMeasure changes (see the plugin's measureLayout).
let tick = Math.floor(Date.now() / 1000) % 100000;
async function box(comp, tool) {
    const t = ++tick;
    await runLua(comp, `local x = comp:FindTool(ARGS.tool); if not x then error("no node " .. ARGS.tool) end; x:SetInput("layoutMeasure", ARGS.t); return true`, { tool, t });
    const t0 = Date.now();
    for (;;) {
        const s = await runLua(comp, `local x = comp:FindTool(ARGS.tool); return x and x:GetInput("layoutBox") or ""`, { tool });
        const parts = String(s || '').trim().split(/\s+/);
        if (Number(parts[0]) === t) {
            if (parts.length < 5) return null;
            const [x1, y1, x2, y2] = parts.slice(1, 5).map(Number);
            return { x1, y1, x2, y2 };
        }
        if (Date.now() - t0 > 2000) throw new Error('The Text Animator node did not answer when measured (is the plugin up to date?)');
        await new Promise((r) => setTimeout(r, 15));
    }
}

// Sets layers' active ranges (comp frames, end exclusive) and tells the
// plugin, as one undo step. spans: [{ tool, cs, ce }] (null: always).
async function setRanges(comp, spans, label) {
    return runLua(comp, `
comp:StartUndo(ARGS.label)
local __ok, __err = pcall(function()   -- the step closes even if this fails
for _, s in ipairs(ARGS.spans) do
  local t = comp:FindTool(s.tool)
  if t then
    if s.cs == nil or s.cs == false then
      t:ResetEnabledRegion()
      t:SetInput("layerStart", -1)
      t:SetInput("layerLength", 0)
    else
      t:SetAttrs({ TOOLNT_EnabledRegion_Start = { s.cs }, TOOLNT_EnabledRegion_End = { s.ce - 1 } })
      t:SetInput("layerStart", s.cs)
      t:SetInput("layerLength", s.ce - s.cs)
    end
  end
end
end)
comp:EndUndo(true)
if not __ok then error(__err, 0) end
return true`, { spans, label: label || 'Text Animator Layout' });
}

// The layers (as find/findAll read them) whose layer start and length no
// longer match their active range, as setRanges spans that put them back in
// step. Fusion's own retiming (dragging a range bar in the Keyframes view,
// the Ctrl-click range commands) moves the range without telling the plugin,
// which then times the animation from the old start: the entrance plays
// before the node is on and the text just appears. The range is what Fusion
// and the panel show, so it wins.
function outOfStep(layers) {
    const spans = [];
    for (const n of layers || []) {
        const ls = Number(n.ls), ll = Number(n.ll);
        const always = !(n.rs > -FAR && n.re < FAR);
        if (always) {
            if (ls >= 0 || ll > 0) spans.push({ tool: n.tool, cs: null });
        } else if (n.rs >= 0) {
            // (before the comp's first frame cannot be said: the plugin reads
            // a negative start as none)
            const cs = Math.round(n.rs), ce = Math.round(n.re) + 1;
            if (ls !== cs || ll !== ce - cs) spans.push({ tool: n.tool, cs, ce });
        }
    }
    return spans;
}

// Stacking order, bottom first: node names.
async function setOrder(comp, group, tools, label) {
    return runLua(comp, LUA_FIND + `
local g = __layout(ARGS.group)
if not g then error("no layout group " .. tostring(ARGS.group)) end
local p = __parts(g)
local byNum = __stack(p.merge)
local numOf = {}
for n, name in pairs(byNum) do numOf[name] = n end
local lo = {}
for i, name in ipairs(ARGS.tools) do
  if not numOf[name] then error("not in the merge: " .. name) end
  lo[i - 1] = numOf[name]
end
comp:StartUndo(ARGS.label)
local __ok, __err = pcall(function()   -- the step closes even if this fails
p.merge:SetInput("LayerOrder", lo)
end)
comp:EndUndo(true)
if not __ok then error(__err, 0) end
return true`, { group, tools, label: label || 'Text Animator Layout: order' });
}

async function setPass(comp, tool, pass) {
    return runLua(comp, `local t = comp:FindTool(ARGS.tool); if not t then error("no node " .. ARGS.tool) end
comp:StartUndo("Text Animator Layout: " .. (ARGS.pass and "turn off" or "turn on"))
local __ok, __err = pcall(function()   -- the step closes even if this fails
t:SetAttrs({ TOOLB_PassThrough = ARGS.pass })
end)
comp:EndUndo(true)
if not __ok then error(__err, 0) end
return true`, { tool, pass: !!pass });
}

// ------------------------------------------------------------ .setting text

// The extent [start, end) of the block `name = Ctor { ... },` in text, from
// the start of its line to just past its closing brace (and comma).
function blockOf(text, name, from = 0) {
    const re = new RegExp('(^|\\n)([ \\t]*)' + name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '\\s*=\\s*[\\w.]+\\s*\\{', 'g');
    re.lastIndex = from;
    const m = re.exec(text);
    if (!m) return null;
    const start = m.index + m[1].length;
    let i = text.indexOf('{', m.index + m[0].length - 1), depth = 0;
    for (; i < text.length; i++) {
        const c = text[i];
        if (c === '"') { i++; while (i < text.length && text[i] !== '"') { if (text[i] === '\\') i++; i++; } continue; }
        if (c === '{') depth++;
        else if (c === '}') { depth--; if (depth === 0) break; }
    }
    let end = i + 1;
    if (text[end] === ',') end++;
    return [start, end];
}

// Every `["LayerN.anything"] = ...` entry in a merge block for layer n.
function dropLayerInputs(block, n) {
    const re = new RegExp('\\n[ \\t]*\\["Layer' + n + '\\.[^"]*"\\]\\s*=', 'g');
    let out = block, m;
    while ((m = re.exec(out))) {
        let i = m.index + m[0].length, depth = 0, started = false;
        for (; i < out.length; i++) {
            const c = out[i];
            if (c === '"') { i++; while (i < out.length && out[i] !== '"') { if (out[i] === '\\') i++; i++; } continue; }
            if (c === '{') { depth++; started = true; } else if (c === '}') depth--;
            if (started && depth === 0) { i++; break; }
            if (!started && c === ',') break;
        }
        if (out[i] === ',') i++;
        out = out.slice(0, m.index) + out.slice(i);
        re.lastIndex = m.index;
    }
    return out;
}

function setPos(block, x, y) {
    const pos = 'Pos = { ' + x.toFixed(1) + ', ' + y.toFixed(1) + ' }';
    if (/ViewInfo\s*=\s*OperatorInfo\s*\{[^}]*Pos\s*=\s*\{[^}]*\}/.test(block)) {
        return block.replace(/(ViewInfo\s*=\s*OperatorInfo\s*\{[^}]*?)Pos\s*=\s*\{[^}]*\}/, '$1' + pos);
    }
    if (/ViewInfo\s*=\s*OperatorInfo\s*\{/.test(block)) return block.replace(/ViewInfo\s*=\s*OperatorInfo\s*\{/, 'ViewInfo = OperatorInfo { ' + pos + ', ');
    const close = block.lastIndexOf('}');
    return block.slice(0, close) + '\tViewInfo = OperatorInfo { ' + pos + ' },\n' + block.slice(close);
}

function taBlock(name, source, indent) {
    const t = indent;
    return `${t}${name} = ${schema.TA_ID} {\n` +
        `${t}\tInputs = {\n` +
        `${t}\t\tSource = Input { SourceOp = "${source}", Source = "Output", },\n` +
        `${t}\t\ttextEnable = Input { Value = 1, },\n` +
        `${t}\t},\n` +
        `${t}\tViewInfo = OperatorInfo { Pos = { 0, 0 } },\n` +
        `${t}},\n`;
}

// A new layout group, with one layer: the text of the .setting file.
function newGroupText(name, frame, n = {}) {
    const L = n.layer || 'TAL_1', SRC = n.source || 'TAL_Source', MRG = n.merge || 'TAL_Merge';
    return `{
	Tools = ordered() {
		${name} = GroupOperator {
			Outputs = {
				Output = InstanceOutput { SourceOp = "${MRG}", Source = "Output", },
			},
			ViewInfo = GroupInfo { Pos = { 0, 0 }, },
			Tools = ordered() {
				${SRC} = Background {
					Inputs = {
						Width = Input { Value = ${frame.width}, },
						Height = Input { Value = ${frame.height}, },
						TopLeftAlpha = Input { Value = 0, },
					},
					ViewInfo = OperatorInfo { Pos = { ${SRC_X}, -${ROW} } },
				},
${taBlock(L, SRC, '\t\t\t\t')}				${MRG} = MultiMerge {
					Inputs = {
						Background = Input { SourceOp = "${SRC}", Source = "Output", },
						["Layer1.Foreground"] = Input { SourceOp = "${L}", Source = "Output", },
					},
					ViewInfo = OperatorInfo { Pos = { ${MERGE_X}, 0 } },
				},
			},
		},
	},
}
`;
}

// ------------------------------------------------------------ the layout

function tmpDir(dataDir) {
    const d = path.join(dataDir, 'tmp');
    fs.mkdirSync(d, { recursive: true });
    return d;
}

// Builds a group from text where the Fusion page shows comp, at flow (x, y).
// Resolves to the group's name once it is there.
async function build(comp, text, name, x, y, dataDir) {
    const file = path.join(tmpDir(dataDir), 'layout-' + Date.now() + '.setting');
    fs.writeFileSync(file, text);
    try {
        await runLua(comp, `comp:AddSettingAction(ARGS.file, ARGS.x, ARGS.y); return true`, { file, x, y });
        const t0 = Date.now();
        for (;;) {
            const ok = await runLua(comp, `return comp:FindTool(ARGS.name) and true or false`, { name });
            if (ok) return name;
            if (Date.now() - t0 > 15000) {
                throw new Error('Fusion did not build the layout group. Is the Fusion page showing this clip? ' +
                    'Groups can only be built there.');
            }
            await new Promise((r) => setTimeout(r, 50));
        }
    } finally {
        try { fs.rmSync(file, { force: true }); } catch { /* left in tmp */ }
    }
}

// Creates the layout group in comp, wired in front of MediaOut: over what
// fed it (with a new Merge), or alone when nothing did.
async function create(comp, frame, dataDir) {
    const info = await runLua(comp, LUA_FIND + `
local names = {}
for _, t in pairs(comp:GetToolList(false)) do names[t.Name] = true end
local out
for _, t in pairs(comp:GetToolList(false, "MediaOut")) do out = t; break end
local x, y = 0, 0
local fv = comp.CurrentFrame and comp.CurrentFrame.FlowView
if out and fv then local p = fv:GetPosTable(out); if p then x, y = p[1] - 2, p[2] - 2 end end
local layouts = 0
for _, g in pairs(comp:GetToolList(false, "GroupOperator")) do if g.Name:sub(1, ${PREFIX.length}) == "${PREFIX}" then layouts = layouts + 1 end end
return { names = names, out = out and out.Name or false, x = x, y = y, layouts = layouts }`);
    // Another layout beside the first: names of its own (node names are
    // unique in a whole comp), placed below what is there.
    const free = (b) => { let n = b, k = 1; while (info.names[n]) n = b + '_' + (k++); info.names[n] = true; return n; };
    const name = free(PREFIX);
    const nodes = { source: free('TAL_Source'), merge: free('TAL_Merge') };
    let li = 1;
    while (info.names['TAL_' + li]) li++;
    nodes.layer = 'TAL_' + li;
    info.names[nodes.layer] = true;
    const y = info.y + (info.layouts || 0) * 2;
    await build(comp, newGroupText(name, frame, nodes), name, info.x, y, dataDir);
    await runLua(comp, `
local g = comp:FindTool(ARGS.name)
local out = ARGS.out and comp:FindTool(ARGS.out)
if not out then return "loose" end
local inp = out:FindMainInput(1)
-- With the preview switch in front of MediaOut, the comp is its input 0.
local pre = comp:FindTool("${PREVIEW}")
local co0 = inp and inp:GetConnectedOutput()
if pre and co0 and co0:GetTool().Name == pre.Name then
  for _, i in pairs(pre:GetInputList()) do if i:GetAttrs().INPS_ID == "Input0" then inp = i end end
end
local co = inp and inp:GetConnectedOutput()
comp:StartUndo("Text Animator Layout: wire in")
local __ok, __err = pcall(function()   -- the step closes even if this fails
if co then
  local m = comp:AddTool("Merge", ARGS.x + 1, ARGS.y + 2)
  m:SetAttrs({ TOOLS_Name = "TAL_Over" })
  m:ConnectInput("Background", co:GetTool())
  m:ConnectInput("Foreground", g)
  inp:ConnectTo(m:FindMainOutput(1))
else
  inp:ConnectTo(g:FindMainOutput(1))
end
end)
comp:EndUndo(true)
if not __ok then error(__err, 0) end
return "wired"`, { name, out: info.out, x: info.x, y: info.y });
    return name;
}

// Adds and/or removes layers by rebuilding the group. add: [{ tool }] new
// node names (put on top, in order); remove: node names. Keeps the group's
// place and links, the stacking order and every range; lays our nodes out.
// add: [{ tool }] new layers, or [{ tool, ctor }] new plain nodes (effect
// nodes, left unwired: ta.effects wires them); place: { layer: [node names] }
// the effect chain each layer will have, for laying them out in its row.
// output: the node the group's output takes (the end of the whole-layout
// chain, or the merge); whole: that chain, for laying it out.
async function rebuild(comp, group, { add = [], remove = [], place = {}, output = null, whole = null }, dataDir) {
    const savedPath = path.join(tmpDir(dataDir), 'saved-' + Date.now() + '.setting');
    const before = await runLua(comp, LUA_FIND + `
local g = __layout(ARGS.group)
if not g then error("no layout group " .. tostring(ARGS.group)) end
local p = __parts(g)
local byNum, order = __stack(p.merge)
local fv = comp.CurrentFrame and comp.CurrentFrame.FlowView
local pos = fv and fv:GetPosTable(g)
-- What outside the group is linked to it, both ways.
local inside = {}
for _, c in pairs(g:GetChildrenList()) do inside[c.Name] = true end
local ins, outs = {}, {}
for _, inp in pairs(g:GetInputList()) do
  local co = inp:GetConnectedOutput()
  if co then ins[#ins + 1] = { id = inp:GetAttrs().INPS_ID, tool = co:GetTool().Name } end
end
for _, t in pairs(comp:GetToolList(false)) do
  if not inside[t.Name] and t.Name ~= g.Name then
    for _, inp in pairs(t:GetInputList()) do
      local co = inp:GetConnectedOutput()
      -- Fusion names the node inside the group that feeds a group output, not
      -- the group: either way it is a link out of the group.
      local src = co and co:GetTool().Name
      if src and (src == g.Name or inside[src]) then outs[#outs + 1] = { tool = t.Name, id = inp:GetAttrs().INPS_ID } end
    end
  end
end
local ranges = {}
for _, t in ipairs(p.ta) do
  local a = t:GetAttrs()
  ranges[#ranges + 1] = { tool = t.Name, rs = a.TOOLNT_EnabledRegion_Start and a.TOOLNT_EnabledRegion_Start[1],
    re = a.TOOLNT_EnabledRegion_End and a.TOOLNT_EnabledRegion_End[1] }
end
local names = {}
for _, t in pairs(comp:GetToolList(false)) do names[t.Name] = true end
-- Each layer's effect chain: the nodes between it and its merge input.
local chains = {}
if p.merge then
  for _, inp in pairs(p.merge:GetInputList()) do
    local id = inp:GetAttrs().INPS_ID
    if id and id:match("^Layer%d+%.Foreground$") then
      local o = inp:GetConnectedOutput()
      local s, list, n = o and o:GetTool(), {}, 0
      while s and s:GetAttrs().TOOLS_RegID ~= "${schema.TA_ID}" and n < 100 do
        table.insert(list, 1, s.Name)
        local mi = s:FindMainInput(1)
        local oo = mi and mi:GetConnectedOutput()
        s = oo and oo:GetTool()
        n = n + 1
      end
      if s then chains[s.Name] = list end
    end
  end
end
-- The whole layout's chain: forward from the merge, ours, inside the group.
local wholeChain, prev, k = {}, p.merge, 0
while prev and k < 100 do
  local nxt
  for _, c in pairs(g:GetChildrenList()) do
    if c.Name:sub(1, 7) == "TAPost_" then
      local mi = c:FindMainInput(1)
      local o = mi and mi:GetConnectedOutput()
      if o and o:GetTool().Name == prev.Name then nxt = c end
    end
  end
  if not nxt then break end
  wholeChain[#wholeChain + 1] = nxt.Name
  prev = nxt
  k = k + 1
end
local orderNames = {}
for i, n in ipairs(order) do orderNames[i] = byNum[n] end
local nums = {}
for n, name in pairs(byNum) do nums[name] = n end
local file = ARGS.file
g:SaveSettings(file)
return { x = pos and pos[1] or 0, y = pos and pos[2] or 0, ins = ins, outs = outs, ranges = ranges, names = names, chains = chains, whole = wholeChain,
  order = orderNames, nums = nums, merge = p.merge and p.merge.Name or false, source = p.source and p.source.Name or false }`,
    { group, file: savedPath });
    if (!before.merge || !before.source) throw new Error('The layout group has lost its merge or its source; it cannot be rebuilt.');
    for (const a of add) if (before.names[a.tool]) throw new Error('A node called ' + a.tool + ' exists already.');

    let text = fs.readFileSync(savedPath, 'utf8');
    const original = text;
    fs.rmSync(savedPath, { force: true });

    // Out: their blocks, and their layers in the merge.
    for (const name of remove) {
        const b = blockOf(text, name);
        if (b) text = text.slice(0, b[0]) + text.slice(b[1]);
        const n = before.nums[name];
        if (n) {
            const mb = blockOf(text, before.merge);
            text = text.slice(0, mb[0]) + dropLayerInputs(text.slice(mb[0], mb[1]), n) + text.slice(mb[1]);
        }
    }
    // In: a block each, after the source, and a layer each in the merge.
    let nextNum = Math.max(0, ...Object.values(before.nums)) + 1;
    const addedNums = {};
    const layersAdded = add.filter((a) => !a.ctor);
    for (const a of add.filter((x) => x.ctor)) {
        const sb = blockOf(text, before.source);
        const indent = (text.slice(sb[0]).match(/^[ \t]*/) || [''])[0];
        text = text.slice(0, sb[1]) + '\n' + indent + a.tool + ' = ' + a.ctor + ' {\n' + indent + '\tViewInfo = OperatorInfo { Pos = { 0, 0 } },\n' + indent + '},\n' + text.slice(sb[1]);
    }
    for (const a of layersAdded) {
        const sb = blockOf(text, before.source);
        const indent = (text.slice(sb[0]).match(/^[ \t]*/) || [''])[0];
        text = text.slice(0, sb[1]) + '\n' + taBlock(a.tool, before.source, indent) + text.slice(sb[1]);
        const mb = blockOf(text, before.merge);
        const block = text.slice(mb[0], mb[1]);
        const at = block.search(/Inputs\s*=\s*(ordered\(\)\s*)?\{/);
        const open = block.indexOf('{', at) + 1;
        const line = '\n' + indent + '\t\t["Layer' + nextNum + '.Foreground"] = Input { SourceOp = "' + a.tool + '", Source = "Output", },';
        text = text.slice(0, mb[0]) + block.slice(0, open) + line + block.slice(open) + text.slice(mb[1]);
        addedNums[a.tool] = nextNum++;
    }
    // The order the group will have, bottom first, and every node in its place.
    const order = before.order.filter((n) => !remove.includes(n)).concat(layersAdded.map((a) => a.tool));
    const rows = order.slice().reverse();   // top layer first
    const mid = (rows.length - 1) * ROW / 2;
    const chains = Object.assign({}, before.chains || {}, place);
    let widest = 0;
    rows.forEach((name, i) => {
        const at = (n, x) => {
            const b = blockOf(text, n);
            if (b) text = text.slice(0, b[0]) + setPos(text.slice(b[0], b[1]), x, i * ROW) + text.slice(b[1]);
        };
        at(name, COL_X);
        // Its effect nodes along its row, in picture order.
        // (An empty Lua table comes back as {}.)
        const chain = (Array.isArray(chains[name]) ? chains[name] : []).filter((n) => !remove.includes(n));
        chain.forEach((n, k) => at(n, COL_X + 110 * (k + 1)));
        widest = Math.max(widest, chain.length);
    });
    // The source above the column (so its line to the merge passes no layer),
    // the merge to the right of the longest chain, the whole-layout chain after it.
    const mergeX = MERGE_X + 110 * widest;
    for (const [name, x, y] of [[before.source, SRC_X, -ROW], [before.merge, mergeX, mid]]) {
        const b = blockOf(text, name);
        if (b) text = text.slice(0, b[0]) + setPos(text.slice(b[0], b[1]), x, y) + text.slice(b[1]);
    }
    const wholeList = Array.isArray(whole) ? whole : (Array.isArray(before.whole) ? before.whole : []);
    wholeList.filter((n) => !remove.includes(n)).forEach((n, k) => {
        const b = blockOf(text, n);
        if (b) text = text.slice(0, b[0]) + setPos(text.slice(b[0], b[1]), mergeX + 110 * (k + 1), mid) + text.slice(b[1]);
    });
    if (output) {
        text = text.replace(/(Output\s*=\s*InstanceOutput\s*\{[^}]*?SourceOp\s*=\s*)"[^"]*"/, '$1"' + output + '"');
    }

    await runLua(comp, LUA_FIND + `local g = __layout(ARGS.group); comp:StartUndo("Text Animator Layout: rebuild"); g:Delete(); comp:EndUndo(true); return true`, { group });
    try {
        await build(comp, text, group, before.x, before.y, dataDir);
    } catch (e) {
        // Never leave the comp without its layout: build the group as it was.
        let back = false;
        const late = await runLua(comp, `return comp:FindTool(ARGS.name) and true or false`, { name: group }).catch(() => false);
        if (late) back = true;
        else { try { await build(comp, original, group, before.x, before.y, dataDir); back = true; } catch { /* below */ } }
        if (back) await relinkAfter(comp, group, before, before.order, []);
        e.message = back ? 'Fusion was too slow to rebuild the layout group, so it was put back as it was. Try again.'
            : e.message + ' The group was taken apart; Fusion\'s Undo (Cmd-Z on the Fusion page) brings it back.';
        throw e;
    }
    await relinkAfter(comp, group, before, order, remove);
    return { order, added: add.map((a) => a.tool) };
}

// After a rebuild: the group's links outside, its layers' ranges and order.
async function relinkAfter(comp, group, before, order, remove) {
    await runLua(comp, LUA_FIND + `
local g = __layout(ARGS.group)
comp:StartUndo("Text Animator Layout: relink")
local __ok, __err = pcall(function()   -- the step closes even if this fails
for _, l in ipairs(ARGS.ins) do local s = comp:FindTool(l.tool); if s then g:ConnectInput(l.id, s) end end
for _, l in ipairs(ARGS.outs) do local t = comp:FindTool(l.tool); if t then t:ConnectInput(l.id, g) end end
for _, r in ipairs(ARGS.ranges) do
  local t = comp:FindTool(r.tool)
  if t and r.rs and r.re and r.rs > -${FAR} and r.re < ${FAR} then
    t:SetAttrs({ TOOLNT_EnabledRegion_Start = { r.rs }, TOOLNT_EnabledRegion_End = { r.re } })
  end
end
local p = __parts(g)
local byNum = __stack(p.merge)
local numOf = {}
for n, name in pairs(byNum) do numOf[name] = n end
local lo = {}
for i, name in ipairs(ARGS.order) do if numOf[name] then lo[#lo + 1] = numOf[name] end end
local t = {}
for i, n in ipairs(lo) do t[i - 1] = n end
p.merge:SetInput("LayerOrder", t)
end)
comp:EndUndo(true)
if not __ok then error(__err, 0) end
return true`, { group, ins: before.ins, outs: before.outs, ranges: before.ranges.filter((r) => !remove.includes(r.tool)), order });
}

// Names free in the comp for new nodes: one per base, "<base>" or "<base>_<n>".
async function freeNodeNames(comp, bases) {
    const names = await runLua(comp, `local r = {} for _, t in pairs(comp:GetToolList(false)) do r[#r + 1] = t.Name end return r`);
    const taken = new Set(names);
    return bases.map((b) => {
        let n = b, k = 1;
        while (taken.has(n)) n = b + '_' + (k++);
        taken.add(n);
        return n;
    });
}

// TA_Preview: a Switch before MediaOut choosing what the clip puts out --
// input 0 the comp as it was ("Comp"), input 1 a layout alone. The panel's
// stage renders the clip's output, so with the switch on the layout it shows
// the layout as laid out, whatever the comp does after it. group: the layout
// to show (made on first use, wired in front of MediaOut); null: back to
// the comp. Returns 'layout' or 'comp'.
const PREVIEW = 'TA_Preview', PREVIEW_MERGE = 'TA_PreviewMerge';
// groups: the layouts to show, bottom first (null or []: the comp). They are
// stacked by a MultiMerge of their own, TA_PreviewMerge (the first as its
// background, the others as its layers), which feeds the switch's input 1.
async function preview(comp, groups) {
    if (typeof groups === 'string') groups = [groups];
    groups = (groups || []).filter(Boolean);
    return runLua(comp, LUA_FIND + `
local function input(t, id)
  for _, inp in pairs(t:GetInputList()) do if inp:GetAttrs().INPS_ID == id then return inp end end
  return nil
end
local mo
for _, t in pairs(comp:GetToolList(false, "MediaOut")) do mo = t; break end
if not mo then error("This comp has no MediaOut.") end
local want = ARGS.groups or {}
local sw = comp:FindTool("${PREVIEW}")
if not sw and #want == 0 then return "comp" end
for _, n in ipairs(want) do if not comp:FindTool(n) then error("No layout " .. tostring(n)) end end
local fv = comp.CurrentFrame and comp.CurrentFrame.FlowView
comp:StartUndo(#want > 0 and "Text Animator Layout: preview the layout" or "Text Animator Layout: preview the comp")
local __ok, __err = pcall(function()   -- the step closes even if this fails
-- The panel's own nodes, in its orange.
local function orange(t) t.TileColor = { R = 0.91, G = 0.455, B = 0.231 } end
-- Where MediaOut is: new nodes go beside it. (Real coordinates: AddTool at
-- -32768, -32768 adds as from the toolbar, which splices the node in after
-- whatever is selected and breaks the user's links.)
local mx, my = 0, 0
if fv then local p = fv:GetPosTable(mo); if p then mx, my = p[1], p[2] end end
if not sw then
  local co = mo:FindMainInput(1):GetConnectedOutput()
  sw = comp:AddTool("Switch", mx, my - 1)
  sw:SetAttrs({ TOOLS_Name = "${PREVIEW}" })
  if co then input(sw, "Input0"):ConnectTo(co) end
  mo:FindMainInput(1):ConnectTo(sw:FindMainOutput(1))
  sw:SetInput("Name0", "Comp")
end
orange(sw)
if #want > 0 then
  -- The layouts stacked: the first the background, each next one above it.
  local m = comp:FindTool("${PREVIEW_MERGE}")
  if not m then
    local sx, sy = mx, my - 1
    if fv then local p = fv:GetPosTable(sw); if p then sx, sy = p[1], p[2] end end
    m = comp:AddTool("MultiMerge", sx - 1, sy - 1)
    m:SetAttrs({ TOOLS_Name = "${PREVIEW_MERGE}" })
  end
  orange(m)
  for _, inp in pairs(m:GetInputList()) do
    local id = inp:GetAttrs().INPS_ID
    if id == "Background" or (id and id:match("^Layer%d+%.Foreground$")) then inp:ConnectTo(nil) end
  end
  input(m, "Background"):ConnectTo(comp:FindTool(want[1]):FindMainOutput(1))
  for i = 2, #want do m:ConnectInput("Layer" .. (i - 1) .. ".Foreground", comp:FindTool(want[i])) end
  input(sw, "Input1"):ConnectTo(m:FindMainOutput(1))
  sw:SetInput("Name1", table.concat(want, ", "))
  sw:SetInput("Source", 1)
else
  sw:SetInput("Source", 0)
end
end)
comp:EndUndo(true)
if not __ok then error(__err, 0) end
return #want > 0 and "layout" or "comp"`, { groups });
}

// What TA_Preview is doing: { exists, layout: the layout it shows, or null }.
async function previewState(comp) {
    return runLua(comp, `
local sw = comp:FindTool("${PREVIEW}")
if not sw then return { exists = false, layout = false } end
local on = sw:GetInput("Source") == 1
return { exists = true, layout = on and (sw:GetInput("Name1") or false) or false }`).then((r) => Object.assign(r, {
        layouts: r.layout ? String(r.layout).split(',').map((x) => x.trim()).filter(Boolean) : [],
    }));
}

// A name for a new layer node, free in the comp.
async function freeNames(comp, n) {
    const names = await runLua(comp, `local r = {} for _, t in pairs(comp:GetToolList(false)) do r[#r + 1] = t.Name end return r`);
    const taken = new Set(names);
    const out = [];
    for (let i = 1; out.length < n; i++) if (!taken.has('TAL_' + i)) { out.push('TAL_' + i); taken.add('TAL_' + i); }
    return out;
}

module.exports = { PREFIX, PREVIEW, PREVIEW_MERGE, FAR, find, findAll, selectedLayouts, preview, previewState, box, setRanges, outOfStep, setOrder, setPass, create, rebuild, freeNames, freeNodeNames, blockOf, dropLayerInputs, setPos };
