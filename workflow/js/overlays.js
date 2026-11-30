// What the stage draws over the frame to lay out against:
//
//  - Overlays: built-in grids and safe zones that cannot be edited -- the rule
//    of thirds, centre lines, title and action safe, and the short-form
//    platforms' safe zones. Any number can show at once, each in its colour.
//  - Rulers along the stage's top and left edges, in the timeline's pixels.
//  - Guides: your own lines, dragged out of a ruler. Drag one to move it,
//    back onto a ruler (or off the frame) to remove it, double-click it to
//    type its position. Kept per timeline. Lock them to leave them alone.
//
// With Snap on, a moving or scaling layer snaps to the guides and to the
// lines of every overlay that shows (Stage.snapLines), and a guide being
// dragged snaps to the frame, the overlays and the layers.
/* global App, $, Stage */

// The platforms' safe zones on a 1080 x 1920 (9:16) frame: what their own UI
// covers, as margins (px) and extra keep-out boxes [x1, y1, x2, y2]. None of
// them publish one exact spec for organic posts and guides disagree, so these
// are conservative current figures (late 2026), easy to change here:
//  - TikTok: TikTok's In-Feed ad safe-zone template (240 / 660 / 120 / 120)
//    and its button column on the right.
//  - Instagram Reels: the common organic figures (top ~250, bottom ~320), with
//    the button column on the right.
//  - Facebook Reels: as Instagram, with the taller caption area at the bottom.
//  - YouTube Shorts: Socialync's measured margins (288 / 672 / 48 / 192).
//  - Meta Ads Reels: Meta's own figures for Reels ads -- 14% top, 35%
//    bottom, 6% each side.
//  - Meta Ads Stories: Meta's figures for Stories ads -- 14% top and bottom.
const PLATFORMS = [
    { id: 'tiktok', name: 'TikTok', color: '#ff3b5c', top: 240, bottom: 660, left: 120, right: 120, boxes: [[900, 840, 1080, 1260]] },
    { id: 'reels', name: 'Instagram Reels', color: '#e1306c', top: 250, bottom: 320, left: 60, right: 120, boxes: [[930, 900, 1080, 1600]] },
    { id: 'fbreels', name: 'Facebook Reels', color: '#4b8bff', top: 250, bottom: 420, left: 60, right: 140, boxes: [[920, 860, 1080, 1500]] },
    { id: 'shorts', name: 'YouTube Shorts', color: '#ff5a36', top: 288, bottom: 672, left: 48, right: 192, boxes: [] },
    { id: 'metaReels', name: 'Meta Ads · Reels', color: '#21c8f6', top: 269, bottom: 672, left: 65, right: 65, boxes: [] },
    { id: 'metaStories', name: 'Meta Ads · Stories', color: '#9b7bff', top: 269, bottom: 269, left: 0, right: 0, boxes: [] },
];

const GRIDS = [
    { id: 'thirds', name: 'Rule of thirds' },
    { id: 'center', name: 'Centre lines' },
    { id: 'safe', name: 'Title & action safe' },
];

const RULER = 18;

