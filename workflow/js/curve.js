// The curve editor: the easing of one stage (entrance or exit), drawn with the
// plugin's own maths (easing.js), shaped by dragging.
//
//   - Pick a type; Custom has two bezier handles, Spring a bounce handle at its
//     first overshoot. Handles go past 0 and 1: that is anticipation and
//     overshoot. Shift snaps to a 0.05 grid.
//   - "Edit as curve" turns Smooth, Cubic Out and Back Out into the Custom
//     curve that is exactly the same shape, ready to change.
//   - Frame dots show where each frame of the layer's duration lands; the
//     speed line shows how fast it moves; the strip below plays the motion.
//   - Presets, and your own saved ones.
//
// The exit is drawn the way it plays: from settled (0) to gone (1), which is
// the entrance's curve turned end for end. Its Custom shape is the same
// four numbers as the entrance's -- the plugin has one custom curve.
/* global TA_EASING */
(function (root) {
    const E = TA_EASING;
    const TYPES = [
        [E.LINEAR, 'Linear'], [E.SMOOTH, 'Smooth'], [E.CUBIC_OUT, 'Cubic Out'],
        [E.BACK_OUT, 'Back Out'], [E.SPRING, 'Spring'], [E.CUSTOM, 'Custom'],
    ];
    // The built-in curves are cubics in t, so each is exactly a bezier whose x
    // handles sit at 1/3 and 2/3; the y handles come from the slopes at the ends.
    const AS_BEZIER = {
        [E.LINEAR]: [1 / 3, 1 / 3, 2 / 3, 2 / 3],
        [E.SMOOTH]: [1 / 3, 0, 2 / 3, 1],
        [E.CUBIC_OUT]: [1 / 3, 1, 2 / 3, 1],
        [E.BACK_OUT]: [1 / 3, (3 * 2.70158 - 2 * 1.70158) / 3, 2 / 3, 1],
    };
    const PRESETS = [
        ['Ease', E.CUSTOM, [0.25, 0.1, 0.25, 1]],
        ['Ease Out', E.CUSTOM, [0, 0, 0.58, 1]],
        ['Ease In-Out', E.CUSTOM, [0.42, 0, 0.58, 1]],
        ['Quart Out', E.CUSTOM, [0.25, 1, 0.5, 1]],
        ['Expo Out', E.CUSTOM, [0.16, 1, 0.3, 1]],
        ['Circ Out', E.CUSTOM, [0, 0.55, 0.45, 1]],
        ['Snap', E.CUSTOM, [0.9, 0, 0.1, 1]],
        ['Overshoot', E.CUSTOM, [0.34, 1.56, 0.64, 1]],
        ['Anticipate', E.CUSTOM, [0.68, -0.6, 0.32, 1.6]],
        ['Ease In', E.CUSTOM, [0.42, 0, 1, 1]],
        ['Soft Spring', E.SPRING, 0.1],
        ['Bouncy', E.SPRING, 0.3],
        ['Wobbly', E.SPRING, 0.55],
    ];
    const USER_KEY = 'ta.curvePresets';
    const PAD = { l: 30, r: 12, t: 12, b: 22 };
    const r3 = (v) => Math.round(v * 1000) / 1000;

    function userPresets() {
        try { return JSON.parse(localStorage.getItem(USER_KEY) || '[]'); } catch { return []; }
    }
    function saveUserPresets(list) {
        try { localStorage.setItem(USER_KEY, JSON.stringify(list)); } catch { /* per-viewer convenience */ }
    }

    class CurveEditor {
        // opts.stage: 'in' | 'out'
        // opts.get(): { type, b: { x1, y1, x2, y2, bounce }, duration, fps,
        //               progress (0..1 or null), mixed, linked }
        // opts.set(values, final): values in Text Animator inputs
        constructor(parent, opts) {
            this.opts = opts;
            this.stage = opts.stage;
            this.curve = E.curveFor(this.stage);
            this.drag = null;
            this.hover = null;
            this.range = null;
            this.showSpeed = true;
            this.showFrames = true;
            try {
                this.showSpeed = localStorage.getItem('ta.curveSpeed') !== '0';
                this.showFrames = localStorage.getItem('ta.curveFrames') !== '0';
            } catch { /* defaults */ }
            this.build(parent);
            this.state = opts.get();
            this.render();
            this.animate();
        }

        // ------------------------------------------------------------ the DOM
        build(parent) {
            const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text) e.textContent = text; return e; };
            this.root = el('div', 'curveEd');
            this.types = el('div', 'ctypes');
            this.typeBtns = TYPES.map(([t, name]) => {
                const b = el('button', null, name);
                b.onclick = () => this.setType(t);
                this.types.appendChild(b);
                return b;
            });
            this.note = el('div', 'cnote dim');
            this.canvas = el('canvas', 'cgraph');
            this.strip = el('canvas', 'cstrip');
            this.strip.title = 'The motion, played at the layer\'s duration';
            const opts = el('div', 'copts');
            const toggle = (label, key, prop) => {
                const l = el('label', 'check');
                const cb = Object.assign(document.createElement('input'), { type: 'checkbox', checked: this[prop] });
                cb.onchange = () => { this[prop] = cb.checked; try { localStorage.setItem(key, cb.checked ? '1' : '0'); } catch {} this.draw(); };
                l.append(cb, document.createTextNode(' ' + label));
                return l;
            };
            this.asCurve = el('button', 'small', 'Edit as curve');
            this.asCurve.title = 'Switch to Custom with exactly this shape, to change it from there';
            this.asCurve.onclick = () => {
                const s = this.state;
                const bz = AS_BEZIER[s.type];
                if (bz) this.write({ type: E.CUSTOM, x1: bz[0], y1: bz[1], x2: bz[2], y2: bz[3] }, true);
            };
            opts.append(toggle('Frames', 'ta.curveFrames', 'showFrames'), toggle('Speed', 'ta.curveSpeed', 'showSpeed'), this.asCurve);

            // Numbers: the four bezier values, or the bounce.
            this.nums = el('div', 'cnums');
            this.fields = {};
            for (const k of ['x1', 'y1', 'x2', 'y2']) {
                const w = el('label', 'cnum');
                const i = Object.assign(document.createElement('input'), { type: 'number', step: 0.01 });
                i.onchange = () => { const v = parseFloat(i.value); if (Number.isFinite(v)) this.write({ type: E.CUSTOM, [k]: v }, true); };
                w.append(document.createTextNode(k.toUpperCase() + ' '), i);
                this.fields[k] = i;
                this.nums.appendChild(w);
            }
            this.css = Object.assign(document.createElement('input'), { className: 'ccss', spellcheck: false, title: 'Paste a CSS cubic-bezier() here' });
            this.css.onchange = () => {
                const m = /(-?[\d.]+)\s*,\s*(-?[\d.]+)\s*,\s*(-?[\d.]+)\s*,\s*(-?[\d.]+)/.exec(this.css.value);
                if (m) this.write({ type: E.CUSTOM, x1: +m[1], y1: +m[2], x2: +m[3], y2: +m[4] }, true);
            };
            this.bounceRow = el('div', 'cbounce');
            this.bounceRange = Object.assign(document.createElement('input'), { type: 'range', min: 0, max: 0.8, step: 0.01 });
            this.bounceNum = Object.assign(document.createElement('input'), { type: 'number', min: 0, max: 0.95, step: 0.01 });
            this.bounceRange.oninput = () => { this.bounceNum.value = this.bounceRange.value; this.write({ bounce: +this.bounceRange.value }, false); };
            this.bounceRange.onchange = () => this.write({ bounce: +this.bounceRange.value }, true);
            this.bounceNum.onchange = () => { const v = parseFloat(this.bounceNum.value); if (Number.isFinite(v)) this.write({ bounce: v }, true); };
            this.bounceRow.append(el('span', 'dim', 'Bounce'), this.bounceRange, this.bounceNum);

            this.presetBox = el('div', 'cpresets');

            this.root.append(this.types, this.canvas, this.note, opts, this.nums, this.css, this.bounceRow, this.strip, this.presetBox);
            parent.appendChild(this.root);

            this.canvas.addEventListener('pointerdown', (e) => this.down(e));
            this.canvas.addEventListener('pointermove', (e) => this.move(e));
            this.canvas.addEventListener('pointerup', (e) => this.up(e));
            this.canvas.addEventListener('pointerleave', () => { if (!this.drag) { this.hover = null; this.draw(); } });
            this.canvas.addEventListener('dblclick', (e) => this.dbl(e));
            new ResizeObserver(() => this.draw()).observe(this.canvas);
        }

        // Called by the inspector when the layers' values change.
        update() {
            if (this.drag) return;
            this.state = this.opts.get();
            this.render();
        }

        busy() { return !!this.drag || this.root.contains(document.activeElement); }

        render() {
            const s = this.state;
            this.typeBtns.forEach((b, i) => b.classList.toggle('on', TYPES[i][0] === s.type));
            const custom = s.type === E.CUSTOM, spring = s.type === E.SPRING;
            this.nums.classList.toggle('hidden', !custom);
            this.css.classList.toggle('hidden', !custom);
            this.bounceRow.classList.toggle('hidden', !spring);
            this.asCurve.classList.toggle('hidden', !AS_BEZIER[s.type]);
            for (const k of ['x1', 'y1', 'x2', 'y2']) if (document.activeElement !== this.fields[k]) this.fields[k].value = r3(s.b[k]);
            if (document.activeElement !== this.css) this.css.value = `cubic-bezier(${r3(s.b.x1)}, ${r3(s.b.y1)}, ${r3(s.b.x2)}, ${r3(s.b.y2)})`;
            this.bounceRange.value = s.b.bounce;
            if (document.activeElement !== this.bounceNum) this.bounceNum.value = r3(s.b.bounce);
            const notes = [];
            if (s.linked) notes.push('The exit is linked to Anim In, so it plays the entrance\'s curve. Turn off Link to In to give it its own.');
            else if (s.mixed) notes.push('The selected layers differ: this shows the first. A change sets them all.');
            if (custom && s.sharedNote) notes.push(s.sharedNote);
            if (!custom && !spring && !notes.length) notes.push('Drag the curve, or press Edit as curve, to shape it.');
            this.note.textContent = notes.join(' ');
            this.root.classList.toggle('linked', !!s.linked);
            this.renderPresets();
            this.draw();
        }

        renderPresets() {
            const key = JSON.stringify(userPresets()) + this.stage;
            if (this.presetKey === key) { this.markPreset(); return; }
            this.presetKey = key;
            const box = this.presetBox;
            box.innerHTML = '';
            const all = PRESETS.map((p) => ({ name: p[0], type: p[1], v: p[2] })).concat(userPresets().map((p) => Object.assign({ user: true }, p)));
            for (const p of all) {
                const item = document.createElement('div');
                item.className = 'cpreset';
                item.title = p.name;
                const c = document.createElement('canvas');
                c.width = 104; c.height = 72;
                this.thumb(c, p);
                const n = document.createElement('div');
                n.textContent = p.name;
                item.append(c, n);
                item.onclick = () => {
                    if (p.type === E.SPRING) this.write({ type: E.SPRING, bounce: p.v }, true);
                    else this.write({ type: E.CUSTOM, x1: p.v[0], y1: p.v[1], x2: p.v[2], y2: p.v[3] }, true);
                };
                if (p.user) {
                    const x = document.createElement('span');
                    x.className = 'cdel';
                    x.textContent = '×';
                    x.title = 'Remove this preset';
                    x.onclick = (e) => { e.stopPropagation(); saveUserPresets(userPresets().filter((q) => q.name !== p.name)); this.renderPresets(); };
                    item.appendChild(x);
                }
                item.dataset.sig = this.sig(p.type, p.v);
                box.appendChild(item);
            }
            const save = document.createElement('div');
            save.className = 'cpreset csave';
            save.innerHTML = '<div class="plus">+</div><div>Save current</div>';
            save.title = 'Keep this curve as a preset';
            save.onclick = () => {
                const s = this.state;
                const list = userPresets();
                const name = 'My curve ' + (list.length + 1);
                list.push(s.type === E.SPRING ? { name, type: E.SPRING, v: s.b.bounce }
                    : s.type === E.CUSTOM ? { name, type: E.CUSTOM, v: [r3(s.b.x1), r3(s.b.y1), r3(s.b.x2), r3(s.b.y2)] }
                        : { name, type: E.CUSTOM, v: AS_BEZIER[s.type].map(r3) });
                saveUserPresets(list);
                this.renderPresets();
            };
            box.appendChild(save);
            this.markPreset();
        }

        sig(type, v) { return type === E.SPRING ? 's' + r3(v) : 'c' + (Array.isArray(v) ? v.map(r3).join(',') : ''); }

        markPreset() {
            const s = this.state;
            const cur = s.type === E.SPRING ? this.sig(E.SPRING, s.b.bounce) : s.type === E.CUSTOM ? this.sig(E.CUSTOM, [s.b.x1, s.b.y1, s.b.x2, s.b.y2]) : '';
            for (const it of this.presetBox.children) it.classList.toggle('on', !!cur && it.dataset.sig === cur);
        }

        thumb(c, p) {
            const g = c.getContext('2d');
            const b = p.type === E.SPRING ? { bounce: p.v } : { x1: p.v[0], y1: p.v[1], x2: p.v[2], y2: p.v[3] };
            const ys = [];
            for (let i = 0; i <= 60; i++) ys.push(this.curve(i / 60, p.type, b));
            const lo = Math.min(0, ...ys) - 0.08, hi = Math.max(1, ...ys) + 0.08;
            const X = (t) => 8 + t * (c.width - 16), Y = (v) => c.height - 6 - (v - lo) / (hi - lo) * (c.height - 12);
            g.strokeStyle = 'rgba(255,255,255,0.12)';
            g.beginPath(); g.moveTo(X(0), Y(0)); g.lineTo(X(1), Y(0)); g.moveTo(X(0), Y(1)); g.lineTo(X(1), Y(1)); g.stroke();
            g.strokeStyle = '#e8743b';
            g.lineWidth = 2.5;
            g.beginPath();
            ys.forEach((v, i) => { const x = X(i / 60), y = Y(v); if (i) g.lineTo(x, y); else g.moveTo(x, y); });
            g.stroke();
        }

        // ------------------------------------------------------------ writing
        // v: { type?, x1?, y1?, x2?, y2?, bounce? } -> Text Animator inputs.
        write(v, final) {
            const s = this.state;
            const vals = {};
            const typeKey = this.stage === 'out' ? 'outEasing' : 'easing';
            const bounceKey = this.stage === 'out' ? 'outSpringBounce' : 'springBounce';
            if (v.type !== undefined && v.type !== s.type) vals[typeKey] = v.type;
            for (const k of ['x1', 'y1', 'x2', 'y2']) if (v[k] !== undefined) vals['ease' + k.toUpperCase()] = k[0] === 'x' ? Math.min(1, Math.max(0, v[k])) : v[k];
            if (v.bounce !== undefined) vals[bounceKey] = Math.min(0.95, Math.max(0, v.bounce));
            // Local first, so the drawing follows the pointer.
            if (v.type !== undefined) s.type = v.type;
            for (const k of ['x1', 'y1', 'x2', 'y2']) if (vals['ease' + k.toUpperCase()] !== undefined) s.b[k] = vals['ease' + k.toUpperCase()];
            if (vals[bounceKey] !== undefined) s.b.bounce = vals[bounceKey];
            this.opts.set(vals, final);
            if (final && !this.drag) { this.state = this.opts.get(); }
            this.render();
        }

        setType(t) {
            if (t === this.state.type) return;
            // Switching to Custom from a built-in curve starts from that curve's
            // exact shape rather than an unrelated old one.
            if (t === E.CUSTOM && AS_BEZIER[this.state.type]) {
                const bz = AS_BEZIER[this.state.type];
                this.write({ type: t, x1: bz[0], y1: bz[1], x2: bz[2], y2: bz[3] }, true);
            } else this.write({ type: t }, true);
        }

        // ---------------------------------------------------------- geometry
        geom() {
            const c = this.canvas;
            const W = c.clientWidth, H = c.clientHeight;
            const s = this.state;
            if (!this.range || !this.drag) {
                let lo = 0, hi = 1;
                for (let i = 0; i <= 120; i++) { const v = this.curve(i / 120, s.type, s.b); lo = Math.min(lo, v); hi = Math.max(hi, v); }
                if (s.type === E.CUSTOM) for (const p of this.handlePoints()) { lo = Math.min(lo, p.y); hi = Math.max(hi, p.y); }
                const m = 0.1 * Math.max(1, hi - lo);
                this.range = [lo - m, hi + m];
            }
            const [lo, hi] = this.range;
            const w = W - PAD.l - PAD.r, h = H - PAD.t - PAD.b;
            return {
                W, H, w, h, lo, hi,
                X: (t) => PAD.l + t * w,
                Y: (v) => PAD.t + (hi - v) / (hi - lo) * h,
                T: (x) => (x - PAD.l) / w,
                V: (y) => hi - (y - PAD.t) / h * (hi - lo),
            };
        }

        // The handles as drawn: for the exit, turned end for end.
        handlePoints() {
            const b = this.state.b;
            if (this.stage === 'out') return [{ id: 'p2', x: 1 - b.x2, y: 1 - b.y2, ax: 1, ay: 1 }, { id: 'p1', x: 1 - b.x1, y: 1 - b.y1, ax: 0, ay: 0 }];
            return [{ id: 'p1', x: b.x1, y: b.y1, ax: 0, ay: 0 }, { id: 'p2', x: b.x2, y: b.y2, ax: 1, ay: 1 }];
        }

        springHandle() {
            const [t, v] = E.springPeak(this.state.b.bounce);
            return this.stage === 'out' ? { x: 1 - t, y: 1 - v } : { x: t, y: v };
        }

        hitTest(e) {
            const g = this.geom();
            const r = this.canvas.getBoundingClientRect();
            const px = e.clientX - r.left, py = e.clientY - r.top;
            const s = this.state;
            const near = (x, y) => Math.hypot(g.X(x) - px, g.Y(y) - py) <= 9;
            if (s.type === E.CUSTOM) for (const p of this.handlePoints()) if (near(p.x, p.y)) return { kind: 'bezier', id: p.id };
            if (s.type === E.SPRING) { const h = this.springHandle(); if (near(h.x, h.y)) return { kind: 'bounce' }; }
            return { kind: 'none', px, py, g };
        }

        // -------------------------------------------------------- interaction
        down(e) {
            if (this.state.linked || e.button !== 0) return;
            const h = this.hitTest(e);
            if (h.kind === 'none') {
                // A built-in curve: grabbing it turns it into its Custom twin,
                // with the nearer handle in hand.
                if (AS_BEZIER[this.state.type]) {
                    const bz = AS_BEZIER[this.state.type];
                    const t = h.g.T(h.px);
                    this.write({ type: E.CUSTOM, x1: bz[0], y1: bz[1], x2: bz[2], y2: bz[3] }, false);
                    const id = (this.stage === 'out' ? t > 0.5 : t < 0.5) ? 'p1' : 'p2';
                    this.drag = { kind: 'bezier', id, started: true };
                    this.canvas.setPointerCapture(e.pointerId);
                }
                return;
            }
            this.drag = Object.assign({ started: false }, h);
            // The view stays put during a drag (refitting under the pointer
            // fights it), so a bounce gets room up to its largest overshoot.
            if (h.kind === 'bounce') {
                const [lo, hi] = this.range;
                this.range = this.stage === 'out' ? [Math.min(lo, -1.05), hi] : [lo, Math.max(hi, 2.05)];
            }
            this.canvas.setPointerCapture(e.pointerId);
        }

        move(e) {
            const g = this.geom();
            const r = this.canvas.getBoundingClientRect();
            const px = e.clientX - r.left, py = e.clientY - r.top;
            if (!this.drag) {
                const h = this.state.linked ? { kind: 'none' } : this.hitTest(e);
                const hov = h.kind === 'bezier' ? h.id : h.kind === 'bounce' ? 'bounce' : null;
                this.canvas.style.cursor = hov ? 'grab' : (AS_BEZIER[this.state.type] && !this.state.linked ? 'crosshair' : 'default');
                if (hov !== this.hover) { this.hover = hov; this.draw(); }
                return;
            }
            const snap = (v) => (e.shiftKey ? Math.round(v / 0.05) * 0.05 : v);
            let t = snap(Math.min(1, Math.max(0, g.T(px))));
            let v = snap(Math.min(3, Math.max(-2, g.V(py))));
            const d = this.drag;
            d.started = true;
            if (d.kind === 'bezier') {
                // Back from what is drawn to the stored curve.
                if (this.stage === 'out') { t = 1 - t; v = 1 - v; }
                const k = d.id === 'p1' ? ['x1', 'y1'] : ['x2', 'y2'];
                this.write({ [k[0]]: t, [k[1]]: v }, false);
            } else if (d.kind === 'bounce') {
                const over = this.stage === 'out' ? -v : v - 1;
                this.write({ bounce: Math.min(0.95, Math.max(0, over)) }, false);
            }
        }

        up() {
            const d = this.drag;
            if (!d) return;
            this.drag = null;
            if (d.started) {
                const s = this.state;
                if (d.kind === 'bounce') this.write({ bounce: s.b.bounce }, true);
                else this.write({ x1: s.b.x1, y1: s.b.y1, x2: s.b.x2, y2: s.b.y2 }, true);
            }
            this.range = null;
            this.draw();
        }

        // Double-click a handle: back to where it would sit on the plain Ease.
        dbl(e) {
            const h = this.hitTest(e);
            if (h.kind === 'bezier') this.write(h.id === 'p1' ? { x1: 0.25, y1: 0.1 } : { x2: 0.25, y2: 1 }, true);
            else if (h.kind === 'bounce') this.write({ bounce: 0.25 }, true);
        }

        // ------------------------------------------------------------ drawing
        draw() {
            const c = this.canvas;
            const dpr = window.devicePixelRatio || 1;
            const W = c.clientWidth, H = c.clientHeight;
            if (!W || !H) return;
            if (c.width !== Math.round(W * dpr) || c.height !== Math.round(H * dpr)) { c.width = Math.round(W * dpr); c.height = Math.round(H * dpr); }
            const x = c.getContext('2d');
            x.setTransform(dpr, 0, 0, dpr, 0, 0);
            x.clearRect(0, 0, W, H);
            const g = this.geom();
            const s = this.state;
            const f = (t) => this.curve(t, s.type, s.b);

            // Grid: quarters of the time, and the 0 and 1 rails.
            x.fillStyle = '#151517';
            x.fillRect(PAD.l, PAD.t, g.w, g.h);
            x.strokeStyle = 'rgba(255,255,255,0.06)';
            x.lineWidth = 1;
            for (let i = 1; i < 4; i++) { const xx = Math.round(g.X(i / 4)) + 0.5; x.beginPath(); x.moveTo(xx, PAD.t); x.lineTo(xx, PAD.t + g.h); x.stroke(); }
            x.strokeStyle = 'rgba(255,255,255,0.22)';
            for (const v of [0, 1]) { const yy = Math.round(g.Y(v)) + 0.5; x.beginPath(); x.moveTo(PAD.l, yy); x.lineTo(PAD.l + g.w, yy); x.stroke(); }
            // Overshoot and anticipation zones, lightly tinted.
            x.fillStyle = 'rgba(232,116,59,0.05)';
            if (g.hi > 1) x.fillRect(PAD.l, PAD.t, g.w, g.Y(1) - PAD.t);
            if (g.lo < 0) x.fillRect(PAD.l, g.Y(0), g.w, PAD.t + g.h - g.Y(0));
            x.fillStyle = '#8b8b93';
            x.font = '10px -apple-system, sans-serif';
            x.textAlign = 'right';
            x.fillText(this.stage === 'out' ? 'gone' : '1', PAD.l - 5, g.Y(1) + 3);
            x.fillText(this.stage === 'out' ? 'still' : '0', PAD.l - 5, g.Y(0) + 3);
            x.textAlign = 'left';
            const dur = s.duration;
            x.fillText('0f', PAD.l, H - 6);
            x.textAlign = 'right';
            x.fillText(dur ? Math.round(dur * 10) / 10 + 'f' : 'end', PAD.l + g.w, H - 6);
            x.textAlign = 'left';

            // Linear, for comparison.
            x.strokeStyle = 'rgba(255,255,255,0.12)';
            x.setLineDash([3, 4]);
            x.beginPath(); x.moveTo(g.X(0), g.Y(0)); x.lineTo(g.X(1), g.Y(1)); x.stroke();
            x.setLineDash([]);

            // Speed: how fast it moves at each moment, scaled to the graph.
            const N = 240;
            if (this.showSpeed) {
                const sp = [];
                for (let i = 0; i <= N; i++) { const t = i / N, h = 1 / N; sp.push((f(Math.min(1, t + h)) - f(Math.max(0, t - h))) / ((Math.min(1, t + h) - Math.max(0, t - h)) || 1)); }
                const m = Math.max(1e-6, ...sp.map(Math.abs));
                x.strokeStyle = 'rgba(61,214,255,0.55)';
                x.lineWidth = 1.25;
                x.beginPath();
                sp.forEach((v, i) => { const xx = g.X(i / N), yy = PAD.t + g.h - Math.abs(v) / m * g.h * 0.92; if (i) x.lineTo(xx, yy); else x.moveTo(xx, yy); });
                x.stroke();
                x.fillStyle = 'rgba(61,214,255,0.75)';
                x.fillText('speed', PAD.l + 4, PAD.t + 11);
            }

            // The curve.
            x.strokeStyle = s.linked ? '#77777e' : '#e8743b';
            x.lineWidth = 2.25;
            x.beginPath();
            for (let i = 0; i <= N; i++) { const t = i / N, xx = g.X(t), yy = g.Y(f(t)); if (i) x.lineTo(xx, yy); else x.moveTo(xx, yy); }
            x.stroke();

            // Frames: where each whole frame of the duration lands.
            if (this.showFrames && dur >= 1 && dur <= 240) {
                x.fillStyle = 'rgba(255,255,255,0.85)';
                const n = Math.round(dur);
                for (let k = 0; k <= n; k++) { const t = Math.min(1, k / dur); x.beginPath(); x.arc(g.X(t), g.Y(f(t)), 1.8, 0, Math.PI * 2); x.fill(); }
            }

            // Handles.
            if (s.type === E.CUSTOM && !s.linked) {
                for (const p of this.handlePoints()) {
                    x.strokeStyle = 'rgba(255,255,255,0.45)';
                    x.lineWidth = 1;
                    x.beginPath(); x.moveTo(g.X(p.ax), g.Y(p.ay)); x.lineTo(g.X(p.x), g.Y(p.y)); x.stroke();
                    const on = this.hover === p.id || (this.drag && this.drag.id === p.id);
                    x.fillStyle = on ? '#ffffff' : '#1b1b1d';
                    x.strokeStyle = '#ffffff';
                    x.lineWidth = 2;
                    x.beginPath(); x.arc(g.X(p.x), g.Y(p.y), on ? 6.5 : 5.5, 0, Math.PI * 2); x.fill(); x.stroke();
                }
            }
            if (s.type === E.SPRING && !s.linked) {
                const h = this.springHandle();
                const on = this.hover === 'bounce' || (this.drag && this.drag.kind === 'bounce');
                x.strokeStyle = 'rgba(255,255,255,0.35)';
                x.setLineDash([2, 3]);
                x.beginPath(); x.moveTo(g.X(h.x), g.Y(this.stage === 'out' ? 0 : 1)); x.lineTo(g.X(h.x), g.Y(h.y)); x.stroke();
                x.setLineDash([]);
                x.fillStyle = on ? '#ffffff' : '#1b1b1d';
                x.strokeStyle = '#ffffff';
                x.lineWidth = 2;
                x.beginPath(); x.arc(g.X(h.x), g.Y(h.y), on ? 6.5 : 5.5, 0, Math.PI * 2); x.fill(); x.stroke();
                x.fillStyle = '#ffffff';
                x.fillText(Math.round(s.b.bounce * 100) + '% bounce', Math.min(g.X(h.x) + 9, PAD.l + g.w - 70), g.Y(h.y) + (this.stage === 'out' ? 14 : -8));
            }

            // Where the panel's frame is in this stage, for the first layer.
            if (s.progress !== null && s.progress !== undefined && s.progress > 0 && s.progress < 1) {
                const xx = g.X(s.progress);
                x.strokeStyle = '#ff4d4d';
                x.lineWidth = 1;
                x.beginPath(); x.moveTo(xx + 0.5, PAD.t); x.lineTo(xx + 0.5, PAD.t + g.h); x.stroke();
                x.fillStyle = '#ff4d4d';
                x.beginPath(); x.arc(xx, g.Y(f(s.progress)), 4, 0, Math.PI * 2); x.fill();
            }
        }

        // The strip: the motion itself, looping, at the layer's duration, with
        // a ghost at every frame.
        animate() {
            const tick = (now) => {
                if (!this.root.isConnected) return;
                requestAnimationFrame(tick);
                if (!this.root.offsetParent) return;
                this.drawStrip(now);
            };
            requestAnimationFrame(tick);
        }

        drawStrip(now) {
            const c = this.strip;
            const dpr = window.devicePixelRatio || 1;
            const W = c.clientWidth, H = c.clientHeight;
            if (!W || !H) return;
            if (c.width !== Math.round(W * dpr)) { c.width = Math.round(W * dpr); c.height = Math.round(H * dpr); }
            const x = c.getContext('2d');
            x.setTransform(dpr, 0, 0, dpr, 0, 0);
            x.clearRect(0, 0, W, H);
            const s = this.state;
            const fps = s.fps || 24, dur = Math.max(1, s.duration || 12);
            const secs = dur / fps, hold = 0.45;
            const cycle = secs + hold * 2;
            const tt = ((now / 1000) % cycle);
            const t = Math.min(1, Math.max(0, (tt - hold) / secs));
            const a = 22, b = W - 22, mid = H / 2;
            const pos = (v) => a + v * (b - a);
            const f = (u) => this.curve(u, s.type, s.b);
            x.strokeStyle = 'rgba(255,255,255,0.14)';
            x.lineWidth = 1;
            x.beginPath(); x.moveTo(a, mid); x.lineTo(b, mid); x.stroke();
            for (const v of [0, 1]) { x.beginPath(); x.moveTo(pos(v), mid - 7); x.lineTo(pos(v), mid + 7); x.stroke(); }
            if (this.showFrames) {
                x.fillStyle = 'rgba(255,255,255,0.28)';
                for (let k = 0; k <= Math.round(dur); k++) { x.beginPath(); x.arc(pos(f(Math.min(1, k / dur))), mid, 2, 0, Math.PI * 2); x.fill(); }
            }
            x.fillStyle = s.linked ? '#77777e' : '#e8743b';
            x.beginPath(); x.arc(pos(f(t)), mid, 7, 0, Math.PI * 2); x.fill();
            x.fillStyle = '#8b8b93';
            x.font = '10px -apple-system, sans-serif';
            x.fillText(Math.round(secs * 100) / 100 + ' s', 4, 11);
        }
    }

    root.CurveEditor = CurveEditor;
})(this);
