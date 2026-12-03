// Shared state and the calls every part of the window makes.
/* global TA_SCHEMA, Design */
const $ = (id) => document.getElementById(id);

const App = {
    info: null,             // the timeline: name, fps, start, end, width, height, playhead
    layers: [],             // [{ key, uid, tool, name, track, start, end, leftOffset, values }]
    selected: new Set(),    // layer keys
    frame: 0,               // the panel's own frame (absolute timeline frame)
    described: null,        // inputs' labels, ranges, options
    bounds: new Map(),      // key -> { x1, y1, x2, y2, estimated } at App.frame, y down
    gen: 0,                 // bumped by every edit: cached frames older than it are stale
    busy: 0,
    showFootage: true,   // off: the stage shows the titles alone, no footage
    fontPending: 0,
    listeners: { layers: [], selection: [], values: [], frame: [], reference: [], node: [], alignMode: [] },

    on(what, fn) { (this.listeners[what] = this.listeners[what] || []).push(fn); },
    emit(what) { for (const fn of this.listeners[what] || []) { try { fn(); } catch (e) { console.error(e); } } },

    status(msg, isErr) {
        const el = $('status');
        el.textContent = msg || '';
        el.classList.toggle('err', !!isErr);
        if (isErr) console.warn(msg);
        if (this.lockDepth && !isErr) $('lockDetail').textContent = msg || '';
    },

    // --- The lock: while the panel works on Resolve (adding effects, page
    // switches, splitting, placing), the whole window takes no clicks or
    // keys and says what is going on, so nothing is started half way.
    // work() runs fn under it; nested calls keep the outer title. Calls in
    // SLOW lock on their own; so does main's Fusion-page visit (lockPage).
    lockDepth: 0,
    SLOW: {
        applyEffect: 'Putting the effect on', copyEffect: 'Copying the effect', effectToWhole: 'Moving the effect to the whole layout', chainEdit: 'Changing the effect stack',
        placeLayout: 'Placing the layout', placeDesign: 'Placing the design', counter: 'Making the counter',
        uncounter: 'Removing the counter', saveLayout: 'Saving the layout', templateFrom: 'Saving the template',
        effectPreview: 'Making a preview', fusionCreate: 'Creating the layout', openFusion: 'Opening the layout on the Fusion page', openEdit: 'Going back to the Edit page', convertToLayout: 'Converting the titles to a layout',
    },
    async work(title, fn) {
        this.lockOn(title);
        try { return await fn(); } finally { this.lockOff(); }
    },
    lockOn(title) {
        const el = $('lock');
        if (this.lockDepth++ === 0) {
            $('lockTitle').textContent = (title || 'Working') + '…';
            $('lockDetail').textContent = '';
            $('lockForce').classList.add('hidden');
            el.classList.remove('hidden', 'shown');
            const t0 = Date.now();
            // In the lock, the keyboard does nothing either.
            this.lockKeys = (e) => { e.preventDefault(); e.stopImmediatePropagation(); };
            window.addEventListener('keydown', this.lockKeys, true);
            if (document.activeElement && document.activeElement.blur) document.activeElement.blur();
            for (const p of document.querySelectorAll('.popover')) p.classList.add('hidden');
            this.lockTick = setInterval(() => {
                const s = Math.round((Date.now() - t0) / 1000);
                if (Date.now() - t0 > 250) el.classList.add('shown');
                $('lockTime').textContent = s ? s + ' s' : '';
                if (s >= 45) $('lockForce').classList.remove('hidden');
            }, 125);
            $('lockForce').onclick = () => { this.lockDepth = 1; this.lockOff(); };
        }
    },
    lockOff() {
        if (this.lockDepth === 0 || --this.lockDepth > 0) return;
        clearInterval(this.lockTick);
        window.removeEventListener('keydown', this.lockKeys, true);
        $('lock').classList.add('hidden');
        $('lock').classList.remove('shown');
    },
    // Main says when it has Resolve on the Fusion page for a step.
    lockPage(on) {
        if (on) { this.lockOn('Working in Resolve'); $('lockDetail').textContent = 'Resolve shows the title on the Fusion page for a moment, then comes back.'; this.pageLock = (this.pageLock || 0) + 1; }
        else if (this.pageLock > 0) { this.pageLock--; this.lockOff(); }
    },

    // Which Resolve page the panel works for: 'edit', 'fusion' or 'other'
    // (anything else: nothing to edit). On the Fusion page the layers are the
    // nodes of the Text Animator Layout group in the comp the page shows
    // (lib/layoutgroup.js); this.layout is { clip, group } then.
    page: 'edit',
    layout: null,
    design: false,       // Design mode: titles not in Resolve yet (js/design.js)
    pageHistory: {},

    // V2 on the Edit page; L2 in a Fusion layout, or A·L2 with several.
    // On the Edit page a layout clip's layer is V3·L2 (its clip's track).
    trackLabel(l) {
        if (!l) return '';
        if (!l.fusion) return 'V' + l.track;
        const letter = l.groupCount > 1 ? String.fromCharCode(65 + Math.max(0, l.groupIndex || 0)) + '·' : '';
        return (this.page !== 'fusion' && l.clipTrack ? 'V' + l.clipTrack + '·' : '') + letter + 'L' + (l.ltrack || l.track);
    },

    banner(text) { const b = $('pageBanner'); if (b) b.textContent = text || ''; },

    async setPage(mode) {
        if (mode === this.page) return;
        // Each page keeps its own Undo: a Fusion edit never undoes into the Edit page.
        this.pageHistory[this.page] = { history: this.history, future: this.future };
        const h = this.pageHistory[mode] || { history: [], future: [] };
        this.history = h.history; this.future = h.future;
        this.page = mode;
        document.body.dataset.page = mode;
        this.layout = null;
        this.layers = [];
        this.selected = new Set();
        this.bounds.clear();
        this.gen++;
        this.banner(mode === 'other' ? 'Open the Edit or Fusion page to lay out titles.' : '');
        if (mode === 'fusion') await this.loadFusion();
        this.emit('layers'); this.emit('selection'); this.emit('frame'); this.emit('page');
    },

    // The layout in the comp the Fusion page shows.
    // groups: which layouts (names); by default those selected in Fusion's
    // node view, else every one in the comp.
    async loadFusion(groups) {
        try {
            await this.refreshInfo();
            const r = await this.call('fusionLayout', { groups });
            this.layout = r.clip ? { clip: r.clip, group: r.group, groups: r.groups || [], preview: r.preview || null } : null;
            document.body.dataset.layout = r.group ? 'yes' : 'none';
            const cb = $('fusionCreate');
            if (cb) cb.textContent = r.group ? '+ New Layout' : 'Create Text Animator Layout';
            const keep = new Set([...this.selected].filter((k) => r.layers.some((l) => l.key === k)));
            this.layers = r.layers;
            this.selected = keep.size ? keep : new Set(r.layers.map((l) => l.key));
            this.bounds.clear();
            if (r.clip && (this.frame < r.clip.start || this.frame >= r.clip.end)) this.frame = Math.max(r.clip.start, Math.min(r.clip.end - 1, this.info.playhead));
            this.gen++;
            if (!r.clip) this.banner('The Fusion page shows no clip.');
            else if (r.noComp) this.banner('"' + r.clip.name + '" has no Fusion comp.');
            else if (!r.group) this.banner('"' + r.clip.name + '" has no Text Animator Layout yet: Create Text Animator Layout puts one in its comp.');
            else {
                this.banner('');
                const gs = r.groups || [r.group];
                this.status(r.layers.length + ' layer' + (r.layers.length === 1 ? '' : 's') + ' in ' +
                    (gs.length > 1 ? gs.length + ' layouts (' + gs.map((g, i) => String.fromCharCode(65 + i) + ': ' + g).join(', ') + ')' : gs[0]) + ' on "' + r.clip.name + '"');
            }
            this.emit('layers'); this.emit('selection'); this.emit('frame');
        } catch (e) {
            this.status(e.message, true);
        }
    },

    async call(name, arg) {
        // New titles go into the Fusion layout on the Fusion page.
        if (name === 'add' && this.page === 'fusion') {
            if (!this.layout || !this.layout.group) throw new Error('Create a Text Animator Layout first.');
            // Into the layout of the (first) selected layer.
            const sel = this.selectedLayers()[0];
            if (!arg.clip) arg = Object.assign({}, arg, { clip: this.layout.clip.uid, group: (sel && sel.group) || this.layout.group });
        }
        // A layer's track here counts across the layouts shown; main takes
        // off the tracks below its own layout's.
        if (name === 'move' && arg && arg.track != null) {
            const l = this.layers.find((x) => x.uid === arg.uid);
            if (l && l.fusion) arg = Object.assign({}, arg, { base: l.base || 0 });
        }
        this.busy++;
        const slow = !this.design && this.SLOW[name];
        if (slow) this.lockOn(slow);
        // In Design mode, the design answers for Resolve (js/design.js).
        try { return this.design ? await Design.call(name, arg || {}) : await window.ta[name](arg); }
        catch (e) {
            // Titles deleted or undone in Resolve leave the panel; once, after
            // the burst of calls that found out.
            if (e.gone && name !== 'layers') {
                clearTimeout(this.goneTimer);
                this.goneTimer = setTimeout(() => this.dropGone(), 150);
            }
            throw e;
        }
        finally { this.busy--; if (slow) this.lockOff(); }
    },

    async dropGone() {
        const before = this.layers.length;
        await this.reload();
        const lost = before - this.layers.length;
        if (lost > 0) this.status(lost + ' title' + (lost > 1 ? 's were' : ' was') + ' removed in Resolve, so ' + (lost > 1 ? 'they have' : 'it has') + ' left the panel');
    },

    // What the align buttons line layers up with: 'sel', 'frame' or 'group'.
    alignMode() { const v = $('alignMode').value; return ['sel', 'frame', 'group'].includes(v) ? v : 'sel'; },
    setAlignMode(v) {
        $('alignMode').value = v;
        try { localStorage.setItem('ta.alignMode', v); } catch { /* per-viewer */ }
        this.emit('alignMode');
    },

    layer(key) { return this.layers.find((l) => l.key === key); },
    selectedLayers() { return this.layers.filter((l) => this.selected.has(l.key)); },

    select(keys, mode) {
        if (mode === 'add') for (const k of keys) this.selected.add(k);
        else if (mode === 'toggle') for (const k of keys) { if (this.selected.has(k)) this.selected.delete(k); else this.selected.add(k); }
        else this.selected = new Set(keys);
        this.emit('selection');
    },

    setFrame(f, quiet) {
        // Anywhere on the timeline, before and after the layers too.
        const free = !!this.info;
        const lo = free ? Math.min(this.info.start, this.rangeStart()) : this.rangeStart();
        const hi = (free ? Math.max(this.info.end, this.rangeEnd()) : this.rangeEnd()) - 1;
        f = Math.round(f);
        if (this.layers.length) f = Math.max(lo, Math.min(hi, f));
        this.headSource = 'panel';
        if (f === this.frame) return;
        this.frame = f;
        if (!quiet) this.emit('frame');
    },

    rangeStart() { return this.layers.length ? Math.min(...this.layers.map((l) => l.start)) : (this.info ? this.info.start : 0); },
    rangeEnd() { return this.layers.length ? Math.max(...this.layers.map((l) => l.end)) : (this.info ? this.info.end : 1); },

    // A timeline frame as Resolve shows it: drop-frame timecode (';') on a
    // 29.97 or 59.94 timeline with drop frame on, as lib/timeline.js counts it.
    tc(f) {
        const rate = this.info ? this.info.fps : 24;
        const fps = Math.round(rate);
        const d = this.info && this.info.drop && Math.abs(rate - fps) > 0.001 ? Math.round(fps / 15) : 0;
        if (d && f >= 0) {
            const per10 = fps * 600 - d * 9, perMin = fps * 60 - d;
            const tens = Math.floor(f / per10), rem = f % per10;
            f += d * 9 * tens + (rem > d ? d * Math.floor((rem - d) / perMin) : 0);
        }
        const fr = ((f % fps) + fps) % fps, s = Math.floor(f / fps) % 60, m = Math.floor(f / (fps * 60)) % 60, h = Math.floor(f / (fps * 3600));
        const p = (x) => String(x).padStart(2, '0');
        return p(h) + ':' + p(m) + ':' + p(s) + (d ? ';' : ':') + p(fr);
    },

    label(l) {
        const s = String(l.values.textString || '').split('\n')[0].trim();
        return s || l.name;
    },

    async refreshInfo() {
        const was = this.info && this.info.uid;
        this.info = await this.call('info');
        this.resolveFrame = this.info.playhead;
        // Another timeline: its own reference.
        if (was && was !== this.info.uid) this.loadReference();
        return this.info;
    },

    // Resolve's own playhead, shown on the timing bar.
    resolveFrame: null,
    // Which playhead moved last, 'panel' or 'resolve'.
    headSource: 'panel',

    // The layout reference: { frame, data } from Resolve, kept per timeline
    // (in this panel's local storage) so it is there next time.
    reference: null,
    footage: [],   // [[start, end)] of clips that are not our titles
    async refreshFootage() {
        try { this.footage = await this.call('footage'); } catch { this.footage = []; }
        this.emit('reference');
    },
    // Is there real picture under the titles at frame f?
    hasFootage(f) { return this.footage.some(([s, e]) => f >= s && f < e); },
    refKey() { return 'ta.ref.' + (this.info ? this.info.uid : ''); },
    loadReference() {
        try { this.reference = JSON.parse(localStorage.getItem(this.refKey()) || 'null'); } catch { this.reference = null; }
        this.emit('reference');
    },
    async grabReference(frame) {
        try {
            if (!this.info) await this.refreshInfo();
            const r = await this.call('reference', { frame });
            if (!r.data) { this.status('Nothing but titles at ' + this.tc(r.frame) + ': no reference there'); return; }
            this.reference = r;
            try { localStorage.setItem(this.refKey(), JSON.stringify(r)); } catch { /* too big for storage: keep it for this session */ }
            this.status('Reference: ' + this.tc(r.frame) + ', without the titles');
            await this.refreshFootage();
        } catch (e) { this.status(e.message, true); }
    },
    async refreshResolveFrame() {
        const f = await this.call('playheadFrame');
        if (f !== this.resolveFrame) {
            // Moved in Resolve since it was last read: Quick's Next follows it.
            if (this.resolveFrame !== null) this.headSource = 'resolve';
            this.resolveFrame = f;
            this.emit('frame');
        }
    },

    // Loads layers. mode 'selection' | 'playhead' | 'uids'.
    async load(mode, uids) {
        try {
            await this.refreshInfo();
            const frame = mode === 'playhead' ? this.frame || this.info.playhead : this.info.playhead;
            const layers = await this.call('layers', { mode, frame, uids });
            this.layers = layers;
            this.selected = new Set(layers.map((l) => l.key));
            this.bounds.clear();
            // The saved labels are a stand-in until a real node has been asked
            // this session: a newer plugin may have controls they lack.
            if (layers.length && !this.describedLive && !this.design) await this.describe(layers[0].key);
            // Start on Resolve's playhead when it is over the layers, else
            // where they have all come in.
            const inRange = layers.some((l) => this.info.playhead >= l.start && this.info.playhead < l.end);
            this.frame = inRange ? this.info.playhead : this.settledFrame(layers);
            this.gen++;
            // A Manual timing bar keeps its zoom but moves to the new layers.
            if (typeof Timebar !== 'undefined') Timebar.centerOnLayers();
            if (this.design) this.status(layers.length + ' layer' + (layers.length === 1 ? '' : 's') + ' in the design');
            else this.status(layers.length ? `${layers.length} layer${layers.length > 1 ? 's' : ''} on "${this.info.name}"` : (mode === 'selection' ? 'No Text Animator titles selected' : 'No Text Animator titles at this frame'));
            this.emit('layers');
            this.emit('selection');
            this.emit('frame');
            this.refreshFootage();
        } catch (e) {
            this.status(e.message, true);
        }
    },

    // A frame by which every layer has finished coming in (or its middle,
    // when the clip is shorter).
    settledFrame(layers) {
        if (!layers.length) return this.info ? this.info.playhead : 0;
        const fs = layers.map((l) => {
            const v = l.values;
            const done = l.start + (v.startTime || 0) + (v.duration || 0) + (v.stagger || 0) * 6 + 2;
            return Math.min(done, Math.floor((l.start + l.end) / 2));
        });
        return Math.min(Math.max(...fs), Math.min(...layers.map((l) => l.end)) - 1);
    },

    async describe(key) {
        try { this.described = await this.call('describe', { key }); this.describedLive = true; } catch (e) { this.status(e.message, true); }
    },

    // Writes values to layers (all selected by default) and updates the local
    // copy at once, so the inspector and the stage don't wait for Resolve.
    async edit(values, opts = {}) {
        let keys = opts.perKey ? Object.keys(opts.perKey) : (opts.keys || [...this.selected]);
        // A counting title's text is keyframes: a plain write would add one at
        // whatever frame Fusion is on. It is changed through Counter instead.
        const counting = keys.filter((k) => {
            const l = this.layer(k), v = opts.perKey ? opts.perKey[k] : values;
            return l && l.values.counter && v && v.textString !== undefined;
        });
        if (counting.length) {
            this.status('That title counts: change its text with Counter… in Quick Apply, or Remove the counter first', true);
            keys = keys.filter((k) => !counting.includes(k));
            if (opts.perKey) opts = Object.assign({}, opts, { perKey: Object.fromEntries(keys.map((k) => [k, opts.perKey[k]])) });
            else opts = Object.assign({}, opts, { keys });
        }
        if (!keys.length) return;
        if (opts.record !== false) this.record(keys, values, opts);
        for (const k of keys) {
            const l = this.layer(k);
            if (l) Object.assign(l.values, opts.perKey ? opts.perKey[k] : values);
        }
        // Until a font change has been written and read back, the node's
        // style menu still lists the old family's styles.
        const fontChange = (values ? [values] : Object.values(opts.perKey || {})).some((v) => v.fontFamily || v.fontStyle);
        if (fontChange) this.fontPending++;
        this.gen++;
        this.emit('values');
        try {
            await this.call('write', opts.perKey ? { perKey: opts.perKey, undo: opts.undo, label: opts.label } : { keys, values, undo: opts.undo, label: opts.label });
            // A font change also changes what the style menu holds: read back.
            const all = values ? [values] : Object.values(opts.perKey || {});
            if (all.some((v) => v.fontFamily || v.fontStyle || v.textString !== undefined)) {
                for (const k of keys) { const l = this.layer(k); if (l) l.values = await this.call('read', { key: k }); }
                this.emit('values');
            }
        } catch (e) {
            this.status(e.message, true);
        }
        if (fontChange) { this.fontPending--; this.emit('values'); }
        this.gen++;
        this.emit('frame');
    },

    // The panel's own undo. Resolve keeps one undo step per title, so an edit
    // to five layers would take five Cmd-Z there; here it takes one.
    history: [],
    future: [],
    pendingUndo: null,

    record(keys, values, opts) {
        const undo = opts.undo || 'both';
        if (undo === 'none' || this.design) return;   // (a design undoes by itself)
        const before = {}, after = {};
        for (const k of keys) {
            const l = this.layer(k);
            if (!l) continue;
            const nv = opts.perKey ? opts.perKey[k] : values;
            const names = Object.keys(nv);
            // Changing the text re-maps its styling, so both come back together.
            if (names.includes('textString') && !names.includes('textStyles')) names.push('textStyles');
            if (names.includes('fontFamily') || names.includes('fontStyle')) names.push('fontFamily', 'fontStyle');
            before[k] = {};
            for (const n of new Set(names)) before[k][n] = JSON.parse(JSON.stringify(l.values[n] ?? null));
            after[k] = JSON.parse(JSON.stringify(nv));
        }
        // A drag on the stage has already moved the layers on screen by its
        // first write, so it says what they were before it started.
        if (opts.before) for (const k of Object.keys(before)) if (opts.before[k]) before[k] = JSON.parse(JSON.stringify(opts.before[k]));
        if (undo === 'begin') { this.pendingUndo = before; return; }
        const entry = { label: opts.label || 'Edit', before: undo === 'end' && this.pendingUndo ? this.pendingUndo : before, after };
        this.pendingUndo = null;
        this.history.push(entry);
        if (this.history.length > 200) this.history.shift();
        this.future = [];
    },

    async undo() {
        if (this.design) return Design.undo();
        const e = this.history.pop();
        if (!e) { this.status('Nothing to undo in the panel'); return; }
        this.future.push(e);
        if (e.kind === 'node') return this.replayNode(e, 'before', 'Undo ' + e.label);
        if (e.kind === 'clip') return this.replayClips(e.before, 'Undo ' + e.label);
        await this.replay(e.before, 'Undo ' + e.label);
    },

    async redo() {
        if (this.design) return Design.redo();
        const e = this.future.pop();
        if (!e) { this.status('Nothing to redo'); return; }
        this.history.push(e);
        if (e.kind === 'node') return this.replayNode(e, 'after', 'Redo ' + e.label);
        if (e.kind === 'clip') return this.replayClips(e.after, 'Redo ' + e.label);
        await this.replay(e.after, 'Redo ' + e.label);
    },

    // Clip edits in the timeline (moves, trims, track changes): fn changes
    // the clips `uids`; their spans before and after become one undo step.
    async clipEdit(label, uids, fn) {
        const spans = () => uids.map((u) => this.layers.find((l) => l.uid === u)).filter(Boolean)
            .map((l) => ({ uid: l.uid, start: l.start, end: l.end, track: l.track }));
        const before = spans();
        try { await fn(); } finally { await this.reload(); }
        if (this.design) return;
        const after = spans();
        const changed = after.some((a) => { const b = before.find((x) => x.uid === a.uid); return b && (b.start !== a.start || b.end !== a.end || b.track !== a.track); });
        if (!changed) return;
        this.history.push({ kind: 'clip', label, before, after });
        if (this.history.length > 200) this.history.shift();
        this.future = [];
    },

    // Puts clips back to spans [{ uid, start, end, track }]: same length, a
    // move; otherwise the start trimmed (end kept), then the end. Clips going
    // left go first from the left, going right from the right, so clips on
    // one track step out of each other's way.
    async replayClips(spans, label) {
        const cur = (u) => this.layers.find((l) => l.uid === u);
        const list = spans.filter((s) => cur(s.uid));
        list.sort((a, b) => {
            const da = a.start - cur(a.uid).start, db = b.start - cur(b.uid).start;
            return (da < 0 ? a.start : -a.start) - (db < 0 ? b.start : -b.start);
        });
        const failed = [];
        // Clips getting shorter shrink where they are first, so the room they
        // took is free before anything moves (undoing Stack: each layer is
        // as long as the stack until it is cut back).
        let shrank = false;
        for (const t of list) {
            const l = cur(t.uid);
            if (t.end - t.start >= l.end - l.start) continue;
            try { await this.call('length', { uid: t.uid, length: t.end - t.start }); shrank = true; } catch (err) { failed.push(this.label(l) + ': ' + err.message); }
        }
        if (shrank) await this.reload();
        // Titles that only change place go together, so two that traded
        // tracks can trade back (main's place).
        const moves = list.filter((t) => { const l = cur(t.uid); return l && !l.fusion && t.end - t.start === l.end - l.start && (t.start !== l.start || t.track !== l.track); });
        if (moves.length) {
            try { await this.call('place', { moves: moves.map((t) => ({ uid: t.uid, start: t.start, track: t.track })) }); } catch (err) { failed.push(err.message); }
        }
        for (const t of list) {
            const l = cur(t.uid);
            if (!l || moves.includes(t)) continue;
            try {
                if (t.end - t.start === l.end - l.start) {
                    if (t.start !== l.start || t.track !== l.track) await this.call('move', { uid: t.uid, start: t.start, track: t.track });
                } else {
                    if (t.track !== l.track) await this.call('move', { uid: t.uid, track: t.track });
                    if (t.start !== l.start) await this.call('trimStart', { uid: t.uid, start: t.start });
                    await this.call('length', { uid: t.uid, length: t.end - t.start });
                }
            } catch (err) { failed.push(this.label(l) + ': ' + err.message); }
        }
        await this.reload();
        if (failed.length) this.status(label + ': could not put back ' + failed.join('; '), true);
        else this.status(label);
    },

    // Effect-node edits: { node, before: { key: values }, after: { key: values } }.
    recordNode(entry) {
        this.history.push(Object.assign({ kind: 'node' }, entry));
        if (this.history.length > 200) this.history.shift();
        this.future = [];
    },

    async replayNode(e, which, label) {
        for (const [key, values] of Object.entries(e[which])) {
            if (!this.layer(key)) continue;
            try { await this.call('nodeWrite', { keys: [key], node: e.node, values, label }); } catch (err) { this.status(err.message, true); }
        }
        this.gen++;
        this.emit('frame');
        this.emit('node');
        this.status(label);
    },

    async replay(perKey, label) {
        const present = {};
        for (const [k, v] of Object.entries(perKey)) if (this.layer(k)) present[k] = v;
        if (!Object.keys(present).length) { this.status('Those layers are no longer loaded'); return; }
        await this.edit(null, { perKey: present, label, record: false });
        this.status(label);
    },

    // Values a copy of a layer carries (fonts by name, not menu position).
    copyValues(l) {
        const v = {};
        for (const n of TA_SCHEMA.INPUTS) if (n !== 'textFont' && n !== 'textStyle' && l.values[n] !== undefined) v[n] = l.values[n];
        v.fontFamily = l.values.fontFamily;
        v.fontStyle = l.values.fontStyle;
        return v;
    },

    // A small dialog: a text field (kind 'text') or a pick list (kind 'list').
    dialog(title, opts) {
        return new Promise((resolve) => {
            const modal = $('modal'), body = $('modalBody');
            $('modalTitle').textContent = title;
            body.innerHTML = '';
            let value = opts.value || '';
            if (opts.kind === 'list') {
                if (!opts.items.length) body.innerHTML = '<div class="dim">' + (opts.empty || 'Nothing here yet.') + '</div>';
                for (const it of opts.items) {
                    const d = document.createElement('div');
                    d.className = 'item';
                    d.textContent = it;
                    if (it === value) d.classList.add('on');
                    d.onclick = () => { value = it; for (const c of body.children) c.classList.toggle('on', c === d); };
                    d.ondblclick = () => { value = it; done(true); };
                    body.appendChild(d);
                }
            } else {
                const inp = document.createElement('input');
                inp.value = value;
                inp.placeholder = opts.placeholder || '';
                inp.oninput = () => { value = inp.value; };
                inp.onkeydown = (e) => { if (e.key === 'Enter') done(true); if (e.key === 'Escape') done(false); };
                body.appendChild(inp);
                setTimeout(() => inp.focus(), 0);
            }
            // A list's dialog has nothing to type in: Enter and Esc answer it.
            const keys = (e) => {
                if (e.key !== 'Enter' && e.key !== 'Escape') return;
                e.preventDefault();
                e.stopImmediatePropagation();
                if (!e.repeat) done(e.key === 'Enter');
            };
            const done = (ok) => { window.removeEventListener('keydown', keys, true); modal.classList.add('hidden'); resolve(ok && value ? value : null); };
            if (opts.kind === 'list') window.addEventListener('keydown', keys, true);
            $('modalOk').onclick = () => done(true);
            $('modalCancel').onclick = () => done(false);
            modal.classList.remove('hidden');
        });
    },
};

