// Wiring: the toolbar, the layer list, the transport, the keyboard, and
// following Resolve's timeline selection.
/* global Design, TA_ENGINE, App, Spell, Stage, Timebar, Overlays, Inspector, Quick, Side, Layouts, Split, Picker, Fx, SelBar, $ */

function renderLayers() {
    const ul = $('layerList');
    ul.innerHTML = '';
    const rows = [...App.layers].sort((a, b) => b.track - a.track || a.start - b.start);
    $('layerCount').textContent = App.layers.length ? '(' + App.layers.length + ')' : '';
    rows.forEach((l) => {
        const li = document.createElement('li');
        li.dataset.key = l.key;
        if (App.selected.has(l.key)) li.classList.add('sel');
        if (App.frame < l.start || App.frame >= l.end) li.classList.add('off');
        const t = document.createElement('div');
        t.className = 't';
        t.textContent = App.label(l);
        const m = document.createElement('div');
        m.className = 'm';
        m.innerHTML = '<span>' + App.trackLabel(l) + '</span><span>' + App.tc(l.start) + ' · ' + (l.end - l.start) + 'f</span>';
        li.append(t, m);
        li.onclick = (e) => {
            if (e.shiftKey && App.selected.size) {
                const keys = rows.map((r) => r.key);
                const idx = keys.indexOf(l.key);
                const near = keys.findIndex((k) => App.selected.has(k));
                const [a, b] = idx < near ? [idx, near] : [near, idx];
                App.select(keys.slice(a, b + 1), 'add');
            } else if (e.metaKey) App.select([l.key], 'toggle');
            else App.select([l.key]);
        };
        li.ondblclick = () => { App.select([l.key]); App.setFrame(App.settledFrame([l])); };
        ul.appendChild(li);
    });
}

function renderTransport() {
    $('tc').textContent = App.info ? App.tc(App.frame) : '--:--:--:--';
    for (const li of $('layerList').children) {
        const l = App.layer(li.dataset.key);
        if (l) li.classList.toggle('off', App.frame < l.start || App.frame >= l.end);
    }
}

// Key frames for ⏮ ⏭: every layer's start, end, and where it has come in.
function keyFrames() {
    const s = new Set();
    for (const l of App.layers) {
        s.add(l.start); s.add(l.end - 1);
        const sp = App.spans(l);
        if (sp.in) s.add(Math.round(sp.in[1]));
        if (sp.out) s.add(Math.round(sp.out[0]));
    }
    return [...s].sort((a, b) => a - b);
}

// A new title made from `from` gets its effect too (Effects page), if it
// has one. The new title stays even if the effect cannot be put on.
async function carryEffect(from, layer) {
    const name = from && from.values.effect;
    if (!name) return;
    try {
        await App.call('copyEffect', { from: from.key, to: layer.key });
        layer.values = await App.call('read', { key: layer.key });
    } catch (e) {
        App.status('The new title is in, but not its effect "' + name + '": ' + e.message, true);
    }
}

// The title last selected: what a new one is styled like when none is (a
// double-click on empty space deselects first). Kept as it was once it is gone,
// and between sessions (its look and animation; not its text).
let lastPicked = null, pickTimer = null;
function initLastPicked() {
    try { const v = JSON.parse(localStorage.getItem('ta.lastStyle') || 'null'); if (v) lastPicked = { key: null, values: v }; } catch { /* none kept */ }
    const save = () => {
        clearTimeout(pickTimer);
        pickTimer = null;
        const v = App.copyValues(App.layer(lastPicked.key) || lastPicked);
        delete v.textString;
        delete v.textStyles;
        try { localStorage.setItem('ta.lastStyle', JSON.stringify(v)); } catch { /* this session */ }
    };
    const later = () => {
        lastPicked = App.selectedLayers()[0] || lastPicked;
        if (!lastPicked || !lastPicked.key) return;
        clearTimeout(pickTimer);
        pickTimer = setTimeout(save, 500);
    };
    App.on('selection', later);
    App.on('values', later);
    window.addEventListener('beforeunload', () => { if (pickTimer) save(); });
}
const styleSource = () => App.selectedLayers()[0] || (lastPicked && App.layer(lastPicked.key)) || lastPicked;

