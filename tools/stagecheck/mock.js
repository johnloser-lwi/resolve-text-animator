// A stand-in for the panel's bridge to Resolve (preload.js's window.ta), so the
// window can be tried in a browser: three titles kept in memory, frames drawn
// with the browser's own text, boxes measured from that drawing.
(function () {
    const W = 1920, H = 1080;
    // An effect changed by hand (lib/ta.js edited): "<template> (edited)", else Custom.
    const mockEdited = (n) => (!n || n === 'Custom' ? 'Custom' : / \(edited\)$/.test(n) ? n : n + ' (edited)');
    const base = { textFont: 0, textStyle: 0, fontFamily: 'Helvetica Neue', fontStyle: 'Bold', textColorRed: 1, textColorGreen: 1, textColorBlue: 1, textColorAlpha: 1,
        textEnable: 1, sequence: "", counter: false, textTracking: 0, textLineSpacing: 1, textParagraphSpacing: 0, textAnchorH: 1, textAnchorV: 1, textJustify: 1, textWrap: 0, textStyles: '', enableIn: 1, groupMode: 1, animation: 1,
        startTime: 0, duration: 12, stagger: 2, easing: 2, springBounce: 0.25, easeX1: 0.25, easeY1: 0.1, easeX2: 0.25, easeY2: 1, enableOut: 0, linkOut: 1 };
    const store = [
        { key: 'a#TA', uid: 'a', tool: 'TA', name: 'Title', track: 2, start: 0, end: 120, leftOffset: 0, values: Object.assign({}, base, { textString: 'BIG HEADLINE', textSize: 0.14, textCenter: [0.5, 0.62] }) },
        { key: 'b#TA', uid: 'b', tool: 'TA', name: 'Title', track: 3, start: 0, end: 120, leftOffset: 0, values: Object.assign({}, base, { textString: 'a smaller line under it', textSize: 0.06, textCenter: [0.5, 0.45] }) },
        { key: 'c#TA', uid: 'c', tool: 'TA', name: 'Title', track: 4, start: 10, end: 120, leftOffset: 0, values: Object.assign({}, base, { textString: 'Corner tag', textSize: 0.05, textCenter: [0.2, 0.2], fontStyle: 'Regular' }) },
    ];
    const canvas = document.createElement('canvas');
    const g = canvas.getContext('2d');
    const font = (v, px) => (/bold/i.test(v.fontStyle) ? 'bold ' : '') + px + 'px "' + v.fontFamily + '", sans-serif';
    function box(l) {
        const v = l.values, px = v.textSize * H;
        g.font = font(v, px);
        const w = g.measureText(v.textString).width / W, h = px * 0.74 / H;
        const cx = v.textCenter[0], cy = 1 - v.textCenter[1];
        return { x1: cx - w / 2, x2: cx + w / 2, y1: cy - h / 2, y2: cy + h / 2 };
    }
    function render(max, onlyUids) {
        const s = Math.min(1, max / W);
        canvas.width = Math.round(W * s); canvas.height = Math.round(H * s);
        g.fillStyle = onlyUids ? '#000' : '#20242c'; g.fillRect(0, 0, canvas.width, canvas.height);
        for (const l of store) {
            if (onlyUids && !onlyUids.includes(l.uid)) continue;
            const v = l.values, b = box(l);
            g.font = font(v, v.textSize * H * s);
            g.fillStyle = 'rgb(' + [v.textColorRed, v.textColorGreen, v.textColorBlue].map((c) => Math.round(c * 255)).join(',') + ')';
            g.textBaseline = 'middle'; g.textAlign = 'center';
            g.fillText(v.textString, (b.x1 + b.x2) / 2 * canvas.width, (b.y1 + b.y2) / 2 * canvas.height);
        }
        return { data: canvas.toDataURL('image/jpeg', 0.9).split(',')[1], width: canvas.width, height: canvas.height };
    }
    const clone = (x) => JSON.parse(JSON.stringify(x));
    function mockFree(track, start, end, ignore) {
        return !store.some((x) => x.track === track && !(ignore instanceof Set ? ignore.has(x.uid) : x.uid === ignore) && x.start < end && x.end > start);
    }
    // A preview like the panel's: the words rising and fading in, on black.
    function mockPreview(n, words) {
        const c = document.createElement('canvas');
        c.width = 400; c.height = 225;
        const x = c.getContext('2d');
        const frames = [];
        words = words || ['BIG', 'HEADLINE'];
        for (let i = 0; i < n; i++) {
            x.fillStyle = '#000'; x.fillRect(0, 0, 400, 225);
            x.font = 'bold 40px "Helvetica Neue", sans-serif'; x.textBaseline = 'middle';
            let at = 90;
            words.forEach((w, k) => {
                const t = Math.max(0, Math.min(1, (i - k * 4) / 10)), e = 1 - Math.pow(1 - t, 3);
                x.globalAlpha = e; x.fillStyle = '#fff';
                x.fillText(w, at, 112 + (1 - e) * 30);
                at += x.measureText(w + ' ').width;
            });
            x.globalAlpha = 1;
            frames.push(c.toDataURL('image/jpeg', 0.8));
        }
        return { fps: 24, step: 1, frames };
    }
    const layouts = [
        { name: 'Lower third', layers: 2, length: 120, fps: 24, preview: mockPreview(22, ['Jane', 'Doe']) },
        { name: 'Big title stack', layers: 3, length: 96, fps: 24, preview: mockPreview(26) },
        { name: 'Old one', layers: 1, length: 72, fps: 24, preview: null },
    ];
    window.mockStore = store;
    window.mockChains = {};
    window.mockTemplates = [];
    window.mockTypes = [{ id: 'Glow', name: 'Glow', category: 'Blur' }, { id: 'Blur', name: 'Blur', category: 'Blur' }, { id: 'Fuse.NeoGlow', name: 'Neo Glow', category: 'NeoEdit' }, { id: 'ofx.com.blackmagicdesign.resolvefx.DropShadow', name: 'Drop Shadow', category: 'Resolve FX Stylize' }, { id: 'Transform', name: 'Transform', category: 'Transform' }];
    window.mockPlayhead = 60;
    window.mockWrites = [];
    window.ta = {
        info: async () => ({ name: 'Mock', uid: 'm', fps: 24, start: 0, end: 240, width: W, height: H, playhead: window.mockPlayhead, tracks: 4 }),
        layers: async () => clone(store),
        selectionIds: async () => [],
        read: async ({ key }) => clone(store.find((l) => l.key === key).values),
        options: async () => ['Regular', 'Bold'],
        frame: async ({ max }) => render(max || 960),
        bounds: async ({ uid }) => box(store.find((l) => l.uid === uid)),
        write: async ({ keys, values, perKey, undo }) => {
            window.mockWrites.push(clone({ keys, values, perKey, undo }));
            for (const k of keys || Object.keys(perKey)) Object.assign(store.find((l) => l.key === k).values, perKey ? perKey[k] : values);
            return keys || Object.keys(perKey);
        },
        // A counter: the keys are kept for a look, and the text shows the last.
        counter: async ({ key, keys, settings }) => {
            const l = store.find((x) => x.key === key);
            window.mockCounterKeys = window.mockCounterKeys || {};
            window.mockCounterKeys[key] = clone(keys);
            Object.assign(l.values, { counter: clone(settings), textString: keys[keys.length - 1][1] });
            return keys.length;
        },
        uncounter: async ({ key, text }) => { Object.assign(store.find((x) => x.key === key).values, { counter: false, textString: text }); return true; },
        // The preview engine's fonts, from tools/enginecheck/serve.js.
        fonts: async () => (await fetch('/fonts')).text(),
        fontFile: async ({ path }) => { const r = await fetch('/font?path=' + encodeURIComponent(path)); return r.ok ? new Uint8Array(await r.arrayBuffer()) : null; },
        describe: async () => {
            const out = {};
            let d = {};
            try { d = await (await fetch('../enginecheck/defaults.json')).json(); } catch { /* a few controls will do */ }
            for (const [k, v] of Object.entries(d)) out[k] = { type: Array.isArray(v) ? 'Point' : typeof v === 'string' ? 'Text' : 'Number', default: Array.isArray(v) ? 0 : v };
            out.textFont = Object.assign({}, out.textFont, { options: ['Helvetica Neue', 'Georgia'] });
            return out;
        },
        playheadFrame: async () => window.mockPlayhead,
        onTop: async (on) => { window.mockOnTop = on; return on; },
        footage: async () => window.mockFootage || [],
        audioClips: async () => window.mockAudio || [],
        // The effect stack, in memory: uid -> [{ name, id, label, bypass, values }]
        chain: async ({ key }) => clone((window.mockChains[key.split('#')[0]] || []).map(({ values, ...n }) => n)),
        chainEdit: async ({ keys, op }) => {
            for (const key of keys) {
                const uid = key.split('#')[0];
                const ch = window.mockChains[uid] = window.mockChains[uid] || [];
                if (op.add) {
                    const t = window.mockTypes.find((x) => x.id === op.add);
                    const base = op.add.split('.').pop().replace(/[^A-Za-z0-9]/g, '');
                    let n = 1; while (ch.some((c) => c.name === 'TAPost_' + base + n)) n++;
                    ch.push({ name: 'TAPost_' + base + n, id: op.add, label: t ? t.name : base, bypass: false, values: { Size: 0.5, Gain: 1, ColorRed: 1, ColorGreen: 0.8, ColorBlue: 0.2, ColorAlpha: 1, Mode: 0, Blend: 1 } });
                } else if (op.remove) { const i = ch.findIndex((c) => c.name === op.remove); if (i >= 0) ch.splice(i, 1); }
                else if (op.move) { const i = ch.findIndex((c) => c.name === op.move); if (i >= 0) { const [c] = ch.splice(i, 1); ch.splice(op.to, 0, c); } }
                else if (op.bypass) { const c = ch.find((x) => x.name === op.bypass); if (c) c.bypass = op.on; }
                const l = store.find((x) => x.uid === uid); if (l) l.values.effect = ch.length ? mockEdited(l.values.effect) : '';
            }
            window.mockChainOps = (window.mockChainOps || []).concat([op]);
            return keys;
        },
        nodeControls: async ({ key, node }) => {
            const c = (window.mockChains[key.split('#')[0]] || []).find((x) => x.name === node);
            const v = c.values;
            return [
                { i: 1, id: 'Size', name: 'Size', control: 'SliderControl', type: 'Number', min: 0, max: 2, value: v.Size },
                { i: 2, id: 'Gain', name: 'Gain', control: 'SliderControl', type: 'Number', min: 0, max: 4, value: v.Gain },
                { i: 3, id: 'ColorRed', name: 'Color Red', control: 'ColorControl', type: 'Number', group: 7, gid: 0, value: v.ColorRed },
                { i: 4, id: 'ColorGreen', name: 'Color Green', control: 'ColorControl', type: 'Number', group: 7, gid: 1, value: v.ColorGreen },
                { i: 5, id: 'ColorBlue', name: 'Color Blue', control: 'ColorControl', type: 'Number', group: 7, gid: 2, value: v.ColorBlue },
                { i: 6, id: 'ColorAlpha', name: 'Color Alpha', control: 'ColorControl', type: 'Number', group: 7, gid: 3, value: v.ColorAlpha },
                { i: 7, id: 'Mode', name: 'Mode', control: 'ComboControl', type: 'Number', options: ['Soft', 'Hard', 'Bloom'], value: v.Mode },
                { i: 8, id: 'Blend', name: 'Blend', control: 'SliderControl', type: 'Number', min: 0, max: 1, value: v.Blend },
            ];
        },
        nodeValues: async ({ keys, node, ids }) => {
            const out = {};
            for (const key of keys) { const c = (window.mockChains[key.split('#')[0]] || []).find((x) => x.name === node); if (c) { out[key] = {}; for (const id of ids) out[key][id] = c.values[id]; } }
            return out;
        },
        nodeWrite: async ({ keys, node, values, undo }) => {
            window.mockNodeWrites = (window.mockNodeWrites || []).concat([{ keys, node, values, undo }]);
            for (const key of keys) {
                const c = (window.mockChains[key.split('#')[0]] || []).find((x) => x.name === node);
                if (c) Object.assign(c.values, values);
                const l = store.find((x) => x.key === key); if (c && l && (undo === 'both' || undo === 'end')) l.values.effect = mockEdited(l.values.effect);
            }
            return keys;
        },
        nodeTypes: async () => window.mockTypes,
        templateFrom: async ({ key, name }) => {
            const ch = window.mockChains[key.split('#')[0]] || [];
            const t = { name, layers: 0, nodes: ch.map((c) => ({ name: c.name.replace('TAPost_', ''), type: c.id })), preview: null, time: Date.now() };
            window.mockTemplates.unshift(t);
            const l = store.find((x) => x.key === key); if (l) l.values.effect = name;
            return { name, nodes: t.nodes };
        },
        effects: async () => clone(window.mockTemplates),
        applyEffect: async ({ keys, name }) => {
            await new Promise((r) => setTimeout(r, window.mockSlow || 0));
            for (const key of keys) {
                const uid = key.split('#')[0];
                const t = name && window.mockTemplates.find((x) => x.name === name);
                window.mockChains[uid] = t ? t.nodes.map((n) => ({ name: 'TAPost_' + n.name, id: n.type, label: n.type.split('.').pop(), bypass: false, values: { Size: 0.5, Gain: 1, ColorRed: 1, ColorGreen: 0.8, ColorBlue: 0.2, ColorAlpha: 1, Mode: 0, Blend: 1 } })) : [];
                const l = store.find((x) => x.uid === uid); if (l) l.values.effect = name || '';
            }
            return keys;
        },
        effectLabel: async ({ key }) => (key.endsWith('#whole') ? window.mockWhole || '' : ''),
        effectToWhole: async ({ keys }) => {
            await new Promise((r) => setTimeout(r, window.mockSlow || 0));
            const l0 = store.find((x) => x.key === keys[0]);
            window.mockWhole = (l0 && l0.values.effect) || 'Custom';
            for (const k of keys) { const l = store.find((x) => x.key === k); if (l) { l.values.effect = ''; window.mockChains[l.uid] = []; } }
            return { label: window.mockWhole };
        },
        copyEffect: async ({ from, to }) => {
            const a = from.split('#')[0], b = to.split('#')[0];
            window.mockChains[b] = clone(window.mockChains[a] || []);
            const src = store.find((x) => x.uid === a), dst = store.find((x) => x.uid === b);
            if (dst) dst.values.effect = (src && src.values.effect) || '';
            return true;
        },
        deleteEffect: async ({ name }) => { window.mockTemplates = window.mockTemplates.filter((t) => t.name !== name); return true; },
        titlesFrame: async ({ uids, max }) => { window.mockTitleRenders = (window.mockTitleRenders || 0) + 1; return 'data:image/jpeg;base64,' + render(max || 960, uids).data; },
        // A stand-in "footage" frame: a sky-to-ground gradient with a horizon.
        reference: async ({ frame }) => {
            const c = document.createElement('canvas'); c.width = 640; c.height = 360;
            const x = c.getContext('2d');
            const g = x.createLinearGradient(0, 0, 0, 360); g.addColorStop(0, '#3d6fa8'); g.addColorStop(0.6, '#d9a066'); g.addColorStop(0.61, '#4a5a3a'); g.addColorStop(1, '#2a3320');
            x.fillStyle = g; x.fillRect(0, 0, 640, 360);
            x.fillStyle = '#20242c'; x.fillRect(420, 120, 120, 100);
            return { frame: frame ?? window.mockPlayhead, data: c.toDataURL('image/jpeg', 0.85) };
        },
        // Clip edits on the in-memory timeline, refusing overlaps as Resolve's do.
        move: async ({ uid, start, track }) => {
            const l = store.find((x) => x.uid === uid), len = l.end - l.start;
            const ns = start ?? l.start, nt = track ?? l.track;
            if (!mockFree(nt, ns, ns + len, uid)) throw new Error('V' + nt + ' is taken there.');
            l.start = ns; l.end = ns + len; l.track = nt; return true;
        },
        length: async ({ uid, length }) => {
            const l = store.find((x) => x.uid === uid);
            if (length > l.end - l.start && !mockFree(l.track, l.end, l.start + length, uid)) throw new Error('Something is in the way on V' + l.track + '.');
            l.end = l.start + length; return true;
        },
        stack: async ({ uids }) => {
            const spans = uids.map((u) => store.find((x) => x.uid === u)).sort((a, b) => a.start - b.start || a.track - b.track);
            const end = Math.max(...spans.map((s) => s.end));
            const mine = new Set(uids), targets = [];
            spans.forEach((s, i) => { let t = i ? targets[i - 1] + 1 : s.track; while (!mockFree(t, s.start, end, mine)) t++; targets.push(t); });
            spans.forEach((s, i) => { s.track = targets[i]; s.end = end; });
            window.mockStacked = spans.map((s) => [s.uid, s.track, s.start, s.end]);
            return true;
        },
        trimStart: async ({ uid, start }) => { const l = store.find((x) => x.uid === uid); l.start = start; window.mockTrim = { uid, start, end: l.end }; return true; }, remove: async () => true, playhead: async () => true,
        add: async () => { throw new Error('not in the mock'); },
        layouts: async () => layouts.filter((l) => !l.trashed).map(({ name, layers, length, fps, preview }) => ({ name, layers, length, fps, preview: !!preview })),
        layoutPreview: async ({ name }) => (layouts.find((l) => l.name === name) || {}).preview || null,
        saveLayout: async ({ name, layout, preview }) => {
            const n = name.trim();
            const i = layouts.findIndex((l) => l.name === n);
            const entry = { name: n, layout, layers: layout.layers.length, length: Math.max(...layout.layers.map((x) => x.relStart + x.length)), fps: 24, preview: preview ? mockPreview(preview.frames.length) : null };
            if (i >= 0) layouts[i] = entry; else layouts.unshift(entry);
            window.lastSavedPreview = preview;
            return n;
        },
        deleteLayout: async ({ name }) => { layouts.find((l) => l.name === name).trashed = true; return true; },
        restoreLayout: async ({ name }) => { layouts.find((l) => l.name === name).trashed = false; return true; },
        placeLayout: async ({ name }) => { window.lastPlaced = name; return []; },
        // mockPlaceFail: an id that is not placed.
        placeDesign: async ({ timeline, layers }) => {
            window.lastPlace = clone({ timeline, layers });
            const at = (await window.ta.info()).playhead, shift = at - Math.min(...layers.map((l) => l.start));
            return { at, made: layers.map((l) => {
                if (l.id === window.mockPlaceFail) return { id: l.id, error: 'font not installed: X' };
                const uid = 'p' + l.id + '-' + store.length;
                store.push({ key: uid + '#TA', uid, tool: 'TA', name: 'Title', track: 5 + l.relTrack, start: l.start + shift, end: l.start + shift + l.length, leftOffset: 0, values: Object.assign({}, base, clone(l.values)) });
                return { id: l.id, uid, track: 5 + l.relTrack };
            }) };
        },
        page: async () => window.mockPage || 'edit',
        convertToLayout: async ({ specs }) => { await new Promise((r) => setTimeout(r, 1500)); window.mockConverted = specs; return { layers: specs.map((t, i) => ({ key: 'L#TAL_' + (i + 1), uid: 'L#TAL_' + (i + 1), fusion: true, group: 'TextAnimatorLayout', track: 400 + i, start: t.start, end: t.end, values: t.values })), lost: [] }; },
        openEdit: async () => { window.mockPage = 'edit'; return true; },
        openFusion: async () => { await new Promise((r) => setTimeout(r, 800)); window.mockPage = 'fusion'; return { shown: true }; },
        fusionClipId: async () => null,
        fusionLayout: async () => ({ clip: null, group: null, layers: [] }),
        fusionCreate: async () => { throw new Error('not in the mock'); },
        clipFrame: async () => { throw new Error('not in the mock'); },
        subtitles: async () => window.mockSubtitles || { from: 'none', subs: [], track: 2 },
        // Spell check: the words in window.mockTypos are misspelt wherever they stand (lib/spelling.js).
        spellState: async () => ({ on: true, here: true }),
        spell: async ({ texts }) => texts.map((t) => {
            const out = [];
            for (const w of window.mockTypos || ['quikc', 'si', 'STYEL', 'EASEIR']) for (let i = t.indexOf(w); i >= 0; i = t.indexOf(w, i + 1)) out.push([i, w.length]);
            return out;
        }),
        spellMenu: async ({ word, text, at, len }) => { window.lastSpellMenu = { word, at, len, text }; return window.mockSpellPick || null; },
        readLayout: async ({ name }) => {
            const l = layouts.find((x) => x.name === name);
            if (l && l.layout) return clone(l.layout);
            // The canned ones: n layers, each a step higher and a colour of its own.
            const n = l ? l.layers : 1;
            return { version: 1, fps: 24, layers: Array.from({ length: n }, (_, i) => ({ relTrack: n - 1 - i, relStart: 0, length: 96, values: { textString: 'Layout ' + i, textSize: 0.08 + i * 0.02, textColorRed: 1, textColorGreen: 0.3 * i, textColorBlue: 0.2, textCenter: [0.5, 0.3 + i * 0.2] } })) };
        },
    };
    window.taEvents = Object.assign({ onPage() {}, onSpelling(fn) { window.mockSpelling = fn; } }, window.taEvents || {});
})();
