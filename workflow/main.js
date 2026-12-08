// Text Animator Layout -- the Workflow Integration panel's main process.
//
// The Resolve bridge lives here (the window is sandboxed); the window talks to
// it over IPC through preload.js. Every call into Resolve goes through one
// queue: the bridge is not built for overlapping calls, and Fusion's Execute
// in particular finishes after it returns.
const { app, BrowserWindow, ipcMain, dialog } = require('electron');
const fs = require('fs');
const path = require('path');

const { log, DATA_DIR } = require('./lib/log');
const devhook = require('./lib/devhook');
const spelling = require('./lib/spelling');
const { Timeline } = require('./lib/timeline');
const undoGuard = require('./lib/undoguard');

const PLUGIN_ID = 'com.johnlwi.textanimator.layout';
const LAYOUT_DIR = path.join(DATA_DIR, 'layouts');
const DESCRIBE_FILE = path.join(DATA_DIR, 'describe.json');
try { fs.mkdirSync(LAYOUT_DIR, { recursive: true }); } catch {}

process.on('uncaughtException', (e) => log('uncaught:', String(e && e.stack || e)));
process.on('unhandledRejection', (e) => log('unhandled rejection:', String(e && e.stack || e)));

let WI = null;
let resolveObj = null;
let initPromise = null;
let mainWindow = null;

function getResolve() {
    if (resolveObj) return Promise.resolve(resolveObj);
    if (!initPromise) {
        initPromise = (async () => {
            if (!WI) WI = require('./WorkflowIntegration.node');
            const ok = await WI.InitializePromise(PLUGIN_ID);
            if (!ok) throw new Error('WorkflowIntegration.InitializePromise failed');
            resolveObj = await WI.GetResolvePromise();
            if (!resolveObj) throw new Error('GetResolvePromise gave nothing');
            log('bridge: up, module', JSON.stringify(WI.GetInfo && WI.GetInfo()));
            return resolveObj;
        })().catch((e) => { initPromise = null; throw e; });
    }
    return initPromise;
}

const timeline = new Timeline(getResolve);
// The panel locks while Resolve is on the Fusion page for a step (App.lockPage).
timeline.pageHook = (on) => { if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('ta:fusionPage', on); };

// One call into Resolve at a time.
let chain = Promise.resolve();
function queued(fn) {
    const run = chain.then(fn, fn);
    chain = run.catch(() => {});
    return run;
}

// IPC handlers answer { ok, value } or { ok: false, error }, so the window
// gets the message rather than Electron's wrapped one.
function handle(name, fn) {
    ipcMain.handle('ta:' + name, async (_e, arg) => {
        const t0 = Date.now();
        try {
            const value = await queued(() => fn(arg || {}));
            const ms = Date.now() - t0;
            if (ms > 400) log('slow', name, ms + ' ms');
            return { ok: true, value };
        } catch (e) {
            const msg = String(e && e.message || e);
            // A clip deleted or undone in Resolve: its cached handle is dead.
            // Forget every handle (they are found again on the next call) and
            // tell the window, which drops the layer.
            if (/does not exist|no longer on the timeline/i.test(msg)) {
                timeline.items.clear();
                timeline.tools.clear();
                return { ok: false, gone: true, error: 'A title is no longer on the timeline.' };
            }
            log('error', name, String(e && e.stack || e));
            return { ok: false, error: msg };
        }
    });
}