// at: where on the frame (fractions, y down), from a double-click on the stage.
async function addText(at) {
    const ref = App.selectedLayers()[0];
    // A title starts at Resolve's playhead (in Design, at the design's own). A
    // layout's new layer runs with the one selected, or starts at the frame shown.
    const layered = App.page === 'fusion' || (ref && ref.fusion);
    if (!App.info || !layered) { try { await App.refreshInfo(); } catch (e) { App.status(e.message, true); return; } }
    const fps = App.info.fps;
    const start = layered && ref ? ref.start : layered || App.design ? App.frame || App.info.playhead : App.info.playhead;
    const length = ref ? ref.end - ref.start : Math.round(fps * 5);
    const style = styleSource(), here = style && App.layer(style.key) ? style : null;
    const over = here && here.start < start + length && here.end > start;
    // The Edit page's Layout flavour: a layer in the selected layer's layout,
    // or a new layout clip (a Fusion Composition with a layout in it).
    const kind = App.page === 'edit' && !App.design ? $('newKind').value : 'title';
    let values = { textString: 'New Text' };
    if (style) {
        values = App.copyValues(style);
        values.textString = 'New Text';
        values.textStyles = '';
        // Under that one when both show at once.
        const c = style.values.textCenter || [0.5, 0.5];
        if (over) values.textCenter = [c[0], Math.max(0.08, c[1] - 0.15)];
        // One no longer here: its style, but not its place, nor a font gone since.
        if (!here) {
            delete values.textCenter;
            const fonts = Inspector.desc('textFont').options || [];
            if (fonts.length && !fonts.includes(values.fontFamily)) { delete values.fontFamily; delete values.fontStyle; }
        }
    }
    if (at) values.textCenter = [at.x, 1 - at.y];
    const fromTrack = over ? Math.max(here.track, ...App.selectedLayers().map((l) => l.track)) + 1 : 2;
    if (kind === 'layout' && !(ref && ref.fusion)) {
        App.status('Making a layout clip (Resolve shows the Fusion page for a moment)…');
        try {
            const layers = await App.call('add', { newLayout: true, start, length, fromTrack, values });
            App.layers.push(...layers);
            App.selected = new Set(layers.map((l) => l.key));
            App.gen++;
            if (layers.length && (App.frame < layers[0].start || App.frame >= layers[0].end)) App.frame = layers[0].start;
            App.status('Added a layout clip on V' + (layers[0] ? layers[0].clipTrack : '?'));
            App.emit('layers'); App.emit('selection'); App.emit('frame');
            // Straight on to the Fusion page, where layouts are edited.
            if (layers.length) await openInFusion(layers[0]);
        } catch (e) { App.status(e.message, true); }
        return;
    }
    App.status(ref && ref.fusion ? 'Adding a layer to ' + ref.group + '…' : 'Adding a title…');
    try {
        const into = ref && ref.fusion ? { clip: ref.clip, group: ref.group } : {};
        const layer = await App.call('add', Object.assign({ start, length, fromTrack, values }, into));
        await carryEffect(here, layer);
        App.layers.push(layer);
        App.selected = new Set([layer.key]);
        if (App.frame < layer.start || App.frame >= layer.end) App.frame = layer.start;
        if (!App.describedLive && !App.design) await App.describe(layer.key);
        App.gen++;
        App.status('Added a title on V' + layer.track + (layer.values.effect ? ', with "' + layer.values.effect + '"' : ''));
        App.emit('layers'); App.emit('selection'); App.emit('frame');
        // Straight into typing its text, on the stage.
        Stage.editText(layer);
    } catch (e) { App.status(e.message, true); }
}

// Open in Fusion: the selected layout's clip on the Fusion page, where
// layouts are edited best; the panel follows Resolve there and loads that
// layout. (A clip with another clip above it cannot be shown there by a
// script: the Fusion page shows the top one, so the user picks it there.)
function layoutPicked() {
    return App.page === 'edit' && !App.design ? App.selectedLayers().find((l) => l.fusion) || null : null;
}
function openFusionNeeds() {
    const b = $('openFusion');
    if (!b) return;
    const l = layoutPicked();
    b.disabled = !l;
    b.classList.toggle('primary', !!l);
}
async function openInFusion(l) {
    if (!l) return;
    const clip = String(l.uid).split('#')[0];
    try {
        const r = await App.call('openFusion', { clip });
        await App.setPage('fusion');
        if (l.group) await App.loadFusion([l.group]);
        // The page poll then sees this clip as already followed.
        lastClip = App.layout && App.layout.clip ? App.layout.clip.uid : null;
        lastSel = '';
        App.status(r.shown ? 'On the Fusion page with ' + (l.group || 'the layout') + ': the panel follows it here'
            : 'Resolve is on the Fusion page, but another clip sits above the layout there: pick the layout\'s clip in the Fusion page\'s clip strip', !r.shown);
    } catch (e) { App.status(e.message, true); }
}

// Convert to Layout: the selected titles into one layout clip, a layer
// each (main.js convertToLayout), then on to the Fusion page with it. The
// titles are turned off, not deleted.
async function convertToLayout() {
    if (App.page !== 'edit' || App.design) { App.status('Convert to Layout works on the Edit page', true); return; }
    const sel = App.selectedLayers();
    const titles = sel.filter((l) => !l.fusion);
    if (!titles.length) { App.status(sel.length ? 'Those are already in a layout' : 'Select the titles to convert', true); return; }
    if (titles.some((l) => l.values.counter)) { App.status('A selected title counts: Remove its counter before converting it', true); return; }
    const specs = titles.map((l) => ({ uid: l.uid, key: l.key, start: l.start, end: l.end, track: l.track, values: App.copyValues(l), effect: l.values.effect || '' }));
    let r;
    try { r = await App.call('convertToLayout', { specs }); } catch (e) { App.status('Convert to Layout: ' + e.message, true); return; }
    const n = r.layers.length;
    await openInFusion(r.layers[0]);
    App.status('Converted ' + titles.length + ' title' + (titles.length > 1 ? 's' : '') + ' to a layout of ' + n + ' layer' + (n > 1 ? 's' : '') + '; the titles are turned off on the Edit page'
        + (r.lost.length ? '. Not carried: ' + r.lost.join('; ') : ''), r.lost.length > 0);
}

