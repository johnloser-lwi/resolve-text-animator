// The browser that saved layouts and effect templates both open in: a
// searchable list on the left, the focused item's preview playing on the
// right, and that kind's buttons under it (js/layouts.js, js/fx.js).
//
// Search matches every word typed, anywhere in an item's name (or what the
// kind adds, e.g. a template's node types). Up/Down move through what is
// shown, Enter runs the main button, Escape clears the search, then closes.
// × on a row deletes on the spot; the row offers Undo while the browser is
// open.
/* global $ */
const Picker = {
    open: false,
    o: null,           // what is browsed (see show())
    selected: null,    // item names
    hovered: null,
    anim: null,
    query: '',

    // o: { title, items: [], empty (html), thumb(it) -> src | null,
    //      noThumb(it) -> text, meta(it), match(it) -> text, badge(it) -> text,
    //      info(it), frames(it) -> { frames, fps, step } | null,
    //      noPreview(it) -> text, buttons: [{ label(it), title(it), primary,
    //      only, disabled(it), run(it), keep }], remove(it), restore(it),
    //      onClose() }
    show(o) {
        this.o = o;
        this.open = true;
        this.query = '';
        this.hovered = null;
        const shown = this.shown();
        this.selected = o.selected && shown.some((it) => it.name === o.selected) ? o.selected : shown.length ? shown[0].name : null;
        $('pickTitle').textContent = o.title;
        const q = $('pickSearch');
        q.value = '';
        q.placeholder = o.search || 'Search';
        q.oninput = () => {
            this.query = q.value;
            const now = this.shown();
            if (!now.some((it) => it.name === this.selected)) this.selected = now.length ? now[0].name : null;
            this.render();
            this.preview();
        };
        $('picker').classList.remove('hidden');
        $('pickClose').onclick = () => this.close();
        $('picker').onclick = (e) => { if (e.target.id === 'picker') this.close(); };
        window.removeEventListener('keydown', this.keys, true);
        this.keys = (e) => this.key(e);
        window.addEventListener('keydown', this.keys, true);
        this.render();
        this.preview();
        setTimeout(() => q.focus(), 0);
    },

    key(e) {
        if (!this.open) return;
        if (e.key === 'Escape') {
            e.preventDefault();
            e.stopPropagation();
            if (this.query) { $('pickSearch').value = ''; $('pickSearch').oninput(); } else this.close();
        } else if (e.key === 'Enter' && this.selected && !e.isComposing) {
            const b = this.o.buttons.find((x) => x.primary);
            const it = this.item(this.selected);
            if (b && it && !(b.disabled && b.disabled(it))) { e.preventDefault(); e.stopPropagation(); this.run(b, it); }
        } else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
            e.preventDefault();
            e.stopPropagation();
            const names = this.shown().filter((it) => !it.gone).map((it) => it.name);
            const i = names.indexOf(this.selected) + (e.key === 'ArrowDown' ? 1 : -1);
            if (names[i]) {
                this.selected = names[i];
                this.render();
                this.preview();
                const row = $('pickList').querySelector('.lrow.on');
                if (row) row.scrollIntoView({ block: 'nearest' });
            }
        }
    },

    close() {
        if (!this.open) return;
        this.open = false;
        $('picker').classList.add('hidden');
        window.removeEventListener('keydown', this.keys, true);
        clearTimeout(this.anim);
        this.anim = null;
        const o = this.o;
        if (o && o.onClose) o.onClose();
    },

    item(name) { return this.o.items.find((it) => it.name === name); },
    focus() { return this.hovered || this.selected; },

    // The items the search lets through (deleted ones stay, for their Undo).
    shown() {
        const words = this.query.toLowerCase().split(/\s+/).filter(Boolean);
        if (!words.length) return this.o.items;
        return this.o.items.filter((it) => {
            const hay = (it.name + ' ' + (this.o.match ? this.o.match(it) : '')).toLowerCase();
            return words.every((w) => hay.includes(w));
        });
    },

    async run(b, it) {
        if (!b.keep) this.close();
        await b.run(it);
    },

    render() {
        if (!this.open) return;
        const o = this.o;
        const box = $('pickList');
        box.innerHTML = '';
        const items = this.shown();
        $('pickCount').textContent = this.query ? items.filter((it) => !it.gone).length + ' of ' + o.items.filter((it) => !it.gone).length : '';
        if (!o.items.length) box.innerHTML = '<div class="empty">' + o.empty + '</div>';
        else if (!items.length) box.innerHTML = '<div class="empty">Nothing matches "' + this.query.replace(/[<&"]/g, '') + '".</div>';
        for (const it of items) {
            const row = document.createElement('div');
            if (it.gone) {
                row.className = 'lrow gone';
                const t = document.createElement('span');
                t.textContent = '"' + it.name + '" deleted';
                const undo = Object.assign(document.createElement('button'), { textContent: 'Undo' });
                undo.onclick = async () => {
                    try { await o.restore(it); it.gone = false; this.render(); } catch (e) { App.status(e.message, true); }
                };
                row.append(t, undo);
                box.appendChild(row);
                continue;
            }
            row.className = 'lrow' + (it.name === this.selected ? ' on' : '');
            const src = o.thumb(it);
            let thumb;
            if (src) { thumb = document.createElement('img'); thumb.src = src; }
            else { thumb = document.createElement('div'); thumb.className = 'noimg'; thumb.textContent = o.noThumb ? o.noThumb(it) : 'no preview'; }
            const txt = document.createElement('div');
            txt.className = 'txt';
            const nm = Object.assign(document.createElement('div'), { className: 'nm', textContent: it.name });
            const meta = Object.assign(document.createElement('div'), { className: 'meta', textContent: o.meta(it) });
            txt.append(nm, meta);
            const badge = o.badge && o.badge(it);
            if (badge) txt.appendChild(Object.assign(document.createElement('div'), { className: 'badge', textContent: badge }));
            row.append(thumb, txt);
            if (o.remove) {
                const x = Object.assign(document.createElement('button'), { className: 'x', textContent: '×', title: 'Delete this one' });
                x.onclick = async (e) => {
                    e.stopPropagation();
                    try {
                        await o.remove(it);
                        it.gone = true;
                        if (this.selected === it.name) { const next = this.shown().find((q) => !q.gone); this.selected = next ? next.name : null; }
                        if (this.hovered === it.name) this.hovered = null;
                        this.render();
                        this.preview();
                    } catch (err) { App.status(err.message, true); }
                };
                row.appendChild(x);
            }
            row.onmouseenter = () => { this.hovered = it.name; this.preview(); };
            row.onmouseleave = () => { if (this.hovered === it.name) { this.hovered = null; this.preview(); } };
            row.onclick = () => { this.selected = it.name; this.render(); this.preview(); };
            row.ondblclick = () => {
                const b = o.buttons.find((x) => x.primary);
                if (b && !(b.disabled && b.disabled(it))) this.run(b, it);
            };
            box.appendChild(row);
        }
        this.buttons();
    },

    buttons() {
        const bar = $('pickBtns');
        bar.innerHTML = '';
        const it = this.selected ? this.item(this.selected) : null;
        for (const b of this.o.buttons) {
            const el = document.createElement('button');
            el.textContent = typeof b.label === 'function' ? b.label(it) : b.label;
            if (b.title) el.title = typeof b.title === 'function' ? b.title(it) : b.title;
            if (b.primary) el.classList.add('primary');
            if (b.only) el.classList.add(b.only);
            if (b.left) el.classList.add('pleft');
            el.disabled = !b.any && (!it || it.gone || !!(b.disabled && b.disabled(it)));
            el.onclick = () => this.run(b, it);
            bar.appendChild(el);
        }
    },

    // The big preview: the focused item's frames, looping, holding on the
    // last one for a moment each time round.
    preview() {
        if (!this.open) return;
        clearTimeout(this.anim);
        this.anim = null;
        const name = this.focus();
        const it = name ? this.item(name) : null;
        const live = it && !it.gone ? it : null;
        const img = $('pickImg');
        const p = live ? this.o.frames(live) : null;
        const has = !!(p && p.frames && p.frames.length);
        $('pickEmpty').classList.toggle('hidden', has);
        $('pickEmpty').textContent = live ? (this.o.noPreview ? this.o.noPreview(live) : 'No preview') : '';
        $('pickInfo').textContent = live ? this.o.info(live) : '';
        this.buttons();
        if (!has) { img.removeAttribute('src'); return; }
        const dt = 1000 / (p.fps || 24) * (p.step || 1);
        let i = 0;
        const tick = () => {
            if (!this.open || this.focus() !== name) return;
            img.src = p.frames[i];
            if (p.frames.length < 2) return;
            const last = i === p.frames.length - 1;
            i = last ? 0 : i + 1;
            this.anim = setTimeout(tick, last ? 900 : dt);
        };
        tick();
    },
};