handle('info', () => timeline.info());
handle('layers', ({ mode, frame, uids }) => timeline.layers(mode, mode === 'uids' ? uids : frame));
// A Fusion layout's layer is "<clip uid>#<node>" (lib/layoutgroup.js): the clip
// operations below take that form to its group instead of the timeline.
const isLayer = (uid) => String(uid || '').includes('#');
handle('page', () => timeline.page());
handle('fusionLayout', ({ clip, groups } = {}) => timeline.fusionLayout(clip, groups));
handle('fusionWatch', () => timeline.fusionWatch());
handle('fusionPreview', ({ clip, groups }) => timeline.fusionPreview(clip, groups));
handle('fusionCreate', () => timeline.fusionCreate(DATA_DIR));
handle('openEdit', () => timeline.openEdit());
handle('openFusion', ({ clip }) => timeline.openOnFusion(String(clip).split('#')[0]));
handle('fusionClipId', async () => { const c = await timeline.fusionClip(); return c ? c.uid : null; });
handle('clipFrame', ({ uid, frame, max }) => timeline.clipFrame(uid, frame, max));
handle('selectionIds', () => timeline.selectionIds());
handle('read', ({ key }) => timeline.read(key));
handle('counter', ({ key, keys, settings }) => timeline.counter(key, keys, settings));
handle('uncounter', ({ key, text }) => timeline.uncounter(key, text));
handle('options', ({ key, input }) => timeline.options(key, input));
handle('frame', ({ frame, max }) => timeline.frame(frame, max));
handle('bounds', ({ uid, frame, size }) => (isLayer(uid) ? timeline.fusionBox(uid) : timeline.bounds(uid, frame, size)));
handle('enable', ({ uid, on }) => (isLayer(uid) ? timeline.fusionEnable(uid, on) : timeline.setEnabled(uid, on)));
handle('move', ({ uid, start, track, base, hop }) => (isLayer(uid) ? timeline.fusionMove(uid, start, track, base) : timeline.move(uid, start, track, hop)));
handle('place', ({ moves }) => timeline.placeAll(moves));
handle('length', ({ uid, length }) => (isLayer(uid) ? timeline.fusionResize(uid, null, length) : resize(uid, null, length)));
handle('stack', ({ uids }) => (uids.some(isLayer) ? timeline.fusionStack(uids) : timeline.stack(uids)));
handle('subtitles', () => timeline.subtitles());
handle('trimStart', ({ uid, start }) => (isLayer(uid) ? timeline.fusionResize(uid, start, null) : resize(uid, start, null)));
handle('remove', ({ uids }) => (uids.some(isLayer) ? timeline.fusionRemove(uids, DATA_DIR) : timeline.remove(uids)));
handle('playhead', ({ frame }) => timeline.setPlayhead(frame));
handle('playheadFrame', () => timeline.playheadFrame());
handle('footage', () => timeline.footageSpans());
// The titles alone at a frame (no footage): each title clip rendered by itself
// and laid over the others on black. Cheaper than the whole timeline.
handle('titlesFrame', async ({ uids, frame, max }) => (await timeline.composite(uids, [frame], max || 960))[0]);
handle('audioClips', ({ from, to }) => timeline.audioClips(from, to));
handle('reference', async ({ frame }) => timeline.reference(frame ?? await timeline.playheadFrame()));

// Keep on Top: above Resolve's own windows, and its full-screen space too.
ipcMain.handle('ta:onTop', (_e, on) => {
    if (!mainWindow) return false;
    mainWindow.setAlwaysOnTop(!!on, 'floating');
    if (process.platform === 'darwin') mainWindow.setVisibleOnAllWorkspaces(!!on, { visibleOnFullScreen: true });
    return { ok: true, value: mainWindow.isAlwaysOnTop() };
});

// A file for a control that takes a path (a bullet's picture). Not queued
// behind Resolve: it only asks the user. Answers the path, or null.
ipcMain.handle('ta:pickFile', async (_e, arg) => {
    try {
        const r = await dialog.showOpenDialog(mainWindow, {
            title: (arg && arg.title) || 'Choose a file',
            properties: ['openFile'],
            filters: arg && arg.images ? [{ name: 'Images', extensions: ['png', 'jpg', 'jpeg', 'tga', 'bmp', 'gif', 'psd'] }] : [],
        });
        return { ok: true, value: r.canceled || !r.filePaths.length ? null : r.filePaths[0] };
    } catch (e) {
        return { ok: false, error: String(e && e.message || e) };
    }
});

// The preview engine's fonts (js/engine.js): the list, and a file's bytes. Not
// queued behind Resolve either: they only read files.
const fonts = require('./lib/fonts');
for (const [name, fn] of [['fonts', () => fonts.list()], ['fontFile', (arg) => fonts.read(String((arg && arg.path) || ''))]]) {
    ipcMain.handle('ta:' + name, async (_e, arg) => {
        try { return { ok: true, value: await fn(arg) }; } catch (e) {
            log('error', name, String(e && e.stack || e));
            return { ok: false, error: String(e && e.message || e) };
        }
    });
}

// The inspector's labels, ranges and options. Kept on disk too, so the panel
// can lay out its inspector before any title is loaded.
handle('describe', async ({ key }) => {
    if (key) {
        const [uid, tool] = key.split('#');
        const d = await timeline.describe(uid, tool);
        try { fs.writeFileSync(DESCRIBE_FILE, JSON.stringify(d)); } catch {}
        return d;
    }
    try { return JSON.parse(fs.readFileSync(DESCRIBE_FILE, 'utf8')); } catch { return null; }
});

// values: the same for every key; perKey: { key: values } (a nudge that moves
// each layer by its own amount). undo: see ta.write.
// The writes go clip by clip, each clip one undo step (lib/undoguard.js).
handle('write', async ({ keys, values, perKey, undo, label }) => {
    const done = [];
    for (const [uid, ks] of byClip(keys || Object.keys(perKey || {}))) {
        const comp = await timeline.comp(uid);
        await undoGuard.guarded(uid, comp, undo || 'both', ks, async (k, m) => {
            await timeline.write(k, perKey ? perKey[k] : values, m, label);
            done.push(k);
        }, log);
    }
    return done;
});

// Keys ("uid#tool") grouped by clip, in order.
function byClip(keys) {
    const m = new Map();
    for (const k of keys) {
        const uid = String(k).split('#')[0];
        if (!m.has(uid)) m.set(uid, []);
        m.get(uid).push(k);
    }
    return m;
}