// Back to Edit: Resolve's Edit page, with the layout's clip loaded there.
async function backToEdit() {
    const clip = App.layout && App.layout.clip ? App.layout.clip.uid : null;
    try {
        await App.call('openEdit');
        await App.setPage('edit');
        if (clip) await App.load('uids', [clip]);
        lastClip = null;
        lastSel = '';
        App.status('Back on the Edit page');
    } catch (e) { App.status(e.message, true); }
}

async function duplicate() {
    const sel = App.selectedLayers().sort((a, b) => a.track - b.track);
    if (!sel.length) return;
    let track = Math.max(...sel.map((l) => l.track)) + 1;
    const added = [];
    App.status('Duplicating…');
    try {
        for (const l of sel) {
            // A layout's layer is duplicated in its own layout.
            const into = l.fusion ? { clip: l.clip, group: l.group } : {};
            const layer = await App.call('add', Object.assign({ start: l.start, length: l.end - l.start, fromTrack: track, values: App.copyValues(l) }, into));
            await carryEffect(l, layer);
            added.push(layer);
            track = layer.track + 1;
        }
    } catch (e) { App.status(e.message, true); }
    App.layers.push(...added);
    App.selected = new Set(added.map((l) => l.key));
    App.gen++;
    App.status(added.length ? 'Duplicated ' + added.length : App.status.text);
    App.emit('layers'); App.emit('selection'); App.emit('frame');
}

// A title moves onto the next track that way: trading places with a Text
// Animator title there, or passing over other clips for the next free track.
// A layout's layer moves a place in its layout's stack. (Every loaded clip
// is in the undo step: a title it traded places with goes back too.)
async function changeTrack(dir) {
    const sel = App.selectedLayers();
    const uids = [...new Set(sel.map((l) => l.uid))];
    const items = uids.map((u) => sel.find((l) => l.uid === u)).sort((a, b) => dir > 0 ? b.track - a.track : a.track - b.track);
    const all = [...new Set(App.layers.map((l) => l.uid))];
    await App.clipEdit(dir > 0 ? 'Track up' : 'Track down', all, async () => {
        try {
            // (In the direction of travel first: a title traded with is the
            // one beyond, never a selected one still to go.)
            for (const l of items) {
                if (l.track + dir < 1) throw new Error('V1 is the lowest track.');
                await App.call('move', { uid: l.uid, track: l.track + dir, hop: dir });
            }
            App.status(dir > 0 ? 'Track up' : 'Track down');
        } catch (e) { App.status(e.message, true); }
    });
}

// Upgrade Subtitles: each subtitle selected in Resolve's timeline (or, with
// none selected, each one between the In and Out marks) becomes a Text
// Animator title with its text and timing, all on one free video track,
// styled like a saved layout (its top layer) or plain. The
// subtitles stay as they are. The new titles are loaded and selected, ready
// for Stack or a layout.
async function upgradeSubtitles() {
    if (App.page !== 'edit') { App.status('Upgrade Subtitles works on the Edit page', true); return; }
    let found;
    try { found = await App.call('subtitles'); } catch (e) { App.status(e.message, true); return; }
    if (!found.subs.length) {
        App.status(found.from === 'marks' ? 'No subtitles between the In and Out marks (on enabled subtitle tracks)'
            : 'Select subtitles in Resolve\'s timeline, or mark In and Out around them, to upgrade them', true);
        return;
    }
    // The look: a saved layout's (its top layer's, for one of several), or
    // the plugin's own. The last choice is offered first next time.
    const PLAIN = 'Plain (the plugin\'s default look)';
    let layouts = [];
    try { layouts = await App.call('layouts'); } catch { /* none */ }
    const label = (l) => l.name + (l.layers > 1 ? '  ·  its top layer, of ' + l.layers : '');
    let last = null;
    try { last = localStorage.getItem('ta.upgradeLayout'); } catch { /* per-viewer */ }
    const lastL = layouts.find((l) => l.name === last);
    const n = found.subs.length;
    const pick = await App.dialog('Upgrade ' + n + ' subtitle' + (n > 1 ? 's' : '') + (found.from === 'marks' ? ' between In and Out' : '') + ': style the titles like', {
        kind: 'list', items: [PLAIN, ...layouts.map(label)], value: lastL ? label(lastL) : last === '' ? PLAIN : (layouts[0] ? label(layouts[0]) : PLAIN),
    });
    if (!pick) return;
    const chosen = layouts.find((l) => label(l) === pick) || null;
    try { localStorage.setItem('ta.upgradeLayout', chosen ? chosen.name : ''); } catch { /* per-viewer */ }
    let style = {};
    if (chosen) {
        try { style = Layouts.styleOf(Layouts.ordered(await App.call('readLayout', { name: chosen.name }))[0]); } catch (e) { App.status(e.message, true); return; }
    }
    const made = [], failed = [];
    for (const [i, x] of found.subs.entries()) {
        App.status('Upgrading subtitle ' + (i + 1) + ' of ' + found.subs.length + '…');
        try {
            const layer = await App.call('add', { start: x.start, length: x.end - x.start, fromTrack: found.track, values: Object.assign({}, style, { textString: x.text }) });
            made.push(layer.uid);
        } catch (e) { failed.push('"' + x.text.split('\n')[0] + '": ' + e.message); }
    }
    if (made.length) await App.load('uids', made);
    const what = made.length + ' subtitle' + (made.length === 1 ? '' : 's') + (found.from === 'marks' ? ' between In and Out' : '') + (chosen ? ' in the style of "' + chosen.name + '"' : '');
    if (failed.length) App.status('Upgraded ' + what + '; not ' + failed.join('; '), true);
    else App.status('Upgraded ' + what + ' to ' + (made.length === 1 ? 'a title' : 'titles') + ' on V' + found.track + ' (the subtitles are still there)');
}

