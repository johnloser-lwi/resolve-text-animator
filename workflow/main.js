// Text Animator Layout -- the Workflow Integration panel's main process.
//
// The Resolve bridge lives here (the window is sandboxed); the window talks to
// it over IPC through preload.js. Every call into Resolve goes through one
// queue: the bridge is not built for overlapping calls, and Fusion's Execute
// in particular finishes after it returns.
const { app, BrowserWindow, ipcMain } = require('electron');
const fs = require('fs');
const path = require('path');

const { log, DATA_DIR } = require('./lib/log');
const devhook = require('./lib/devhook');
const { Timeline } = require('./lib/timeline');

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
handle('selectionIds', () => timeline.selectionIds());
handle('read', ({ key }) => timeline.read(key));
handle('options', ({ key, input }) => timeline.options(key, input));
handle('frame', ({ frame, max }) => timeline.frame(frame, max));
handle('bounds', ({ uid, frame }) => timeline.bounds(uid, frame));
handle('move', ({ uid, start, track }) => timeline.move(uid, start, track));
handle('length', ({ uid, length }) => timeline.setLength(uid, length));
handle('trimStart', ({ uid, start }) => timeline.trimStart(uid, start));
handle('remove', ({ uids }) => timeline.remove(uids));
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
handle('write', async ({ keys, values, perKey, undo, label }) => {
    const done = [];
    for (const k of keys || Object.keys(perKey || {})) {
        await timeline.write(k, perKey ? perKey[k] : values, undo || 'both', label);
        done.push(k);
    }
    return done;
});

// A new title: placed, then given its values. Returns the new layer.
async function addLayer({ start, length, fromTrack, values }) {
    const uid = await timeline.addTitle(start, length, fromTrack);
    const [layer] = await timeline.layers('uids', [uid]);
    if (!layer) throw new Error('The new title has no Text Animator node.');
    if (values && Object.keys(values).length) {
        await timeline.write(layer.key, values, 'both', 'Text Animator Layout: new title');
        layer.values = await timeline.read(layer.key);
    }
    return layer;
}
handle('add', addLayer);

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

handle('layoutPreview', ({ name }) => {
    try { return JSON.parse(fs.readFileSync(previewFile(name), 'utf8')); } catch { return null; }
});

// preview: { uids, frames, fps } -- the clips and the timeline frames to show.
handle('saveLayout', async ({ name, layout, preview }) => {
    const n = safeName(name);
    if (!n) throw new Error('A layout needs a name.');
    fs.writeFileSync(layoutFile(n), JSON.stringify(layout, null, 1));
    fs.rmSync(previewFile(n), { force: true });
    if (preview && preview.frames && preview.frames.length) {
        try {
            const frames = await timeline.composite(preview.uids, preview.frames, 400);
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
    let track = fromTrack || 2;
    const sorted = [...layout.layers].sort((a, b) => a.relTrack - b.relTrack || a.relStart - b.relStart);
    let lastRel = null;
    for (const l of sorted) {
        if (lastRel !== null && l.relTrack !== lastRel) track++;
        lastRel = l.relTrack;
        const layer = await addLayer({ start: base + l.relStart, length: l.length, fromTrack: track, values: l.values });
        track = layer.track;
        out.push(layer);
    }
    return out;
});

function createWindow() {
    mainWindow = new BrowserWindow({
        width: 1440,
        height: 900,
        minWidth: 980,
        minHeight: 620,
        backgroundColor: '#1b1b1d',
        title: 'Text Animator Layout',
        webPreferences: { preload: path.join(__dirname, 'preload.js') },
    });
    mainWindow.setMenu(null);
    mainWindow.on('close', () => app.quit());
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
