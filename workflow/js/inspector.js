// The inspector: every Text Animator control, on the plugin's own tabs and in
// its groups, editing all selected layers at once. A control whose layers
// disagree is marked with a dot and shows the first selected layer's value.
/* global App, $, TA_SCHEMA, TA_STYLES */

// Writes a value that changes continuously (a slider, a colour wheel): one
// undo step from press to release, one write in flight, the latest value wins.
// The layers it writes are fixed when a change begins (keys: given, as a list
// or a function, else the selection then): a press elsewhere that selects
// another layer before the change ends -- the click that closes a colour
// picker -- does not carry the change over to it.
class LiveWriter {
    constructor(label, keys) { this.label = label; this.keysOf = keys; this.reset(); }
    reset() { this.begun = false; this.inflight = false; this.pending = null; this.final = false; this.last = null; this.asked = false; this.keys = null; }
    send(values, final) {
        this.last = values;
        if (final) this.asked = true;
        if (this.inflight) { this.pending = values; if (final) this.final = true; return; }
        const undo = !this.begun ? (final ? 'both' : 'begin') : (final ? 'end' : 'none');
        if (!this.begun) {
            const k = typeof this.keysOf === 'function' ? this.keysOf() : this.keysOf;
            this.keys = k ? [...k] : [...App.selected];
        }
        this.begun = true;
        this.inflight = true;
        App.edit(values, { undo, label: this.label, keys: this.keys }).then(() => {
            this.inflight = false;
            if (final) { this.reset(); return; }
            if (this.pending) { const v = this.pending, f = this.final; this.pending = null; this.final = false; this.send(v, f); }
        });
    }
    // The control let go with no final write (a slider let go where it
    // started sends no change event): finish the drag with the last values,
    // so its undo step in Resolve closes.
    release() { if ((this.begun || this.inflight) && !this.asked && this.last) this.send(this.last, true); }
}
// An open colour picker: the first press anywhere else only closes it (that
// press and its click go nowhere), so the press that ends a colour pick does
// not also select another clip, leave the text being edited, or press a
// button. A picker counts as open from the click on its swatch until its
// change event (the picker closing) or that first press.
const ColorGuard = (() => {
    let open = null, eat = false;
    window.addEventListener('pointerdown', (e) => {
        eat = false;
        if (!open || e.target === open) return;
        const was = open;
        open = null;
        if (!was.isConnected) return;
        eat = true;
        e.stopImmediatePropagation();
        e.preventDefault();
    }, true);
    window.addEventListener('click', (e) => {
        if (eat) { eat = false; e.stopImmediatePropagation(); e.preventDefault(); return; }
        if (e.target instanceof HTMLInputElement && e.target.type === 'color') open = e.target;
    }, true);
    window.addEventListener('change', (e) => { if (e.target === open) open = null; }, true);
    return { get open() { return open; } };
})();

// After the pointer lets go: a change event, if one is coming, has come by then.
const releaseSoon = (w) => setTimeout(() => w.release(), 40);

