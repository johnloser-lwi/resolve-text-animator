// The preview engine: titles drawn here, by the plugin's own code compiled for
// the browser (tools/engine), without asking Resolve. Line breaks, spacing,
// order, stagger and easing are the plugin's; at the timeline's own size the
// picture is too, but for footage, Fusion effects and colour management.
/* global TextAnimatorEngine */
(function (root) {
    const Engine = {
        ready: false,
        failed: null,
        slots: new Map(),    // layer key -> { id, sig }
        nextId: 1,
        asked: new Set(),    // files fetched, or not there
        fetching: 0,
        onFiles: () => {},   // called when a font or picture has arrived

        // fonts(): the list; file(path): its bytes (Uint8Array) or null.
        init(sources) {
            if (!this.starting) this.starting = this.start(sources).catch((e) => { this.failed = e; throw e; });
            return this.starting;
        },

        async start(sources) {
            this.sources = sources;
            this.m = await TextAnimatorEngine();
            const list = await sources.fonts();
            this.m.ccall('ta_fonts', 'number', ['string'], [list]);
            this.families = new Map();
            for (const line of list.split('\n')) {
                const [family, style] = line.split('\t');
                if (!family) continue;
                if (!this.families.has(family)) this.families.set(family, []);
                this.families.get(family).push(style);
            }
            this.ready = true;
        },

        controls(values) {
            let s = '';
            for (const k in values) {
                const v = values[k];
                if (v === null || v === undefined || (typeof v === 'object' && !Array.isArray(v))) continue;
                s += k + '\x1f' + (Array.isArray(v) ? v.join(',') : v === true ? 1 : v === false ? 0 : v) + '\x1e';
            }
            return s;
        },

        // layers: bottom first, [{ key, values, frames, length }] -- frames from
        // its clip's start. Answers the picture and where each layer drew,
        // as fractions (x right, y down), null for one that shows nothing.
        render(layers, w, h, pixelScale) {
            const m = this.m, boxes = new Map();
            m.ccall('ta_begin', null, ['number', 'number'], [w, h]);
            for (const l of layers) {
                const sig = this.controls(l.values);
                let s = this.slots.get(l.key);
                if (!s) { s = { id: this.nextId++, sig: null }; this.slots.set(l.key, s); }
                if (s.sig !== sig) { m.ccall('ta_layer', null, ['number', 'string'], [s.id, sig]); s.sig = sig; }
                const p = m.ccall('ta_draw', 'number', ['number', 'number', 'number', 'number'], [s.id, l.frames, l.length, pixelScale]);
                const b = p ? m.HEAP32.subarray(p >> 2, (p >> 2) + 4) : null;
                boxes.set(l.key, b ? { x1: b[0] / w, y1: b[1] / h, x2: b[2] / w, y2: b[3] / h } : null);
            }
            const px = m.ccall('ta_end', 'number', [], []);
            const image = new ImageData(new Uint8ClampedArray(m.HEAPU8.buffer, px, w * h * 4).slice(), w, h);
            this.fetchMissing();
            return { image, boxes };
        },

        // Where one layer would draw, without showing it: as render()'s boxes.
        measure(l, w, h, pixelScale) {
            const m = this.m, sig = this.controls(l.values);
            let s = this.slots.get(l.key);
            if (!s) { s = { id: this.nextId++, sig: null }; this.slots.set(l.key, s); }
            if (s.sig !== sig) { m.ccall('ta_layer', null, ['number', 'string'], [s.id, sig]); s.sig = sig; }
            m.ccall('ta_begin', null, ['number', 'number'], [w, h]);
            const p = m.ccall('ta_draw', 'number', ['number', 'number', 'number', 'number'], [s.id, l.frames, l.length, pixelScale]);
            const b = p ? m.HEAP32.subarray(p >> 2, (p >> 2) + 4) : null;
            const box = b ? { x1: b[0] / w, y1: b[1] / h, x2: b[2] / w, y2: b[3] / h } : null;
            this.fetchMissing();
            return box;
        },

        // Where a layer's characters sit at rest, laid out in a w x h frame
        // without drawing it: [{ i, x1, x2, y, em }] as frame fractions -- i its
        // place in the text (code points), x1..x2 the pen's span, y the baseline.
        chars(l, w, h) {
            const m = this.m, sig = this.controls(l.values);
            let s = this.slots.get(l.key);
            if (!s) { s = { id: this.nextId++, sig: null }; this.slots.set(l.key, s); }
            if (s.sig !== sig) { m.ccall('ta_layer', null, ['number', 'string'], [s.id, sig]); s.sig = sig; }
            const p = m.ccall('ta_chars', 'number', ['number', 'number', 'number'], [s.id, w, h]);
            this.fetchMissing();
            if (!p) return [];
            const f = m.HEAPF32, at = p >> 2, n = f[at], out = [];
            for (let k = 0; k < n; k++) {
                const o = at + 1 + k * 5;
                out.push({ i: f[o], x1: f[o + 1], x2: f[o + 2], y: f[o + 3], em: f[o + 4] });
            }
            return out;
        },

        // Character styling moved along with an edit of the text.
        restyle(before, after, styles) { return this.m.ccall('ta_restyle', 'string', ['string', 'string', 'string'], [before, after, styles]); },
        defaultFont() { return this.m.ccall('ta_default_font', 'string', [], []); },

        // Lets go of layers no longer shown.
        keep(keys) {
            for (const [k, s] of this.slots) if (!keys.has(k)) { this.m.ccall('ta_forget', null, ['number'], [s.id]); this.slots.delete(k); }
        },

        // Fonts and pictures the last drawing wanted: fetched, then drawn with.
        async fetchMissing() {
            const want = this.m.ccall('ta_missing', 'string', [], []).split('\n').filter((f) => f && !this.asked.has(f));
            if (!want.length) return;
            this.fetching++;
            let got = false;
            for (const f of want) {
                this.asked.add(f);
                let bytes = null;
                try { bytes = await this.sources.file(f); } catch { /* not there */ }
                if (!bytes) continue;
                const at = f.lastIndexOf('/');
                if (at > 0) this.m.FS.mkdirTree(f.slice(0, at));
                this.m.FS.writeFile(f, new Uint8Array(bytes));
                got = true;
            }
            this.fetching--;
            if (got) { this.m.ccall('ta_redraw', null, [], []); this.onFiles(); }
        },
    };
    root.TA_ENGINE = Engine;
})(this);