// Stack: titles one after another (captions, say) become layers one above
// the other, each from its own start to the last one's end, ready to be laid
// out together (Apply to Selected in Place Layout…).
async function stack() {
    const uids = [...new Set(App.selectedLayers().map((l) => l.uid))];
    if (uids.length < 2) { App.status('Select two titles or more to stack them'); return; }
    let ok = false;
    await App.clipEdit('Stack', uids, async () => {
        try { await App.call('stack', { uids }); ok = true; } catch (e) { App.status(e.message, true); }
    });
    if (ok) App.status('Stacked ' + uids.length + ' titles, each to the end of the last (Undo puts them back)');
}

async function del() {
    const sel = App.selectedLayers();
    const uids = [...new Set(sel.map((l) => l.uid))];
    if (!uids.length) return;
    const ok = App.design || await App.dialog('Delete ' + uids.length + ' title' + (uids.length > 1 ? 's' : '') + ' from the timeline?', { kind: 'list', items: ['Delete'], value: 'Delete' });
    if (!ok) return;
    try { await App.call('remove', { uids }); } catch (e) { App.status(e.message, true); }
    App.layers = App.layers.filter((l) => !uids.includes(l.uid));
    App.selected = new Set();
    App.gen++;
    App.emit('layers'); App.emit('selection'); App.emit('frame');
}

// Follows the timeline selection: when it changes to something with Text
// Animator titles in it, they are loaded.
let lastSel = '';
// Which page Resolve shows, and on the Fusion page which clip: the panel
// follows both (App.setPage, App.loadFusion).
let lastClip = null, lastLayouts = '';
async function pollPage() {
    if (App.busy || Stage.drag || Stage.playing || Timebar.drag || !$('modal').classList.contains('hidden') || Picker.open || App.lockDepth) return;
    let p;
    try { p = await App.call('page'); } catch { return; }
    const mode = p === 'edit' ? 'edit' : p === 'fusion' ? 'fusion' : 'other';
    if (mode !== App.page) {
        await App.setPage(mode);
        lastClip = App.layout && App.layout.clip ? App.layout.clip.uid : null;
        lastSel = '';
        return;
    }
    // On the Fusion page: the clip it shows, and the layouts selected in its
    // node view (a group or a node in one). A new selection loads those; an
    // empty one keeps what is loaded, as on the Edit page.
    if (mode === 'fusion' && $('follow').checked) {
        let w;
        try { w = await App.call('fusionWatch'); } catch { return; }
        const sel = (w.selected || []).join('|');
        if (w.clip !== lastClip) { lastClip = w.clip; lastLayouts = sel; await App.loadFusion(sel ? w.selected : undefined); return; }
        if (sel && sel !== lastLayouts) { lastLayouts = sel; await App.loadFusion(w.selected); }
        else if (!sel) lastLayouts = '';
    }
}

async function pollSelection() {
    if (App.design) {
        // Only the playheads: nothing else there is Resolve's.
        if (App.busy || Stage.playing || Stage.drag) return;
        try { await App.refreshResolveFrame(); } catch { return; }
        syncPull();
        syncPush();
        return;
    }
    await pollPage();
    // Sync: what Resolve did since, and the panel's frame after playing.
    if (Sync.on && !App.busy && !Stage.playing) {
        try { await App.refreshResolveFrame(); } catch { /* later */ }
        syncPull();
        syncPush();
    }
    if (App.page !== 'edit') {
        // Not while the panel is changing the comp (a rebuild can take seconds).
        if (!App.busy) { try { await App.refreshResolveFrame(); } catch { /* later */ } }
        return;
    }
    // Resolve's playhead is followed either way, for the timing bar.
    if (!$('follow').checked && !App.busy && !Stage.playing && !Stage.drag) { try { await App.refreshResolveFrame(); } catch { /* later */ } return; }
    if (!$('follow').checked || App.busy || Stage.drag || Stage.playing || Timebar.drag || !$('modal').classList.contains('hidden') || Picker.open || App.lockDepth) return;
    try {
        await App.refreshResolveFrame();
        const ids = (await App.call('selectionIds')).join(',');
        if (ids !== lastSel) {
            lastSel = ids;
            if (ids) await App.load('selection');
        }
    } catch (e) { /* Resolve busy or no timeline: try again later */ }
}

