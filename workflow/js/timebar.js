// The timing bar under the stage: one row per layer, its clip, its entrance
// and exit, and the panel's frame. Drag a clip to move it in time, its right
// edge to change its length, the ruler to scrub.
/* global App, $ */
const Timebar = {
    drag: null,

    init() {
        this.wrap = $('timebar');
        this.canvas = $('timeCanvas');
        this.ctx = this.canvas.getContext('2d');
        new ResizeObserver(() => this.layout()).observe(this.wrap);
        this.canvas.addEventListener('pointerdown', (e) => this.down(e));
        this.canvas.addEventListener('pointermove', (e) => this.move(e));
        this.canvas.addEventListener('pointerup', (e) => this.up(e));
        this.canvas.addEventListener('dblclick', (e) => this.dbl(e));
        for (const w of ['layers', 'selection', 'values', 'frame']) App.on(w, () => this.draw());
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

    geometry() {
        const lo = App.rangeStart(), hi = App.rangeEnd();
        const pad = Math.max(6, Math.round((hi - lo) * 0.04));
        const a = lo - pad, b = hi + pad;
        const left = 44, right = 10, ruler = 20;
        const rows = [...App.layers].sort((x, y) => y.track - x.track || x.start - y.start);
        const rowH = Math.max(12, Math.min(24, (this.H - ruler - 6) / Math.max(1, rows.length)));
        return {
            a, b, left, ruler, rowH, rows,
            x: (f) => left + (f - a) / (b - a) * (this.W - left - right),
            f: (x) => a + (x - left) / (this.W - left - right) * (b - a),
        };
    },

    draw() {
        const c = this.ctx;
        if (!c || !this.W) return;
        c.clearRect(0, 0, this.W, this.H);
        if (!App.layers.length) return;
        const g = this.geometry();
        const fps = App.info ? Math.round(App.info.fps) : 24;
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
        // Rows
        g.rows.forEach((l, i) => {
            const y = g.ruler + 3 + i * g.rowH, h = g.rowH - 3;
            const sel = App.selected.has(l.key);
            let s = l.start, e = l.end;
            if (this.drag && this.drag.kind === 'move' && this.drag.uids.has(l.uid)) { s += this.drag.df; e += this.drag.df; }
            if (this.drag && this.drag.kind === 'length' && this.drag.uid === l.uid) e = Math.max(s + 1, e + this.drag.df);
            if (this.drag && this.drag.kind === 'start' && this.drag.uid === l.uid) s = Math.min(e - 1, s + this.drag.df);
            c.fillStyle = '#8b8b93';
            c.font = '10px -apple-system, sans-serif';
            c.fillText('V' + l.track, 8, y + h / 2 + 3);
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
        });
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
        // The panel's frame
        const px = Math.round(g.x(App.frame)) + 0.5;
        c.strokeStyle = '#ff4d4d';
        c.beginPath(); c.moveTo(px, 0); c.lineTo(px, this.H); c.stroke();
        c.fillStyle = '#ff4d4d';
        c.beginPath(); c.moveTo(px - 5, 0); c.lineTo(px + 5, 0); c.lineTo(px, 7); c.fill();
    },

    at(e) {
        const r = this.canvas.getBoundingClientRect();
        const x = e.clientX - r.left, y = e.clientY - r.top;
        const g = this.geometry();
        if (y < g.ruler) return { g, x, y, ruler: true };
        const i = Math.floor((y - g.ruler - 3) / g.rowH);
        const l = g.rows[i];
        if (!l) return { g, x, y };
        const x1 = g.x(l.start), x2 = g.x(l.end);
        if (x >= x2 - 6 && x <= x2 + 3) return { g, x, y, l, edge: true };
        if (x >= x1 - 3 && x <= x1 + 6) return { g, x, y, l, edgeL: true };
        if (x >= x1 && x <= x2) return { g, x, y, l };
        return { g, x, y };
    },

    down(e) {
        if (!App.layers.length) return;
        this.canvas.setPointerCapture(e.pointerId);
        const h = this.at(e);
        if (h.l && h.edge) {
            this.drag = { kind: 'length', uid: h.l.uid, x0: h.x, df: 0, g: h.g, layer: h.l };
        } else if (h.l && h.edgeL) {
            this.drag = { kind: 'start', uid: h.l.uid, x0: h.x, df: 0, g: h.g, layer: h.l };
        } else if (h.l) {
            if (e.shiftKey || e.metaKey) App.select([h.l.key], 'toggle');
            else if (!App.selected.has(h.l.key)) App.select([h.l.key]);
            const uids = new Set(App.selectedLayers().map((l) => l.uid));
            this.drag = { kind: 'move', uids, x0: h.x, df: 0, g: h.g };
        } else {
            this.drag = { kind: 'scrub' };
            App.setFrame(h.g.f(h.x));
        }
    },

    move(e) {
        const d = this.drag;
        if (!d) {
            const h = App.layers.length ? this.at(e) : {};
            this.canvas.style.cursor = h.edge || h.edgeL ? 'ew-resize' : h.l ? 'grab' : 'default';
            return;
        }
        const h = this.at(e);
        if (d.kind === 'scrub') { App.setFrame(h.g.f(h.x)); return; }
        d.df = Math.round(d.g.f(h.x) - d.g.f(d.x0));
        this.draw();
    },

    async up() {
        const d = this.drag;
        this.drag = null;
        if (!d || d.kind === 'scrub' || !d.df) { this.draw(); return; }
        try {
            if (d.kind === 'length') {
                await App.call('length', { uid: d.uid, length: d.layer.end - d.layer.start + d.df });
            } else if (d.kind === 'start') {
                await App.call('trimStart', { uid: d.uid, start: d.layer.start + d.df });
            } else {
                // Moving right: the rightmost first, so clips don't bump into
                // each other on the way.
                const items = [...d.uids].map((u) => App.layers.find((l) => l.uid === u)).sort((a, b) => (d.df > 0 ? b.start - a.start : a.start - b.start));
                for (const l of items) await App.call('move', { uid: l.uid, start: l.start + d.df });
            }
        } catch (err) {
            App.status(err.message, true);
        }
        await App.reload();
    },

    dbl(e) {
        const h = this.at(e);
        if (h.l) App.setFrame(App.settledFrame([h.l]));
    },
};
