// The timing bar under the stage: one row per track, as in Resolve (the
// highest on top, V1 at the bottom, the rows sitting on the bar's bottom
// edge), each layer's clip in its track's row with its entrance and exit, and
// the panel's frame.
//
// Click a clip to select it (Shift or Cmd: add or take away), click empty
// space to select nothing, drag across empty space for a box selection. Drag
// a clip to move it in time, its right edge to change its length, its left
// edge to change its start: one of several selected takes the others along,
// and Alt staggers them. Drag the ruler to scrub. The grip above resizes
// the bar (double-click: fit every track); with more tracks than fit, the
// wheel scrolls the rows.
//
// The view stays where it is put, as in Resolve: the zoom slider below, a
// pinch or Cmd/Ctrl + wheel zoom about the panel's frame (the playhead), a
// sideways swipe, Shift + wheel or a middle-button drag pans, and Z (or Fit) fits the loaded
// layers. The panel's frame can go anywhere on the timeline; hold C and it
// follows the pointer over the bar. A load fits the
// first time, then keeps the zoom and centres on the new layers.
/* global App, $ */
const Timebar = {
    drag: null,
    scrollY: 0,          // how far the rows are scrolled up from the bottom (V1)
    view: null,          // { a, b }: the frames at the bar's two ends (null: fit)
    MIN_ROW: 18,
    MAX_ROW: 26,

    init() {
        this.wrap = $('timebar');
        this.canvas = $('timeCanvas');
        this.ctx = this.canvas.getContext('2d');
        try { const h = Number(localStorage.getItem('ta.timebarH')); if (h > 0) this.wrap.style.height = h + 'px'; } catch { /* default */ }
        if ($('fitView')) $('fitView').onclick = () => this.fit();
        this.slider = $('zoom');
        if (this.slider) {
            this.slider.addEventListener('input', () => this.zoomTo(this.spanOf(+this.slider.value)));
            this.slider.addEventListener('pointerdown', () => { this.sliding = true; });
            this.slider.addEventListener('pointerup', () => { this.sliding = false; });
        }
        new ResizeObserver(() => this.layout()).observe(this.wrap);
        this.canvas.addEventListener('pointerdown', (e) => this.down(e));
        this.canvas.addEventListener('pointermove', (e) => this.move(e));
        this.canvas.addEventListener('pointerup', (e) => this.up(e));
        this.canvas.addEventListener('dblclick', (e) => this.dbl(e));
        this.canvas.addEventListener('wheel', (e) => this.wheel(e), { passive: false });
        // Where the pointer is over the bar, for C (the playhead follows it).
        this.canvas.addEventListener('pointerleave', () => { this.hoverX = null; });
        // The middle button pans (as in Resolve), so no browser autoscroll.
        this.canvas.addEventListener('mousedown', (e) => { if (e.button === 1) e.preventDefault(); });
        this.canvas.addEventListener('auxclick', (e) => { if (e.button === 1) e.preventDefault(); });
        // Alt pressed or let go while the pointer rests.
        for (const w of ['keydown', 'keyup']) window.addEventListener(w, (e) => { if (e.key === 'Alt' && this.drag && this.drag.items) { this.drag.alt = w === 'keydown'; this.draw(); } });
        this.initGrip($('tbGrip'));
        for (const w of ['layers', 'selection', 'values', 'frame']) App.on(w, () => this.draw());
    },

    // The grip between the transport and the bar: drag to resize.
    initGrip(grip) {
        if (!grip) return;
        let d = null;
        grip.addEventListener('pointerdown', (e) => {
            grip.setPointerCapture(e.pointerId);
            d = { y0: e.clientY, h0: this.wrap.clientHeight };
        });
        grip.addEventListener('pointermove', (e) => { if (d) this.setHeight(d.h0 - (e.clientY - d.y0)); });
        grip.addEventListener('pointerup', () => { d = null; this.saveHeight(); });
        grip.addEventListener('dblclick', () => {
            const rows = this.rows().length || 1;
            this.setHeight(20 + 6 + rows * 22);
            this.saveHeight();
        });
    },

    setHeight(h) {
        const center = this.wrap.parentElement;
        const max = Math.max(80, center.clientHeight - 260);     // the stage keeps room
        this.wrap.style.height = Math.round(Math.max(60, Math.min(max, h))) + 'px';
    },

    saveHeight() {
        try { localStorage.setItem('ta.timebarH', String(this.wrap.clientHeight)); } catch { /* not kept */ }
    },

    layout() {
        const dpr = window.devicePixelRatio || 1;
        this.W = this.wrap.clientWidth;
        this.H = this.wrap.clientHeight;
        this.canvas.width = Math.round(this.W * dpr);
        this.canvas.height = Math.round(this.H * dpr);
        this.ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
        this.draw();
    },

    // One row per track that has a layer: [{ track, layers }], top down.
    rows() {
        const byTrack = new Map();
        for (const l of App.layers) {
            if (!byTrack.has(l.track)) byTrack.set(l.track, []);
            byTrack.get(l.track).push(l);
        }
        return [...byTrack.entries()].sort((x, y) => y[0] - x[0])
            .map(([track, layers]) => ({ track, layers: layers.sort((x, y) => x.start - y.start) }));
    },

    // The frames the bar spans when fitted to the layers.
    fitView() {
        const lo = App.rangeStart(), hi = App.rangeEnd();
        const pad = Math.max(6, Math.round((hi - lo) * 0.04));
        return { a: lo - pad, b: hi + pad };
    },

    // C held: the playhead follows the pointer over the bar (as in Resolve).
    skim(on) {
        this.skimming = on && App.layers.length > 0;
        if (this.skimming && this.hoverX != null) App.setFrame(this.geometry().f(this.hoverX));
    },

    // The view fitted to the loaded layers (Z).
    fit() {
        this.view = App.layers.length ? this.fitView() : null;
        this.draw();
    },

    // Zoom limits: a dozen frames up to the timeline and a little.
    spanLimits() {
        const t0 = App.info ? Math.min(App.info.start, App.rangeStart()) : App.rangeStart();
        const t1 = App.info ? Math.max(App.info.end, App.rangeEnd()) : App.rangeEnd();
        return { min: 12, max: Math.max(24, t1 - t0) * 1.2 };
    },

    // The slider (0..1000, right: closer) and the frames the bar spans.
    spanOf(v) {
        const { min, max } = this.spanLimits();
        return min * Math.pow(max / min, 1 - v / 1000);
    },
    sliderOf(span) {
        const { min, max } = this.spanLimits();
        return Math.round(1000 * (1 - Math.log(span / min) / Math.log(max / min)));
    },

    // Zooms to `span` frames, keeping the panel's frame where it is on the
    // bar (or the middle, when the frame is out of view).
    zoomTo(span) {
        if (!App.layers.length) return;
        if (!this.view) this.view = this.fitView();
        const v = this.view, old = v.b - v.a;
        const at = App.frame >= v.a && App.frame <= v.b ? App.frame : (v.a + v.b) / 2;
        const t = (at - v.a) / old;
        this.view = this.clampView({ a: at - span * t, b: at + span * (1 - t) });
        this.draw();
    },

    // After a load: the view centred on the new layers at the same zoom (the
    // first load fits). Edits and reloads leave the view alone.
    centerOnLayers() {
        if (!this.view || !App.layers.length) return;
        const span = this.view.b - this.view.a;
        const c = (App.rangeStart() + App.rangeEnd()) / 2;
        this.view = this.clampView({ a: c - span / 2, b: c + span / 2 });
    },

    // The Manual view, kept sensible: at least a dozen frames, at most the
    // timeline and a little, and not far off either end of it.
    clampView(v) {
        const t0 = App.info ? Math.min(App.info.start, App.rangeStart()) : App.rangeStart();
        const t1 = App.info ? Math.max(App.info.end, App.rangeEnd()) : App.rangeEnd();
        const total = Math.max(24, t1 - t0);
        let span = Math.max(12, Math.min(total * 1.2, v.b - v.a));
        let a = v.a;
        a = Math.max(t0 - span * 0.5, Math.min(t1 - span * 0.5, a));
        return { a, b: a + span };
    },

    geometry() {
        if (!this.view && App.layers.length) this.view = this.fitView();
        const { a, b } = this.view || this.fitView();
        const left = 44, right = 10, ruler = 20;
        const rows = this.rows();
        const view = Math.max(1, this.H - ruler - 6);
        const rowH = Math.max(this.MIN_ROW, Math.min(this.MAX_ROW, view / Math.max(1, rows.length)));
        const maxScroll = Math.max(0, rows.length * rowH - view);
        this.scrollY = Math.max(0, Math.min(maxScroll, this.scrollY));
        // Anchored to the bottom: spare room goes above the rows; scrolled,
        // `top` is how far the first row is above the view.
        const spare = Math.max(0, view - rows.length * rowH);
        const top = maxScroll - this.scrollY;
        return {
            a, b, left, right, ruler, rowH, rows, view, maxScroll, scroll: top,
            x: (f) => left + (f - a) / (b - a) * (this.W - left - right),
            f: (x) => a + (x - left) / (this.W - left - right) * (b - a),
            rowY: (i) => ruler + 3 + spare + i * rowH - top,
            rowAt: (y) => Math.floor((y - ruler - 3 - spare + top) / rowH),
        };
    },

    draw() {
        const c = this.ctx;
        if (!c || !this.W) return;
        c.clearRect(0, 0, this.W, this.H);
        if (!App.layers.length) return;
        const g = this.geometry();
        const fps = App.info ? Math.round(App.info.fps) : 24;
        // Rows, under the ruler.
        c.save();
        c.beginPath(); c.rect(0, g.ruler, this.W, this.H - g.ruler); c.clip();
        // Outside the timeline (Manual can show it): shaded. (A layout layer
        // may run past its clip, so only titles stretch this.)
        if (App.info) {
            c.fillStyle = 'rgba(0,0,0,0.35)';
            const titles = App.layers.filter((l) => !l.fusion);
            const end = Math.max(App.info.end, ...titles.map((l) => l.end));
            const xs = g.x(App.info.start), xe = g.x(end);
            if (xs > g.left) c.fillRect(g.left, g.ruler, xs - g.left, this.H - g.ruler);
            if (xe < this.W) c.fillRect(xe, g.ruler, this.W - xe, this.H - g.ruler);
        }
        g.rows.forEach((row, i) => {
            const y = g.rowY(i), h = g.rowH - 3;
            if (y + h < g.ruler || y > this.H) return;
            // A layout's row: lit only over its clip, so text running past
            // the clip's ends shows over the shade.
            const lc = row.layers && row.layers.find((l) => l.fusion && l.clipEnd != null);
            if (lc) {
                c.fillStyle = 'rgba(0,0,0,0.35)';
                const cs = Math.max(g.left, g.x(lc.clipStart)), ce = Math.min(this.W, g.x(lc.clipEnd));
                if (cs > g.left) c.fillRect(g.left, y - 1, cs - g.left, g.rowH);
                if (ce < this.W) c.fillRect(Math.max(g.left, ce), y - 1, this.W - Math.max(g.left, ce), g.rowH);
            }
            c.fillStyle = '#8b8b93';
            c.font = '10px -apple-system, sans-serif';
            c.fillText(row.layers && row.layers[0] ? App.trackLabel(row.layers[0]) : 'V' + row.track, 8, y + h / 2 + 3);
            for (const l of row.layers) this.drawClip(c, g, l, y, h);
        });
        // The box of a box selection.
        const d = this.drag;
        if (d && d.kind === 'marquee' && d.moved) {
            const x = Math.min(d.x0, d.x1), y = Math.min(d.y0, d.y1);
            c.fillStyle = 'rgba(232,116,59,0.12)';
            c.strokeStyle = 'rgba(232,116,59,0.8)';
            c.fillRect(x, y, Math.abs(d.x1 - d.x0), Math.abs(d.y1 - d.y0));
            c.strokeRect(x + 0.5, y + 0.5, Math.abs(d.x1 - d.x0), Math.abs(d.y1 - d.y0));
        }
        c.restore();
        // Ruler: a tick a second, a label every few.
        c.fillStyle = '#1e1e21';
        c.fillRect(0, 0, this.W, g.ruler);
        c.strokeStyle = '#444';
        c.fillStyle = '#8b8b93';
        c.font = '10px Menlo, monospace';
        const secs = (g.b - g.a) / fps;
        const every = secs > 60 ? 10 : secs > 20 ? 5 : secs > 8 ? 2 : 1;
        for (let f = Math.ceil(g.a / fps) * fps; f <= g.b; f += fps) {
            const x = Math.round(g.x(f)) + 0.5;
            c.beginPath(); c.moveTo(x, g.ruler - 6); c.lineTo(x, g.ruler); c.stroke();
            if ((f / fps) % every === 0) c.fillText(App.tc(f).slice(0, 8), x + 2, 12);
        }
        // A scroll bar when the rows do not all fit.
        if (g.maxScroll > 0) {
            const track = this.H - g.ruler - 4;
            const len = Math.max(16, track * g.view / (g.view + g.maxScroll));
            const top = g.ruler + 2 + (track - len) * (g.scroll / g.maxScroll);
            c.fillStyle = 'rgba(255,255,255,0.18)';
            c.fillRect(this.W - 5, top, 3, len);
        }
        // Resolve's playhead: where Place Layout puts a layout's first animation.
        if (App.resolveFrame !== null && App.resolveFrame >= g.a && App.resolveFrame <= g.b) {
            const rx = Math.round(g.x(App.resolveFrame)) + 0.5;
            c.strokeStyle = 'rgba(255,255,255,0.75)';
            c.setLineDash([3, 3]);
            c.beginPath(); c.moveTo(rx, g.ruler); c.lineTo(rx, this.H); c.stroke();
            c.setLineDash([]);
            c.fillStyle = 'rgba(255,255,255,0.85)';
            c.font = '9px -apple-system, sans-serif';
            c.fillText('Resolve', rx + 3, g.ruler + 9);
        }
        if (this.slider && !this.sliding) this.slider.value = this.sliderOf(g.b - g.a);
        // The panel's frame
        const px = Math.round(g.x(App.frame)) + 0.5;
        c.strokeStyle = '#ff4d4d';
        c.beginPath(); c.moveTo(px, 0); c.lineTo(px, this.H); c.stroke();
        c.fillStyle = '#ff4d4d';
        c.beginPath(); c.moveTo(px - 5, 0); c.lineTo(px + 5, 0); c.lineTo(px, 7); c.fill();
    },

    drawClip(c, g, l, y, h) {
        const sel = App.selected.has(l.key);
        let s = l.start, e = l.end;
        if (this.drag && this.drag.items) [s, e] = this.dragged(this.drag, l);
        const x1 = g.x(s), x2 = g.x(e);
        c.fillStyle = sel ? '#5a3a2a' : '#3a3a40';
        c.fillRect(x1, y, x2 - x1, h);
        const sp = App.spans(Object.assign({}, l, { start: s, end: e }));
        c.fillStyle = sel ? 'rgba(232,116,59,0.55)' : 'rgba(200,200,210,0.25)';
        if (sp.in) c.fillRect(g.x(sp.in[0]), y, Math.max(2, g.x(sp.in[1]) - g.x(sp.in[0])), h);
        if (sp.out) c.fillRect(g.x(sp.out[0]), y, Math.max(2, g.x(sp.out[1]) - g.x(sp.out[0])), h);
        c.strokeStyle = sel ? '#e8743b' : '#55555c';
        c.strokeRect(x1 + 0.5, y + 0.5, x2 - x1 - 1, h - 1);
        c.save();
        c.beginPath(); c.rect(x1, y, x2 - x1, h); c.clip();
        c.fillStyle = sel ? '#f2d2c2' : '#c8c8ce';
        c.font = (h > 16 ? 11 : 9) + 'px -apple-system, sans-serif';
        c.fillText(App.label(l), x1 + 5, y + h / 2 + 4);
        c.restore();
    },

    point(e) {
        const r = this.canvas.getBoundingClientRect();
        return { x: e.clientX - r.left, y: e.clientY - r.top };
    },

    at(e) {
        const { x, y } = this.point(e);
        const g = this.geometry();
        if (y < g.ruler) return { g, x, y, ruler: true };
        const row = g.rows[g.rowAt(y)];
        if (!row) return { g, x, y };
        // Edges first (they reach a little outside a clip), then bodies.
        for (const l of row.layers) {
            const x1 = g.x(l.start), x2 = g.x(l.end);
            if (x >= x2 - 6 && x <= x2 + 3) return { g, x, y, l, edge: true };
            if (x >= x1 - 3 && x <= x1 + 6) return { g, x, y, l, edgeL: true };
        }
        for (const l of row.layers) if (x >= g.x(l.start) && x <= g.x(l.end)) return { g, x, y, l };
        return { g, x, y };
    },

    // The layers a box (canvas pixels) touches.
    inBox(g, x0, y0, x1, y1) {
        const [xa, xb] = [Math.min(x0, x1), Math.max(x0, x1)];
        const [ya, yb] = [Math.min(y0, y1), Math.max(y0, y1)];
        const out = [];
        g.rows.forEach((row, i) => {
            const top = g.rowY(i), bottom = top + g.rowH - 3;
            if (bottom < ya || top > yb) return;
            for (const l of row.layers) if (g.x(l.end) >= xa && g.x(l.start) <= xb) out.push(l.key);
        });
        return out;
    },

    down(e) {
        if (!App.layers.length) return;
        this.canvas.setPointerCapture(e.pointerId);
        if (e.button === 1) {
            // Middle button held: drag the view about (time sideways, tracks up and down).
            const g = this.geometry();
            if (!this.view) this.view = this.fitView();
            const p = this.point(e);
            this.drag = { kind: 'pan', x0: p.x, y0: p.y, view: Object.assign({}, this.view), scroll0: this.scrollY, perPx: (g.b - g.a) / Math.max(1, this.W - g.left - g.right) };
            this.canvas.style.cursor = 'grabbing';
            return;
        }
        if (e.button !== 0) return;
        const h = this.at(e);
        const add = e.shiftKey || e.metaKey;
        if (h.ruler) {
            this.drag = { kind: 'scrub' };
            App.setFrame(h.g.f(h.x));
        } else if (h.l && h.edge) {
            this.drag = { kind: 'length', uid: h.l.uid, items: this.dragItems(h.l, 'length'), x0: h.x, df: 0, g: h.g };
        } else if (h.l && h.edgeL) {
            this.drag = { kind: 'start', uid: h.l.uid, items: this.dragItems(h.l, 'start'), x0: h.x, df: 0, g: h.g };
        } else if (h.l) {
            if (add) App.select([h.l.key], 'toggle');
            else if (!App.selected.has(h.l.key)) App.select([h.l.key]);
            // (Nothing, for a clip just taken out of the selection.)
            const items = App.selected.has(h.l.key) ? this.dragItems(h.l, 'move') : [];
            this.drag = { kind: 'move', uid: h.l.uid, items, x0: h.x, df: 0, g: h.g, hitKey: h.l.key, add };
        } else {
            this.drag = { kind: 'marquee', x0: h.x, y0: h.y, x1: h.x, y1: h.y, add, base: new Set(App.selected), moved: false };
        }
    },

    // What a drag of clip l, or of one of its edges, takes along: the selected
    // clips when it is one of them, in the order a stagger runs -- by the end
    // dragged, then upwards.
    dragItems(l, kind) {
        const sel = App.selected.has(l.key) ? App.selectedLayers() : [l];
        const items = [...new Map(sel.map((x) => [x.uid, x])).values()];
        const by = kind === 'length' ? (x) => x.end : (x) => x.start;
        return items.sort((a, b) => by(a) - by(b) || a.start - b.start || a.track - b.track);
    },

    // Where a drag puts clip l: [start, end]. With Alt, staggered: the clip
    // under the pointer goes with it, the first stays (the last, when the
    // first is the one dragged), and each between goes its share.
    dragged(d, l) {
        const n = d.items.length, i = d.items.findIndex((x) => x.uid === l.uid);
        if (i < 0) return [l.start, l.end];
        let df = d.df;
        if (d.alt && n > 1) {
            const at = d.items.findIndex((x) => x.uid === d.uid), still = at > 0 ? 0 : n - 1;
            df = Math.round(df * Math.abs(i - still) / Math.abs(at - still));
        }
        if (d.kind === 'length') return [l.start, Math.max(l.start + 1, l.end + df)];
        if (d.kind === 'start') return [Math.min(l.end - 1, l.start + df), l.end];
        return [l.start + df, l.end + df];
    },

    move(e) {
        this.hoverX = this.point(e).x;
        if (this.skimming) App.setFrame(this.geometry().f(this.hoverX));
        const d = this.drag;
        if (!d) {
            const h = App.layers.length ? this.at(e) : {};
            this.canvas.style.cursor = h.edge || h.edgeL ? 'ew-resize' : h.l ? 'grab' : h.ruler ? 'col-resize' : 'default';
            return;
        }
        if (d.kind === 'scrub') { const h = this.at(e); App.setFrame(h.g.f(h.x)); return; }
        if (d.kind === 'pan') {
            const p = this.point(e);
            const df = -(p.x - d.x0) * d.perPx;
            this.view = this.clampView({ a: d.view.a + df, b: d.view.b + df });
            this.scrollY = d.scroll0 + (p.y - d.y0);
            this.draw();
            return;
        }
        if (d.kind === 'marquee') {
            const p = this.point(e);
            d.x1 = p.x; d.y1 = p.y;
            if (Math.abs(d.x1 - d.x0) > 3 || Math.abs(d.y1 - d.y0) > 3) d.moved = true;
            if (d.moved) {
                const hits = this.inBox(this.geometry(), d.x0, d.y0, d.x1, d.y1);
                const next = d.add ? new Set([...d.base, ...hits]) : new Set(hits);
                const same = next.size === App.selected.size && [...next].every((k) => App.selected.has(k));
                if (!same) App.select([...next]);
            }
            this.draw();
            return;
        }
        const h = this.at(e);
        d.df = Math.round(d.g.f(h.x) - d.g.f(d.x0));
        d.alt = e.altKey;
        this.draw();
    },

    async up(e) {
        const d = this.drag;
        this.drag = null;
        if (d && d.items && e) d.alt = e.altKey;
        if (d && d.kind === 'pan') this.canvas.style.cursor = 'default';
        if (!d || d.kind === 'scrub' || d.kind === 'pan') { this.draw(); return; }
        if (d.kind === 'marquee') {
            // A click on empty space: nothing selected (Shift/Cmd keeps it).
            if (!d.moved && !d.add) App.select([]);
            this.draw();
            return;
        }
        if (!d.df) {
            // A click (no drag) on one of several selected layers picks it alone.
            if (d.kind === 'move' && !d.add && App.selected.size > 1) App.select([d.hitKey]);
            this.draw();
            return;
        }
        const label = (d.alt && d.items.length > 1 ? 'Stagger: ' : '') + (d.kind === 'length' ? 'Trim end' : d.kind === 'start' ? 'Trim start' : 'Move in time');
        const uids = d.items.map((l) => l.uid);
        const spans = new Map(d.items.map((l) => [l.uid, this.dragged(d, l)]));
        // All or nothing: not on each other, nor on a loaded title that stays.
        // (A layout's layers have a track each.)
        const clash = d.items.find((l) => !l.fusion && App.layers.some((o) => {
            if (o.uid === l.uid || o.fusion || o.track !== l.track) return false;
            const [s, e2] = spans.get(l.uid), [os, oe] = spans.get(o.uid) || [o.start, o.end];
            return s < oe && e2 > os;
        }));
        if (clash) { App.status('"' + App.label(clash) + '" would land on another title on V' + clash.track, true); this.draw(); return; }
        await App.clipEdit(label, uids, async () => {
            try {
                // Going right: the rightmost first, so clips don't bump into
                // each other on the way.
                const items = [...d.items].sort((a, b) => (d.df > 0 ? b.start - a.start : a.start - b.start));
                for (const l of items) {
                    const [s, e2] = spans.get(l.uid);
                    if (s === l.start && e2 === l.end) continue;
                    if (d.kind === 'length') await App.call('length', { uid: l.uid, length: e2 - s });
                    else if (d.kind === 'start') await App.call('trimStart', { uid: l.uid, start: s });
                    else await App.call('move', { uid: l.uid, start: s });
                }
            } catch (err) {
                App.status(err.message, true);
            }
        });
    },

    // A pinch or Cmd/Ctrl + wheel: zoom about the playhead. Sideways or Shift
    // + wheel: pan. Up and down: the rows.
    wheel(e) {
        if (!App.layers.length) return;
        const g = this.geometry();
        const zoom = e.ctrlKey || e.metaKey;
        const pan = !zoom && (e.shiftKey || Math.abs(e.deltaX) > Math.abs(e.deltaY));
        if (zoom || pan) {
            e.preventDefault();
            const v = this.view, span = v.b - v.a;
            if (zoom) {
                // About the playhead, as the slider does.
                const k = Math.exp(Math.max(-0.5, Math.min(0.5, e.deltaY * 0.01)));
                this.zoomTo(span * k);
                return;
            } else {
                const d = (e.shiftKey ? e.deltaY || e.deltaX : e.deltaX) / Math.max(1, this.W - g.left - g.right) * span;
                this.view = this.clampView({ a: v.a + d, b: v.b + d });
            }
            this.draw();
            return;
        }
        if (g.maxScroll <= 0 || !e.deltaY) return;
        e.preventDefault();
        this.scrollY = Math.max(0, Math.min(g.maxScroll, this.scrollY - e.deltaY));
        this.draw();
    },

    dbl(e) {
        const h = this.at(e);
        if (h.l) App.setFrame(App.settledFrame([h.l]));
    },

    // Trims each selected layer to the panel's frame: its start there with its
    // end kept (which 'start'), or its end there with its start kept ('end').
    async alignToFrame(which) {
        const sel = App.selectedLayers();
        if (!sel.length) { App.status('Select the layers to trim first'); return; }
        const f = App.frame;
        const failed = [];
        let done = 0;
        await App.clipEdit(which === 'end' ? 'End to Playhead' : 'Start to Playhead', sel.map((l) => l.uid), async () => {
            for (const l of sel) {
                const ok = which === 'end' ? f > l.start : f < l.end;
                if (!ok) { failed.push(App.label(l) + ': the playhead is ' + (which === 'end' ? 'before its start' : 'after its end')); continue; }
                if ((which === 'end' ? l.end : l.start) === f) continue;
                try {
                    if (which === 'end') await App.call('length', { uid: l.uid, length: f - l.start });
                    else await App.call('trimStart', { uid: l.uid, start: f });
                    done++;
                } catch (err) { failed.push(App.label(l) + ': ' + err.message); }
            }
        });
        if (failed.length) App.status('Could not trim ' + failed.join('; '), true);
        else App.status(done ? 'Trimmed ' + done + ' layer' + (done > 1 ? 's' : '') + ' so each ' + (which === 'end' ? 'ends' : 'starts') + ' at ' + App.tc(f) : 'Already there');
    },
};