// A new title: placed, then given its values. Returns the new layer.
async function addLayer({ start, length, fromTrack, values }) {
    const uid = await timeline.addTitle(start, length, fromTrack);
    const [layer] = await timeline.layers('uids', [uid]);
    if (!layer) throw new Error('The new title has no Text Animator node.');
    if (values && Object.keys(values).length) {
        try { await timeline.write(layer.key, values, 'both', 'Text Animator Layout: new title'); } catch (e) {
            // Not left behind as a plain title.
            try { await timeline.remove([uid]); } catch { /* it stays */ }
            throw e;
        }
        layer.values = await timeline.read(layer.key);
    }
    return layer;
}
handle('add', async (args) => {
    // A new layout clip (+ Text, Layout, on the Edit page): its layers.
    if (args.newLayout) return timeline.addLayoutClip(args.start, args.length, args.fromTrack, args.values, DATA_DIR);
    // Into a Fusion layout: { clip } names the layout's clip.
    if (args.clip) {
        const [layer] = await timeline.fusionAdd(args.clip, [{ start: args.start, end: args.start + args.length, values: args.values }], DATA_DIR, args.group);
        return layer;
    }
    return addLayer(args);
});

// A title's new start and/or length: any length from Resolve 21.2.1. Before
// that, Resolve gives every title a nominal
// source as long as its Standard Generator Duration when it was inserted (5 s
// by default; an hour for titles the panel inserts, timeline.withLongTitles),
// and its scripting trims only within it (timeline.span): past that it
// refuses. The panel says so; the title can be dragged longer in Resolve's
// own timeline, which the panel then follows.
async function resize(uid, start, length) {
    const sp = await timeline.span(uid);
    const ns = start ?? sp.start;
    const ne = length != null ? sp.start + length : sp.end;
    if (ne - ns < 1) throw new Error('A title needs at least one frame.');
    if (!(await timeline.isFree(sp.track, ns, ne, uid))) throw new Error('Something is in the way on V' + sp.track + '.');
    const grow = (ne - ns) - (sp.end - sp.start);
    if (sp.right - grow < 0) {
        const fps = (await timeline.info()).fps || 24;
        const secs = (f) => (Math.round(f / fps * 10) / 10) + ' s';
        const most = sp.end - sp.start + sp.right;      // the nominal source
        throw new Error('Resolve lets a script set this title\'s length only up to ' + secs(most) +
            ' (the generator length it was made with). Drag its ' + (start != null ? 'start' : 'end') +
            ' in Resolve\'s timeline instead; the panel follows. Titles the panel makes have an hour of room.');
    }
    if (start != null) await timeline.trimStart(uid, ns);
    else await timeline.setLength(uid, ne - ns);
    return { uid };
}

