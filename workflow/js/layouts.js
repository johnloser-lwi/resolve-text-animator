// Layouts: saving the selected layers, and the picker that places them.
//
// Saving also renders the layers coming in (each clip alone, laid over the
// others on black) as a short preview. The picker lists every layout with
// its last frame, with a search (js/picker.js); hovering one plays its
// preview, × deletes it on the spot (Undo brings it back while it is open).
//
// Apply to Selected gives titles already on the timeline a layout's look,
// position and animation instead of placing new ones. Its layers and the
// selected titles pair up in the panel's layer order (top track first, then
// the earlier clip): a one-layer layout styles the first title only, and a
// four-layer one applied to three titles leaves its fourth layer out. Each
// title keeps its own text (and so its character styling) and its place on
// the timeline.
/* global App, Stage, Picker */
const Layouts = {
    open: false,
    list: [],
    previews: new Map(),   // name -> { fps, step, frames } | null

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
        const secs = (l) => Math.round(l.length / l.fps * 10) / 10;
        const layers = (l) => l.layers + ' layer' + (l.layers > 1 ? 's' : '');
        const n = () => App.selectedLayers().length;
        this.open = true;
        Picker.show({
            title: App.design ? 'Add a layout to the design, at ' + App.tc(this.frame) : 'Place a layout at Resolve\'s playhead (' + App.tc(this.frame) + ')',
            search: 'Search layouts',
            items: this.list,
            empty: 'No layouts yet.<br>Select some layers and press <b>Save Layout…</b>',
            thumb: (l) => { const p = this.previews.get(l.name); return p && p.frames.length ? p.frames[p.frames.length - 1] : null; },
            noThumb: (l) => (l.preview ? '…' : 'no preview'),
            meta: (l) => layers(l) + ' · ' + secs(l) + ' s',
            frames: (l) => this.previews.get(l.name) || null,
            noPreview: (l) => (l.preview && !this.previews.has(l.name) ? 'Loading…' : 'No preview (saved before previews existed: save it again to get one)'),
            info: (l) => `${l.name} · ${layers(l)} · ${secs(l)} s · its first animation starts at ${App.design ? 'the playhead' : 'Resolve\'s playhead, from V2 up'}`,
            remove: (l) => App.call('deleteLayout', { name: l.name }),
            restore: (l) => App.call('restoreLayout', { name: l.name }),
            buttons: [
                { label: () => (n() ? 'Apply to ' + n() + ' Selected' : 'Apply to Selected'), disabled: () => !n(),
                    title: () => (n() ? 'Give the selected titles this layout\'s look, position and animation, layer by layer (top track first); each keeps its text and its place on the timeline'
                        : 'Select titles first to give them a layout\'s look, position and animation'),
                    run: (l) => this.apply(l.name) },
                { label: 'Place', primary: true, only: 'only-edit', run: (l) => this.place(l.name) },
            ],
            onClose: () => { this.open = false; },
        });
        // Thumbnails arrive as their previews are read.
        for (const l of this.list) {
            if (!l.preview || this.previews.has(l.name)) continue;
            try { this.previews.set(l.name, await App.call('layoutPreview', { name: l.name })); } catch { this.previews.set(l.name, null); }
            if (!this.open) return;
            Picker.render();
            if (Picker.focus() === l.name) Picker.preview();
        }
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
        App.status('Placing "' + name + '"…');
        try {
            const layers = await App.call('placeLayout', { name, fromTrack: 2 });
            await App.load('uids', layers.map((l) => l.uid));
            App.status('Placed "' + name + '": ' + layers.length + ' title' + (layers.length > 1 ? 's' : ''));
        } catch (e) { App.status(e.message, true); }
    },
};