// Sync: Resolve's playhead kept with the panel's, both ways. The panel's
// moves go out one at a time, the newest frame winning (a drag sends what
// Resolve can keep up with); not while the panel plays, which catches up when
// it stops. Resolve's moves come in through pollSelection
// (App.refreshResolveFrame, then syncPull).
const Sync = { on: false, sent: null, busy: false };
function initSync() {
    try { Sync.on = localStorage.getItem('ta.syncHead') === '1'; } catch { /* per-viewer */ }
    $('syncHead').checked = Sync.on;
    $('syncHead').onchange = () => {
        Sync.on = $('syncHead').checked;
        try { localStorage.setItem('ta.syncHead', Sync.on ? '1' : '0'); } catch { /* per-viewer */ }
        Sync.sent = null;
        if (Sync.on) syncPush();
    };
    App.on('frame', () => syncPush());
}
async function syncPush() {
    if (!Sync.on || Sync.busy || Stage.playing || App.page === 'other' || !App.info) return;
    if (App.headSource !== 'panel' || App.frame === Sync.sent || App.frame == null) return;
    Sync.busy = true;
    const f = App.frame;
    try {
        await App.call('playhead', { frame: f });
        Sync.sent = f;
        App.resolveFrame = f;   // ours: not a move in Resolve
    } catch { /* Resolve busy: the next move tries again */ }
    Sync.busy = false;
    if (App.frame !== f) syncPush();
}
// Resolve's playhead moved there (not by us): the panel goes with it.
function syncPull() {
    if (!Sync.on || Sync.busy || Stage.playing || Stage.drag || Timebar.drag) return;
    if (App.headSource === 'resolve' && App.resolveFrame !== null && App.resolveFrame !== App.frame) {
        Sync.sent = App.resolveFrame;
        App.setFrame(App.resolveFrame);
        Sync.sent = App.frame;
    }
}

// Layout only (Fusion page): the clip puts out the loaded layouts alone,
// stacked as the panel stacks them, through the TA_Preview switch
// (lib/layoutgroup.js preview), so the stage shows them whatever the comp
// does after them. Follows the layouts loaded; put back to the comp on
// unticking, on leaving the Fusion page, and when the panel quits (main.js).
const LayoutOnly = { on: false, clip: null, groups: [] };
function initLayoutOnly() {
    // Never what the window last showed: the comp says (App.on('layers') below).
    $('layoutOnly').checked = false;
    $('layoutOnly').onchange = () => setLayoutOnly($('layoutOnly').checked);
    App.on('layers', () => {
        // The clip may already be showing layouts alone (left on when the
        // panel last closed, or switched in Fusion): show it ticked, so
        // unticking puts the comp back.
        const pv = App.page === 'fusion' && App.layout && App.layout.preview;
        const clip = App.layout && App.layout.clip ? App.layout.clip.uid : null;
        if (pv && pv.layout && !LayoutOnly.on) {
            Object.assign(LayoutOnly, { on: true, clip, groups: pv.layouts || [] });
            $('layoutOnly').checked = true;
        } else if (pv && !pv.layout && LayoutOnly.on && LayoutOnly.clip === clip) {
            Object.assign(LayoutOnly, { on: false, clip: null, groups: [] });
            $('layoutOnly').checked = false;
            App.banner('');
        }
        // On: show what is loaded now.
        if (LayoutOnly.on && App.page === 'fusion') setLayoutOnly(true);
    });
    App.on('page', () => { if (App.page !== 'fusion' && LayoutOnly.on) setLayoutOnly(false); });
}
function layoutOnlyBanner() {
    if (!LayoutOnly.on) return;
    const gs = LayoutOnly.groups;
    App.banner('Layout only: ' + (gs.length > 1 ? 'the layouts ' + gs.map((g) => '"' + g + '"').join(' and ') + ' are' : '"' + gs[0] + '" is') +
        ' all this clip puts out (Edit page and renders too) until you untick Layout only.');
}
// The loaded layouts, bottom first (as the panel stacks them: A under B).
function loadedLayouts() {
    return App.layout && App.layout.groups && App.layout.groups.length ? App.layout.groups.slice() : (App.layout && App.layout.group ? [App.layout.group] : []);
}
let layoutOnlyBusy = false;
async function setLayoutOnly(on) {
    if (layoutOnlyBusy) return;
    layoutOnlyBusy = true;
    const clip = App.layout && App.layout.clip ? App.layout.clip.uid : null;
    let changed = false;
    try {
        if (on) {
            const groups = loadedLayouts();
            if (!clip || !groups.length) { $('layoutOnly').checked = false; App.status('No layout to show alone', true); return; }
            if (!(LayoutOnly.on && LayoutOnly.clip === clip && LayoutOnly.groups.join('|') === groups.join('|') && LayoutOnly.wired)) {
                // Another clip was showing layouts alone: it puts out its comp again.
                if (LayoutOnly.on && LayoutOnly.clip && LayoutOnly.clip !== clip) await App.call('fusionPreview', { clip: LayoutOnly.clip, groups: null }).catch(() => {});
                await App.call('fusionPreview', { clip, groups });
                Object.assign(LayoutOnly, { on: true, clip, groups, wired: true });
                changed = true;
            }
            $('layoutOnly').checked = true;
            layoutOnlyBanner();
        } else {
            if (LayoutOnly.clip) await App.call('fusionPreview', { clip: LayoutOnly.clip, groups: null });
            Object.assign(LayoutOnly, { on: false, clip: null, groups: [], wired: false });
            $('layoutOnly').checked = false;
            App.banner('');
            changed = true;
        }
    } catch (e) {
        App.status(e.message, true);
        $('layoutOnly').checked = LayoutOnly.on;
    } finally {
        layoutOnlyBusy = false;
    }
    // The clip's output changed: every frame the stage kept is stale.
    if (changed) { App.gen++; App.emit('frame'); }
}

