// Layouts: saving the selected layers, and the picker that places them.
//
// Saving also renders the layers coming in (each clip alone, laid over the
// others on black) as a short preview. The picker lists every layout with
// its last frame; hovering one plays its preview, × deletes it on the spot
// (Undo brings it back while the picker is open).
//
// Apply to Selected gives titles already on the timeline a layout's look,
// position and animation instead of placing new ones. Its layers and the
// selected titles pair up in the panel's layer order (top track first, then
// the earlier clip): a one-layer layout styles the first title only, and a
// four-layer one applied to three titles leaves its fourth layer out. Each
// title keeps its own text (and so its character styling) and its place on
// the timeline.
/* global App, Stage, $ */
const Layouts = {
    open: false,
    list: [],
    previews: new Map(),   // name -> { fps, step, frames } | null
    selected: null,
    hovered: null,
    anim: null,

    async save() {
        const sel = App.selectedLayers();
        if (!sel.length) { App.status('Select the layers to save as a layout'); return; }
        const name = await App.dialog('Save ' + sel.length + ' layer' + (sel.length > 1 ? 's' : '') + ' as a layout', { kind: 'text', placeholder: 'Layout name' });
        if (!name) return;
        let existing = [];
        try { existing = await App.call('layouts'); } catch { /* none */ }
        if (existing.some((l) => l.name.toLowerCase() === name.trim().toLowerCase())) {
            const ok = await App.dialog('A layout called "' + name.trim() + '" exists. Replace it?', { kind: 'list', items: ['Replace'], value: 'Replace' });
            if (!ok) return;
        }
        const t0 = Math.min(...sel.map((l) => l.start)), v0 = Math.min(...sel.map((l) => l.track));
        const end = Math.max(...sel.map((l) => l.end));
        const layout = {
            version: 1, fps: App.info.fps, width: App.info.width, height: App.info.height,
            layers: sel.map((l) => ({ relTrack: l.track - v0, relStart: l.start - t0, length: l.end - l.start, values: App.copyValues(l) })),
        };
        // The preview: from the first frame until everything has come in, at
        // most 36 frames (every other frame, or sparser, for a long entrance).
        const last = Math.min(end - 1, App.settledFrame(sel) + 4);
        const span = Math.max(1, last - t0);
        const step = Math.max(1, Math.ceil(span / 36));
        const frames = [];
        for (let f = t0; f <= t0 + span; f += step) frames.push(f);
        const preview = { uids: [...new Set(sel.map((l) => l.uid))], frames, fps: App.info.fps, step };
        if (App.design) preview.images = frames.map((f) => Stage.picture(sel, f, 400));
        App.status('Saving "' + name.trim() + '"…');
        try {
            const n = await App.call('saveLayout', { name, layout, preview });
            this.previews.delete(n);
            App.status('Saved layout "' + n + '"');
        } catch (e) { App.status(e.message, true); }
    },

    async pick() {
        if (!App.info) { try { await App.refreshInfo(); } catch (e) { App.status(e.message, true); return; } }
        try { this.list = await App.call('layouts'); } catch (e) { App.status(e.message, true); return; }
        // Where it goes: Resolve's playhead, which the main process reads
        // again at the moment of placing. This copy is only for the title.
        try { await App.refreshInfo(); } catch { /* keep the last one */ }
        this.frame = App.info.playhead;
        $('pickTitle').textContent = App.design ? 'Add a layout to the design, at ' + App.tc(this.frame) : 'Place a layout at Resolve\'s playhead (' + App.tc(this.frame) + ')';
        this.selected = this.list.length ? this.list[0].name : null;
        this.hovered = null;
        this.open = true;
        $('picker').classList.remove('hidden');
        $('pickClose').onclick = () => this.close();
        $('pickPlace').onclick = () => this.place(this.selected);
        $('pickApply').onclick = () => this.apply(this.selected);
        $('picker').onclick = (e) => { if (e.target.id === 'picker') this.close(); };
        this.keys = (e) => {
            if (!this.open) return;
            if (e.key === 'Escape') { e.preventDefault(); this.close(); }
            else if (e.key === 'Enter' && this.selected) { e.preventDefault(); this.place(this.selected); }
            else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
                e.preventDefault();
                const names = this.list.filter((l) => !l.gone).map((l) => l.name);
                const i = names.indexOf(this.selected) + (e.key === 'ArrowDown' ? 1 : -1);
                if (names[i]) { this.selected = names[i]; this.render(); this.show(); }
            }
        };
        window.addEventListener('keydown', this.keys, true);
        this.render();
        this.show();
        // Thumbnails arrive as their previews are read.
        for (const l of this.list) {
            if (!l.preview || this.previews.has(l.name)) continue;
            try { this.previews.set(l.name, await App.call('layoutPreview', { name: l.name })); } catch { this.previews.set(l.name, null); }
            if (!this.open) return;
            this.render();
            if (this.focus() === l.name) this.show();
        }
    },

    close() {
        this.open = false;
        $('picker').classList.add('hidden');
        window.removeEventListener('keydown', this.keys, true);
        clearTimeout(this.anim);
        this.anim = null;
    },

    focus() { return this.hovered || this.selected; },

    render() {
        const box = $('pickList');
        box.innerHTML = '';
        if (!this.list.length) {
            box.innerHTML = '<div class="empty">No layouts yet.<br>Select some layers and press <b>Save Layout…</b></div>';
            $('pickPlace').disabled = true;
            $('pickApply').disabled = true;
            return;
        }
        for (const l of this.list) {
            const row = document.createElement('div');
            if (l.gone) {
                row.className = 'lrow gone';
                const t = document.createElement('span');
                t.textContent = '"' + l.name + '" deleted';
                const undo = Object.assign(document.createElement('button'), { textContent: 'Undo' });
                undo.onclick = async () => {
                    try { await App.call('restoreLayout', { name: l.name }); l.gone = false; this.render(); } catch (e) { App.status(e.message, true); }
                };
                row.append(t, undo);
                box.appendChild(row);
                continue;
            }
            row.className = 'lrow' + (l.name === this.selected ? ' on' : '');
            const p = this.previews.get(l.name);
            let thumb;
            if (p && p.frames.length) { thumb = document.createElement('img'); thumb.src = p.frames[p.frames.length - 1]; }
            else { thumb = document.createElement('div'); thumb.className = 'noimg'; thumb.textContent = l.preview ? '…' : 'no preview'; }
            const txt = document.createElement('div');
            txt.className = 'txt';
            const nm = document.createElement('div');
            nm.className = 'nm';
            nm.textContent = l.name;
            const meta = document.createElement('div');
            meta.className = 'meta';
            meta.textContent = l.layers + ' layer' + (l.layers > 1 ? 's' : '') + ' · ' + (Math.round(l.length / l.fps * 10) / 10) + ' s';
            txt.append(nm, meta);
            const x = Object.assign(document.createElement('button'), { className: 'x', textContent: '×', title: 'Delete this layout' });
            x.onclick = async (e) => {
                e.stopPropagation();
                try {
                    await App.call('deleteLayout', { name: l.name });
                    l.gone = true;
                    if (this.selected === l.name) { const next = this.list.find((q) => !q.gone); this.selected = next ? next.name : null; }
                    if (this.hovered === l.name) this.hovered = null;
                    this.render();
                    this.show();
                } catch (err) { App.status(err.message, true); }
            };
            row.append(thumb, txt, x);
            row.onmouseenter = () => { this.hovered = l.name; this.show(); };
            row.onmouseleave = () => { if (this.hovered === l.name) { this.hovered = null; this.show(); } };
            row.onclick = () => { this.selected = l.name; this.render(); this.show(); };
            row.ondblclick = () => this.place(l.name);
            box.appendChild(row);
        }
        $('pickPlace').disabled = !this.selected;
        const n = App.selectedLayers().length;
        const apply = $('pickApply');
        apply.disabled = !this.selected || !n;
        apply.textContent = n ? 'Apply to ' + n + ' Selected' : 'Apply to Selected';
        apply.title = n ? 'Give the selected titles this layout\'s look, position and animation, layer by layer (top track first); each keeps its text and its place on the timeline'
            : 'Select titles first to give them a layout\'s look, position and animation';
    },

    // The big preview: the focused layout's entrance, looping, holding on its
    // last frame for a moment each time round.
    show() {
        clearTimeout(this.anim);
        this.anim = null;
        const name = this.focus();
        const l = this.list.find((q) => q.name === name && !q.gone);
        const img = $('pickImg');
        const p = l ? this.previews.get(l.name) : null;
        $('pickEmpty').classList.toggle('hidden', !!(p && p.frames.length));
        $('pickEmpty').textContent = !l ? '' : l.preview && !this.previews.has(l.name) ? 'Loading…' : 'No preview (saved before previews existed: save it again to get one)';
        $('pickInfo').textContent = l ? `${l.name} · ${l.layers} layer${l.layers > 1 ? 's' : ''} · ${Math.round(l.length / l.fps * 10) / 10} s · its first animation starts at ${App.design ? 'the playhead' : 'Resolve\'s playhead, from V2 up'}` : '';
        if (!p || !p.frames.length) { img.removeAttribute('src'); return; }
        const dt = 1000 / (p.fps || 24) * (p.step || 1);
        let i = 0;
        const tick = () => {
            if (!this.open || this.focus() !== name) return;
            img.src = p.frames[i];
            const last = i === p.frames.length - 1;
            i = last ? 0 : i + 1;
            this.anim = setTimeout(tick, last ? 900 : dt);
        };
        tick();
    },

    // What a layout layer gives a title that keeps its own words: everything
    // but the text and the character styling that belongs to that text.
    styleOf(layer) {
        const v = Object.assign({}, layer.values);
        delete v.textString;
        delete v.textStyles;
        return v;
    },

    // A layout's layers in the panel's layer order (top track first).
    ordered(layout) { return [...layout.layers].sort((a, b) => b.relTrack - a.relTrack || a.relStart - b.relStart); },

    // The panel's layer order, for both sides of Apply to Selected.
    order(a, b) { return b.track - a.track || a.start - b.start; },

    async apply(name) {
        const sel = App.selectedLayers().sort(this.order);
        if (!name || !sel.length) return;
        this.close();
        let layout;
        try { layout = await App.call('readLayout', { name }); } catch (e) { App.status(e.message, true); return; }
        const layers = this.ordered(layout);
        const pairs = Math.min(layers.length, sel.length);
        const perKey = {};
        for (let i = 0; i < pairs; i++) perKey[sel[i].key] = this.styleOf(layers[i]);
        await App.edit(null, { perKey, label: 'Apply layout "' + name + '"' });
        const left = [];
        if (layers.length > pairs) left.push('its last ' + (layers.length - pairs === 1 ? 'layer was' : (layers.length - pairs) + ' layers were') + ' left out');
        if (sel.length > pairs) left.push((sel.length - pairs) + ' title' + (sel.length - pairs > 1 ? 's' : '') + ' had no layer to match and ' + (sel.length - pairs > 1 ? 'were' : 'was') + ' left as ' + (sel.length - pairs > 1 ? 'they were' : 'it was'));
        App.status('Applied "' + name + '" to ' + pairs + ' title' + (pairs > 1 ? 's' : '') + (left.length ? ' (' + left.join('; ') + ')' : ''));
    },

    async place(name) {
        if (!name) return;
        if (App.page !== 'edit') { App.status('Placing a layout works on the Edit page; on the Fusion page, Apply to Selected gives layers its look', true); return; }
        this.close();
        App.status('Placing "' + name + '"…');
        try {
            const layers = await App.call('placeLayout', { name, fromTrack: 2 });
            await App.load('uids', layers.map((l) => l.uid));
            App.status('Placed "' + name + '": ' + layers.length + ' title' + (layers.length > 1 ? 's' : ''));
        } catch (e) { App.status(e.message, true); }
    },
};