const Overlays = {
    on: new Set(['safe']),
    rulers: false,
    showGuides: true,
    lockGuides: false,
    guides: [],              // [{ axis: 'x' | 'y', at: 0..1 }] of the frame
    guidesKey: null,
    hover: null,             // { x, y } pointer on the stage, for the rulers

    init() {
        try {
            const s = JSON.parse(localStorage.getItem('ta.overlays') || 'null');
            if (s) {
                this.on = new Set(s.on || []);
                this.rulers = !!s.rulers;
                this.showGuides = s.showGuides !== false;
                this.lockGuides = !!s.lockGuides;
            }
        } catch { /* defaults */ }
        this.buildMenus();
        App.on('layers', () => this.loadGuides());
    },

    save() {
        try { localStorage.setItem('ta.overlays', JSON.stringify({ on: [...this.on], rulers: this.rulers, showGuides: this.showGuides, lockGuides: this.lockGuides })); } catch { /* not kept */ }
    },

    // --- guides, kept per timeline ------------------------------------------
    loadGuides() {
        const k = 'ta.guides.' + (App.info ? App.info.uid : '');
        if (k === this.guidesKey) return;
        this.guidesKey = k;
        try { this.guides = JSON.parse(localStorage.getItem(k) || '[]'); } catch { this.guides = []; }
    },
    saveGuides() {
        this.loadGuides();
        try { localStorage.setItem(this.guidesKey, JSON.stringify(this.guides)); } catch { /* not kept */ }
    },

    // --- the two menus in the stage toolbar ---------------------------------
    buildMenus() {
        const ov = $('overlayMenu'), gd = $('guideMenu');
        if (ov) {
            const row = (o) => {
                const l = document.createElement('label');
                l.className = 'check';
                const i = Object.assign(document.createElement('input'), { type: 'checkbox', checked: this.on.has(o.id) });
                i.dataset.id = o.id;
                i.onchange = () => { if (i.checked) this.on.add(o.id); else this.on.delete(o.id); this.save(); this.label(); Stage.draw(); };
                const sw = document.createElement('span');
                sw.className = 'swatch';
                sw.style.background = o.color || 'rgba(255,255,255,0.7)';
                l.append(i, sw, document.createTextNode(' ' + o.name));
                return l;
            };
            ov.append(Object.assign(document.createElement('div'), { className: 'mhead', textContent: 'Grids' }));
            for (const g of GRIDS) ov.append(row(g));
            ov.append(Object.assign(document.createElement('div'), { className: 'mhead', textContent: 'Short-form safe zones (9:16)' }));
            for (const p of PLATFORMS) ov.append(row(p));
            const none = Object.assign(document.createElement('button'), { textContent: 'Hide all' });
            none.onclick = () => { this.on.clear(); for (const i of ov.querySelectorAll('input')) i.checked = false; this.save(); this.label(); Stage.draw(); };
            ov.append(Object.assign(document.createElement('div'), { className: 'mfoot dim', textContent: 'On a 16:9 timeline the zones sit on the centre 9:16 cut.' }), none);
        }
        if (gd) {
            const check = (name, key, after) => {
                const l = document.createElement('label');
                l.className = 'check';
                const i = Object.assign(document.createElement('input'), { type: 'checkbox', checked: this[key] });
                i.dataset.key = key;
                i.onchange = () => { this[key] = i.checked; this.save(); if (after) after(); Stage.draw(); };
                l.append(i, document.createTextNode(' ' + name));
                return l;
            };
            gd.append(check('Rulers', 'rulers', () => Stage.layout()), check('Show guides', 'showGuides'), check('Lock guides', 'lockGuides'));
            const clear = Object.assign(document.createElement('button'), { textContent: 'Clear guides' });
            clear.onclick = () => { this.loadGuides(); this.guides = []; this.saveGuides(); Stage.draw(); };
            gd.append(clear, Object.assign(document.createElement('div'), { className: 'mfoot dim', textContent: 'Drag from a ruler to add a guide. Drag it back to remove it; double-click it to type its position.' }));
        }
        for (const [btn, menu] of [['overlayBtn', ov], ['guideBtn', gd]]) {
            const b = $(btn);
            if (!b || !menu) continue;
            b.onclick = (e) => {
                e.stopPropagation();
                const open = menu.classList.contains('hidden');
                for (const m of document.querySelectorAll('.popover')) m.classList.add('hidden');
                if (open) {
                    // In step with what shows now.
                    for (const i of menu.querySelectorAll('input[data-id]')) i.checked = this.on.has(i.dataset.id);
                    for (const i of menu.querySelectorAll('input[data-key]')) i.checked = !!this[i.dataset.key];
                    const r = b.getBoundingClientRect();
                    Object.assign(menu.style, { left: r.left + 'px', top: (r.bottom + 4) + 'px' });
                    menu.classList.remove('hidden');
                }
            };
            menu.addEventListener('pointerdown', (e) => e.stopPropagation());
        }
        document.addEventListener('pointerdown', () => { for (const m of document.querySelectorAll('.popover')) m.classList.add('hidden'); });
        this.label();
    },

    label() {
        const b = $('overlayBtn');
        if (b) b.textContent = 'Overlays' + (this.on.size ? ' (' + this.on.size + ')' : '') + ' ▾';
    },

    // --- geometry ------------------------------------------------------------
    // Where a 9:16 platform frame sits on the stage (frame fractions): the
    // whole frame when the timeline is vertical, else its centre cut.
    cut() {
        const w = App.info ? App.info.width : 1920, h = App.info ? App.info.height : 1080;
        if (w / h <= 0.62) return { x: 0, y: 0, w: 1, h: 1, whole: true };
        const cw = (h * 9 / 16) / w;
        return { x: (1 - cw) / 2, y: 0, w: cw, h: 1, whole: false };
    },

    // A platform's safe box and keep-out boxes in frame fractions.
    zones(p) {
        const c = this.cut();
        const fx = (px) => c.x + px / 1080 * c.w, fy = (py) => c.y + py / 1920 * c.h;
        return {
            safe: { x1: fx(p.left), y1: fy(p.top), x2: fx(1080 - p.right), y2: fy(1920 - p.bottom) },
            boxes: p.boxes.map((b) => ({ x1: fx(b[0]), y1: fy(b[1]), x2: fx(b[2]), y2: fy(b[3]) })),
            cut: c,
        };
    },

    // Lines a layer can snap to: guides and the lines of the overlays that show.
    snapLines() {
        const xs = [], ys = [];
        if (this.on.has('thirds')) { xs.push(1 / 3, 2 / 3); ys.push(1 / 3, 2 / 3); }
        if (this.on.has('center')) { xs.push(0.5); ys.push(0.5); }
        if (this.on.has('safe')) { xs.push(0.05, 0.95, 0.035, 0.965); ys.push(0.05, 0.95, 0.035, 0.965); }
        for (const p of PLATFORMS) {
            if (!this.on.has(p.id)) continue;
            const z = this.zones(p);
            xs.push(z.safe.x1, z.safe.x2);
            ys.push(z.safe.y1, z.safe.y2);
            for (const b of z.boxes) { xs.push(b.x1); ys.push(b.y1); }
            if (!z.cut.whole) xs.push(z.cut.x, z.cut.x + z.cut.w);
        }
        if (this.showGuides) {
            this.loadGuides();
            for (const g of this.guides) (g.axis === 'x' ? xs : ys).push(g.at);
        }
        return { xs, ys };
    },

    // --- drawing -------------------------------------------------------------
    drawOverlays(c, r) {
        const X = (x) => r.x + x * r.w, Y = (y) => r.y + y * r.h;
        c.save();
        c.lineWidth = 1;
        if (this.on.has('safe')) {
            c.strokeStyle = 'rgba(255,255,255,0.16)';
            c.setLineDash([4, 4]);
            for (const m of [0.035, 0.05]) c.strokeRect(X(m) + 0.5, Y(m) + 0.5, r.w * (1 - 2 * m), r.h * (1 - 2 * m));
            c.setLineDash([]);
        }
        if (this.on.has('thirds')) {
            c.strokeStyle = 'rgba(255,255,255,0.35)';
            c.beginPath();
            for (const t of [1 / 3, 2 / 3]) {
                c.moveTo(Math.round(X(t)) + 0.5, r.y); c.lineTo(Math.round(X(t)) + 0.5, r.y + r.h);
                c.moveTo(r.x, Math.round(Y(t)) + 0.5); c.lineTo(r.x + r.w, Math.round(Y(t)) + 0.5);
            }
            c.stroke();
        }
        if (this.on.has('center')) {
            c.strokeStyle = 'rgba(255,255,255,0.28)';
            c.setLineDash([6, 4]);
            c.beginPath();
            c.moveTo(Math.round(X(0.5)) + 0.5, r.y); c.lineTo(Math.round(X(0.5)) + 0.5, r.y + r.h);
            c.moveTo(r.x, Math.round(Y(0.5)) + 0.5); c.lineTo(r.x + r.w, Math.round(Y(0.5)) + 0.5);
            c.stroke();
            c.setLineDash([]);
        }
        let cutDrawn = false;
        const shown = PLATFORMS.filter((p) => this.on.has(p.id));
        for (const p of shown) {
            if (!this.on.has(p.id)) continue;
            const z = this.zones(p);
            if (!z.cut.whole && !cutDrawn) {
                cutDrawn = true;
                c.fillStyle = 'rgba(0,0,0,0.35)';
                c.fillRect(r.x, r.y, X(z.cut.x) - r.x, r.h);
                c.fillRect(X(z.cut.x + z.cut.w), r.y, r.x + r.w - X(z.cut.x + z.cut.w), r.h);
                c.strokeStyle = 'rgba(255,255,255,0.4)';
                c.strokeRect(Math.round(X(z.cut.x)) + 0.5, r.y + 0.5, Math.round(z.cut.w * r.w), r.h - 1);
            }
            // What the app covers, lightly tinted; the safe box outlined.
            c.fillStyle = p.color + (shown.length > 1 ? '0d' : '18');
            const cx1 = X(z.cut.x), cx2 = X(z.cut.x + z.cut.w);
            const s = z.safe;
            c.fillRect(cx1, r.y, cx2 - cx1, Y(s.y1) - r.y);
            c.fillRect(cx1, Y(s.y2), cx2 - cx1, r.y + r.h - Y(s.y2));
            c.fillRect(cx1, Y(s.y1), X(s.x1) - cx1, Y(s.y2) - Y(s.y1));
            c.fillRect(X(s.x2), Y(s.y1), cx2 - X(s.x2), Y(s.y2) - Y(s.y1));
            for (const b of z.boxes) c.fillRect(X(b.x1), Y(b.y1), (b.x2 - b.x1) * r.w, (b.y2 - b.y1) * r.h);
            c.strokeStyle = p.color;
            c.globalAlpha = 0.85;
            c.strokeRect(Math.round(X(s.x1)) + 0.5, Math.round(Y(s.y1)) + 0.5, Math.round((s.x2 - s.x1) * r.w), Math.round((s.y2 - s.y1) * r.h));
            c.setLineDash([3, 3]);
            for (const b of z.boxes) c.strokeRect(Math.round(X(b.x1)) + 0.5, Math.round(Y(b.y1)) + 0.5, Math.round((b.x2 - b.x1) * r.w), Math.round((b.y2 - b.y1) * r.h));
            c.setLineDash([]);
            c.globalAlpha = 1;
        }
        // Which colour is which: beside the frame when there is room, else in
        // the shaded side of a 16:9 frame, else in its top-left corner.
        if (shown.length) {
            c.font = '10px -apple-system, sans-serif';
            const tw = Math.max(...shown.map((p) => c.measureText(p.name).width)) + 16;
            const cut = this.cut();
            let x, y = r.y + 4;
            if (r.x - tw - 6 >= (this.rulers ? 18 : 0)) x = r.x - tw - 6;
            else if (!cut.whole && cut.x * r.w >= tw + 8) x = r.x + 4;
            else x = r.x + 4;
            c.fillStyle = 'rgba(0,0,0,0.55)';
            c.fillRect(x - 3, y - 2, tw + 4, shown.length * 13 + 4);
            shown.forEach((p, i) => {
                c.fillStyle = p.color;
                c.fillRect(x + 1, y + 3 + i * 13, 8, 8);
                c.fillStyle = '#e6e6ea';
                c.fillText(p.name, x + 13, y + 11 + i * 13);
            });
        }
        c.restore();
    },

    drawGuides(c, r, dragging) {
        if (!this.showGuides && !dragging) return;
        this.loadGuides();
        const X = (x) => r.x + x * r.w, Y = (y) => r.y + y * r.h;
        const W = c.canvas.width / (window.devicePixelRatio || 1), H = c.canvas.height / (window.devicePixelRatio || 1);
        c.save();
        c.lineWidth = 1;
        const line = (g, color) => {
            c.strokeStyle = color;
            c.beginPath();
            if (g.axis === 'x') { const x = Math.round(X(g.at)) + 0.5; c.moveTo(x, 0); c.lineTo(x, H); }
            else { const y = Math.round(Y(g.at)) + 0.5; c.moveTo(0, y); c.lineTo(W, y); }
            c.stroke();
        };
        if (this.showGuides) for (const g of this.guides) if (g !== dragging) line(g, this.lockGuides ? 'rgba(0,200,255,0.45)' : 'rgba(0,200,255,0.8)');
        if (dragging) {
            line(dragging, '#00e0ff');
            const px = Math.round(dragging.at * (dragging.axis === 'x' ? App.info.width : App.info.height));
            c.fillStyle = '#00e0ff';
            c.font = '11px Menlo, monospace';
            if (dragging.axis === 'x') c.fillText(px + ' px', X(dragging.at) + 5, (this.rulers ? RULER : 0) + 14);
            else c.fillText(px + ' px', (this.rulers ? RULER : 0) + 6, Y(dragging.at) - 5);
        }
        c.restore();
    },

    // Rulers along the top and left of the stage, in timeline pixels, with
    // the pointer marked on each.
    drawRulers(c, r) {
        if (!this.rulers || !App.info) return;
        const W = c.canvas.width / (window.devicePixelRatio || 1), H = c.canvas.height / (window.devicePixelRatio || 1);
        const pw = App.info.width, ph = App.info.height;
        const scale = r.w / pw;                          // screen px per timeline px
        const steps = [5, 10, 20, 25, 50, 100, 200, 250, 500, 1000, 2000];
        const major = steps.find((s) => s * scale >= 60) || 2000;
        const minor = major / (major % 25 === 0 ? 5 : 4);
        c.save();
        c.fillStyle = '#1c1c1f';
        c.fillRect(0, 0, W, RULER);
        c.fillRect(0, 0, RULER, H);
        c.strokeStyle = '#555';
        c.fillStyle = '#8b8b93';
        c.font = '9px Menlo, monospace';
        c.beginPath();
        for (let v = Math.floor(-r.x / scale / minor) * minor; r.x + v * scale < W; v += minor) {
            const x = Math.round(r.x + v * scale) + 0.5;
            if (x < RULER) continue;
            const isMajor = Math.abs(v % major) < 1e-6;
            c.moveTo(x, isMajor ? 4 : RULER - 5); c.lineTo(x, RULER);
            if (isMajor) c.fillText(String(Math.round(v)), x + 2, 10);
        }
        for (let v = Math.floor(-r.y / scale / minor) * minor; r.y + v * scale < H; v += minor) {
            const y = Math.round(r.y + v * scale) + 0.5;
            if (y < RULER) continue;
            const isMajor = Math.abs(v % major) < 1e-6;
            c.moveTo(isMajor ? 4 : RULER - 5, y); c.lineTo(RULER, y);
            if (isMajor) {
                c.save(); c.translate(10, y + 2); c.rotate(-Math.PI / 2); c.fillText(String(Math.round(v)), 0, 0); c.restore();
            }
        }
        c.stroke();
        c.strokeStyle = '#333';
        c.beginPath(); c.moveTo(0, RULER + 0.5); c.lineTo(W, RULER + 0.5); c.moveTo(RULER + 0.5, 0); c.lineTo(RULER + 0.5, H); c.stroke();
        // The frame's extent and the pointer, on both rulers.
        c.fillStyle = 'rgba(232,116,59,0.25)';
        c.fillRect(r.x, RULER - 3, r.w, 3);
        c.fillRect(RULER - 3, r.y, 3, r.h);
        if (this.hover) {
            c.strokeStyle = '#e8743b';
            c.beginPath();
            c.moveTo(Math.round(this.hover.x) + 0.5, 0); c.lineTo(Math.round(this.hover.x) + 0.5, RULER);
            c.moveTo(0, Math.round(this.hover.y) + 0.5); c.lineTo(RULER, Math.round(this.hover.y) + 0.5);
            c.stroke();
        }
        c.fillStyle = '#1c1c1f';
        c.fillRect(0, 0, RULER, RULER);
        c.restore();
    },

    // --- pointer --------------------------------------------------------------
    // What is under a stage point (canvas px): a ruler, or a guide.
    hitRuler(x, y) {
        if (!this.rulers) return null;
        if (y < RULER && x >= RULER) return 'y';      // the top ruler makes a horizontal guide
        if (x < RULER && y >= RULER) return 'x';      // the left ruler a vertical one
        return null;
    },
    hitGuide(x, y, r) {
        if (!this.showGuides || this.lockGuides) return null;
        this.loadGuides();
        let best = null, bd = 4;
        for (const g of this.guides) {
            const d = g.axis === 'x' ? Math.abs(r.x + g.at * r.w - x) : Math.abs(r.y + g.at * r.h - y);
            if (d <= bd) { bd = d; best = g; }
        }
        return best;
    },

    // Where a dragged guide goes (frame fraction), snapped with Snap on.
    guideAt(axis, x, y, r, off) {
        let at = axis === 'x' ? (x - r.x) / r.w : (y - r.y) / r.h;
        if (!off && $('snap').checked) {
            const px = axis === 'x' ? r.w : r.h;
            const own = Stage.snapLines(new Set());
            const lines = (axis === 'x' ? own.xs : own.ys);
            let best = null;
            for (const l of lines) {
                const d = Math.abs(l - at) * px;
                if (d <= 6 && (!best || d < best.d)) best = { d, l };
            }
            if (best) at = best.l;
        }
        // Whole timeline pixels.
        const n = axis === 'x' ? App.info.width : App.info.height;
        return Math.round(at * n) / n;
    },

    // Drops a dragged guide: kept on the frame, gone off it or on a ruler.
    dropGuide(g, x, y, r) {
        const off = g.axis === 'x' ? (x < r.x - 2 || x > r.x + r.w + 2 || (this.rulers && x < RULER)) : (y < r.y - 2 || y > r.y + r.h + 2 || (this.rulers && y < RULER));
        this.loadGuides();
        this.guides = this.guides.filter((o) => o !== g);
        if (!off) this.guides.push({ axis: g.axis, at: g.at });
        this.saveGuides();
        return !off;
    },

    async editGuide(g) {
        const n = g.axis === 'x' ? App.info.width : App.info.height;
        const v = await App.dialog((g.axis === 'x' ? 'Vertical' : 'Horizontal') + ' guide, in pixels from the ' + (g.axis === 'x' ? 'left' : 'top') + ' (empty or "x" removes it)', { kind: 'text', value: String(Math.round(g.at * n)) });
        if (v === null) return;
        this.loadGuides();
        const num = Number(String(v).trim());
        if (!String(v).trim() || /^x$/i.test(String(v).trim()) || !Number.isFinite(num)) this.guides = this.guides.filter((o) => o !== g);
        else g.at = Math.max(0, Math.min(1, num / n));
        this.saveGuides();
        Stage.draw();
    },
};