// The menu bar: a click opens a menu (and, with one open, hovering moves to
// the next); choosing an item, clicking elsewhere or Escape closes it. Items
// that need a selection are greyed out without one.
function initMenus() {
    const menus = [...document.querySelectorAll('.menu')];
    const close = () => { for (const m of menus) m.classList.remove('open'); };
    const open = (m) => {
        close(); menuNeeds(); m.classList.add('open');
        const list = m.querySelector('.mlist');
        list.classList.remove('flip');
        if (list.getBoundingClientRect().right > window.innerWidth - 4) list.classList.add('flip');
    };
    for (const m of menus) {
        m.querySelector('.mbtn').onclick = (e) => { e.stopPropagation(); if (m.classList.contains('open')) close(); else open(m); };
        m.onmouseenter = () => { if (!m.classList.contains('open') && menus.some((x) => x.classList.contains('open'))) open(m); };
        m.querySelector('.mlist').addEventListener('click', (e) => { e.stopPropagation(); if (e.target.closest('button:not(:disabled)')) close(); });
    }
    document.addEventListener('click', close);
    window.addEventListener('keydown', (e) => { if (e.key === 'Escape') close(); });
    // The keys beside the menu items, as they are on Windows.
    if (!/^Mac/.test(navigator.platform)) {
        for (const b of document.querySelectorAll('.mlist [data-key]')) b.dataset.key = b.dataset.key.replace('⌘', 'Ctrl+').replace('⌥', 'Alt+').replace('⌫', 'Del');
    }
}

function menuNeeds() {
    const sel = App.selectedLayers();
    const clips = new Set(sel.map((l) => l.uid)).size;
    for (const b of document.querySelectorAll('.mlist [data-need]')) {
        const need = b.dataset.need;
        b.disabled = need === 'sel' ? !sel.length : need === 'one' ? sel.length !== 1 : need === 'two' ? clips < 2 : false;
    }
}

// Text being typed takes every key. A slider, checkbox or menu in focus takes
// the plain ones only: Delete and those with Cmd, Ctrl or Alt are still shortcuts.
function typing(e) {
    const a = document.activeElement;
    if (!a) return false;
    if (a.tagName === 'SELECT' || (a.tagName === 'INPUT' && ['range', 'checkbox', 'radio', 'color', 'button'].includes(a.type))) {
        return !(e.metaKey || e.ctrlKey || e.altKey || e.key === 'Delete' || e.key === 'Backspace');
    }
    return a.tagName === 'INPUT' || a.tagName === 'TEXTAREA' || a.isContentEditable;
}

// Shortcuts that change clips run one after the other: each works on what
// the one before left. A held key counts once.
let acting = Promise.resolve();
function act(e, fn) {
    e.preventDefault();
    if (!e.repeat) acting = acting.then(fn).catch((err) => App.status(err.message, true));
}