// Layouts: a set of layers saved as a file, to place again elsewhere, with a
// short preview beside it (<name>.preview: the entrance as JPEG frames).
// Deleting moves both into .trash, so the picker can offer Undo; the trash is
// emptied each time the panel starts.
const LAYOUT_TRASH = path.join(LAYOUT_DIR, '.trash');
try { fs.rmSync(LAYOUT_TRASH, { recursive: true, force: true }); } catch {}
const safeName = (n) => String(n || '').replace(/[\\/:*?"<>|]/g, '_').trim().slice(0, 80);
const layoutFile = (n, dir = LAYOUT_DIR) => path.join(dir, safeName(n) + '.json');
const previewFile = (n, dir = LAYOUT_DIR) => path.join(dir, safeName(n) + '.preview');

handle('layouts', () => {
    const out = [];
    for (const f of fs.readdirSync(LAYOUT_DIR)) {
        if (!f.endsWith('.json')) continue;
        const name = f.slice(0, -5);
        try {
            const st = fs.statSync(path.join(LAYOUT_DIR, f));
            const l = JSON.parse(fs.readFileSync(path.join(LAYOUT_DIR, f), 'utf8'));
            const length = Math.max(0, ...l.layers.map((x) => x.relStart + x.length));
            out.push({ name, layers: l.layers.length, length, fps: l.fps || 24, animStart: firstAnimation(l), preview: fs.existsSync(previewFile(name)), time: st.mtimeMs });
        } catch (e) { log('layouts: unreadable', f, String(e)); }
    }
    return out.sort((a, b) => b.time - a.time);
});

handle('readLayout', ({ name }) => JSON.parse(fs.readFileSync(layoutFile(name), 'utf8')));

handle('layoutPreview', ({ name }) => {
    try { return JSON.parse(fs.readFileSync(previewFile(name), 'utf8')); } catch { return null; }
});

// preview: { uids, frames, fps } -- the clips and the timeline frames to show
// -- or { images }, drawn by the window (a design has no clips to render).
handle('saveLayout', async ({ name, layout, preview }) => {
    const n = safeName(name);
    if (!n) throw new Error('A layout needs a name.');
    fs.writeFileSync(layoutFile(n), JSON.stringify(layout, null, 1));
    fs.rmSync(previewFile(n), { force: true });
    if (preview && preview.frames && preview.frames.length) {
        try {
            const frames = preview.images || await timeline.composite(preview.uids, preview.frames, 400);
            fs.writeFileSync(previewFile(n), JSON.stringify({ fps: preview.fps || 24, step: preview.step || 1, frames }));
        } catch (e) {
            log('saveLayout: no preview', String(e && e.stack || e));
        }
    }
    return n;
});

handle('deleteLayout', ({ name }) => {
    fs.mkdirSync(LAYOUT_TRASH, { recursive: true });
    for (const [from, to] of [[layoutFile(name), layoutFile(name, LAYOUT_TRASH)], [previewFile(name), previewFile(name, LAYOUT_TRASH)]]) {
        if (fs.existsSync(from)) fs.renameSync(from, to);
    }
    return true;
});

handle('restoreLayout', ({ name }) => {
    for (const [from, to] of [[layoutFile(name, LAYOUT_TRASH), layoutFile(name)], [previewFile(name, LAYOUT_TRASH), previewFile(name)]]) {
        if (fs.existsSync(from)) fs.renameSync(from, to);
    }
    return true;
});

// Where a layout's first animation begins, in frames from its first clip:
// a layer whose entrance starts late in its clip (Start > 0) begins later.
function firstAnimation(layout) {
    return Math.min(...layout.layers.map((l) => l.relStart + (l.values && l.values.enableIn !== 0 ? Math.max(0, l.values.startTime || 0) : 0)));
}

// Places a layout so that its first animation begins at Resolve's playhead
// (read now, not when the picker opened), keeping the layers' timing relative
// to each other and their order bottom to top. A layout that would then start
// before the timeline does is moved later, as little as needed.
handle('placeLayout', async ({ name, fromTrack }) => {
    const layout = JSON.parse(fs.readFileSync(layoutFile(name), 'utf8'));
    const info = await timeline.info();
    let base = info.playhead - Math.round(firstAnimation(layout));
    const firstClip = Math.min(...layout.layers.map((l) => l.relStart));
    if (base + firstClip < info.start) base = info.start - firstClip;
    const out = [];
    await placeLayers(layout.layers.map((l) => Object.assign({}, l, { start: base + l.relStart })), fromTrack || 2, (_l, layer, err) => {
        if (err) throw err;
        out.push(layer);
    });
    return out;
});

// Titles made one by one, bottom first, keeping their order from track to
// track: layers [{ start, length, relTrack, values, atLeast }] (atLeast: the
// lowest track it may go on). done(layer, made, error).
async function placeLayers(layers, fromTrack, done) {
    let track = fromTrack, lastRel = null;
    for (const l of [...layers].sort((a, b) => a.relTrack - b.relTrack || a.start - b.start)) {
        if (lastRel !== null && l.relTrack !== lastRel) track++;
        lastRel = l.relTrack;
        track = Math.max(track, l.atLeast || 0);
        let made = null, err = null;
        try { made = await addLayer({ start: l.start, length: l.length, fromTrack: track, values: l.values }); } catch (e) { err = e; }
        if (made) track = made.track;
        done(l, made, err);
    }
}

// A design's titles (js/design.js) made in the timeline it was designed on,
// the first starting at Resolve's playhead (read now) and the others as far
// from it as they are in the design, each on its own track there or above.
// Answers { at, made: [{ id, uid, track }] or [{ id, error }] }: one that
// fails stops none of the rest.
handle('placeDesign', async ({ timeline: uid, layers, fromTrack }) => {
    const info = await timeline.info();
    if (info.uid !== uid) throw new Error('Another timeline is open in Resolve: open the one this was designed on.');
    const shift = info.playhead - Math.min(...layers.map((l) => l.start));
    const made = [];
    const moved = layers.map((l) => Object.assign({}, l, { start: l.start + shift, atLeast: l.relTrack }));
    await placeLayers(moved, fromTrack || 2, (l, layer, err) => {
        if (err) log('placeDesign', String(err && err.stack || err));
        made.push(layer ? { id: l.id, uid: layer.uid, track: layer.track } : { id: l.id, error: String(err && err.message || err) });
    });
    return { at: info.playhead, made };
});

// Effects: sets of Fusion nodes kept as templates (<name>.json: name, the
// nodes' text), each with a preview (<name>.jpg as a data URL). Built live
// after each title's group (ta.effects, from effects.templateNodes).
// Deleting moves to .trash, for Undo while the panel runs.
const effectsLib = require('./lib/effects');
const FX_DIR = path.join(DATA_DIR, 'effects');
const FX_TRASH = path.join(FX_DIR, '.trash');
try { fs.mkdirSync(FX_DIR, { recursive: true }); fs.rmSync(FX_TRASH, { recursive: true, force: true }); } catch {}
const fxFile = (n, dir = FX_DIR) => path.join(dir, safeName(n) + '.json');
const fxPreview = (n, dir = FX_DIR) => path.join(dir, safeName(n) + '.jpg');
const readFx = (n) => JSON.parse(fs.readFileSync(fxFile(n), 'utf8'));

handle('effects', () => fs.readdirSync(FX_DIR).filter((f) => f.endsWith('.json')).map((f) => {
    try {
        const t = JSON.parse(fs.readFileSync(path.join(FX_DIR, f), 'utf8'));
        let preview = null;
        try { preview = fs.readFileSync(fxPreview(t.name), 'utf8'); } catch { /* none yet */ }
        return { name: t.name, nodes: t.nodes, preview, time: fs.statSync(path.join(FX_DIR, f)).mtimeMs };
    } catch { return null; }
}).filter(Boolean).sort((a, b) => b.time - a.time));

// Checks pasted nodes and keeps them as a template.
handle('saveEffect', ({ name, text }) => {
    const n = safeName(name);
    if (!n) throw new Error('An effect needs a name.');
    const set = effectsLib.describeSet(text);
    fs.writeFileSync(fxFile(n), JSON.stringify({ name: n, text, nodes: set.nodes }, null, 1));
    fs.rmSync(fxPreview(n), { force: true });
    return { name: n, nodes: set.nodes };
});
handle('deleteEffect', ({ name }) => {
    fs.mkdirSync(FX_TRASH, { recursive: true });
    for (const [a, b] of [[fxFile(name), fxFile(name, FX_TRASH)], [fxPreview(name), fxPreview(name, FX_TRASH)]]) if (fs.existsSync(a)) fs.renameSync(a, b);
    return true;
});
handle('restoreEffect', ({ name }) => {
    for (const [a, b] of [[fxFile(name, FX_TRASH), fxFile(name)], [fxPreview(name, FX_TRASH), fxPreview(name)]]) if (fs.existsSync(a)) fs.renameSync(a, b);
    return true;
});

// The preview: the layer rendered alone at `frame`, effect and all.
async function effectPreview(name, uid, frame) {
    const [url] = await timeline.composite([uid], [frame], 480);
    if (url) fs.writeFileSync(fxPreview(name), url);
    return url;
}
handle('effectPreview', ({ name, uid, frame }) => effectPreview(name, uid, frame));

// One live step on a title's effect (ta.effects). An effect an older version
// put inside the title's group is first moved out after it: read as a
// template, taken out through the comp file, built again live.
const ta = require('./lib/ta');
const layoutgroup = require('./lib/layoutgroup');
// A key "<clip>#<node>#whole" is the whole Fusion layout the node is in: its
// chain after the merge, inside the group.
async function fx(key, step) {
    const [uid, tool, scope] = key.split('#');
    const whole = scope === 'whole';
    const comp = await timeline.comp(uid);
    const r0 = await ta.effects(comp, tool, { op: 'read', whole });
    if (r0.layer) return fxLayout(uid, tool, whole, comp, r0, step);
    if (step.op !== 'read' && step.op !== 'bypass' && step.op !== 'label') {
        const r = await ta.effects(await timeline.comp(uid), tool, { op: 'read' });
        if (r.legacy) await moveOut(uid, tool);
    }
    const run = async () => ta.effects(await timeline.comp(uid), tool, step);
    // Nodes are made only in a comp that has been open on the Fusion page
    // (ta.hasFrame): if this one has not, it is opened there for the step,
    // and the Edit page and playhead put back. Once a session per title.
    const makes = step.op === 'add' || (step.op === 'set' && step.nodes && step.nodes.length > 0);
    if (!makes || await ta.hasFrame(await timeline.comp(uid)).catch(() => true)) return run();
    let ran = false;
    try {
        return await timeline.onFusionPage(uid, () => { ran = true; return run(); });
    } catch (e) {
        if (ran) throw e;
        // The Fusion page would not show it (another clip over its start):
        // made here, it may not redraw live until the project is reopened.
        log('effect: made without the Fusion page for', uid, String(e));
        return run();
    }
}
// A layer of a Fusion layout, or the whole layout: Fusion scripting cannot
// make or delete a node inside a group, so a structural step rebuilds the
// group (lib/layoutgroup.js) with the nodes in or out, and the chain is wired
// live (ta.effects). Reads, bypass, reorder and labels are live alone.
async function fxLayout(uid, tool, whole, comp, r0, step) {
    const live = (st) => ta.effects(comp, tool, Object.assign({ whole }, st));
    const chain = (Array.isArray(r0.nodes) ? r0.nodes : []).map((n) => n.name);
    const base = (type) => 'TAPost_' + (String(type).split('.').pop().replace(/[^A-Za-z0-9]/g, '') || 'Node');
    // How a chain sits in the group: a layer's along its row; the whole
    // layout's after the merge, the group's output taking its end.
    const shape = (list, tail) => (whole ? { output: tail || (list.length ? list[list.length - 1] : r0.merge), whole: list } : { place: { [tool]: list } });
    if (step.op === 'read' || step.op === 'bypass' || step.op === 'label') return live(step);
    if (step.op === 'move' && !whole) return live(step);
    // The rest makes or deletes nodes: where Fusion can (timeline.onFusionPage).
    return timeline.onFusionPage(uid, () => fxLayoutBuild(comp, r0, step, live, chain, base, shape));
}
async function fxLayoutBuild(comp, r0, step, live, chain, base, shape) {
    if (step.op === 'move') {
        // The whole layout's end may change: the group's output follows it.
        const r = await live(step);
        const now = (await live({ op: 'read' })).nodes.map((n) => n.name);
        await layoutgroup.rebuild(comp, r0.group, shape(now), DATA_DIR);
        return r;
    }
    if (step.op === 'add') {
        const [name] = await layoutgroup.freeNodeNames(comp, [base(step.type) + '1']);
        const list = chain.concat([name]);
        await layoutgroup.rebuild(comp, r0.group, Object.assign({ add: [{ tool: name, ctor: step.type }] }, shape(list)), DATA_DIR);
        await live({ op: 'relinkChain', names: list });
        return name;
    }
    if (step.op === 'remove') {
        await live(step);
        const list = chain.filter((n) => n !== step.name);
        await layoutgroup.rebuild(comp, r0.group, Object.assign({ remove: [step.name] }, shape(list)), DATA_DIR);
        await live({ op: 'relinkChain', names: list });
        return true;
    }
    if (step.op === 'set') {
        await live({ op: 'clear' });
        const nodes = step.nodes || [];
        const names = await layoutgroup.freeNodeNames(comp, nodes.map((n) => 'TAPost_' + n.name));
        const byName = Object.fromEntries(nodes.map((n, i) => [n.name, names[i]]));
        await layoutgroup.rebuild(comp, r0.group, Object.assign({ remove: chain, add: nodes.map((n, i) => ({ tool: names[i], ctor: n.type })) },
            shape(names, byName[step.tail])), DATA_DIR);
        if (!nodes.length) return {};
        return live(Object.assign({}, step, { nodes: nodes.map((n, i) => Object.assign({}, n, { existing: names[i] })) }));
    }
    return live(step);
}

// Resolve's viewer, redrawn after an effect changes (timeline.refreshViewer).
async function refresh() {
    try { await timeline.refreshViewer(); } catch (e) { log('refresh viewer', String(e)); }
}
async function moveOut(uid, tool) {
    const text = await timeline.compText(uid);
    let t = null;
    try { t = effectsLib.templateFrom(text, tool); } catch { /* nothing to keep */ }
    const label = effectsLib.effectOf(text, tool);
    await timeline.swapComp(uid, (x) => effectsLib.applyToComp(x, tool, null));
    log('effect: moved an in-group effect out of', uid, '-- reopen the project to refresh its Edit page inspector');
    if (t) await ta.effects(await timeline.comp(uid), tool, Object.assign({ op: 'set', label: label || 'Custom' }, effectsLib.templateNodes(t.text, t.headInput)));
}

// Puts template `name` after each layer's title (null: takes any effect out).
handle('applyEffect', async ({ keys, name, previewFrame }) => {
    const t = name ? readFx(name) : null;
    const steps = t ? effectsLib.templateNodes(t.text, t.headInput) : { nodes: [] };
    const done = [];
    for (const key of keys) {
        await fx(key, Object.assign({ op: 'set', label: t ? t.name : null }, steps));
        if (t && !fs.existsSync(fxPreview(t.name)) && previewFrame !== undefined) {
            try { await effectPreview(t.name, key.split('#')[0], previewFrame); } catch (e) { log('effect preview', String(e)); }
        }
        done.push(key);
    }
    await refresh();
    return done;
});

// The effect of one title onto another, node for node (for + Text and
// Duplicate), under the same name.
async function copyEffect(from, to) {
    const [uid, tool] = from.split('#');
    const text = await timeline.compText(uid);
    const t = effectsLib.templateFrom(text, tool);
    await fx(to, Object.assign({ op: 'set', label: effectsLib.effectOf(text, tool) || 'Custom' }, effectsLib.templateNodes(t.text, t.headInput)));
}
// Move to Whole Layout (Fusion page): the selected layers' effect goes on
// the whole layout once, after its merge, and comes off those layers (one
// effect on the merged picture is lighter than one per layer). keys: layers
// of one layout; the first one's nodes and settings are the ones kept. The
// whole layout's own effect, if any, is replaced.
handle('effectToWhole', async ({ keys }) => {
    if (!keys || !keys.length) throw new Error('Select the layers whose effect goes on the whole layout.');
    const [uid, tool] = keys[0].split('#');
    if (keys.some((k) => k.split('#')[0] !== uid)) throw new Error('Select layers of one layout.');
    const { label } = await ta.effects(await timeline.comp(uid), tool, { op: 'read' });
    const t = effectsLib.templateFrom(await timeline.compText(uid), tool);
    await fx(uid + '#' + tool + '#whole', Object.assign({ op: 'set', label: label || 'Custom' }, effectsLib.templateNodes(t.text, t.headInput)));
    for (const k of keys) await fx(k, { op: 'set', label: null, nodes: [] });
    await refresh();
    return { label: label || 'Custom' };
});

handle('copyEffect', async ({ from, to }) => {
    await copyEffect(from, to);
    await refresh();
    return true;
});

// Convert to Layout: the selected titles become one layout clip, a layer
// each, with their look, animation, timing and effect; the clip spans them
// all, on the lowest free track from the lowest title's. Layers stack as
// the titles did (a higher track on top). The titles are turned off, not
// deleted, so the edit can go back. specs: [{ uid, key, start, end, track,
// values, effect }]. Returns the layout's layers for the Edit page.
handle('convertToLayout', async ({ specs }) => {
    if (!specs || !specs.length) throw new Error('Select the titles to convert.');
    const list = [...specs].sort((a, b) => a.track - b.track || a.start - b.start);
    const start = Math.min(...list.map((t) => t.start)), end = Math.max(...list.map((t) => t.end));
    const first = list[0];
    const made = await timeline.addLayoutClip(start, end - start, first.track, first.values, DATA_DIR);
    const clip = String(made[0].uid).split('#')[0];
    const keys = [made[0].uid];
    await timeline.fusionRanges([{ uid: made[0].uid, start: first.start, end: first.end }], 'Text Animator Layout: convert');
    if (list.length > 1) {
        const more = await timeline.fusionAdd(clip, list.slice(1).map((t) => ({ start: t.start, end: t.end, values: t.values })), DATA_DIR);
        keys.push(...more.map((l) => l.uid));
    }
    // The titles off first: then none sits above the layout when effects
    // take it to the Fusion page.
    for (const t of list) { try { await timeline.setEnabled(t.uid, false); } catch (e) { log('convert: could not turn off', t.uid, String(e)); } }
    const lost = [];
    for (const [i, t] of list.entries()) {
        if (!t.effect || !keys[i]) continue;
        try { await copyEffect(t.key, keys[i]); } catch (e) { lost.push((t.values.textString || 'a title') + ': ' + e.message); }
    }
    if (lost.length) log('convert: effects not carried', lost.join('; '));
    await refresh();
    return { layers: await timeline.editLayoutLayers(clip), lost };
});

// --- The effect stack: nodes added, removed, reordered and adjusted one by
// one, on the selected titles; live steps (ta.effects), and plain reads and
// writes of ordinary settings.
const TYPES_FILE = path.join(DATA_DIR, 'nodetypes.json');
const readJson = (f, d) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return d; } };