// Re-reads the loaded clips (positions and values), keeping the selection.
App.reload = async function (extraUids) {
    const uids = [...new Set(this.layers.map((l) => l.uid).concat(extraUids || []))];
    const sel = new Set(this.selected);
    try {
        await this.refreshInfo();
        const layers = await this.call('layers', { mode: 'uids', uids });
        this.layers = layers;
        this.selected = new Set(layers.filter((l) => sel.has(l.key)).map((l) => l.key));
        this.bounds.clear();
        this.gen++;
        this.emit('layers');
        this.emit('selection');
        this.emit('frame');
    } catch (e) {
        this.status(e.message, true);
    }
};

// How many units a layer animates (an estimate, for drawing its timing).
App.units = function (l, out) {
    const v = l.values;
    const mode = out && !v.linkOut ? v.outGroupMode : v.groupMode;
    const t = String(v.textString || '');
    if (mode === 0) return Math.max(1, t.replace(/\s/g, '').length);
    if (mode === 1) return Math.max(1, t.split(/\s+/).filter(Boolean).length);
    // Lines as drawn: a wrapped one is more, which only the plugin knows.
    if (mode === 2 || mode === 4) return Math.max(1, t.split('\n').filter((x) => x.trim()).length);
    return 1;
};

// The entrance and exit spans of a layer, in timeline frames.
App.spans = function (l) {
    const v = l.values;
    const n = this.units(l, false);
    const inS = l.start + (v.startTime || 0);
    let inE = inS + (v.duration || 0) + (v.stagger || 0) * (n - 1);
    // Cues hold the reveal back: it ends after the last cued element's run.
    if (v.sequence && typeof TA_SEQ !== 'undefined') {   // eslint-disable-line no-undef
        const cues = TA_SEQ.parse(v.sequence);   // eslint-disable-line no-undef
        const last = cues[cues.length - 1];
        if (last && last.index <= n) inE = Math.max(inE, l.start + last.frame + (v.duration || 0) + (v.stagger || 0) * (n - last.index));
    }
    let out = null;
    if (v.enableOut) {
        const m = this.units(l, true);
        const len = v.linkOut ? (v.duration || 0) + (v.stagger || 0) * (m - 1) : (v.outDuration || 0) + (v.outStagger || 0) * (m - 1);
        const end = l.end - (v.outOffset || 0);
        out = [end - len, end];
    }
    return { in: v.enableIn ? [inS, inE] : null, out };
};