const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const toHex = (r, g, b) => '#' + [r, g, b].map((x) => Math.round(Math.max(0, Math.min(1, x || 0)) * 255).toString(16).padStart(2, '0')).join('');
const fromHex = (h) => [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16) / 255);
// A pasted or typed hex colour: #RGB, #RRGGBB or #RRGGBBAA, with or without
// the #, any case, spaces ignored. -> { rgb: '#rrggbb', alpha: 0-1 | null } or null.
function parseHex(s) {
    let h = String(s || '').trim().replace(/^#/, '').replace(/\s+/g, '');
    if (!/^([0-9a-f]{3}|[0-9a-f]{6}|[0-9a-f]{8})$/i.test(h)) return null;
    if (h.length === 3) h = h.split('').map((c) => c + c).join('');
    return { rgb: '#' + h.slice(0, 6).toLowerCase(), alpha: h.length === 8 ? parseInt(h.slice(6, 8), 16) / 255 : null };
}
// The hex field beside a colour picker: shows the colour, takes a paste.
function hexField(onSet) {
    const inp = Object.assign(document.createElement('input'), { className: 'hex', spellcheck: false, placeholder: '#RRGGBB', title: 'Hex colour: paste or type, Enter' });
    const take = () => {
        const c = parseHex(inp.value);
        if (!c) { inp.classList.add('bad'); return; }
        inp.classList.remove('bad');
        inp.value = c.rgb.toUpperCase();
        onSet(c);
    };
    inp.addEventListener('change', take);
    inp.addEventListener('paste', () => setTimeout(take, 0));
    inp.addEventListener('keydown', (e) => { if (e.key === 'Enter') { take(); inp.blur(); } });
    inp.addEventListener('input', () => inp.classList.remove('bad'));
    return inp;
}
const fmt = (v) => (typeof v === 'number' ? String(Math.round(v * 10000) / 10000) : '');

// The size of picked characters, on a slider and a number, in the text's own
// Size units (a fraction of the frame's height): an absolute size. The plugin
// keeps a multiple of the text's size, so this converts both ways. base(): the
// text's Size now. onPick(multiple, final), the multiple '' when ↺ puts the
// characters back to the text's size.
function charSizeField(base, onPick) {
    const el = document.createElement('div');
    el.className = 'csize';
    const range = Object.assign(document.createElement('input'), { type: 'range', min: 0.005, max: 0.4, step: 0.001, title: 'Size of the picked characters (Cmd-drag for fine steps)' });
    const num = Object.assign(document.createElement('input'), { type: 'number', step: 0.005, min: 0.001, title: 'Size of the picked characters, in the same units as the text\'s Size' });
    const reset = Object.assign(document.createElement('button'), { textContent: '↺', title: 'Back to the text\'s own size' });
    el.append(range, num, reset);
    const b = () => base() || 0.1;
    const mult = (abs) => String(Math.round(abs / b() * 10000) / 10000);
    const show = (m) => {
        const abs = (+m > 0 ? +m : 1) * b();
        range.max = Math.max(0.4, Math.ceil(abs * 1.5 * 100) / 100);
        range.value = abs;
        num.value = fmt(abs);
        el.classList.toggle('own', +m > 0);
    };
    range.addEventListener('input', () => { num.value = fmt(+range.value); el.classList.add('own'); onPick(mult(+range.value), false); });
    range.addEventListener('change', () => onPick(mult(+range.value), true));
    num.addEventListener('change', () => {
        const v = parseFloat(num.value);
        if (!(v > 0)) return;
        show(+mult(v));
        onPick(mult(v), true);
    });
    num.addEventListener('keydown', (e) => { if (e.key === 'Enter') num.blur(); });
    reset.onclick = () => { show(''); onPick('', true); };
    return { el, show, inputs: [range, num, reset] };
}

const Inspector = {
    page: 'text',
    controls: [],
    closed: new Set(),
    styleCache: new Map(),   // font family -> its styles
    charSel: null,           // [a, b] code points chosen in the styling preview

    init() {
        try { this.page = localStorage.getItem('ta.page') || 'text'; this.closed = new Set(JSON.parse(localStorage.getItem('ta.closed') || '[]')); } catch {}
        const tabs = $('tabs');
        for (const p of TA_SCHEMA.PAGES) {
            const b = document.createElement('button');
            b.textContent = p.label;
            b.dataset.page = p.id;
            b.onclick = () => { this.page = p.id; try { localStorage.setItem('ta.page', p.id); } catch {} this.build(); };
            tabs.appendChild(b);
        }
        App.on('selection', () => this.build());
        App.on('layers', () => this.build());
        App.on('values', () => this.update());
        App.on('frame', () => { for (const c of this.controls) if (c.onFrame) c.onFrame(); });
        this.build();
    },

    focusText() {
        this.page = 'text';
        this.build();
        const t = document.querySelector('[data-name="textString"] textarea');
        if (t) { t.focus(); t.select(); }
    },

    sel() { return App.selectedLayers(); },
    first() { const s = this.sel(); return s.length ? s[0].values : {}; },

    // The value of an input across the selection: { v, mixed }.
    value(name) {
        const s = this.sel();
        if (!s.length) return { v: undefined, mixed: false };
        const v = s[0].values[name];
        return { v, mixed: s.some((l) => !same(l.values[name], v)) };
    },

    desc(name) { return (App.described && App.described[name]) || {}; },

    build() {
        for (const b of $('tabs').children) b.classList.toggle('on', b.dataset.page === this.page);
        const box = $('groups');
        box.innerHTML = '';
        this.controls = [];
        const s = this.sel();
        const charKey = s.length === 1 ? s[0].key : null;
        if (charKey !== this.charKey) { this.charKey = charKey; this.charSel = null; }
        $('mixedNote').textContent = !s.length ? (App.layers.length ? 'Nothing selected' : '') : s.length === 1 ? App.label(s[0]) + ' · V' + s[0].track : s.length + ' layers selected · edits apply to all';
        if (!s.length) return;
        const page = TA_SCHEMA.PAGES.find((p) => p.id === this.page) || TA_SCHEMA.PAGES[0];
        for (const g of page.groups) {
            const el = document.createElement('div');
            el.className = 'group' + (this.closed.has(g.id) ? ' closed' : '');
            const gh = document.createElement('div');
            gh.className = 'gh';
            gh.textContent = g.label;
            gh.onclick = () => {
                el.classList.toggle('closed');
                if (el.classList.contains('closed')) this.closed.add(g.id); else this.closed.delete(g.id);
                try { localStorage.setItem('ta.closed', JSON.stringify([...this.closed])); } catch {}
            };
            const gb = document.createElement('div');
            gb.className = 'gb';
            el.append(gh, gb);
            for (const p of g.params) this.control(gb, p);
            box.appendChild(el);
        }
        this.update();
    },

    // Refreshes every control's value and its show / enable state, leaving
    // alone the one being typed in or dragged.
    update() {
        const f = this.first();
        const s = this.sel();
        $('mixedNote').textContent = !s.length ? (App.layers.length ? 'Nothing selected' : '') : s.length === 1 ? App.label(s[0]) + ' · V' + s[0].track : s.length + ' layers selected · edits apply to all';
        for (const c of this.controls) {
            const p = c.p;
            c.row.classList.toggle('hidden', !!(p.showIf && !p.showIf(f)));
            c.row.classList.toggle('disabled', !!(p.enableIf && !p.enableIf(f)));
            if (c.busy && c.busy()) continue;
            c.update();
        }
    },

    row(parent, p, label) {
        const row = document.createElement('div');
        row.className = 'row';
        row.dataset.name = p.name;
        const lab = document.createElement('label');
        lab.textContent = label || p.label || this.desc(p.name).label || p.name;
        lab.title = p.name;
        row.appendChild(lab);
        parent.appendChild(row);
        return row;
    },

    control(parent, p) {
        const kinds = { num: this.num, bool: this.bool, choice: this.choice, color: this.color, point: this.point, text: this.text, file: this.file, font: this.font, styles: this.styles, curve: this.curve };
        const c = kinds[p.kind].call(this, parent, p);
        c.p = p;
        this.controls.push(c);
    },

    num(parent, p) {
        const d = this.desc(p.name);
        const row = this.row(parent, p);
        const wrap = document.createElement('div');
        wrap.className = 'num';
        const lo = d.min ?? 0, hi = d.max ?? 1;
        const step = d.integer ? 1 : Math.pow(10, Math.floor(Math.log10(Math.max(1e-6, (hi - lo) / 200))));
        const range = Object.assign(document.createElement('input'), { type: 'range', min: lo, max: hi, step });
        const num = Object.assign(document.createElement('input'), { type: 'number', step: 'any' });
        wrap.append(range, num);
        row.appendChild(wrap);
        const live = new LiveWriter(row.firstChild.textContent);
        const clamp = (v) => Math.max(d.minAllowed ?? -Infinity, Math.min(d.maxAllowed ?? Infinity, v));
        let dragging = false;
        range.addEventListener('pointerdown', () => { dragging = true; });
        range.addEventListener('lostpointercapture', () => { dragging = false; releaseSoon(live); });
        range.addEventListener('input', () => { num.value = fmt(+range.value); live.send({ [p.name]: clamp(+range.value) }, false); });
        range.addEventListener('change', () => { dragging = false; live.send({ [p.name]: clamp(+range.value) }, true); });
        num.addEventListener('change', () => { const v = parseFloat(num.value); if (Number.isFinite(v)) App.edit({ [p.name]: clamp(v) }, { label: row.firstChild.textContent }); });
        num.addEventListener('keydown', (e) => { if (e.key === 'Enter') num.blur(); });
        return {
            row,
            busy: () => dragging || document.activeElement === num,
            update: () => {
                const { v, mixed } = this.value(p.name);
                row.classList.toggle('mixed', mixed);
                range.value = v ?? 0;
                num.value = fmt(v);
            },
        };
    },

    bool(parent, p) {
        const row = this.row(parent, p);
        const cb = Object.assign(document.createElement('input'), { type: 'checkbox' });
        const w = document.createElement('div');
        w.appendChild(cb);
        row.appendChild(w);
        cb.addEventListener('change', () => App.edit({ [p.name]: cb.checked ? 1 : 0 }, { label: row.firstChild.textContent }));
        return {
            row,
            update: () => {
                const { v, mixed } = this.value(p.name);
                row.classList.toggle('mixed', mixed);
                cb.indeterminate = mixed;
                cb.checked = !!(v ?? p.def);
            },
        };
    },

    choice(parent, p) {
        const d = this.desc(p.name);
        const row = this.row(parent, p);
        const sel = document.createElement('select');
        (d.options || []).forEach((o, i) => sel.add(new Option(o, i)));
        row.appendChild(sel);
        sel.addEventListener('change', () => App.edit({ [p.name]: +sel.value }, { label: row.firstChild.textContent }));
        return {
            row,
            update: () => {
                const { v, mixed } = this.value(p.name);
                row.classList.toggle('mixed', mixed);
                sel.value = String(v ?? 0);
            },
        };
    },

    color(parent, p) {
        const row = this.row(parent, p);
        const w = document.createElement('div');
        w.className = 'col';
        const pick = Object.assign(document.createElement('input'), { type: 'color' });
        const alpha = Object.assign(document.createElement('input'), { type: 'range', min: 0, max: 1, step: 0.01, className: 'alpha' });
        const lab = document.createElement('span');
        lab.className = 'dim';
        lab.textContent = 'α';
        const live = new LiveWriter(row.firstChild.textContent);
        const liveA = new LiveWriter(row.firstChild.textContent + ' opacity');
        let sliding = false;
        const showAlpha = (a) => { alpha.value = a; alpha.title = 'Opacity ' + Math.round(a * 100) + '%'; };
        alpha.addEventListener('pointerdown', () => { sliding = true; });
        alpha.addEventListener('lostpointercapture', () => { sliding = false; releaseSoon(liveA); });
        alpha.addEventListener('input', () => { showAlpha(+alpha.value); liveA.send({ [p.name + 'Alpha']: +alpha.value }, false); });
        alpha.addEventListener('change', () => { sliding = false; liveA.send({ [p.name + 'Alpha']: +alpha.value }, true); });
        const vals = (hex) => { const [r, g, b] = fromHex(hex); return { [p.name + 'Red']: r, [p.name + 'Green']: g, [p.name + 'Blue']: b }; };
        const hex = hexField((c) => {
            pick.value = c.rgb;
            const v = vals(c.rgb);
            if (c.alpha !== null) { v[p.name + 'Alpha'] = c.alpha; showAlpha(c.alpha); }
            App.edit(v, { label: row.firstChild.textContent });
        });
        w.append(pick, hex, lab, alpha);
        row.appendChild(w);
        let picking = false;
        pick.addEventListener('input', () => { picking = true; hex.value = pick.value.toUpperCase(); live.send(vals(pick.value), false); });
        pick.addEventListener('change', () => { picking = false; live.send(vals(pick.value), true); });
        pick.addEventListener('blur', () => { picking = false; releaseSoon(live); });
        return {
            row,
            busy: () => picking || sliding || document.activeElement === hex,
            update: () => {
                const parts = ['Red', 'Green', 'Blue', 'Alpha'].map((c) => this.value(p.name + c));
                row.classList.toggle('mixed', parts.some((x) => x.mixed));
                pick.value = toHex(parts[0].v, parts[1].v, parts[2].v);
                hex.value = pick.value.toUpperCase();
                showAlpha(parts[3].v ?? 1);
            },
        };
    },

    point(parent, p) {
        const row = this.row(parent, p);
        const w = document.createElement('div');
        w.className = 'pt';
        const x = Object.assign(document.createElement('input'), { type: 'number', step: 0.005, title: 'X' });
        const y = Object.assign(document.createElement('input'), { type: 'number', step: 0.005, title: 'Y (up)' });
        w.append(x, y);
        row.appendChild(w);
        // With several layers, changing X sets X on all of them and leaves
        // each one's Y alone.
        const write = (axis, input) => {
            const v = parseFloat(input.value);
            if (!Number.isFinite(v)) return;
            const perKey = {};
            for (const l of this.sel()) {
                const c = (l.values[p.name] || [0.5, 0.5]).slice();
                c[axis] = v;
                perKey[l.key] = { [p.name]: c };
            }
            App.edit(null, { perKey, label: row.firstChild.textContent });
        };
        x.addEventListener('change', () => write(0, x));
        y.addEventListener('change', () => write(1, y));
        return {
            row,
            busy: () => document.activeElement === x || document.activeElement === y,
            update: () => {
                const s = this.sel();
                const v = (s[0] && s[0].values[p.name]) || [0, 0];
                const mx = s.some((l) => !same((l.values[p.name] || [])[0], v[0])), my = s.some((l) => !same((l.values[p.name] || [])[1], v[1]));
                row.classList.toggle('mixed', mx || my);
                x.value = fmt(v[0]);
                y.value = fmt(v[1]);
            },
        };
    },

    text(parent, p) {
        const row = this.row(parent, p);
        row.classList.add('full');
        const ta = document.createElement('textarea');
        ta.rows = p.lines || 2;
        row.appendChild(ta);
        let timer = null;
        const send = () => { clearTimeout(timer); timer = null; App.edit({ [p.name]: ta.value }, { label: row.firstChild.textContent }); };
        ta.addEventListener('input', () => { clearTimeout(timer); timer = setTimeout(send, 600); });
        ta.addEventListener('blur', () => { if (timer) send(); });
        return {
            row,
            busy: () => document.activeElement === ta,
            update: () => {
                const { v, mixed } = this.value(p.name);
                row.classList.toggle('mixed', mixed);
                ta.placeholder = mixed ? 'Different on each layer: typing sets them all' : '';
                ta.value = mixed ? '' : (v ?? '');
            },
        };
    },

    // A file's path: typed, or picked with Choose.
    file(parent, p) {
        const row = this.row(parent, p);
        const w = document.createElement('div');
        w.className = 'file';
        const path = Object.assign(document.createElement('input'), { type: 'text', placeholder: 'No file', spellcheck: false });
        const pick = Object.assign(document.createElement('button'), { textContent: 'Choose…' });
        w.append(path, pick);
        row.appendChild(w);
        const set = (v) => App.edit({ [p.name]: v }, { label: row.firstChild.textContent });
        path.addEventListener('change', () => set(path.value.trim()));
        path.addEventListener('keydown', (e) => { if (e.key === 'Enter') path.blur(); });
        pick.addEventListener('click', async () => {
            try {
                const f = await window.ta.pickFile({ title: row.firstChild.textContent, images: true });
                if (f) set(f);
            } catch (e) { App.status(e.message, true); }
        });
        return {
            row,
            busy: () => document.activeElement === path,
            update: () => {
                const { v, mixed } = this.value(p.name);
                row.classList.toggle('mixed', mixed);
                path.value = mixed ? '' : (v ?? '');
                path.title = path.value;
            },
        };
    },

    // The styles of a layer's font, or null while they cannot be known.
    async stylesOf(l) {
        const family = l.values.fontFamily || '';
        let list = this.styleCache.get(family);
        if (list) return list;
        if (App.fontPending) return null;
        try { list = await App.call('options', { key: l.key, input: 'textStyle' }); } catch { list = []; }
        // Only trust the answer if the node still has that family.
        const cur = App.layer(l.key);
        if (App.fontPending || !cur || (cur.values.fontFamily || '') !== family) return null;
        this.styleCache.set(family, list);
        return list;
    },

    font(parent, p) {
        const row = this.row(parent, p);
        const w = document.createElement('div');
        w.className = 'font';
        const fam = document.createElement('select');
        const sty = document.createElement('select');
        for (const f of (this.desc('textFont').options || [])) fam.add(new Option(f, f));
        w.append(fam, sty);
        row.appendChild(w);
        fam.addEventListener('change', () => App.edit({ fontFamily: fam.value, fontStyle: sty.value || undefined }, { label: 'Font' }));
        sty.addEventListener('change', () => App.edit({ fontFamily: this.first().fontFamily, fontStyle: sty.value }, { label: 'Font style' }));
        const fillStyles = async (family) => {
            const s = this.sel();
            if (!s.length) return;
            const list = await this.stylesOf(s[0]);
            if (!list || this.first().fontFamily !== family) return;
            const cur = this.first().fontStyle;
            sty.innerHTML = '';
            for (const x of list) sty.add(new Option(x, x));
            if (cur) sty.value = cur;
        };
        return {
            row,
            update: () => {
                const f = this.value('fontFamily'), st = this.value('fontStyle');
                row.classList.toggle('mixed', f.mixed || st.mixed);
                if (f.v && ![...fam.options].some((o) => o.value === f.v)) fam.add(new Option(f.v, f.v));
                fam.value = f.v || '';
                fillStyles(f.v || '');
            },
        };
    },

    // The curve editor (curve.js) for one stage's easing.
    curve(parent, p) {
        const row = this.row(parent, p);
        row.classList.add('full');
        row.firstChild.remove();
        const out = p.stage === 'out';
        const keys = out ? ['outEasing', 'outSpringBounce'] : ['easing', 'springBounce'];
        const all = keys.concat(['easeX1', 'easeY1', 'easeX2', 'easeY2']);
        const live = new LiveWriter(out ? 'Exit easing' : 'Entrance easing');
        const get = () => {
            const s = this.sel();
            const v = s.length ? s[0].values : {};
            const linked = out && !!v.linkOut;
            // A linked exit plays the entrance's curve, so that is what to show.
            const tk = linked ? 'easing' : keys[0], bk = linked ? 'springBounce' : keys[1];
            let progress = null, duration = out && !linked ? v.outDuration : v.duration;
            if (s.length && App.info) {
                const sp = App.spans(s[0]);
                const w = out ? sp.out : sp.in;
                if (w) progress = (App.frame - w[0]) / Math.max(1e-6, duration || 1);
            }
            const otherCustom = out ? v.easing === 4 && !linked : v.enableOut && !v.linkOut && v.outEasing === 4;
            return {
                type: v[tk] ?? 2,
                b: { x1: v.easeX1 ?? 0.25, y1: v.easeY1 ?? 0.1, x2: v.easeX2 ?? 0.25, y2: v.easeY2 ?? 1, bounce: v[bk] ?? 0.25 },
                duration: duration || 12,
                fps: App.info ? App.info.fps : 24,
                progress,
                linked,
                mixed: s.some((l) => all.some((k) => !same(l.values[k], v[k]))),
                sharedNote: otherCustom ? (out ? 'Anim In uses Custom too: the two share this one curve shape (the exit plays it end for end).' : 'Anim Out uses Custom too: the two share this one curve shape.') : '',
            };
        };
        const ed = new CurveEditor(row, { stage: p.stage, get, set: (vals, final) => live.send(vals, final) });
        return { row, busy: () => ed.busy(), update: () => ed.update(), onFrame: () => { if (!ed.busy()) { ed.state = get(); ed.draw(); } } };
    },

    // Character styling: pick characters in the preview, then set what they
    // look like. One layer at a time; the positions are its own text's. Each
    // change is written as it is made (the fields you touched, over the
    // picked characters), and the preview shows every character as styled.
    styles(parent, p) {
        const row = this.row(parent, p);
        row.classList.add('full', 'styles');
        const box = document.createElement('div');
        row.appendChild(box);
        // A character's styling, roughly, in the preview's own type.
        const look = (sp, f) => {
            sp.classList.toggle('st', !!f);
            sp.style.cssText = '';
            Object.assign(sp.style, TA_STYLES.css(f));
        };
        const render = () => {
            const s = this.sel();
            box.innerHTML = '';
            if (s.length !== 1) { box.innerHTML = '<div class="dim">Select one layer to style some of its characters.</div>'; return; }
            const v = s[0].values;
            const chars = Array.from(String(v.textString || ''));
            const per = TA_STYLES.parse(v.textStyles, chars.length);
            const prev = document.createElement('div');
            prev.className = 'preview';
            const spans = chars.map((ch, i) => {
                const sp = document.createElement('span');
                sp.dataset.i = i;
                sp.textContent = ch;
                look(sp, per[i]);
                if (this.charSel && i >= this.charSel[0] && i <= this.charSel[1]) sp.classList.add('hl');
                prev.appendChild(sp);
                return sp;
            });
            prev.addEventListener('mouseup', () => {
                const r = window.getSelection();
                if (!r || r.isCollapsed) return;
                const idx = (n) => { const el = n.nodeType === 3 ? n.parentElement : n; return el && el.dataset && el.dataset.i !== undefined ? +el.dataset.i : null; };
                let a = idx(r.anchorNode), b = idx(r.focusNode);
                if (a === null || b === null) return;
                if (a > b) [a, b] = [b, a];
                // A selection ending at the very start of a character does not include it.
                if (r.focusOffset === 0 && b > a && idx(r.focusNode) === b) b--;
                this.charSel = [a, b];
                r.removeAllRanges();
                render();
            });
            box.appendChild(prev);
            const sel = this.charSel && this.charSel[1] < chars.length ? this.charSel : null;
            const f = (sel && per[sel[0]]) || {};
            const grid = document.createElement('div');
            grid.className = 'grid';
            const field = (label, el) => { const l = document.createElement('label'); l.textContent = label; grid.append(l, el); return el; };
            let sizeMult = f.size || '';
            const sz = charSizeField(() => s[0].values.textSize, (m, final) => { sizeMult = m; push('size', final); });
            sz.show(f.size);
            field('Size', sz.el);
            const colW = document.createElement('div');
            colW.className = 'col';
            const useCol = Object.assign(document.createElement('input'), { type: 'checkbox', checked: !!f.color, title: 'Use a colour' });
            const parts = f.color ? f.color.split(' ').map(Number) : [1, 1, 1, 1];
            const col = Object.assign(document.createElement('input'), { type: 'color', value: toHex(parts[0], parts[1], parts[2]) });
            const colHex = hexField((c) => { col.value = c.rgb; useCol.checked = true; push('color', true); });
            colHex.value = col.value.toUpperCase();
            colW.append(useCol, col, colHex);
            field('Color', colW);
            const font = field('Font', document.createElement('select'));
            font.add(new Option('(text font)', ''));
            for (const x of (this.desc('textFont').options || [])) font.add(new Option(x, x));
            font.value = f.font || '';
            const style = field('Style', Object.assign(document.createElement('input'), { placeholder: 'Bold, Italic…', value: f.style || '' }));
            const track = field('Tracking', Object.assign(document.createElement('input'), { type: 'number', step: 0.01, placeholder: '0', value: f.track || '' }));
            const base = field('Baseline', Object.assign(document.createElement('input'), { type: 'number', step: 0.01, placeholder: '0', value: f.base || '' }));
            box.appendChild(grid);

            // Live: each change writes the fields touched so far over the
            // picked characters (the others keep their own), one undo step
            // per finished change.
            // The styling is worked out from this layer's text: it is written
            // to this layer only, whatever is selected by then.
            const live = new LiveWriter('Character styling', [s[0].key]);
            const touched = new Set();
            const now = () => {
                const [r, g, b] = fromHex(col.value);
                return {
                    size: sizeMult, color: useCol.checked ? [r, g, b, 1].map((x) => Math.round(x * 1000) / 1000).join(' ') : null,
                    font: font.value, style: style.value, track: track.value, base: base.value,
                };
            };
            const push = (name, final) => {
                if (!sel) return;
                touched.add(name);
                const all = now(), fields = {};
                for (const k of touched) fields[k] = all[k];
                const per2 = TA_STYLES.apply(per.slice(), sel[0], sel[1], fields);
                spans.forEach((sp, i) => look(sp, per2[i]));
                live.send({ textStyles: TA_STYLES.serialise(per2) }, final);
            };
            const watch = (el, name) => {
                el.addEventListener('input', () => push(name, false));
                el.addEventListener('change', () => push(name, true));
                el.addEventListener('blur', () => releaseSoon(live));
            };
            watch(style, 'style'); watch(track, 'track'); watch(base, 'base');
            col.addEventListener('input', () => { useCol.checked = true; colHex.value = col.value.toUpperCase(); push('color', false); });
            col.addEventListener('change', () => { useCol.checked = true; push('color', true); });
            col.addEventListener('blur', () => releaseSoon(live));
            useCol.addEventListener('change', () => push('color', true));
            font.addEventListener('change', () => push('font', true));
            for (const el of [...sz.inputs, useCol, col, colHex, font, style, track, base]) el.disabled = !sel;

            const btns = document.createElement('div');
            btns.className = 'btns';
            const write = (per2) => App.edit({ textStyles: TA_STYLES.serialise(per2) }, { keys: [s[0].key], label: 'Character styling' });
            const clear = Object.assign(document.createElement('button'), { textContent: 'Clear selected' });
            clear.disabled = !sel;
            clear.onclick = () => write(TA_STYLES.apply(per.slice(), sel[0], sel[1], { size: null, color: null, font: null, style: null, track: null, base: null }));
            const clearAll = Object.assign(document.createElement('button'), { textContent: 'Clear all' });
            clearAll.onclick = () => { this.charSel = null; App.edit({ textStyles: '' }, { label: 'Character styling' }); };
            btns.append(clear, clearAll);
            box.appendChild(btns);
            const n = document.createElement('div');
            n.className = 'dim';
            n.style.marginTop = '6px';
            n.textContent = sel ? 'Changes apply to the picked characters as you make them.' : 'Drag across characters above to pick them.';
            box.appendChild(n);
        };
        let last = null;
        return {
            row,
            busy: () => row.contains(document.activeElement),
            update: () => {
                const s = this.sel();
                const k = s.length === 1 ? s[0].key + '|' + s[0].values.textString + '|' + s[0].values.textStyles + '|' + this.charSel : 'n' + s.length;
                if (k !== last) { last = k; render(); }
            },
        };
    },
};