handle('nodeTypes', async ({ key, refresh }) => {
    if (!refresh) { const cached = readJson(TYPES_FILE, null); if (cached) return cached; }
    if (!key) return [];
    const [uid] = key.split('#');
    const list = await ta.nodeTypes(await timeline.comp(uid));
    list.sort((a, b) => a.category.localeCompare(b.category) || a.name.localeCompare(b.name));
    fs.writeFileSync(TYPES_FILE, JSON.stringify(list));
    return list;
});

async function chainOf(key) {
    const r = await fx(key, { op: 'read' });
    const names = new Map(readJson(TYPES_FILE, []).map((t) => [t.id, t.name]));
    // (An empty Lua table comes back as {}.)
    return (Array.isArray(r.nodes) ? r.nodes : []).map((n) => ({ name: n.name, id: n.id, label: names.get(n.id) || String(n.id).split('.').pop(), bypass: !!n.bypass, loose: !!n.loose }));
}
handle('chain', ({ key }) => chainOf(key));
handle('effectLabel', async ({ key }) => {
    const [uid, tool, scope] = key.split('#');
    const r = await ta.effects(await timeline.comp(uid), tool, { op: 'read', whole: scope === 'whole' });
    return r.label || '';
});

// op: { add: type } | { remove: name } | { move: name, to } | { bypass: name, on }
handle('chainEdit', async ({ keys, op }) => {
    const done = [];
    for (const key of keys) {
        let step;
        if (op.add) step = { op: 'add', type: op.add, base: String(op.add).split('.').pop().replace(/[^A-Za-z0-9]/g, '') || 'Node' };
        else {
            const name = op.remove || op.move || op.bypass;
            if (!(await chainOf(key)).some((n) => n.name === name)) continue;   // not on this title
            step = op.remove ? { op: 'remove', name } : op.move ? { op: 'move', name, to: op.to } : { op: 'bypass', name, on: !!op.on };
        }
        await fx(key, step);
        done.push(key);
    }
    if (done.length) await refresh();
    return done;
});

