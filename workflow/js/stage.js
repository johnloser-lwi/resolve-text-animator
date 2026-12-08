// The stage: Resolve's own render of the frame -- or, in Design mode and with Fast
// preview, the preview engine's (engine.js) -- with the layers' boxes over it
// to select, drag, snap and align.
/* global App, $, Sound, Inspector, Overlays, Spell, TA_ENGINE, TA_SEQUENCER, TA_STYLES, Counter, addText, LiveWriter, releaseSoon, toHex, fromHex, charSizeField */
const Stage = {
    cache: new Map(),       // `${gen}:${frame}:${size}` -> data URL
    inflight: false,
    dirty: false,
    shown: null,            // { frame, gen }
    rect: { x: 0, y: 0, w: 1, h: 1 },
    drag: null,
    guides: [],
    playing: false,
    boundsJob: 0,

    init() {
        this.wrap = $('stageWrap');
        this.img = $('frameImg');
        this.canvas = $('overlay');
        this.ctx = this.canvas.getContext('2d');
        new ResizeObserver(() => { this.layout(); this.request(); }).observe(this.wrap);
        this.canvas.addEventListener('pointerdown', (e) => this.down(e));
        this.canvas.addEventListener('pointermove', (e) => this.move(e));
        this.canvas.addEventListener('pointerup', (e) => this.up(e));
        this.canvas.addEventListener('dblclick', (e) => this.dbl(e));
        // A right-click on a typo: its guesses (spell.js); anywhere else, nothing.
        this.canvas.addEventListener('contextmenu', (e) => { e.preventDefault(); Spell.menu(this.toFrac(e)); });
        this.canvas.addEventListener('pointerleave', () => { Overlays.hover = null; if (Overlays.rulers) this.draw(); });
        $('boxes').addEventListener('change', () => this.draw());
        document.querySelectorAll('[data-align]').forEach((b) => b.addEventListener('click', () => this.align(b.dataset.align)));
        App.on('frame', () => this.request());
        App.on('values', () => { this.draw(); if (this.fast()) this.drawSoon(); if (this.editor) this.editor.bar.update(); });
        App.on('selection', () => this.draw());
        TA_ENGINE.onFiles = () => { this.settled.clear(); if (this.fast()) this.drawSoon(); };
        App.on('layers', () => { this.layout(); this.request(); });
    },

    layout() {
        const W = this.wrap.clientWidth, H = this.wrap.clientHeight;
        const aspect = App.info ? App.info.width / App.info.height : 16 / 9;
        // Room for the rulers along the top and left when they show.
        const pad = 16, lead = Overlays.rulers ? 18 + 10 : pad;
        const AW = W - lead - pad, AH = H - lead - pad;
        let w = AW, h = w / aspect;
        if (h > AH) { h = AH; w = h * aspect; }
        this.rect = { x: Math.round(lead + (AW - w) / 2), y: Math.round(lead + (AH - h) / 2), w: Math.round(w), h: Math.round(h) };
        for (const el of [this.img, $('refImg'), $('engineCv')]) Object.assign(el.style, { left: this.rect.x + 'px', top: this.rect.y + 'px', width: this.rect.w + 'px', height: this.rect.h + 'px' });
        const dpr = window.devicePixelRatio || 1;
        this.canvas.width = Math.round(W * dpr);
        this.canvas.height = Math.round(H * dpr);
        this.ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
        // With a reference to design against, the hint would be in the way.
        $('stageEmpty').classList.toggle('hidden', App.layers.length > 0 || !!App.reference);
        this.draw();
    },

    size() {
        const dpr = window.devicePixelRatio || 1;
        // The long side: a vertical timeline's frame is taller than wide.
        return Math.min(1920, Math.max(320, Math.ceil(Math.max(this.rect.w, this.rect.h) * dpr / 64) * 64));
    },

    // --- the preview engine's picture ---------------------------------------
    settled: new Map(),     // layer key -> { sig, box }: where a layer not showing has come in
    fastSize: 960,          // the long side while something moves; its full size at rest

    // Is the stage drawn here rather than by Resolve?
    fast() { return !!(App.info && TA_ENGINE.ready && App.page !== 'other' && (App.design || $('fastPreview').checked)); },

    // Frames from the layer's start, and the length the plugin is told: a
    // title's is its last frame (a 120-frame clip is 119 long to Fusion), a
    // layout layer's is what the panel set.
    engineLayer(l, f) {
        let values = l.values;
        const c = Counter.of(l);
        if (c) values = Object.assign({}, values, { textString: Counter.textAt(c, f - l.start) });
        return { key: l.key, values, frames: f - l.start, length: l.end - l.start - (l.fusion ? 0 : 1) };
    },

    // The picture's size for a long side of `long`.
    engineDims(long) {
        const k = Math.min(1, long / Math.max(App.info.width, App.info.height));
        return { w: Math.max(2, Math.round(App.info.width * k)), h: Math.max(2, Math.round(App.info.height * k)), k };
    },

    // Where a layer that does not show at this frame is once it has come in.
    settledBox(l, d) {
        const f = App.settledFrame([l]);
        const sig = TA_ENGINE.controls(l.values) + '|' + (f - l.start) + '|' + (l.end - l.start) + '|' + App.info.width + 'x' + App.info.height;
        const had = this.settled.get(l.key);
        if (had && had.sig === sig) return had.box;
        const box = TA_ENGINE.measure(this.engineLayer(l, f), d.w, d.h, d.k);
        this.settled.set(l.key, { sig, box });
        return box;
    },

    // Draws frame f now, and works out the boxes from it.
    drawFast(f, long) {
        const d = this.engineDims(long);
        const on = App.layers.filter((l) => !l.off && f >= l.start && f < l.end).sort((a, b) => a.track - b.track);
        const r = TA_ENGINE.render(on.map((l) => this.engineLayer(l, f)), d.w, d.h, d.k);
        const cv = $('engineCv');
        if (cv.width !== d.w || cv.height !== d.h) { cv.width = d.w; cv.height = d.h; }
        cv.getContext('2d').putImageData(r.image, 0, 0);
        this.shown = { frame: f, gen: App.gen };
        this.showFast();
        if (this.drag) return;   // a drag moves the boxes itself
        TA_ENGINE.keep(new Set(App.layers.map((l) => l.key)));
        for (const l of App.layers) {
            const b = r.boxes.get(l.key);
            if (b) App.bounds.set(l.key, Object.assign(b, { estimated: false }));
            else if (!this.playing) {
                const s = this.settledBox(l, d);
                App.bounds.set(l.key, s ? Object.assign({}, s, { estimated: true }) : null);
            }
        }
        this.draw();
    },

    // Draws the panel's frame in the next moment: small at once, then at full
    // size when nothing has changed for a while.
    drawSoon() {
        if (this.playing) return;
        clearTimeout(this.restTimer);
        if (!this.soon) {
            this.soon = true;
            setTimeout(() => {
                this.soon = false;
                if (!this.fast() || this.playing) return;
                this.drawFast(App.frame, Math.min(this.fastSize, this.size()));
                if (this.size() <= this.fastSize) return;
                clearTimeout(this.restTimer);
                this.restTimer = setTimeout(() => { if (this.fast() && !this.playing && !this.drag) this.drawFast(App.frame, this.size()); }, 180);
            }, 0);
        }
    },

    // Which picture shows, and what it leaves out.
    showFast() {
        const fast = this.fast();
        document.body.classList.toggle('fast', fast);
        const left = fast && !App.design ? App.layers.filter((l) => l.values.effect).length : 0;
        $('fastNote').classList.toggle('hidden', !left);
        $('fastNote').textContent = left ? 'Fast preview · effects not shown' : '';
    },

    // The layers alone at a frame, as a JPEG (a saved layout's preview).
    picture(layers, f, long) {
        const d = this.engineDims(long);
        const on = layers.filter((l) => f >= l.start && f < l.end).sort((a, b) => a.track - b.track);
        const { image } = TA_ENGINE.render(on.map((l) => this.engineLayer(l, f)), d.w, d.h, d.k);
        const part = Object.assign(document.createElement('canvas'), { width: d.w, height: d.h });
        part.getContext('2d').putImageData(image, 0, 0);
        const c = Object.assign(document.createElement('canvas'), { width: d.w, height: d.h }), g = c.getContext('2d');
        g.fillStyle = '#000';
        g.fillRect(0, 0, d.w, d.h);
        g.drawImage(part, 0, 0);
        return c.toDataURL('image/jpeg', 0.85);
    },

    // Frame f ready to be put on the stage: a function that shows it.
    async ready(f, size) {
        if (this.fast()) {
            await new Promise((res) => setTimeout(res, 0));   // the window's turn
            return () => this.drawFast(f, size);
        }
        const g = App.gen, url = await this.frameUrl(f, size);
        return () => this.show(url, f, g);
    },

    // Fetches the panel's frame from Resolve; a request while one is out is
    // folded into the next.
    async request() {
        if (!App.info || this.playing) return;
        this.showFast();
        if (this.fast()) { this.drawSoon(); return; }
        if (this.inflight) { this.dirty = true; return; }
        const f = App.frame, g = App.gen, size = this.size();
        if (this.cache.has(this.key(f, size))) {
            this.show(this.cache.get(this.key(f, size)), f, g);
            this.updateBounds();
            return;
        }
        this.inflight = true;
        try {
            const url = await this.frameUrl(f, size);
            if (f === App.frame) this.show(url, f, g);
        } catch (e) {
            App.status(e.message, true);
        }
        this.inflight = false;
        if (this.dirty || f !== App.frame || g !== App.gen) { this.dirty = false; this.request(); } else this.updateBounds();
    },

    remember(k, url) {
        this.cache.set(k, url);
        if (this.cache.size > 600) this.cache.delete(this.cache.keys().next().value);
    },

    show(url, frame, gen) {
        this.img.src = url;
        this.shown = { frame, gen };
    },

    // The layers' boxes at the panel's frame, from renders of each clip alone.
    // A layer that shows nothing there gets its box from where it has settled,
    // drawn dashed.
    async updateBounds() {
        if (this.drag || this.playing) return;
        if (this.fast()) { this.drawSoon(); return; }
        const job = ++this.boundsJob, f = App.frame, g = App.gen;
        const order = [...App.layers].sort((a, b) => (App.selected.has(b.key) ? 1 : 0) - (App.selected.has(a.key) ? 1 : 0));
        for (const l of order) {
            if (job !== this.boundsJob) return;
            let b = null, est = false;
            try {
                b = await App.call('bounds', { uid: l.uid, frame: f });
                if (!b) {
                    const sf = App.settledFrame([l]);
                    if (sf !== f) b = await App.call('bounds', { uid: l.uid, frame: sf });
                    est = true;
                }
            } catch (e) { /* the box is a convenience */ }
            if (job !== this.boundsJob || g !== App.gen || f !== App.frame) return;
            App.bounds.set(l.key, b ? Object.assign(b, { estimated: est }) : null);
            this.draw();
        }
    },

    // A box for a layer, even without a render: around its centre.
    box(l) {
        const b = App.bounds.get(l.key);
        if (b) return b;
        const c = l.values.textCenter || [0.5, 0.5];
        const hh = (l.values.textSize || 0.1) * 0.6, hw = Math.min(0.45, hh * 2.5 * (App.info ? App.info.height / App.info.width : 0.5625) * Math.max(4, App.label(l).length) / 4);
        return { x1: c[0] - hw, x2: c[0] + hw, y1: 1 - c[1] - hh, y2: 1 - c[1] + hh, estimated: true };
    },

    // The column a layer's lines wrap in, as frame fractions across: Wrap
    // Width wide, placed by the anchor (left: from the position, right: to
    // it, centre: around it). With no wrap, the text's own width there.
    wrapColumn(l) {
        const v = l.values, b = this.box(l);
        const w = v.textWrap > 0 ? v.textWrap : b.x2 - b.x1;
        const cx = (v.textCenter || [0.5, 0.5])[0], ah = v.textAnchorH ?? 1;
        const x1 = ah === 0 ? cx : ah === 2 ? cx - w : cx - w / 2;
        return { x1, x2: x1 + w, wraps: v.textWrap > 0 };
    },

    // A side of a selected layer's wrap column under p (within a few px):
    // { l, side } or null. Dragging it sets the wrap width.
    wrapSideAt(p) {
        const padX = 6 / this.rect.w, padY = 4 / this.rect.h;
        for (const l of [...App.selectedLayers()].sort((a, b) => b.track - a.track)) {
            const b = this.box(l), c = this.wrapColumn(l);
            if (p.y < b.y1 - padY || p.y > b.y2 + padY) continue;
            // A side inside the text (a word longer than the wrap) takes only
            // its grip, so the rest of the text still moves it.
            const onGrip = Math.abs(p.y - (b.y1 + b.y2) / 2) <= 10 / this.rect.h;
            if (Math.abs(p.x - c.x1) <= padX && (onGrip || c.x1 <= b.x1 + padX)) return { l, side: 'left' };
            if (Math.abs(p.x - c.x2) <= padX && (onGrip || c.x2 >= b.x2 - padX)) return { l, side: 'right' };
        }
        return null;
    },

    // A pointer event on the canvas, in canvas px.
    toPx(e) {
        const r = this.canvas.getBoundingClientRect();
        return { x: e.clientX - r.left, y: e.clientY - r.top };
    },

    toFrac(e) {
        const r = this.canvas.getBoundingClientRect();
        return { x: (e.clientX - r.left - this.rect.x) / this.rect.w, y: (e.clientY - r.top - this.rect.y) / this.rect.h };
    },

    hit(p) {
        const pad = 6 / this.rect.w;
        const byTop = [...App.layers].sort((a, b) => b.track - a.track);
        // Selected layers first, so a click inside a selection drags it.
        for (const pass of [true, false]) {
            for (const l of byTop) {
                if (App.selected.has(l.key) !== pass) continue;
                const b = this.box(l);
                if (p.x >= b.x1 - pad && p.x <= b.x2 + pad && p.y >= b.y1 - pad && p.y <= b.y2 + pad) return l;
            }
        }
        return null;
    },

    down(e) {
        if (e.button !== 0 || !App.info) return;
        // A ruler: a new guide, dragged out of it.
        const q = this.toPx(e);
        const axis = Overlays.hitRuler(q.x, q.y);
        if (axis) {
            this.canvas.setPointerCapture(e.pointerId);
            const g = { axis, at: Overlays.guideAt(axis, q.x, q.y, this.rect, e.altKey) };
            this.drag = { kind: 'guide', g };
            this.draw();
            return;
        }
        if (!App.layers.length) {
            const g = Overlays.hitGuide(q.x, q.y, this.rect);
            if (g) { this.canvas.setPointerCapture(e.pointerId); this.drag = { kind: 'guide', g }; }
            return;
        }
        this.canvas.setPointerCapture(e.pointerId);
        const p = this.toFrac(e);
        // The Sequencer (Quick Apply): a click cues the element under it. Off
        // an element, a click selects the title under it; nothing is dragged.
        if (TA_SEQUENCER.on) {
            const sh = TA_SEQUENCER.hitAt(p);
            if (sh) { TA_SEQUENCER.click(sh); return; }
            const l = this.hit(p);
            if (l && !App.selected.has(l.key)) App.select([l.key]);
            return;
        }
        const corner = this.handleAt(p);
        if (corner) {
            const sel = App.selectedLayers();
            const u = this.union(sel);
            const c0 = { x: corner.x, y: corner.y };
            this.drag = {
                kind: 'scale', p0: p, moved: false, corner: c0, union: u,
                fromCentre: e.altKey,
                origin: new Map(sel.map((s) => [s.key, {
                    center: (s.values.textCenter || [0.5, 0.5]).slice(),
                    size: s.values.textSize || 0.1,
                    wrap: s.values.textWrap || 0,
                }])),
                boxes: new Map(sel.map((s) => [s.key, Object.assign({}, this.box(s))])),
                s: 1, begun: false, inflight: false, pending: false, final: false,
            };
            return;
        }
        // A side of the wrap column (the text's own sides, when it does not
        // wrap yet): the wrap width. The side opposite stays put (Alt: both
        // sides move, about the middle).
        const ws = this.wrapSideAt(p);
        if (ws) {
            const col = this.wrapColumn(ws.l);
            this.drag = {
                kind: 'wrap', key: ws.l.key, col, p0: p, moved: false, side: ws.side, alt: e.altKey,
                center: (ws.l.values.textCenter || [0.5, 0.5]).slice(), wrap: ws.l.values.textWrap || 0, ah: ws.l.values.textAnchorH ?? 1,
                origin: new Map(), begun: false, inflight: false, pending: false, final: false,
            };
            this.draw();
            return;
        }
        if (this.anchorHandleAt(p)) {
            const sel = App.selectedLayers();
            this.drag = {
                kind: 'scale', anchor: true, p0: p, moved: false, union: this.union(sel),
                origin: new Map(sel.map((s) => [s.key, {
                    center: (s.values.textCenter || [0.5, 0.5]).slice(),
                    size: s.values.textSize || 0.1,
                    wrap: s.values.textWrap || 0,
                }])),
                boxes: new Map(sel.map((s) => [s.key, Object.assign({}, this.box(s))])),
                s: 1, begun: false, inflight: false, pending: false, final: false,
            };
            return;
        }
        const l = this.hit(p);
        const add = e.shiftKey || e.metaKey;
        if (l) {
            if (add) App.select([l.key], 'toggle');
            else if (!App.selected.has(l.key)) App.select([l.key]);
            const sel = App.selectedLayers();
            if (!sel.length) return;
            this.drag = {
                kind: 'move', p0: p, moved: false, axis: null, hitKey: l.key, add,
                origin: new Map(sel.map((s) => [s.key, (s.values.textCenter || [0.5, 0.5]).slice()])),
                boxes: new Map(sel.map((s) => [s.key, Object.assign({}, this.box(s))])),
                dx: 0, dy: 0, begun: false, inflight: false, pending: false, final: false,
            };
        } else {
            // A guide, where no layer is: moved.
            const g = Overlays.hitGuide(q.x, q.y, this.rect);
            if (g) { this.drag = { kind: 'guide', g }; return; }
            this.drag = { kind: 'marquee', p0: p, p1: p, add, base: new Set(App.selected) };
        }
    },

    move(e) {
        const d = this.drag;
        const px = this.toPx(e);
        if (Overlays.rulers) { Overlays.hover = px; if (!d) this.draw(); }
        if (d && d.kind === 'guide') {
            d.g.at = Overlays.guideAt(d.g.axis, px.x, px.y, this.rect, e.altKey);
            this.draw();
            return;
        }
        if (!d || d.released) {
            const q = this.toFrac(e);
            const h = App.layers.length ? (this.handleAt(q) || this.anchorHandleAt(q)) : null;
            const l = !h && App.layers.length ? this.hit(q) : null;
            const ruler = !h && !l && Overlays.hitRuler(px.x, px.y);
            const g = !h && !l && !ruler && Overlays.hitGuide(px.x, px.y, this.rect);
            if (!h && App.selected.size && this.wrapSideAt(q)) { this.canvas.style.cursor = 'ew-resize'; return; }
            this.canvas.style.cursor = h ? h.cursor : l ? 'move' : ruler ? (ruler === 'x' ? 'ew-resize' : 'ns-resize') : g ? (g.axis === 'x' ? 'ew-resize' : 'ns-resize') : 'default';
            return;
        }
        const p = this.toFrac(e);
        if (d.kind === 'wrap') { this.wrapMove(d, p, e.altKey); return; }
        if (d.kind === 'scale') {
            if (d.anchor) this.anchorScaleMove(d, p, e.metaKey || e.ctrlKey);
            else this.scaleMove(d, p, e.altKey, e.metaKey || e.ctrlKey);
            return;
        }
        if (d.kind === 'marquee') {
            d.p1 = p;
            const x1 = Math.min(d.p0.x, p.x), x2 = Math.max(d.p0.x, p.x), y1 = Math.min(d.p0.y, p.y), y2 = Math.max(d.p0.y, p.y);
            const inside = App.layers.filter((l) => { const b = this.box(l); return b.x2 >= x1 && b.x1 <= x2 && b.y2 >= y1 && b.y1 <= y2; }).map((l) => l.key);
            App.selected = new Set(d.add ? [...d.base, ...inside] : inside);
            App.emit('selection');
            return;
        }
        let dx = p.x - d.p0.x, dy = p.y - d.p0.y;
        if (!d.moved && Math.hypot(dx * this.rect.w, dy * this.rect.h) < 3) return;
        d.moved = true;
        if (e.shiftKey) {
            if (!d.axis) d.axis = Math.abs(dx * this.rect.w) > Math.abs(dy * this.rect.h) ? 'x' : 'y';
            if (d.axis === 'x') dy = 0; else dx = 0;
        } else d.axis = null;
        [dx, dy] = this.snap(d, dx, dy, e.altKey);
        d.dx = dx; d.dy = dy;
        for (const [k, c] of d.origin) {
            const l = App.layer(k);
            if (l) l.values.textCenter = [c[0] + dx, c[1] - dy];
            const b = d.boxes.get(k);
            App.bounds.set(k, { x1: b.x1 + dx, x2: b.x2 + dx, y1: b.y1 + dy, y2: b.y2 + dy, estimated: b.estimated });
        }
        App.emit('values');
        this.dragWrite(false);
    },

    up(e) {
        const d = this.drag;
        if (!d || d.released) return;
        if (d.kind === 'guide') {
            const px = this.toPx(e);
            Overlays.dropGuide(d.g, px.x, px.y, this.rect);
            this.drag = null;
            this.draw();
            return;
        }
        if (d.kind === 'marquee') {
            if (Math.abs(d.p1.x - d.p0.x) * this.rect.w < 3 && Math.abs(d.p1.y - d.p0.y) * this.rect.h < 3 && !d.add) App.select([]);
            this.drag = null;
            this.draw();
            return;
        }
        this.guides = [];
        d.released = true;
        if (d.moved) this.dragWrite(true);
        else if (d.kind === 'wrap' && d.alt) {
            // Option-click on a wrap grip: wrapping off (one line per paragraph).
            this.drag = null;
            const l = App.layer(d.key);
            if (l && l.values.textWrap > 0) App.edit({ textWrap: 0 }, { keys: [d.key], label: 'Wrap off' });
        } else {
            // A click (no drag) on one of several selected layers picks it alone.
            this.drag = null;
            if (d.kind === 'move' && !d.add && App.selected.size > 1) App.select([d.hitKey]);
        }
        this.draw();
    },

    dbl(e) {
        if (TA_SEQUENCER.on) return;   // two quick clicks cue and uncue; no new text
        const p = this.toFrac(e);
        // On a wrap grip: nothing (Option-click is wrap off), not a new text.
        if (this.wrapSideAt(p)) return;
        const l = App.layers.length ? this.hit(p) : null;
        if (l) { this.editText(l); return; }
        const px = this.toPx(e);
        const g = Overlays.hitGuide(px.x, px.y, this.rect);
        if (g) { Overlays.editGuide(g); return; }
        // Empty space: a new text there.
        if (App.info && App.page !== 'other' && p.x >= 0 && p.x <= 1 && p.y >= 0 && p.y <= 1) addText(p);
    },

    // Editing a layer's text where it is: a box over the title, its text
    // selected, each character shown with its own styling. Enter keeps it
    // (Shift+Enter is a new line), Esc drops the typing, clicking away keeps
    // it. Over it, a bar: with all the text (or none) selected, the title's
    // font and weight; with part of it selected, that part's character
    // styling -- font, style, size, colour, tracking, baseline -- written as
    // it is changed.
    editText(l) {
        if (this.editor) this.editor.done(true);
        if (this.playing) this.playing = false;
        App.select([l.key]);
        const b = this.box(l), r = this.rect;
        const ed = document.createElement('div');
        ed.className = 'inlineEdit';
        ed.setAttribute('contenteditable', 'plaintext-only');
        // Typos are underlined by spell.js, not the browser: its own check
        // passes any word in capitals.
        ed.spellcheck = false;
        let spell = null;
        const cur = () => (App.layer(l.key) || l).values;
        const orig = String(l.values.textString || '');
        const px = Math.max(12, Math.min(40, (l.values.textSize || 0.1) * r.h * 0.8));
        const w = Math.max(160, (b.x2 - b.x1) * r.w + 24), lines = Math.max(1, orig.split('\n').length);
        const cx = r.x + (b.x1 + b.x2) / 2 * r.w, cy = r.y + (b.y1 + b.y2) / 2 * r.h;
        const tc = l.values.textColor;
        Object.assign(ed.style, {
            left: Math.max(4, Math.min(this.wrap.clientWidth - w - 4, cx - w / 2)) + 'px',
            top: Math.max(4, cy - (lines * px * 1.3 + 12) / 2) + 'px',
            width: w + 'px', minHeight: (px * 1.3 + 12) + 'px',
            fontSize: px + 'px',
            textAlign: ['left', 'center', 'right'][l.values.textJustify ?? 1] || 'center',
            color: Array.isArray(tc) ? TA_STYLES.css({ color: tc.join(' ') }).color : '#fff',
        });

        // The text and its styling, as code points; positions in the box.
        const cps = (x) => Array.from(x).length;
        const textOf = () => ed.textContent;
        // The styling for `text`: the title's, moved along with any typing.
        const perFor = (text) => {
            const v = cur(), was = String(v.textString || '');
            let st = v.textStyles || '';
            if (text !== was) st = st && TA_ENGINE.ready ? TA_ENGINE.restyle(was, text, st) : (cps(text) === cps(was) ? st : '');
            return TA_STYLES.parse(st, cps(text));
        };
        // One span per character; hl: [a, b) shown as picked.
        const paint = (text, per, hl) => {
            ed.textContent = '';
            Array.from(text).forEach((ch, i) => {
                const sp = document.createElement('span');
                sp.textContent = ch;
                Object.assign(sp.style, TA_STYLES.css(per[i]));
                if (hl && i >= hl[0] && i < hl[1]) sp.className = 'csel';
                ed.appendChild(sp);
            });
            ed.appendChild(document.createElement('br'));
            if (spell) spell.update();
        };
        const offsetOf = (node, off) => { const rg = document.createRange(); rg.selectNodeContents(ed); rg.setEnd(node, off); return cps(rg.toString()); };
        const selRange = () => {
            const s = window.getSelection();
            if (!s || !s.rangeCount || !ed.contains(s.anchorNode) || !ed.contains(s.focusNode)) return null;
            const a = offsetOf(s.anchorNode, s.anchorOffset), f = offsetOf(s.focusNode, s.focusOffset);
            return [Math.min(a, f), Math.max(a, f)];
        };
        const setSel = (a, z) => {
            const n = ed.childNodes.length - 1;
            const rg = document.createRange();
            rg.setStart(ed, Math.min(a, n));
            rg.setEnd(ed, Math.min(z, n));
            const s = window.getSelection();
            s.removeAllRanges();
            s.addRange(rg);
        };

        let range = null;        // [a, b): the characters picked, kept while the bar has focus
        const bar = this.fontBar(l, (v) => Object.assign(ed.style, {
            fontFamily: '"' + (v.fontFamily || 'Helvetica Neue') + '", -apple-system, sans-serif',
            fontWeight: /bold|black|heavy/i.test(v.fontStyle || '') ? '700' : /light|thin/i.test(v.fontStyle || '') ? '300' : '400',
            fontStyle: /italic|oblique/i.test(v.fontStyle || '') ? 'italic' : 'normal',
        }));
        const chars = this.charBar(l, {
            range: () => range,
            // Writes `fields` over the picked characters: the text goes too
            // when it has been typed in since.
            write: (fields, final) => {
                if (!range) return;
                const text = textOf(), v = cur(), vals = {};
                const per = TA_STYLES.apply(perFor(text), range[0], range[1] - 1, fields);
                if (text !== String(v.textString || '')) vals.textString = text;
                vals.textStyles = TA_STYLES.serialise(per);
                if (document.activeElement !== ed) paint(text, per, range);
                return vals;
            },
            per: () => perFor(textOf()),
        });
        bar.el.appendChild(chars.el);
        let mode = 'text';
        const place = () => {
            // Above the text, or below it at the top of the stage.
            const above = ed.offsetTop - bar.el.offsetHeight - 6;
            bar.el.style.top = (above >= 4 ? above : ed.offsetTop + ed.offsetHeight + 6) + 'px';
            bar.el.style.left = Math.max(4, Math.min(this.wrap.clientWidth - bar.el.offsetWidth - 4, ed.offsetLeft)) + 'px';
        };
        const setMode = (m) => {
            if (m === mode) { if (m === 'chars') chars.show(); return; }
            mode = m;
            bar.el.classList.toggle('chars', m === 'chars');
            if (m === 'chars') chars.show();
            place();
        };
        // Part of the text picked: its character styling; all or none: the title's font.
        const onSel = () => {
            if (document.activeElement !== ed) return;
            const rg = selRange();
            if (!rg) return;
            range = rg;
            const n = cps(textOf());
            setMode(rg[1] > rg[0] && !(rg[0] === 0 && rg[1] >= n) ? 'chars' : 'text');
        };
        document.addEventListener('selectionchange', onSel);

        let closed = false;
        const done = (keep) => {
            if (closed) return;
            closed = true;
            this.editor = null;
            window.removeEventListener('pointerdown', away, true);
            document.removeEventListener('selectionchange', onSel);
            spell.stop();
            const v = textOf();
            ed.remove();
            bar.el.remove();
            if (keep && v !== String(cur().textString || '')) App.edit({ textString: v }, { keys: [l.key], label: 'Edit text' });
        };
        ed.addEventListener('keydown', (e) => {
            e.stopPropagation();
            if (e.key === 'Escape') { e.preventDefault(); done(false); }
            else if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); done(true); }
            else if (e.key === 'Enter') { e.preventDefault(); insertPlain('\n'); }
        });
        // Typed-in text as a plain "\n" character: the browser's own line
        // break (a <div> or <br>) is not in textContent, so it would be lost.
        const insertPlain = (str) => {
            const s = window.getSelection();
            if (!s || !s.rangeCount || !ed.contains(s.getRangeAt(0).startContainer)) return;
            const rg = s.getRangeAt(0);
            rg.deleteContents();
            const sp = document.createElement('span');
            sp.textContent = str;
            rg.insertNode(sp);
            // A last <br> keeps a line break at the end visible (and the caret on it).
            if (!ed.lastChild || ed.lastChild.nodeName !== 'BR') ed.appendChild(document.createElement('br'));
            const after = document.createRange();
            after.setStartAfter(sp);
            after.collapse(true);
            s.removeAllRanges();
            s.addRange(after);
            ed.dispatchEvent(new Event('input', { bubbles: true }));
        };
        ed.addEventListener('paste', (e) => {
            const t = e.clipboardData && e.clipboardData.getData('text/plain');
            if (t == null) return;
            e.preventDefault();
            insertPlain(t.replace(/\r\n?/g, '\n'));
        });
        ed.addEventListener('input', place);
        // Leaving both the text and its bar, or a press anywhere else, keeps it.
        // (A menu or colour picker of the bar's that is open may take the
        // window's focus: not leaving.)
        const inside = (n) => n && (n === ed || ed.contains(n) || bar.el.contains(n));
        const away = (e) => { if (!inside(e.target)) done(true); };
        window.addEventListener('pointerdown', away, true);
        ed.addEventListener('blur', (e) => {
            if (!inside(e.relatedTarget)) { done(true); return; }
            // Into the bar: the picked characters stay lit.
            if (mode === 'chars' && range) paint(textOf(), perFor(textOf()), range);
        });
        ed.addEventListener('focus', () => { for (const sp of ed.querySelectorAll('.csel')) sp.classList.remove('csel'); });
        bar.el.addEventListener('focusout', (e) => { if (!inside(e.relatedTarget) && document.hasFocus()) done(true); });
        bar.el.addEventListener('keydown', (e) => {
            e.stopPropagation();
            if (e.key === 'Escape') { e.preventDefault(); ed.focus(); if (range) setSel(range[0], range[1]); }
        });
        bar.el.addEventListener('mousedown', (e) => { if (!['SELECT', 'INPUT'].includes(e.target.tagName)) e.preventDefault(); });
        paint(orig, perFor(orig), null);
        this.wrap.append(ed, bar.el);
        // A guess picked from a typo's menu goes in as if typed.
        spell = Spell.watch(ed, (rg, text) => {
            const s = window.getSelection();
            s.removeAllRanges();
            s.addRange(rg);
            insertPlain(text);
        });
        place();
        ed.focus();
        setSel(0, cps(orig));
        this.editor = { el: ed, done, key: l.key, bar };
    },

    // The bar over a text being edited: its font and its weight (the font's
    // styles), written as they are picked. look(values): shows them in the box.
    fontBar(l, look) {
        const el = document.createElement('div');
        el.className = 'fontBar';
        const grp = document.createElement('div');
        grp.className = 'lgrp';
        const fam = Object.assign(document.createElement('select'), { title: 'Font' });
        const sty = Object.assign(document.createElement('select'), { title: 'Weight and style' });
        const now = () => (App.layer(l.key) || l).values;
        for (const f of Inspector.desc('textFont').options || []) fam.add(new Option(f, f));
        grp.append(fam, sty);
        el.append(grp);
        fam.onchange = () => App.edit({ fontFamily: fam.value, fontStyle: sty.value || undefined }, { keys: [l.key], label: 'Font' });
        sty.onchange = () => App.edit({ fontFamily: now().fontFamily, fontStyle: sty.value }, { keys: [l.key], label: 'Font style' });
        const update = async () => {
            const v = now();
            look(v);
            if (v.fontFamily && ![...fam.options].some((o) => o.value === v.fontFamily)) fam.add(new Option(v.fontFamily, v.fontFamily));
            fam.value = v.fontFamily || '';
            const list = await Inspector.stylesOf(App.layer(l.key) || l);
            if (!list) return;
            sty.innerHTML = '';
            for (const x of list) sty.add(new Option(x, x));
            sty.value = now().fontStyle || '';
        };
        update();
        return { el, update };
    },

    // The character half of that bar, for part of the text picked: font,
    // style, size, colour, tracking and baseline of those characters. Each
    // change is written as it is made -- the fields changed since the
    // characters were picked, the others left as each character has them --
    // one undo step per finished change. io: range() the picked [a, b),
    // per() the styling now, write(fields, final) -> the values to write.
    charBar(l, io) {
        const el = document.createElement('div');
        el.className = 'cgrp';
        const mk = (tag, props) => Object.assign(document.createElement(tag), props);
        const count = mk('span', { className: 'ccount' });
        const font = mk('select', { title: 'Font of the picked characters' });
        font.add(new Option('Text font', ''));
        for (const f of Inspector.desc('textFont').options || []) font.add(new Option(f, f));
        const style = mk('input', { className: 'cstyle', placeholder: 'Style', title: 'Style of the picked characters: Bold, Italic…' });
        const list = mk('datalist', { id: 'cstyles' + Math.random().toString(36).slice(2) });
        style.setAttribute('list', list.id);
        const num = (title, step, ph, label) => {
            const w = mk('label', { className: 'cnum', title });
            const i = mk('input', { type: 'number', step, placeholder: ph });
            w.append(document.createTextNode(label), i);
            return [w, i];
        };
        let sizeMult = '';
        const sz = charSizeField(() => (App.layer(l.key) || l).values.textSize, (m, final) => { sizeMult = m; push('size', final); });
        const useCol = mk('input', { type: 'checkbox', title: 'Give the picked characters their own colour' });
        const col = mk('input', { type: 'color', title: 'Colour of the picked characters' });
        const [trackW, track] = num('Tracking: extra space after each picked character', 0.01, '0', '↔');
        const [baseW, base] = num('Baseline shift: up (+) or down (-)', 0.01, '0', '↕');
        const clear = mk('button', { textContent: '✕', title: 'Clear the picked characters\' styling' });
        el.append(count, font, style, list, sz.el, useCol, col, trackW, baseW, clear);

        const live = new LiveWriter('Character styling', [l.key]);
        let touched = new Set(), shownFor = '';
        const fill = () => {
            const rg = io.range();
            if (!rg) return;
            const f = io.per()[rg[0]] || {};
            const n = rg[1] - rg[0];
            count.textContent = n + (n === 1 ? ' char' : ' chars');
            font.value = f.font || '';
            if (f.font && font.value !== f.font) { font.add(new Option(f.font, f.font)); font.value = f.font; }
            style.value = f.style || '';
            sizeMult = f.size || '';
            sz.show(f.size);
            useCol.checked = !!f.color;
            const c = f.color ? f.color.split(' ').map(Number) : [1, 1, 1];
            col.value = toHex(c[0], c[1], c[2]);
            track.value = f.track || '';
            base.value = f.base || '';
            const fam = f.font || (App.layer(l.key) || l).values.fontFamily || '';
            list.innerHTML = '';
            for (const x of (TA_ENGINE.families && TA_ENGINE.families.get(fam)) || []) list.appendChild(new Option(x, x));
        };
        const values = () => {
            const [r, g, b] = fromHex(col.value);
            return {
                font: font.value, style: style.value, size: sizeMult,
                color: useCol.checked ? [r, g, b, 1].map((x) => Math.round(x * 1000) / 1000).join(' ') : null,
                track: track.value, base: base.value,
            };
        };
        const push = (name, final) => {
            touched.add(name);
            const all = values(), fields = {};
            for (const k of touched) fields[k] = all[k];
            const vals = io.write(fields, final);
            if (vals) live.send(vals, final);
        };
        const watch = (i, name) => {
            i.addEventListener('input', () => push(name, false));
            i.addEventListener('change', () => push(name, true));
            i.addEventListener('blur', () => releaseSoon(live));
        };
        watch(style, 'style'); watch(track, 'track'); watch(base, 'base');
        font.addEventListener('change', () => { push('font', true); fill(); });
        col.addEventListener('input', () => { useCol.checked = true; push('color', false); });
        col.addEventListener('change', () => { useCol.checked = true; push('color', true); });
        col.addEventListener('blur', () => releaseSoon(live));
        useCol.addEventListener('change', () => push('color', true));
        clear.onclick = () => {
            const vals = io.write({ font: null, style: null, size: null, color: null, track: null, base: null }, true);
            if (vals) App.edit(vals, { keys: [l.key], label: 'Clear character styling' });
            touched = new Set();
            fill();
        };
        return {
            el,
            // Newly picked characters: their styling in the fields, nothing touched yet.
            show() {
                const rg = io.range(), k = rg ? rg.join('-') : '';
                if (k === shownFor) return;
                shownFor = k;
                touched = new Set();
                fill();
            },
        };
    },

    // A Ctrl-drag of the wrap column's side: the new width, and the position
    // moved so the other side stays where it was (Alt: about the middle).
    wrapMove(d, p, alt) {
        const dx = p.x - d.p0.x;
        if (!d.moved && Math.abs(dx * this.rect.w) < 2) return;
        d.moved = true;
        const MIN = 0.02;
        let x1 = d.col.x1, x2 = d.col.x2;
        if (alt) {
            const mid = (x1 + x2) / 2, edge = (d.side === 'left' ? x1 : x2) + dx;
            const half = Math.max(MIN / 2, Math.abs(edge - mid));
            x1 = mid - half; x2 = mid + half;
        } else if (d.side === 'left') x1 = Math.min(x2 - MIN, x1 + dx);
        else x2 = Math.max(x1 + MIN, x2 + dx);
        const w = Math.min(1, x2 - x1);
        if (d.side === 'left' && !alt) x1 = x2 - w; else x2 = x1 + w;
        const cx = d.ah === 0 ? x1 : d.ah === 2 ? x2 : (x1 + x2) / 2;
        const r4 = (x) => Math.round(x * 10000) / 10000;
        d.values = { textWrap: r4(w), textCenter: [r4(cx), d.center[1]] };
        const l = App.layer(d.key);
        if (l) Object.assign(l.values, { textWrap: d.values.textWrap, textCenter: d.values.textCenter.slice() });
        App.emit('values');
        this.dragWrite(false);
    },

    // Writes the dragged centres: one undo step for the whole drag, one write
    // in flight, the latest position wins.
    dragWrite(final) {
        const d = this.drag;
        if (!d) return;
        if (d.inflight) { d.pending = true; if (final) d.final = true; return; }
        const undo = !d.begun ? (final ? 'both' : 'begin') : (final ? 'end' : 'none');
        d.begun = true;
        d.inflight = true;
        const perKey = d.kind === 'scale' ? this.scaleValues(d) : d.kind === 'wrap' ? { [d.key]: Object.assign({}, d.values) } : {};
        if (d.kind === 'move') for (const [k, c] of d.origin) perKey[k] = { textCenter: [c[0] + d.dx, c[1] - d.dy] };
        const before = d.kind === 'wrap' ? { [d.key]: { textWrap: d.wrap, textCenter: d.center.slice() } } : {};
        for (const [k, o] of d.origin) {
            before[k] = d.kind === 'scale' ? { textSize: o.size, textCenter: o.center.slice(), textWrap: o.wrap } : { textCenter: o.slice() };
        }
        App.edit(null, { perKey, undo, before, label: d.kind === 'scale' ? 'Scale text' : d.kind === 'wrap' ? 'Wrap width' : 'Move text' }).then(() => {
            d.inflight = false;
            if (final) { if (this.drag === d) this.drag = null; this.updateBounds(); return; }
            if (d.pending) { d.pending = false; const f = d.final; d.final = false; this.dragWrite(f); }
        });
    },

    // The box around several layers.
    union(layers) {
        let u = null;
        for (const l of layers) {
            const b = this.box(l);
            u = u ? { x1: Math.min(u.x1, b.x1), x2: Math.max(u.x2, b.x2), y1: Math.min(u.y1, b.y1), y2: Math.max(u.y2, b.y2) } : { x1: b.x1, x2: b.x2, y1: b.y1, y2: b.y2 };
        }
        return u;
    },

    // The selection's corner handles, in frame fractions (y down), each with
    // the corner opposite it.
    handles() {
        const sel = App.selectedLayers();
        if (!sel.length) return [];
        const u = this.union(sel);
        const px = 3.5 / this.rect.w, py = 3.5 / this.rect.h;
        const x1 = u.x1 - px, x2 = u.x2 + px, y1 = u.y1 - py, y2 = u.y2 + py;
        return [
            { x: x1, y: y1, ox: x2, oy: y2, cursor: 'nwse-resize' },
            { x: x2, y: y1, ox: x1, oy: y2, cursor: 'nesw-resize' },
            { x: x1, y: y2, ox: x2, oy: y1, cursor: 'nesw-resize' },
            { x: x2, y: y2, ox: x1, oy: y1, cursor: 'nwse-resize' },
        ];
    },

    handleAt(p) {
        const rx = 7 / this.rect.w, ry = 7 / this.rect.h;
        return this.handles().find((h) => Math.abs(p.x - h.x) <= rx && Math.abs(p.y - h.y) <= ry) || null;
    },

    // The resize handle in the middle of the selection: it scales every
    // selected title about its own anchor point (textCenter), so nothing
    // moves. Left out on a box too small to leave room to grab it to move.
    anchorHandle() {
        const sel = App.selectedLayers();
        if (!sel.length || this.playing) return null;
        const u = this.union(sel);
        if ((u.x2 - u.x1) * this.rect.w < 34 || (u.y2 - u.y1) * this.rect.h < 12) return null;
        return { x: (u.x1 + u.x2) / 2, y: (u.y1 + u.y2) / 2, cursor: 'nesw-resize' };
    },

    anchorHandleAt(p) {
        const h = this.anchorHandle();
        if (!h) return null;
        return Math.hypot((p.x - h.x) * this.rect.w, (p.y - h.y) * this.rect.h) <= 7 ? h : null;
    },

    // Dragging it: up or right is bigger, down or left smaller; half the
    // box's diagonal doubles the size. 100% snaps; Cmd scales freely.
    anchorScaleMove(d, p, off) {
        const W = this.rect.w, H = this.rect.h, u = d.union;
        const along = ((p.x - d.p0.x) * W - (p.y - d.p0.y) * H) / Math.SQRT2;
        const R = Math.max(20, Math.hypot((u.x2 - u.x1) * W, (u.y2 - u.y1) * H) / 2);
        let s = Math.max(0.05, Math.min(20, 1 + along / R));
        if (!d.moved && Math.abs(s - 1) * R < 3) return;
        if (!off && $('snap').checked && Math.abs(s - 1) * R <= 7) s = 1;
        d.moved = true;
        d.s = s;
        for (const [k, o] of d.origin) {
            const f = this.anchorOf(o);
            const l = App.layer(k);
            if (l) Object.assign(l.values, this.scaledValues(o, f, s));
            const b = d.boxes.get(k);
            App.bounds.set(k, {
                x1: f.x + (b.x1 - f.x) * s, x2: f.x + (b.x2 - f.x) * s,
                y1: f.y + (b.y1 - f.y) * s, y2: f.y + (b.y2 - f.y) * s, estimated: b.estimated,
            });
        }
        App.emit('values');
        this.dragWrite(false);
    },

    // A title's anchor point, y down: Center is where its anchor sits.
    anchorOf(o) {
        return { x: o.center[0], y: 1 - o.center[1] };
    },

    // Scaling: the corner follows the pointer along the box's diagonal, the
    // opposite corner stays put (Alt: the centre stays put). Text size, the
    // centres' distances from that point and any wrap width all scale by the
    // same factor, so a group of layers scales as one.
    scaleMove(d, p, alt, off) {
        const u = d.union;
        const fixed = alt ? { x: (u.x1 + u.x2) / 2, y: (u.y1 + u.y2) / 2 } : this.oppositeOf(d.corner, u);
        // Pixels, so the diagonal means the same on a wide frame.
        const W = this.rect.w, H = this.rect.h;
        const vx = (d.corner.x - fixed.x) * W, vy = (d.corner.y - fixed.y) * H;
        const qx = (p.x - fixed.x) * W, qy = (p.y - fixed.y) * H;
        const len2 = vx * vx + vy * vy;
        let s = len2 > 0 ? (qx * vx + qy * vy) / len2 : 1;
        s = Math.max(0.05, Math.min(20, s));
        if (!d.moved && Math.abs(s - 1) < 0.005) return;
        s = this.snapScale(d, fixed, s, off);
        d.moved = true;
        d.s = s;
        d.fixed = fixed;
        for (const [k, o] of d.origin) {
            const l = App.layer(k);
            const v = this.scaledValues(o, fixed, s);
            if (l) Object.assign(l.values, v);
            const b = d.boxes.get(k);
            App.bounds.set(k, {
                x1: fixed.x + (b.x1 - fixed.x) * s, x2: fixed.x + (b.x2 - fixed.x) * s,
                y1: fixed.y + (b.y1 - fixed.y) * s, y2: fixed.y + (b.y2 - fixed.y) * s, estimated: b.estimated,
            });
        }
        App.emit('values');
        this.dragWrite(false);
    },

    oppositeOf(corner, u) {
        return { x: Math.abs(corner.x - u.x1) < Math.abs(corner.x - u.x2) ? u.x2 : u.x1, y: Math.abs(corner.y - u.y1) < Math.abs(corner.y - u.y2) ? u.y2 : u.y1 };
    },

    scaledValues(o, fixed, s) {
        // textCenter is y up; fixed is y down.
        const cx = fixed.x + (o.center[0] - fixed.x) * s;
        const cyDown = fixed.y + ((1 - o.center[1]) - fixed.y) * s;
        const v = { textSize: o.size * s, textCenter: [cx, 1 - cyDown] };
        if (o.wrap > 0) v.textWrap = o.wrap * s;
        return v;
    },

    scaleValues(d) {
        const perKey = {};
        for (const [k, o] of d.origin) perKey[k] = this.scaledValues(o, d.anchor ? this.anchorOf(o) : d.fixed, d.s);
        return perKey;
    },

    // What a moving or scaling selection snaps to: the frame's centre and
    // edges, your guides, the lines of the overlays that show (thirds, safe
    // areas, platform zones), and the borders and centres of every other layer.
    snapLines(exclude) {
        const xs = [0.5, 0, 1], ys = [0.5, 0, 1];
        const o = Overlays.snapLines();
        xs.push(...o.xs); ys.push(...o.ys);
        for (const l of App.layers) {
            if (exclude.has(l.key)) continue;
            const b = this.box(l);
            xs.push(b.x1, b.x2, (b.x1 + b.x2) / 2);
            ys.push(b.y1, b.y2, (b.y1 + b.y2) / 2);
        }
        return { xs, ys };
    },

    // Snapping a scale: each edge of the selection that moves (one per axis
    // from a corner, both with Alt) is tried against the snap lines; the
    // nearest within reach sets the scale, since one factor moves them all.
    // 100% is a snap point too. Cmd scales freely.
    snapScale(d, fixed, s, off) {
        this.guides = [];
        if (off || !$('snap').checked) return s;
        const u = d.union, W = this.rect.w, H = this.rect.h, reach = 7;
        const { xs, ys } = this.snapLines(d.origin);
        let best = null;
        const tryAxis = (edges, lines, f, px, axis) => {
            for (const e of edges) {
                if (Math.abs(e - f) < 1e-6) continue;  // the edge that stays put
                const now = f + (e - f) * s;
                for (const c of lines) {
                    const dist = Math.abs(c - now) * px;
                    if (dist > reach) continue;
                    const ns = (c - f) / (e - f);
                    if (ns < 0.05) continue;
                    if (!best || dist < best.dist) best = { dist, s: ns, guide: { [axis]: c } };
                }
            }
        };
        tryAxis([u.x1, u.x2], xs, fixed.x, W, 'x');
        tryAxis([u.y1, u.y2], ys, fixed.y, H, 'y');
        // 100%: where the corner would be unscaled.
        const diag = Math.hypot((d.corner.x - fixed.x) * W, (d.corner.y - fixed.y) * H);
        const d1 = Math.abs(s - 1) * diag;
        if (d1 <= reach && (!best || d1 < best.dist)) best = { dist: d1, s: 1, guide: null, unit: true };
        if (!best) return s;
        // Show every line the snapped box now sits on, not only the one that won.
        const ns = best.s;
        const on = (edges, lines, f, px, axis) => {
            for (const e of edges) {
                if (Math.abs(e - f) < 1e-6) continue;
                const at = f + (e - f) * ns;
                for (const c of lines) if (Math.abs(c - at) * px < 0.75) this.guides.push({ [axis]: c });
            }
        };
        on([u.x1, u.x2], xs, fixed.x, W, 'x');
        on([u.y1, u.y2], ys, fixed.y, H, 'y');
        d.unitSnap = !!best.unit;
        return ns;
    },

    // Snaps the moving selection's edges and centre to the frame's centre,
    // the safe areas and the other layers. Alt turns it off for one drag.
    snap(d, dx, dy, off) {
        this.guides = [];
        if (off || !$('snap').checked) return [dx, dy];
        let u = null;
        for (const b of d.boxes.values()) u = u ? { x1: Math.min(u.x1, b.x1), x2: Math.max(u.x2, b.x2), y1: Math.min(u.y1, b.y1), y2: Math.max(u.y2, b.y2) } : Object.assign({}, b);
        if (!u) return [dx, dy];
        const { xs, ys } = this.snapLines(d.origin);
        const tx = 7 / this.rect.w, ty = 7 / this.rect.h;
        const best = (edges, cands, t) => {
            let bestD = null, line = null;
            for (const e of edges) for (const c of cands) {
                const diff = c - e;
                if (Math.abs(diff) <= t && (bestD === null || Math.abs(diff) < Math.abs(bestD))) { bestD = diff; line = c; }
            }
            return [bestD, line];
        };
        if (d.axis !== 'y') {
            const [sx, lx] = best([u.x1 + dx, u.x2 + dx, (u.x1 + u.x2) / 2 + dx], xs, tx);
            if (sx !== null) { dx += sx; this.guides.push({ x: lx }); }
        }
        if (d.axis !== 'x') {
            const [sy, ly] = best([u.y1 + dy, u.y2 + dy, (u.y1 + u.y2) / 2 + dy], ys, ty);
            if (sy !== null) { dy += sy; this.guides.push({ y: ly }); }
        }
        return [dx, dy];
    },

    nudge(dxPx, dyPx) {
        const sel = App.selectedLayers();
        if (!sel.length || !App.info) return;
        const dx = dxPx / App.info.width, dy = dyPx / App.info.height;
        const perKey = {};
        for (const l of sel) {
            const c = l.values.textCenter || [0.5, 0.5];
            perKey[l.key] = { textCenter: [c[0] + dx, c[1] - dy] };
            const b = App.bounds.get(l.key);
            if (b) App.bounds.set(l.key, Object.assign({}, b, { x1: b.x1 + dx, x2: b.x2 + dx, y1: b.y1 + dy, y2: b.y2 + dy }));
        }
        App.edit(null, { perKey, label: 'Nudge text' });
    },

    align(how) {
        const sel = App.selectedLayers();
        if (!sel.length) return;
        const boxes = sel.map((l) => ({ l, b: this.box(l) }));
        // With each other (the selection's box), each with the frame, or as
        // a group: the selection's box with the frame, every layer moved by
        // the same amount. One layer always lines up with the frame.
        const mode = sel.length === 1 ? 'frame' : App.alignMode();
        const frame = { x1: 0, y1: 0, x2: 1, y2: 1 };
        const union = boxes.reduce((u, { b }) => ({ x1: Math.min(u.x1, b.x1), x2: Math.max(u.x2, b.x2), y1: Math.min(u.y1, b.y1), y2: Math.max(u.y2, b.y2) }),
            { x1: Infinity, y1: Infinity, x2: -Infinity, y2: -Infinity });
        const ref = mode === 'sel' ? union : frame;
        const moves = new Map();
        if (how === 'dh' || how === 'dv') {
            if (sel.length < 3) { App.status('Distributing needs three or more layers'); return; }
            const h = how === 'dh';
            const s = [...boxes].sort((a, b) => (h ? a.b.x1 + a.b.x2 - b.b.x1 - b.b.x2 : a.b.y1 + a.b.y2 - b.b.y1 - b.b.y2));
            const lo = h ? s[0].b.x1 : s[0].b.y1, hi = h ? s[s.length - 1].b.x2 : s[s.length - 1].b.y2;
            const total = s.reduce((t, { b }) => t + (h ? b.x2 - b.x1 : b.y2 - b.y1), 0);
            const gap = (hi - lo - total) / (s.length - 1);
            let at = lo;
            for (const { l, b } of s) {
                const d = at - (h ? b.x1 : b.y1);
                moves.set(l.key, h ? [d, 0] : [0, d]);
                at += (h ? b.x2 - b.x1 : b.y2 - b.y1) + gap;
            }
        } else {
            for (const { l, b: own } of boxes) {
                const b = mode === 'group' ? union : own;
                const d = {
                    left: [ref.x1 - b.x1, 0], right: [ref.x2 - b.x2, 0], hcenter: [(ref.x1 + ref.x2 - b.x1 - b.x2) / 2, 0],
                    top: [0, ref.y1 - b.y1], bottom: [0, ref.y2 - b.y2], vcenter: [0, (ref.y1 + ref.y2 - b.y1 - b.y2) / 2],
                }[how];
                moves.set(l.key, d);
            }
        }
        const perKey = {};
        for (const [k, [dx, dy]] of moves) {
            const l = App.layer(k);
            const c = l.values.textCenter || [0.5, 0.5];
            perKey[k] = { textCenter: [c[0] + dx, c[1] - dy] };
            const b = App.bounds.get(k);
            if (b) App.bounds.set(k, Object.assign({}, b, { x1: b.x1 + dx, x2: b.x2 + dx, y1: b.y1 + dy, y2: b.y2 + dy }));
        }
        App.edit(null, { perKey, label: 'Align text' });
    },

    draw() {
        // The selection bar follows the selection, and hides while dragging.
        if (typeof SelBar !== 'undefined') queueMicrotask(() => SelBar.place());   // eslint-disable-line no-undef
        const c = this.ctx, r = this.rect;
        c.clearRect(0, 0, this.canvas.width, this.canvas.height);
        if (!App.info) return;
        const X = (x) => r.x + x * r.w, Y = (y) => r.y + y * r.h;
        c.lineWidth = 1;
        Overlays.drawOverlays(c, r);
        const showAll = $('boxes').checked;
        for (const l of App.layers) {
            const sel = App.selected.has(l.key);
            if (!sel && !showAll) continue;
            const b = this.box(l);
            c.setLineDash(b.estimated ? [5, 4] : []);
            c.strokeStyle = sel ? '#e8743b' : 'rgba(255,255,255,0.35)';
            c.lineWidth = sel ? 1.5 : 1;
            c.strokeRect(X(b.x1) - 3.5, Y(b.y1) - 3.5, (b.x2 - b.x1) * r.w + 7, (b.y2 - b.y1) * r.h + 7);
            c.setLineDash([]);
            if (sel) {
                const ct = l.values.textCenter || [0.5, 0.5];
                const cx = X(ct[0]), cy = Y(1 - ct[1]);
                c.strokeStyle = '#e8743b';
                c.beginPath(); c.moveTo(cx - 6, cy); c.lineTo(cx + 6, cy); c.moveTo(cx, cy - 6); c.lineTo(cx, cy + 6); c.stroke();
                c.fillStyle = 'rgba(232,116,59,0.9)';
                c.font = '11px -apple-system, sans-serif';
                c.fillText(App.trackLabel(l), X(b.x1) - 3, Y(b.y1) - 7);
            }
        }
        // Typos, underlined where they sit.
        Spell.draw(c, X, Y, r.h);
        // The wrap column of each selected layer that wraps (and of the one a
        // Ctrl-drag is changing): its two sides, dashed, with the width.
        if (!this.playing && !TA_SEQUENCER.on) {
            const dw = this.drag && this.drag.kind === 'wrap' ? this.drag : null;
            for (const l of App.selectedLayers()) {
                const col = this.wrapColumn(l), b = this.box(l);
                c.save();
                c.fillStyle = '#c38bff';
                // The grips: drag one to set the wrap width.
                for (const x of [col.x1, col.x2]) c.fillRect(Math.round(X(x)) - 2, Y((b.y1 + b.y2) / 2) - 7, 5, 14);
                if (!(l.values.textWrap > 0) && !(dw && dw.key === l.key)) { c.restore(); continue; }
                const y1 = Y(b.y1) - 18, y2 = Y(b.y2) + 18;
                c.fillStyle = 'rgba(195,139,255,0.08)';
                c.fillRect(X(col.x1), y1, X(col.x2) - X(col.x1), y2 - y1);
                c.strokeStyle = '#c38bff';
                c.lineWidth = 2;
                c.setLineDash([7, 4]);
                c.beginPath();
                for (const x of [col.x1, col.x2]) { c.moveTo(Math.round(X(x)) + 0.5, y1); c.lineTo(Math.round(X(x)) + 0.5, y2); }
                c.stroke();
                c.setLineDash([]);
                c.fillStyle = '#c38bff';
                if (dw && dw.key === l.key) {
                    c.font = '11px -apple-system, sans-serif';
                    c.textAlign = 'center';
                    c.fillText('Wrap ' + (Math.round((l.values.textWrap || 0) * 1000) / 10) + '%', X((col.x1 + col.x2) / 2), y1 - 4);
                }
                c.restore();
            }
        }
        if (App.selected.size && !this.playing && !TA_SEQUENCER.on) {
            const u = this.union(App.selectedLayers());
            if (App.selected.size > 1) {
                c.strokeStyle = 'rgba(232,116,59,0.5)';
                c.setLineDash([2, 3]);
                c.strokeRect(X(u.x1) - 3.5, Y(u.y1) - 3.5, (u.x2 - u.x1) * r.w + 7, (u.y2 - u.y1) * r.h + 7);
                c.setLineDash([]);
            }
            for (const h of this.handles()) {
                c.fillStyle = '#ffffff';
                c.strokeStyle = '#e8743b';
                c.lineWidth = 1.5;
                c.fillRect(X(h.x) - 4, Y(h.y) - 4, 8, 8);
                c.strokeRect(X(h.x) - 4, Y(h.y) - 4, 8, 8);
            }
            // The resize-in-place handle: a ring with a diagonal double arrow.
            const ah = this.anchorHandle();
            if (ah) {
                const hx = X(ah.x), hy = Y(ah.y);
                c.fillStyle = '#ffffff';
                c.strokeStyle = '#e8743b';
                c.lineWidth = 1.5;
                c.beginPath(); c.arc(hx, hy, 6.5, 0, Math.PI * 2); c.fill(); c.stroke();
                c.lineWidth = 1.2;
                c.beginPath();
                c.moveTo(hx - 3, hy + 3); c.lineTo(hx + 3, hy - 3);
                c.moveTo(hx + 3, hy - 3); c.lineTo(hx + 0.5, hy - 3); c.moveTo(hx + 3, hy - 3); c.lineTo(hx + 3, hy - 0.5);
                c.moveTo(hx - 3, hy + 3); c.lineTo(hx - 0.5, hy + 3); c.moveTo(hx - 3, hy + 3); c.lineTo(hx - 3, hy + 0.5);
                c.stroke();
            }
            const d = this.drag;
            if (d && d.kind === 'scale' && d.moved) {
                c.fillStyle = 'rgba(232,116,59,0.95)';
                c.font = '11px -apple-system, sans-serif';
                c.fillText(Math.round(d.s * 100) + '%', X(u.x2) + 8, Y(u.y2) + 14);
            }
        }
        c.strokeStyle = '#3dd6ff';
        c.lineWidth = 1;
        for (const g of this.guides) {
            c.beginPath();
            if (g.x !== undefined) { c.moveTo(X(g.x) + 0.5, r.y); c.lineTo(X(g.x) + 0.5, r.y + r.h); }
            else { c.moveTo(r.x, Y(g.y) + 0.5); c.lineTo(r.x + r.w, Y(g.y) + 0.5); }
            c.stroke();
        }
        const d = this.drag;
        Overlays.drawGuides(c, r, d && d.kind === 'guide' ? d.g : null);
        TA_SEQUENCER.draw(c, X, Y);
        if (d && d.kind === 'marquee') {
            c.strokeStyle = 'rgba(61,126,255,0.9)';
            c.fillStyle = 'rgba(61,126,255,0.12)';
            const x = X(Math.min(d.p0.x, d.p1.x)), y = Y(Math.min(d.p0.y, d.p1.y));
            const w = Math.abs(d.p1.x - d.p0.x) * r.w, h = Math.abs(d.p1.y - d.p0.y) * r.h;
            c.fillRect(x, y, w, h); c.strokeRect(x + 0.5, y + 0.5, w, h);
        }
        Overlays.drawRulers(c, r);
    },

    // Plays from the panel's frame, looping over the layers. The first pass
    // runs as fast as Resolve renders; after that the frames are cached.
    async togglePlay() {
        if (this.playing) { this.playing = false; return; }
        if (!App.layers.length) return;
        this.playing = true;
        $('play').textContent = '❚❚';
        const fps = App.info.fps, size = Math.min(this.size(), 960);
        const lo = App.rangeStart(), hi = App.rangeEnd();
        let f = App.frame >= hi - 1 ? lo : App.frame, due = performance.now();
        // With sound, the audio is the clock: the frame shown is the one the
        // sound has reached, and a frame Resolve is too slow for is skipped,
        // so picture and sound stay together. Without, every frame is shown
        // in turn and a slow first pass just runs slower.
        if (await Sound.prepare(lo, hi) && this.playing) {
            await this.playClocked(lo, hi, f, fps, size);
            Sound.stop();
            this.playing = false;
            $('play').textContent = '▶';
            this.request();
            return;
        }
        while (this.playing) {
            let put;
            try { put = await this.ready(f, size); } catch (e) { App.status(e.message, true); break; }
            const wait = due - performance.now();
            if (wait > 0) await new Promise((res) => setTimeout(res, wait));
            if (!this.playing) break;
            put();
            App.frame = f;
            if (!this.fast()) App.bounds.clear();
            App.emit('frame');
            due = Math.max(due + 1000 / fps, performance.now() - 1000 / fps);
            f = f + 1 >= hi ? lo : f + 1;
        }
        this.playing = false;
        $('play').textContent = '▶';
        this.request();
    },

    // Frames are kept per edit (gen), size and kind: the whole timeline, or
    // with Footage off the titles alone.
    key(f, size) { return (App.page === 'fusion' ? 'c' : App.showFootage ? 'f' : 't') + App.gen + ':' + f + ':' + size; },

    async frameUrl(f, size) {
        const k = this.key(f, size);
        let url = this.cache.get(k);
        if (url) return url;
        if (App.page === 'fusion' && App.layout && App.layout.clip) {
            // The layout's clip alone: its comp's output.
            const r = await App.call('clipFrame', { uid: App.layout.clip.uid, frame: f, max: size });
            url = 'data:image/jpeg;base64,' + r.data;
        } else if (App.showFootage) {
            const r = await App.call('frame', { frame: f, max: size });
            url = 'data:image/jpeg;base64,' + r.data;
        } else {
            // Only the titles that are on screen at f; none, and it is black.
            const uids = [...new Set(App.layers.filter((l) => f >= l.start && f < l.end).map((l) => l.uid))];
            url = uids.length ? await App.call('titlesFrame', { uids, frame: f, max: size }) : this.black(size);
        }
        this.remember(k, url);
        return url;
    },

    black(size) {
        if (this.blackUrl && this.blackSize === size) return this.blackUrl;
        const c = document.createElement('canvas');
        const ar = App.info ? App.info.width / App.info.height : 16 / 9;   // size is the long side
        c.width = ar >= 1 ? size : Math.round(size * ar);
        c.height = ar >= 1 ? Math.round(size / ar) : size;
        const g = c.getContext('2d');
        g.fillStyle = '#000';
        g.fillRect(0, 0, c.width, c.height);
        this.blackSize = size;
        this.blackUrl = c.toDataURL('image/jpeg', 0.8);
        return this.blackUrl;
    },

    async playClocked(lo, hi, f0, fps, size) {
        let t0 = performance.now(), from = f0, shown = -1;
        Sound.start(from, fps);
        while (this.playing) {
            let target = from + Math.floor((performance.now() - t0) / 1000 * fps);
            if (target >= hi) {
                // Round again from the start of the range, sound and all.
                from = lo; t0 = performance.now(); target = lo;
                Sound.start(lo, fps);
            }
            if (target === shown) {
                await new Promise((res) => setTimeout(res, Math.max(1, t0 + (target - from + 1) * 1000 / fps - performance.now())));
                continue;
            }
            let put;
            try { put = await this.ready(target, size); } catch (e) { App.status(e.message, true); break; }
            if (!this.playing) break;
            put();
            shown = target;
            App.frame = target;
            if (!this.fast()) App.bounds.clear();
            App.emit('frame');
        }
    },
};
