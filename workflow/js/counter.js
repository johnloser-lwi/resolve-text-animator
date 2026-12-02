// Counter: a number in a title's text that counts from one value to another,
// with whatever text is around it ("$#M", "Up #%", "# subscribers").
//
// Nothing in the plugin knows about counters. The panel works out the text for
// every frame of the count and writes it as held keyframes on the node's Text
// (lib/ta.js, counter), which the plugin reads per frame like any other
// animated control. The settings ride along on the node (taCounter), so the
// dialog can open them again and write the keys anew.
//
// Fixed Width pads the number to its widest with figure spaces (the width of a
// digit) and punctuation spaces (the width of a separator), so centred or
// right-aligned text does not slide sideways each time it gains a digit; the
// text engine sizes both spaces even in fonts that lack them.
/* global App, $, TA_EASING, TA_QUICK_EASES */
(function (root) {
    const E = TA_EASING;
    const FIG = ' ', PUNCT = ' ';
    const SEPS = [[',', '1,000'], ['.', '1.000'], [' ', '1 000'], ['', '1000']];
    const EASE_NAMES = ['Linear', 'Smooth', 'Snappy', 'Overshoot', 'Spring'];

    const DEFAULTS = { text: '#', from: 0, to: 100, decimals: 0, sep: ',', start: 0, duration: 48, ease: 'Smooth', fixed: true };

    // The last counter made, so a run of titles can share one kind of count. A
    // per-viewer convenience: the settings that matter live on each node.
    const LAST_KEY = 'ta.counterLast';
    const LAST_FIELDS = ['from', 'to', 'decimals', 'sep', 'duration', 'ease', 'fixed'];
    function lastUsed() {
        try {
            const v = JSON.parse(localStorage.getItem(LAST_KEY) || 'null');
            if (!v || typeof v !== 'object') return {};
            const out = {};
            for (const k of LAST_FIELDS) if (typeof v[k] === typeof DEFAULTS[k]) out[k] = v[k];
            if (!EASE_NAMES.includes(out.ease)) delete out.ease;
            return out;
        } catch { return {}; }
    }
    function remember(s) {
        const v = {};
        for (const k of LAST_FIELDS) v[k] = s[k];
        try { localStorage.setItem(LAST_KEY, JSON.stringify(v)); } catch { /* per-viewer convenience */ }
    }

    function easeAt(name, t) {
        if (name === 'Linear') return t;
        const e = TA_QUICK_EASES[name] || TA_QUICK_EASES.Smooth;
        const b = e.b ? { x1: e.b[0], y1: e.b[1], x2: e.b[2], y2: e.b[3] } : { bounce: e.bounce };
        return E.ease(t, e.type, b);
    }

    // 12500.5 -> "12,500.5" (the separator and decimals as set; a full stop as
    // the separator makes the decimal mark a comma).
    function formatNumber(v, s) {
        const d = Math.max(0, Math.min(6, s.decimals | 0));
        let str = Math.abs(v).toFixed(d);
        const neg = v < 0 && Number(str) !== 0;
        let [int, frac] = str.split('.');
        if (s.sep) int = int.replace(/\B(?=(\d{3})+(?!\d))/g, s.sep);
        const mark = s.sep === '.' ? ',' : '.';
        return (neg ? '-' : '') + int + (frac ? mark + frac : '');
    }

    // The number's place in the text: every #, or the end when there is none.
    function fill(template, num) {
        const t = String(template ?? '');
        return t.includes('#') ? t.split('#').join(num) : t + num;
    }

    // Left-pads `num` to the shape of `widest`: a figure space for each missing
    // digit (or sign), a punctuation space for each missing separator.
    function pad(num, widest) {
        const miss = widest.length - num.length;
        if (miss <= 0) return num;
        let p = '';
        for (let i = 0; i < miss; i++) p += /[0-9-]/.test(widest[i]) ? FIG : PUNCT;
        return p + num;
    }

    // The value on each frame of the count, from its first frame (i = 0) to its
    // last (i = duration).
    function values(s) {
        const D = Math.max(0, Math.round(s.duration));
        const out = [];
        for (let i = 0; i <= D; i++) {
            const t = D ? i / D : 1;
            out.push(s.from + (s.to - s.from) * easeAt(s.ease, t));
        }
        return out;
    }

    // Keys for one layer: [[compTime, text], ...], a key only where the text
    // changes. Before the first key Fusion holds its value (the From), after
    // the last the To. startClip is the clip frame the count starts on; offset
    // is the clip's left offset (comp time = clip frame + offset).
    function keys(s, startClip, offset) {
        const nums = values(s).map((v) => formatNumber(v, s));
        const widest = nums.reduce((a, n) => (n.length > a.length ? n : a), '');
        const out = [];
        let last = null;
        nums.forEach((n, i) => {
            const text = fill(s.text, s.fixed ? pad(n, widest) : n);
            if (text === last) return;
            out.push([offset + startClip + i, text]);
            last = text;
        });
        return out;
    }

    // The text at a frame of the clip (the preview engine's: Fusion has keys).
    function textAt(s, frame) {
        const ks = keys(s, s.start || 0, 0);
        let t = ks.length ? ks[0][1] : '';
        for (const [f, x] of ks) if (f <= frame) t = x;
        return t;
    }

    // The text a removed counter leaves: its final value, unpadded.
    function finalText(s) { return fill(s.text, formatNumber(s.to, s)); }

    const Counter = {
        DEFAULTS, formatNumber, fill, pad, values, keys, textAt, finalText,

        // The settings a layer counts with, or null.
        of(l) { return l && l.values.counter && l.values.counter.from !== undefined ? l.values.counter : null; },

        // A line for Quick Effects.
        describe(l) {
            const s = this.of(l);
            if (!s) return l && l.values.counter ? 'Its Text is keyed, but not by Counter.' : 'Not counting. Counter… puts a number in the text that counts from one value to another.';
            return 'Counts ' + fill(s.text, formatNumber(s.from, s)) + ' → ' + fill(s.text, formatNumber(s.to, s)) +
                ' over ' + s.duration + ' frames, from ' + App.tc(l.start + s.start) + ' (' + s.ease + ')';
        },

        // The dialog. Resolves to settings (start as a TIMELINE frame) or null.
        ask(l) {
            const was = this.of(l);
            const s = Object.assign({}, DEFAULTS, was || lastUsed());
            if (!was) {
                // A first counter: the last one's kind of count, with the text
                // and the number it counts to taken from this title's text when
                // it has a number in it.
                const t = String(l.values.textString || '');
                const m = /-?\d[\d,]*(\.\d+)?/.exec(t);
                if (m) {
                    s.text = t.slice(0, m.index) + '#' + t.slice(m.index + m[0].length);
                    s.to = Number(m[0].replace(/,/g, '')) || 100;
                    s.decimals = m[1] ? m[1].length - 1 : 0;
                } else s.text = t ? t + ' #' : '#';
                // From the panel's playhead when it is over the clip.
                const f = App.frame;
                s.start = f >= l.start && f < l.end ? f - l.start : 0;
                s.duration = Math.max(1, Math.min(s.duration, l.end - l.start - 1 - s.start));
            }
            let startTl = l.start + s.start;

            return new Promise((resolve) => {
                const modal = $('modal'), body = $('modalBody'), box = modal.querySelector('.box');
                $('modalTitle').textContent = was ? 'Edit counter' : 'Counter';
                box.classList.add('wide');
                body.innerHTML = '';
                const h = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text !== undefined) e.textContent = text; return e; };
                const row = (label, ...kids) => { const r = h('div', 'crow'); r.append(h('label', null, label), ...kids); body.appendChild(r); return r; };
                const num = (val, step, onv) => { const i = h('input'); i.type = 'number'; i.step = step; i.value = val; i.oninput = () => { const x = Number(i.value); if (Number.isFinite(x)) { onv(x); draw(); } }; return i; };

                const text = h('input');
                text.value = s.text;
                text.placeholder = '$#M';
                text.oninput = () => { s.text = text.value; draw(); };
                row('Text', text);
                body.appendChild(h('div', 'chint dim', '# is the number: "$#M", "Up #%", "# subscribers". Without one the number goes at the end.'));

                const fromTo = h('div', 'cpair');
                fromTo.append(num(s.from, 'any', (x) => { s.from = x; }), h('span', 'dim', '→'), num(s.to, 'any', (x) => { s.to = x; }));
                row('From / To', fromTo);

                const fmt = h('div', 'cpair');
                const dec = h('select');
                for (let d = 0; d <= 3; d++) dec.append(new Option(d ? d + ' decimal' + (d > 1 ? 's' : '') : 'Whole numbers', d));
                dec.value = s.decimals;
                dec.onchange = () => { s.decimals = Number(dec.value); draw(); };
                const sep = h('select');
                for (const [v, label] of SEPS) sep.append(new Option(label, v));
                sep.value = s.sep;
                sep.onchange = () => { s.sep = sep.value; draw(); };
                fmt.append(dec, sep);
                row('Format', fmt);

                const when = h('div', 'cpair');
                const startIn = h('input');
                startIn.readOnly = true;
                startIn.className = 'ctc';
                const fromHead = h('button', null, 'Playhead');
                fromHead.title = "Start at the panel's playhead";
                fromHead.onclick = () => { startTl = Math.max(l.start, Math.min(l.end - 1, App.frame)); draw(); };
                const dur = num(s.duration, 1, (x) => { s.duration = Math.max(0, Math.round(x)); });
                dur.title = 'Frames from the first value to the last';
                when.append(startIn, fromHead, dur, h('span', 'dim', 'frames'));
                row('Starts / Lasts', when);

                const eases = h('div', 'qseg');
                const easeBtns = EASE_NAMES.map((n) => { const b = h('button', null, n); b.onclick = () => { s.ease = n; draw(); }; eases.appendChild(b); return [n, b]; });
                row('Easing', eases);

                const fixedL = h('label', 'check');
                const fixed = Object.assign(document.createElement('input'), { type: 'checkbox', checked: !!s.fixed });
                fixed.onchange = () => { s.fixed = fixed.checked; draw(); };
                fixedL.append(fixed, document.createTextNode(' Fixed width: the text keeps its size as digits are added'));
                row('', fixedL);

                const graph = h('canvas', 'cgraph');
                graph.width = 520; graph.height = 110;
                body.appendChild(graph);
                const readout = h('div', 'cread');
                body.appendChild(readout);

                function draw() {
                    startIn.value = App.tc(startTl);
                    for (const [n, b] of easeBtns) b.classList.toggle('on', n === s.ease);
                    const room = l.end - startTl - 1;
                    const vs = values(s);
                    const g = graph.getContext('2d');
                    const W = graph.width, H = graph.height;
                    g.clearRect(0, 0, W, H);
                    g.fillStyle = '#151517'; g.fillRect(0, 0, W, H);
                    const lo = Math.min(s.from, s.to, ...vs), hi = Math.max(s.from, s.to, ...vs);
                    const span = hi - lo || 1;
                    const X = (i) => 8 + (vs.length > 1 ? i / (vs.length - 1) : 1) * (W - 16);
                    const Y = (v) => H - 10 - (v - lo) / span * (H - 20);
                    g.strokeStyle = 'rgba(255,255,255,0.12)';
                    g.beginPath(); g.moveTo(8, Y(s.from)); g.lineTo(W - 8, Y(s.from)); g.moveTo(8, Y(s.to)); g.lineTo(W - 8, Y(s.to)); g.stroke();
                    g.strokeStyle = '#e8743b'; g.lineWidth = 2.5;
                    g.beginPath();
                    vs.forEach((v, i) => (i ? g.lineTo(X(i), Y(v)) : g.moveTo(X(i), Y(v))));
                    g.stroke();
                    // The panel's playhead, when it falls inside the count.
                    const at = App.frame - startTl;
                    if (at >= 0 && at < vs.length) {
                        g.fillStyle = '#fff';
                        g.beginPath(); g.arc(X(at), Y(vs[at]), 3.5, 0, Math.PI * 2); g.fill();
                    }
                    const ks = keys(s, 0, 0);
                    const show = (x) => x.replace(new RegExp('[' + FIG + PUNCT + ']', 'g'), '·');
                    const atText = at < 0 ? ks[0][1] : at >= vs.length ? ks[ks.length - 1][1] : fill(s.text, formatNumber(vs[at], s));
                    readout.innerHTML = '';
                    readout.append(
                        h('div', null, show(ks[0][1]) + '  →  ' + show(ks[ks.length - 1][1])),
                        h('div', 'dim', 'At the playhead: ' + atText + ' · ' + ks.length + ' key' + (ks.length > 1 ? 's' : '') + (s.fixed ? ' · · marks padding' : '')),
                    );
                    if (s.duration > room) readout.append(h('div', 'cwarn', 'Ends after the clip does: it will stop at ' + fill(s.text, formatNumber(vs[Math.max(0, room)], s)) + '.'));
                }
                draw();

                const done = (ok) => {
                    if (ok) remember(s);
                    modal.classList.add('hidden');
                    box.classList.remove('wide');
                    resolve(ok ? Object.assign({}, s, { startTimeline: startTl }) : null);
                };
                $('modalOk').onclick = () => done(true);
                $('modalCancel').onclick = () => done(false);
                modal.classList.remove('hidden');
                setTimeout(() => text.focus(), 0);
            });
        },

        // Writes the counter on every selected layer, each starting at the same
        // timeline frame (clamped into its clip).
        async apply() {
            const sel = App.selectedLayers();
            if (!sel.length) return;
            const s = await this.ask(sel[0]);
            if (!s) return;
            const { startTimeline, ...base } = s;
            const failed = [];
            let n = 0;
            for (const l of sel) {
                const start = Math.max(0, Math.min(l.end - l.start - 1, startTimeline - l.start));
                const settings = Object.assign({}, base, { start });
                try {
                    await App.call('counter', { key: l.key, keys: keys(settings, start, l.leftOffset || 0), settings });
                    l.values = await App.call('read', { key: l.key });
                    n++;
                } catch (e) { failed.push(App.label(l) + ': ' + e.message); }
            }
            this.after(n ? 'Counting on ' + n + ' title' + (n > 1 ? 's' : '') + ' (undo it in Resolve, Edit > Undo, or with Remove)' : '', failed);
        },

        async remove() {
            const sel = App.selectedLayers().filter((l) => l.values.counter);
            const failed = [];
            for (const l of sel) {
                const s = this.of(l);
                try {
                    await App.call('uncounter', { key: l.key, text: s ? finalText(s) : String(l.values.textString || '').replace(/[  ]/g, '') });
                    l.values = await App.call('read', { key: l.key });
                } catch (e) { failed.push(App.label(l) + ': ' + e.message); }
            }
            this.after(sel.length ? 'Counter removed' : '', failed);
        },

        after(msg, failed) {
            App.gen++;
            App.emit('values');
            App.emit('frame');
            if (failed.length) App.status('Counter: ' + failed.join('; '), true);
            else if (msg) App.status(msg);
        },
    };

    root.Counter = Counter;
})(this);