handle('nodeControls', async ({ key, node }) => {
    const [uid] = key.split('#');
    return ta.nodeControls(await timeline.comp(uid), node);
});
handle('nodeValues', async ({ keys, node, ids }) => {
    const out = {};
    for (const key of keys) {
        const [uid] = key.split('#');
        const v = await ta.nodeValues(await timeline.comp(uid), node, ids);
        if (v) out[key] = v;
    }
    return out;
});
handle('nodeWrite', async ({ keys, node, values, undo, label }) => {
    const done = [];
    for (const [uid, ks] of byClip(keys)) {
        const comp = await timeline.comp(uid);
        await undoGuard.guarded(uid, comp, undo || 'both', ks, async (key, m) => {
            if (await ta.nodeWrite(comp, node, values, m, label)) done.push(key);
        }, log);
    }
    // The last write of a drag (or a single edit): the effect is no longer
    // the template it came from (ta.effects 'edited'), and Resolve's viewer
    // shows it.
    if (done.length && undo !== 'begin' && undo !== 'none') {
        for (const key of done) {
            const [u, tool, scope] = key.split('#');
            try { await ta.effects(await timeline.comp(u), tool, { op: 'edited', whole: scope === 'whole' }); } catch (e) { log('effect label', String(e)); }
        }
        await refresh();
    }
    return done;
});