window.addEventListener('DOMContentLoaded', async () => {
    Overlays.init();
    Stage.init();
    Spell.init();
    Timebar.init();
    Inspector.init();
    Quick.init();
    SelBar.init();
    Fx.init();
    if (window.taEvents) window.taEvents.onPage((on) => App.lockPage(on));
    Side.init();
    App.on('layers', renderLayers);
    App.on('selection', renderLayers);
    initLastPicked();
    App.on('values', () => { for (const li of $('layerList').children) { const l = App.layer(li.dataset.key); if (l) li.querySelector('.t').textContent = App.label(l); } });
    App.on('frame', renderTransport);

    $('loadSel').onclick = () => App.load('selection');
    // Load at Frame: the titles under Resolve's playhead, with that frame as
    // the reference.
    $('loadHead').onclick = async () => {
        try { await App.refreshInfo(); } catch (e) { App.status(e.message, true); return; }
        App.frame = App.info.playhead;
        await App.load('playhead');
        await App.grabReference(App.info.playhead);
    };
    $('grabRef').onclick = () => App.grabReference();
    // The reference stands in only where the timeline has nothing but titles:
    // over real footage it would double-expose the picture, still or playing.
    const showRef = () => {
        const r = App.reference, img = $('refImg');
        const want = r && r.data && $('showRef').checked ? r.data : null;
        if (want && img.getAttribute('src') !== want) img.src = want;
        if (!want) img.removeAttribute('src');
        img.style.opacity = String($('refOpacity').value / 100);
        const over = App.showFootage && App.hasFootage(App.frame) && !Stage.fast();
        img.style.visibility = want && !over ? 'visible' : 'hidden';
        $('refInfo').textContent = r ? App.tc(r.frame) + (want && over ? ' (hidden over footage)' : '') : '';
        $('refCluster').classList.toggle('noref', !(r && r.data));
        Stage.layout();
    };
    App.on('reference', showRef);
    App.on('page', showRef);
    App.on('frame', () => {
        const img = $('refImg');
        if (!img.getAttribute('src')) return;
        const over = App.showFootage && App.hasFootage(App.frame) && !Stage.fast();
        img.style.visibility = over ? 'hidden' : 'visible';
        $('refInfo').textContent = App.tc(App.reference.frame) + (over ? ' (hidden over footage)' : '');
    });
    $('showRef').onchange = showRef;
    $('refOpacity').oninput = showRef;
    $('addText').onclick = () => addText();
    $('dupe').onclick = duplicate;
    $('trackUp').onclick = () => changeTrack(1);
    $('trackDown').onclick = () => changeTrack(-1);
    $('stack').onclick = () => stack();
    $('upgradeSubs').onclick = () => upgradeSubtitles();
    for (const b of document.querySelectorAll('[data-split]')) b.onclick = () => App.work('Splitting', () => Split.run(b.dataset.split));
    $('fusionCreate').onclick = async () => {
        App.status('Creating a Text Animator Layout…');
        try { const r = await App.call('fusionCreate'); await App.loadFusion(r.groups); } catch (e) { App.status(e.message, true); }
    };
    $('openFusion').onclick = () => openInFusion(layoutPicked());
    $('backEdit').onclick = () => backToEdit();
    $('convertLayout').onclick = () => App.work('Converting the titles to a layout', convertToLayout);
    App.on('selection', openFusionNeeds);
    App.on('layers', openFusionNeeds);
    App.on('page', openFusionNeeds);
    $('fusionReload').onclick = () => App.loadFusion(App.layout && App.layout.groups && App.layout.groups.length ? App.layout.groups : undefined);
    App.on('page', () => {
        const f = App.page === 'fusion';
        $('trackUp').textContent = f ? 'Layer ↑' : 'Track ↑';
        $('trackDown').textContent = f ? 'Layer ↓' : 'Track ↓';
        $('trackUp').title = f ? 'Move the selected layers up the stack' : 'Move the selected layers up a track';
        $('trackDown').title = f ? 'Move the selected layers down the stack' : 'Move the selected layers down a track';
    });
    initMenus();
    try { $('newKind').value = localStorage.getItem('ta.newKind') || 'title'; } catch { /* per-viewer */ }
    $('newKind').onchange = () => { try { localStorage.setItem('ta.newKind', $('newKind').value); } catch { /* per-viewer */ } };
    try { const m = localStorage.getItem('ta.alignMode'); if (m) $('alignMode').value = m; } catch { /* per-viewer */ }
    App.emit('alignMode');
    $('alignMode').onchange = () => App.setAlignMode($('alignMode').value);
    $('del').onclick = del;
    $('saveLayout').onclick = () => Layouts.save();
    $('placeLayout').onclick = () => Layouts.pick();
    $('play').onclick = () => Stage.togglePlay();
    $('undo').onclick = () => App.undo();
    // Footage: off renders the titles alone. Remembered between sessions.
    try { $('footageSw').checked = localStorage.getItem('ta.footage') !== '0'; } catch { /* default on */ }
    const applyFootage = () => {
        App.showFootage = $('footageSw').checked;
        try { localStorage.setItem('ta.footage', App.showFootage ? '1' : '0'); } catch { /* per-viewer */ }
        $('pausedNote').classList.toggle('hidden', App.showFootage);
        App.emit('reference');
        Stage.request();
    };
    $('footageSw').onchange = applyFootage;
    try { $('sound').checked = localStorage.getItem('ta.sound') !== '0'; } catch { /* default on */ }
    Sound.initGain();
    $('sound').onchange = () => { try { localStorage.setItem('ta.sound', $('sound').checked ? '1' : '0'); } catch { /* per-viewer */ } if (!$('sound').checked) Sound.stop(); };
    applyFootage();
    // Fast preview: the stage drawn by the preview engine, remembered too.
    try { $('fastPreview').checked = localStorage.getItem('ta.fast') === '1'; } catch { /* default off */ }
    $('fastPreview').onchange = () => {
        try { localStorage.setItem('ta.fast', $('fastPreview').checked ? '1' : '0'); } catch { /* per-viewer */ }
        App.emit('reference');
        Stage.request();
    };
    Design.init();
    TA_ENGINE.init({ fonts: () => window.ta.fonts(), file: (p) => window.ta.fontFile({ path: p }) })
        .then(() => { App.emit('reference'); Stage.request(); }, (e) => {
            $('design').disabled = $('fastPreview').disabled = true;
            App.status('The preview engine did not start: ' + e.message, true);
        });
    // Keep on Top, remembered between sessions.
    try { $('onTop').checked = localStorage.getItem('ta.onTop') === '1'; } catch { /* default off */ }
    const applyOnTop = () => window.ta.onTop($('onTop').checked).catch(() => {});
    $('onTop').onchange = () => { try { localStorage.setItem('ta.onTop', $('onTop').checked ? '1' : '0'); } catch { /* per-viewer */ } applyOnTop(); };
    if ($('onTop').checked) applyOnTop();
    $('redo').onclick = () => App.redo();
    $('prevKey').onclick = () => { const k = keyFrames().filter((f) => f < App.frame); if (k.length) App.setFrame(k[k.length - 1]); };
    $('nextKey').onclick = () => { const k = keyFrames().find((f) => f > App.frame); if (k !== undefined) App.setFrame(k); };
    $('fromResolve').onclick = async () => { await App.refreshInfo(); App.setFrame(App.info.playhead); };
    $('startToHead').onclick = () => Timebar.alignToFrame('start');
    $('endToHead').onclick = () => Timebar.alignToFrame('end');
    $('toResolve').onclick = () => App.call('playhead', { frame: App.frame }).catch((e) => App.status(e.message, true));
    initSync();
    initLayoutOnly();

    // C held (see the keydown below): the playhead follows the pointer.
    window.addEventListener('keyup', (e) => { if (e.key === 'c' || e.key === 'C') Timebar.skim(false); });
    window.addEventListener('blur', () => Timebar.skim(false));
    window.addEventListener('keydown', (e) => {
        if (typing(e) || !$('modal').classList.contains('hidden') || Picker.open || App.lockDepth) return;
        const step = e.shiftKey ? 10 : 1;
        const cmd = e.metaKey || e.ctrlKey, plain = !cmd && !e.altKey;
        if (e.key === ' ') { e.preventDefault(); Stage.togglePlay(); }
        else if (e.altKey && !cmd && e.key === 'ArrowUp') act(e, () => changeTrack(1));
        else if (e.altKey && !cmd && e.key === 'ArrowDown') act(e, () => changeTrack(-1));
        else if ((e.key === 'Delete' || e.key === 'Backspace') && !e.altKey) act(e, del);
        else if ((e.key === 't' || e.key === 'T') && plain) act(e, () => addText());
        else if (e.key === 'ArrowLeft') { e.preventDefault(); Stage.nudge(-step, 0); }
        else if (e.key === 'ArrowRight') { e.preventDefault(); Stage.nudge(step, 0); }
        else if (e.key === 'ArrowUp') { e.preventDefault(); Stage.nudge(0, -step); }
        else if (e.key === 'ArrowDown') { e.preventDefault(); Stage.nudge(0, step); }
        else if (e.key === ',') App.setFrame(App.frame - step);
        else if (e.key === '.') App.setFrame(App.frame + step);
        else if (cmd && (e.key === 'a' || e.key === 'A')) { e.preventDefault(); App.select(e.shiftKey ? [] : App.layers.map((l) => l.key)); }
        else if (cmd && (e.key === 'd' || e.key === 'D')) act(e, duplicate);
        // ⌘1 / ⌘2 / ⌘3: Quick Apply, Effects, Inspector.
        else if (cmd && !e.shiftKey && !e.altKey && ['1', '2', '3'].includes(e.key)) { if (Side.key(+e.key)) e.preventDefault(); }
        // ⌘F: the template browser on the Effects page, else the layouts.
        else if (cmd && !e.shiftKey && !e.altKey && (e.key === 'f' || e.key === 'F')) { e.preventDefault(); if (!$('fxPage').classList.contains('hidden')) Fx.browse(); else Layouts.pick(); }
        else if (cmd && (e.key === 'z' || e.key === 'Z')) { e.preventDefault(); if (e.shiftKey) App.redo(); else App.undo(); }
        else if ((e.key === 'z' || e.key === 'Z') && plain) Timebar.fit();
        else if ((e.key === 'c' || e.key === 'C') && plain) { if (!e.repeat) Timebar.skim(true); }
        else if ((e.key === 'n' || e.key === 'N') && plain) { if (e.shiftKey) Quick.seqBack(); else Quick.seqNext(); }
        else if (e.key === 'Escape') App.select([]);
        else if (e.key === 'Enter' && App.selected.size === 1) { e.preventDefault(); Stage.editText(App.selectedLayers()[0]); }
    });

    try {
        const cached = await App.call('describe', {});
        if (cached) App.described = cached;
        await App.refreshInfo();
        App.frame = App.info.playhead;
        App.loadReference();
        App.refreshFootage();
        App.status('Timeline "' + App.info.name + '"');
        lastSel = (await App.call('selectionIds')).join(',');
        if (lastSel) await App.load('selection');
        else Stage.layout();
    } catch (e) {
        App.status(e.message, true);
    }
    setInterval(pollSelection, 900);
});
