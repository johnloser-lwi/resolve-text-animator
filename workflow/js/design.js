// Design mode: titles laid out and animated in the panel alone, drawn by the
// preview engine (engine.js), with nothing made in Resolve until Place at
// Playhead puts them on the timeline (as often as wanted: the design stays).
//
// A design belongs to the timeline open in Resolve: it has that timeline's
// time, sound and reference. The rest of the window works as it does on the timeline: App.call
// comes here instead of to Resolve (Design.call), and this answers from a list
// of layers kept in the window's storage. Undo is the design's own: a copy of
// the list after every change.
/* global App, Stage, Timebar, Side, TA_ENGINE, $ */
const Design = {
    doc: { layers: [], next: 1 },
    info: null,            // the timeline it is designed on
    away: false,           // another timeline is open in Resolve now
    past: [], ahead: [],   // JSON of the doc
    last: null,            // the doc as last kept
    open: false,           // a write that spans several (a slider drag) is under way
    live: null,            // what the panel had before

    // Passed on to the panel's main process as they are: nothing of a title's.
    PASS: new Set(['layouts', 'layoutPreview', 'readLayout', 'saveLayout', 'deleteLayout', 'restoreLayout', 'onTop', 'pickFile', 'fonts', 'fontFile']),
    // Resolve's, of the timeline the design is on.
    HERE: new Set(['reference', 'footage', 'audioClips', 'playhead', 'playheadFrame']),

    init() {
        $('design').onclick = () => (App.design ? this.leave() : this.enter());
        $('designPlace').onclick = () => this.place();
        const name = () => {
            const n = App.selectedLayers().length, all = App.layers.length;
            $('designPlace').textContent = !n || n === all ? 'Place at Playhead' : 'Place ' + n + ' at Playhead';
        };
        App.on('selection', name);
        App.on('layers', name);
    },

    // The design kept for a timeline.
    key() { return 'ta.design.' + this.info.uid; },
    fetch() {
        this.doc = { layers: [], next: 1 };
        try { const d = JSON.parse(localStorage.getItem(this.key()) || 'null'); if (d && Array.isArray(d.layers)) this.doc = d; } catch { /* a new one */ }
        this.last = JSON.stringify(this.doc);
        this.past = []; this.ahead = [];
    },

    clone: (x) => JSON.parse(JSON.stringify(x)),
    layer(uid) {
        const l = this.doc.layers.find((x) => x.uid === uid || x.key === uid);
        if (!l) throw new Error('That title is not in the design.');
        return l;
    },
    free(track, start, end, not) { return !this.doc.layers.some((l) => l.track === track && !not.includes(l.uid) && l.start < end && l.end > start); },
    freeTrack(from, start, end, not = []) { let t = Math.max(1, from); while (!this.free(t, start, end, not)) t++; return t; },

    async enter() {
        if (!TA_ENGINE.ready) { App.status('The preview engine is still starting'); return; }
        if (!App.described) { App.status('Load a Text Animator title from Resolve once first: Design takes the controls\' defaults from it', true); return; }
        let info;
        try { info = await window.ta.info(); } catch (e) { App.status(e.message, true); return; }
        Stage.playing = false;
        await App.setPage('edit');
        this.live = { uids: [...new Set(App.layers.map((l) => l.uid))], history: App.history, future: App.future };
        const same = this.info && this.info.uid === info.uid;
        this.info = info;
        this.away = false;
        if (!same) this.fetch();
        App.design = true;
        document.body.dataset.design = 'yes';
        if (Side.mode === 'fx') Side.show('quick');
        App.banner('');
        App.history = []; App.future = [];
        await App.refreshInfo();
        // On the design, when the playhead is away from it.
        const all = this.doc.layers;
        App.frame = !all.length || all.some((l) => info.playhead >= l.start && info.playhead < l.end) ? info.playhead : App.settledFrame(all);
        App.loadReference();
        App.refreshFootage();
        await this.refresh();
        Timebar.centerOnLayers();
        const n = this.doc.layers.length;
        App.status('Design on "' + info.name + '"' + (n ? ': ' + n + ' title' + (n > 1 ? 's' : '') : ': + Text adds a title at the playhead'));
    },

    // Back to the timeline (the design is kept).
    async leave() {
        this.keep();
        Stage.playing = false;
        App.design = false;
        delete document.body.dataset.design;
        App.history = this.live.history; App.future = this.live.future;
        const back = this.live.uids;
        App.layers = []; App.selected = new Set(); App.bounds.clear();
        App.gen++;
        try {
            await App.refreshInfo();
            App.frame = App.info.playhead;
            App.loadReference();
            App.refreshFootage();
            if (back.length) { await App.load('uids', back); return; }
            App.status('Timeline "' + App.info.name + '"');
        } catch (e) { App.status(e.message, true); }
        App.emit('layers'); App.emit('selection'); App.emit('frame');
    },

    // Shows the list as it is now. keys: what is selected.
    async refresh(keys) {
        await App.refreshInfo();
        App.layers = this.clone(this.doc.layers);
        const sel = new Set(keys || [...App.selected]);
        App.selected = new Set(App.layers.map((l) => l.key).filter((k) => sel.has(k)));
        App.bounds.clear();
        App.gen++;
        App.emit('layers'); App.emit('selection'); App.emit('values'); App.emit('frame');
    },

    end() { return Math.max(this.info.end, ...this.doc.layers.map((l) => l.end)); },

    // --- undo ---------------------------------------------------------------
    // After a change: kept once things have settled, so a drag, or an edit
    // made of several writes, is one step.
    changed() { clearTimeout(this.timer); this.timer = setTimeout(() => this.keep(), 300); },
    keep() {
        clearTimeout(this.timer);
        if (App.design && (this.open || Stage.drag || Timebar.drag || App.busy)) { this.changed(); return; }
        this.step();
    },
    step() {
        const now = JSON.stringify(this.doc);
        if (now === this.last) return;
        this.past.push(this.last);
        if (this.past.length > 200) this.past.shift();
        this.ahead = [];
        this.last = now;
        this.store();
    },
    store() { try { localStorage.setItem(this.key(), JSON.stringify(this.doc)); } catch { /* kept for this session */ } },
    async go(from, to, what) {
        this.open = false;
        this.step();
        const d = from.pop();
        if (!d) { App.status('Nothing to ' + what); return; }
        to.push(this.last);
        this.last = d;
        this.doc = JSON.parse(d);
        this.store();
        await this.refresh();
        App.status(what === 'undo' ? 'Undone' : 'Redone');
    },
    undo() { return this.go(this.past, this.ahead, 'undo'); },
    redo() { return this.go(this.ahead, this.past, 'redo'); },

    // --- placing ------------------------------------------------------------
    // The selected titles (or all of them) are made in Resolve, the first at
    // its playhead. The design stays as it is, to change and place again.
    async place() {
        this.keep();
        const sel = this.doc.layers.filter((l) => App.selected.has(l.key));
        const on = sel.length ? sel : this.doc.layers;
        if (!on.length) { App.status('There are no titles to place'); return; }
        let page;
        try { page = await window.ta.page(); } catch (e) { App.status(e.message, true); return; }
        if (page !== 'edit') { App.status('Open the Edit page in Resolve to place the design', true); return; }
        const count = (n) => n + ' title' + (n === 1 ? '' : 's');
        const btn = $('designPlace');
        btn.disabled = true;
        App.status('Placing ' + count(on.length) + '…');
        App.busy++;
        let r;
        try {
            r = await window.ta.placeDesign({ timeline: this.info.uid, fromTrack: 2,
                layers: on.map((l) => ({ id: l.uid, start: l.start, length: l.end - l.start, relTrack: l.track, values: App.copyValues(l) })) });
        } catch (e) { App.status(e.message, true); }
        App.busy--;
        btn.disabled = false;
        if (!r) return;
        const ok = r.made.filter((m) => m.uid), bad = r.made.filter((m) => m.error);
        const tracks = [...new Set(ok.map((m) => m.track))].sort((a, b) => a - b);
        const where = !ok.length ? '' : ' at ' + App.tc(r.at) + ' on V' + tracks[0] + (tracks.length > 1 ? '–V' + tracks[tracks.length - 1] : '');
        const failed = bad.length ? '; not ' + bad.map((m) => '"' + App.label(this.layer(m.id)) + '": ' + m.error).join('; ') : '';
        App.status('Placed ' + count(ok.length) + where + failed, !!bad.length);
    },

    // --- the bridge ---------------------------------------------------------
    async call(name, arg) {
        if (this.PASS.has(name)) return window.ta[name](arg);
        if (this.HERE.has(name)) {
            if (!this.away) return window.ta[name](arg);
            throw new Error('Another timeline is open in Resolve: open "' + this.info.name + '" for this design.');
        }
        const fn = this.calls[name];
        if (!fn) throw new Error('That comes once the titles are placed in Resolve.');
        return fn.call(this, arg);
    },

    // A new title's controls: the plugin's defaults, as the panel last read
    // them, in the title's own setup.
    defaults() {
        const v = {};
        for (const [k, d] of Object.entries(App.described)) v[k] = d.type === 'Text' ? '' : d.type === 'Point' ? [0, 0] : d.default;
        const family = TA_ENGINE.defaultFont();
        return Object.assign(v, { textEnable: 1, textBlend: 0, textString: 'Your Title', textCenter: [0.5, 0.5], textShadowOffset: [0.04, -0.04], textBulletOffset: [0, 0],
            fontFamily: family, fontStyle: this.styleFor(family, ''), effect: '', counter: false });
    },

    styles(family) { return TA_ENGINE.families.get(family) || []; },
    // As Resolve's menus: the style kept when the family has it.
    styleFor(family, want) {
        const all = this.styles(family);
        return all.find((s) => s.toLowerCase() === String(want).toLowerCase()) || all.find((s) => /^(regular|roman|book|normal)$/i.test(s)) || all[0] || '';
    },

    put(l, values) {
        const v = this.clone(values);
        if (v.textString !== undefined && v.textStyles === undefined && l.values.textStyles && v.textString !== l.values.textString) {
            v.textStyles = TA_ENGINE.restyle(String(l.values.textString), String(v.textString), l.values.textStyles);
        }
        if (v.fontFamily !== undefined || v.fontStyle !== undefined) {
            v.fontFamily = v.fontFamily || l.values.fontFamily;
            v.fontStyle = this.styleFor(v.fontFamily, v.fontStyle || l.values.fontStyle);
        }
        Object.assign(l.values, v);
    },

    // Throws as Resolve does when a clip is in the way.
    span(l, start, end, track) {
        if (end - start < 1) throw new Error('A title needs at least one frame.');
        if (start < this.info.start) throw new Error('That is before the timeline starts.');
        if (!this.free(track, start, end, [l.uid])) throw new Error('Something is in the way on V' + track + '.');
        Object.assign(l, { start, end, track });
        this.changed();
        return { uid: l.uid };
    },

    calls: {
        // Resolve's own, while that timeline is open there.
        async info() {
            try {
                const i = await window.ta.info();
                this.away = i.uid !== this.info.uid;
                if (!this.away) this.info = i;
            } catch { /* Resolve is busy: as it was */ }
            return Object.assign({}, this.info, { end: this.end() });
        },
        page() { return 'edit'; },
        layers() { return this.clone(this.doc.layers); },
        selectionIds() { return []; },
        describe() { return App.described; },
        read({ key }) { return this.clone(this.layer(key).values); },
        options({ key, input }) { return input === 'textStyle' ? this.styles(this.layer(key).values.fontFamily) : (App.described[input] || {}).options || []; },
        write({ keys, values, perKey, undo }) {
            const list = keys || Object.keys(perKey || {});
            for (const k of list) this.put(this.layer(k), perKey ? perKey[k] : values);
            if (undo === 'begin') this.open = true;
            if (undo === 'end' || undo === 'both' || !undo) this.open = false;
            this.changed();
            return list;
        },
        add({ start, length, fromTrack, values }) {
            const uid = 'd' + this.doc.next++;
            const end = start + Math.max(1, length);
            const l = { key: uid + '#TextAnimator1', uid, tool: 'TextAnimator1', name: 'Text Animator Title', track: this.freeTrack(fromTrack || 1, start, end), start, end, leftOffset: 0, values: this.defaults() };
            // (Its own styles with its own text: nothing to carry over.)
            this.put(l, Object.assign({ textStyles: '' }, values));
            this.doc.layers.push(l);
            this.changed();
            return this.clone(l);
        },
        remove({ uids }) { this.doc.layers = this.doc.layers.filter((l) => !uids.includes(l.uid)); this.changed(); return true; },
        // (Split's original: its pieces take its place, and Undo brings it back.)
        enable({ uid, on }) { return on || this.calls.remove.call(this, { uids: [uid] }); },
        async bounds({ uid, frame }) {
            const l = this.layer(uid);
            const d = Stage.engineDims(1920);
            let b = TA_ENGINE.measure(Stage.engineLayer(l, frame), d.w, d.h, d.k);
            // Its font may only now be on its way.
            for (let i = 0; TA_ENGINE.fetching && i < 200; i++) { await new Promise((r) => setTimeout(r, 10)); b = null; }
            return b || TA_ENGINE.measure(Stage.engineLayer(l, frame), d.w, d.h, d.k);
        },
        // hop: trades places with what is on that track there, as on the timeline.
        move({ uid, start, track, hop }) {
            const l = this.layer(uid);
            const s = start ?? l.start, e = s + l.end - l.start, t = track ?? l.track;
            if (t < 1) throw new Error('V1 is the lowest track.');
            if (hop) {
                const from = l.track;
                const there = this.doc.layers.filter((o) => o !== l && o.track === t && o.start < e && o.end > s);
                l.track = t;
                for (const o of there) { o.track = 0; o.track = this.freeTrack(from, o.start, o.end, [o.uid]); }
                this.changed();
                return { uid };
            }
            return this.span(l, s, e, t);
        },
        place({ moves }) {
            for (const m of moves) { const l = this.layer(m.uid), n = l.end - l.start; Object.assign(l, { start: m.start, end: m.start + n, track: m.track }); }
            this.changed();
            return true;
        },
        length({ uid, length }) { const l = this.layer(uid); return this.span(l, l.start, l.start + length, l.track); },
        trimStart({ uid, start }) { const l = this.layer(uid); return this.span(l, start, l.end, l.track); },
        stack({ uids }) {
            const items = uids.map((u) => this.layer(u)).sort((a, b) => a.start - b.start || a.track - b.track);
            const end = Math.max(...items.map((l) => l.end));
            let track = Math.min(...items.map((l) => l.track));
            const all = items.map((l) => l.uid);
            items.forEach((l, i) => {
                // Those still to be stacked are out of the way.
                l.track = this.freeTrack(track, l.start, end, all.slice(i));
                l.end = end;
                track = l.track + 1;
            });
            this.changed();
            return true;
        },
        async placeLayout({ name }) {
            const layout = await window.ta.readLayout({ name });
            const first = Math.min(...layout.layers.map((l) => l.relStart + (l.values && l.values.enableIn !== 0 ? Math.max(0, l.values.startTime || 0) : 0)));
            const base = Math.max(this.info.start - Math.min(...layout.layers.map((l) => l.relStart)), App.frame - Math.round(first));
            // Above what is there, so the layout stays together.
            let track = Math.max(0, ...this.doc.layers.map((l) => l.track)) + 1, last = null;
            const out = [];
            for (const l of [...layout.layers].sort((a, b) => a.relTrack - b.relTrack || a.relStart - b.relStart)) {
                if (last !== null && l.relTrack !== last) track++;
                last = l.relTrack;
                const made = this.calls.add.call(this, { start: base + l.relStart, length: l.length, fromTrack: track, values: l.values });
                track = made.track;
                out.push(made);
            }
            return out;
        },
    },
};