// The selected title's effect, kept as a template (with a preview).
handle('templateFrom', async ({ key, name, frame }) => {
    const n = safeName(name);
    if (!n) throw new Error('A template needs a name.');
    const [uid, tool, scope] = key.split('#');
    let from = null;
    if (scope === 'whole') from = (await ta.effects(await timeline.comp(uid), tool, { op: 'read', whole: true })).merge;
    const t = effectsLib.templateFrom(await timeline.compText(uid), tool, from);
    fs.writeFileSync(fxFile(n), JSON.stringify({ name: n, text: t.text, nodes: t.nodes, headInput: t.headInput }, null, 1));
    try { await effectPreview(n, uid, frame); } catch (e) { log('template preview', String(e)); }
    // The title now carries that template by name.
    await fx(key, { op: 'label', label: n });
    return { name: n, nodes: t.nodes };
});

// A clip left showing a layout alone (Layout only) puts out the comp again
// when the panel quits.
// It has to run while the bridge to Resolve is still up: before the window
// goes (closing it is how the panel quits), with every quit held until it is
// done -- the window's going sends a second quit, which must not slip through
// to will-quit's CleanUp.
let resetState = 'idle';   // 'idle' | 'running' | 'done'
function resetPreview() {
    if (resetState !== 'idle' || (!timeline.previewing && !undoGuard.anyOpen())) return null;
    resetState = 'running';
    const clip = timeline.previewing;
    // A drag's undo step still open in a comp is closed too (lib/undoguard.js).
    const work = Promise.all([undoGuard.closeAll(log), clip ? timeline.fusionPreview(clip, null) : null]);
    return Promise.race([work, new Promise((r) => setTimeout(r, 2500))])
        .catch((err) => log('preview reset', String(err)))
        .finally(() => { resetState = 'done'; });
}
app.on('before-quit', (e) => {
    if (resetState === 'running') { e.preventDefault(); return; }
    const p = resetPreview();
    if (p) { e.preventDefault(); p.then(() => app.quit()); }
});

function createWindow() {
    mainWindow = new BrowserWindow({
        width: 1440,
        height: 900,
        minWidth: 980,
        minHeight: 620,
        backgroundColor: '#1b1b1d',
        title: 'Text Animator Layout',
        webPreferences: { preload: path.join(__dirname, 'preload.js'), spellcheck: true },
    });
    mainWindow.setMenu(null);
    spelling.attach(mainWindow, { log, DATA_DIR });
    mainWindow.on('close', (e) => {
        // Layout only left on: put the comp back first, then close.
        if (resetState === 'running') { e.preventDefault(); return; }
        const p = resetPreview();
        if (p) { e.preventDefault(); p.then(() => app.quit()); return; }
        app.quit();
    });
    mainWindow.loadFile('index.html');
    mainWindow.webContents.on('console-message', (_e, level, message, line, source) => {
        if (level >= 2) log('window:', message, source + ':' + line);
    });
}

app.whenReady().then(() => {
    log('panel: start, electron', process.versions.electron, 'node', process.versions.node);
    createWindow();
    devhook.start(DATA_DIR, getResolve, { log, DATA_DIR, app, timeline, queued, get window() { return mainWindow; } });
});

app.on('will-quit', () => { try { WI && WI.CleanUp(); } catch {} });
app.on('window-all-closed', () => app.quit());
