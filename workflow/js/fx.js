// The Effects page: an effect stack for the selected titles -- Fusion nodes
// after each title's Text Animator node -- and templates. On the Fusion page
// it works on layers of the layout (each layer's chain before the merge), or
// with Whole Layout on the layout itself (one chain after the merge, run once
// on the merged picture); see main.js fxLayout.
//
//   Stack       the first selected title's nodes, in picture order. Drag to
//               reorder, the eye to bypass, x to remove, click to open its
//               controls. + Add Node picks from every node Fusion has.
//               Changes go to every selected title (a removal, reorder or
//               bypass to those that have that node).
//   Controls    the node's ordinary settings, from the node itself; Fusion's
//               common ones (Blend, channels, masks...) under More. They
//               edit every selected title with that node, and Undo takes a
//               whole drag back.
//   Templates   click to put one on the selected titles (replacing their
//               stack); Save as Template keeps the current stack; hover for
//               the preview; x deletes (Undo on the spot).
//
// Structure changes go through the title's comp file (main.js chainEdit),
// never by restructuring a live comp; controls are plain reads and writes.
/* global App, $ */
const COMMON = new Set(['Blend', 'ProcessWhenBlendIs00', 'ProcessRed', 'ProcessGreen', 'ProcessBlue', 'ProcessAlpha',
    'ApplyMaskInverted', 'MultiplyByMask', 'FitMask', 'MaskChannel', 'MaskLow', 'MaskHigh', 'MaskClipBlack', 'MaskClipWhite',
    'UseObject', 'UseMaterial', 'CorrectEdges', 'ObjectID', 'MaterialID', 'MotionBlur', 'Quality', 'ShutterAngle', 'CenterBias',
    'SampleSpread', 'UseGPU', 'HideInputs', 'ProcessLayers', 'Comments', 'FrameRenderScript', 'StartRenderScript', 'EndRenderScript',
    'blendGroup', 'blendIn', 'blend', 'ignoreContentShape', 'legacyIsProcessRGBOnly', 'IsNoTemporalFramesReqd',
    'srcProcessingAlphaMode', 'dstProcessingAlphaMode', 'resolvefxVersion', 'isLegacyComp', 'isLegacyBlur']);
const fxFmt = (v) => (typeof v === 'number' ? String(Math.round(v * 10000) / 10000) : '');
const fxHex = (r, g, b) => '#' + [r, g, b].map((x) => Math.round(Math.max(0, Math.min(1, x || 0)) * 255).toString(16).padStart(2, '0')).join('');

const Fx = {
    list: [],          // templates
    chain: [],         // the first selected title's nodes
    open: null,        // the node whose controls are showing
    busy: false,
    types: null,

    init() {
        this.box = $('fxPage');
        this.box.innerHTML = `
            <div class="qseg fxscope only-fusion" title="On the Fusion page: an effect per selected layer, or one on the whole layout after its merge (once, on the merged picture: lighter than one per layer)">
              <button data-scope="layers">Selected Layers</button><button data-scope="whole">Whole Layout</button></div>
            <div class="fxhead"><div id="fxApplied" class="dim"></div></div>
            <div class="fxsec">
              <div class="fxsechead"><span class="qhead">Stack</span>
                <span><button id="fxAdd" title="Add a Fusion node at the end of the selected titles' effect">+ Add Node</button>
                <button id="fxKeep" title="Keep this stack, with its settings, as a template">Save as Template…</button></span></div>
              <div id="fxStack"></div>
            </div>
            <div class="fxsec">
              <div class="fxsechead"><span class="qhead">Templates</span>
                <button id="fxRemove" title="Take the whole effect out of the selected titles">Remove Effect</button></div>
              <div class="fxbig"><img id="fxBigImg" alt=""><div id="fxBigNote" class="dim">Hover a template to see it</div></div>
              <div id="fxCards" class="fxcards"></div>
            </div>`;
        try { this.scope = localStorage.getItem('ta.fxScope') || 'layers'; } catch { this.scope = 'layers'; }
        for (const b of this.box.querySelectorAll('.fxscope button')) {
            b.onclick = () => {
                this.scope = b.dataset.scope;
                try { localStorage.setItem('ta.fxScope', this.scope); } catch { /* per-viewer */ }
                this.open = null;
                this.refresh();
            };
        }
        $('fxRemove').onclick = () => this.apply(null);
        $('fxAdd').onclick = () => this.pickNode();
        $('fxKeep').onclick = () => this.keep();
        let t = null;
        const later = () => { clearTimeout(t); t = setTimeout(() => this.refresh(), 120); };
        App.on('selection', later);
        App.on('layers', later);
        App.on('node', () => this.refresh());
        this.load();
    },

    // What the page works on: the selected titles (layers), or on the Fusion
    // page with Whole Layout, the layout itself (main.js fxLayout: the key of
    // a layer in it, marked #whole).
    scope: 'layers',
    wholeLabel: '',
    whole() { return App.page === 'fusion' && this.scope === 'whole'; },
    targets() {
        if (this.whole()) {
            const l = App.layers[0];
            return l ? [Object.assign({}, l, { key: l.key + '#whole', whole: true, values: Object.assign({}, l.values, { effect: this.wholeLabel }) })] : [];
        }
        return App.selectedLayers();
    },
    first() { return this.targets()[0] || null; },
    keys() { return this.targets().map((l) => l.key); },

    // --- the stack ----------------------------------------------------------
    async refresh() {
        const l = this.first();
        this.update();
        // Only while the page shows: reading a chain asks Resolve.
        for (const b of this.box.querySelectorAll('.fxscope button')) b.classList.toggle('on', b.dataset.scope === this.scope);
        if (!l || $('fxPage').classList.contains('hidden')) { this.chain = []; this.renderStack(); return; }
        try { this.chain = await App.call('chain', { key: l.key }); } catch (e) { this.chain = []; App.status(e.message, true); }
        if (l.whole) { try { this.wholeLabel = await App.call('effectLabel', { key: l.key }); } catch { this.wholeLabel = ''; } this.update(); }
        if (this.open && !this.chain.some((n) => n.name === this.open)) this.open = null;
        this.renderStack();
    },

    renderStack() {
        const box = $('fxStack');
        box.innerHTML = '';
        const l = this.first();
        if (!l) { box.innerHTML = '<div class="dim fxempty">Select titles to give them an effect.</div>'; return; }
        const ta = document.createElement('div');
        ta.className = 'fxrow fxsource';
        ta.innerHTML = '<span class="fxdot"></span><span>' + (l.whole ? 'The layout, all layers merged' : 'Text Animator') + '</span>';
        box.appendChild(ta);
        if (!this.chain.length) {
            const e = document.createElement('div');
            e.className = 'dim fxempty';
            e.textContent = 'No effect yet: + Add Node, or click a template.';
            box.appendChild(e);
        }
        this.chain.forEach((n, i) => {
            const row = document.createElement('div');
            row.className = 'fxrow' + (n.bypass ? ' fxoff' : '') + (this.open === n.name ? ' fxopen' : '');
            row.draggable = true;
            const grip = Object.assign(document.createElement('span'), { className: 'fxgrip', textContent: '⠿', title: 'Drag to reorder' });
            const label = Object.assign(document.createElement('span'), { className: 'fxlabel', textContent: n.label });
            label.title = n.name.replace(/^TAPost_/, '') + ' · ' + n.id;
            const eye = Object.assign(document.createElement('button'), { className: 'fxeye', textContent: n.bypass ? '○' : '◉', title: n.bypass ? 'Turn this node back on' : 'Bypass this node' });
            eye.onclick = (e) => { e.stopPropagation(); this.edit({ bypass: n.name, on: !n.bypass }, (n.bypass ? 'On: ' : 'Bypass: ') + n.label); };
            const x = Object.assign(document.createElement('button'), { className: 'fxx2', textContent: '×', title: 'Remove this node' });
            x.onclick = (e) => { e.stopPropagation(); this.edit({ remove: n.name }, 'Removed ' + n.label); };
            row.append(grip, label, eye, x);
            row.onclick = () => { this.open = this.open === n.name ? null : n.name; this.renderStack(); };
            row.addEventListener('dragstart', (e) => { this.dragging = n.name; e.dataTransfer.effectAllowed = 'move'; row.classList.add('fxdrag'); });
            row.addEventListener('dragend', () => { this.dragging = null; row.classList.remove('fxdrag'); });
            row.addEventListener('dragover', (e) => { if (this.dragging && this.dragging !== n.name) { e.preventDefault(); row.classList.add('fxover'); } });
            row.addEventListener('dragleave', () => row.classList.remove('fxover'));
            row.addEventListener('drop', (e) => {
                e.preventDefault();
                row.classList.remove('fxover');
                const from = this.dragging;
                if (from && from !== n.name) this.edit({ move: from, to: i }, 'Moved ' + (this.chain.find((c) => c.name === from) || {}).label);
            });
            box.appendChild(row);
            if (this.open === n.name) {
                const panel = document.createElement('div');
                panel.className = 'fxcontrols';
                panel.innerHTML = '<div class="dim">Reading its controls…</div>';
                box.appendChild(panel);
                this.loadControls(n, panel);
            }
        });
    },

    // A structure change on the selected titles, through the comp file.
    async edit(op, label) {
        const keys = this.keys();
        if (!keys.length || this.busy) return;
        this.busy = true;
        this.update();
        App.status(label + '…');
        try {
            await App.call('chainEdit', { keys, op });
            App.status(label);
        } catch (e) { App.status(e.message, true); }
        this.busy = false;
        await App.reload();
        await this.refresh();
    },

    // --- a node's controls ---------------------------------------------------
    async loadControls(n, panel) {
        const l = this.first();
        let list;
        try { list = await App.call('nodeControls', { key: l.key, node: n.name }); } catch (e) { panel.innerHTML = '<div class="dim">Could not read its controls: ' + e.message + '</div>'; return; }
        panel.innerHTML = '';
        if (!list.length) { panel.innerHTML = '<div class="dim">No settings to show for this node.</div>'; return; }
        // Colours are four inputs in one control group.
        const groups = new Map();
        const items = [];
        for (const c of list) {
            if (c.control === 'ColorControl' && c.group) {
                if (!groups.has(c.group)) { const g = { kind: 'color', parts: [] }; groups.set(c.group, g); items.push(g); }
                groups.get(c.group).parts.push(c);
            } else items.push({ kind: 'one', c });
        }
        const main = document.createElement('div');
        const more = document.createElement('details');
        more.className = 'fxmore';
        more.innerHTML = '<summary>More</summary>';
        for (const it of items) {
            const common = it.kind === 'color' ? it.parts.every((p) => COMMON.has(p.id)) : COMMON.has(it.c.id);
            const el = it.kind === 'color' ? this.colorControl(n, it.parts) : this.oneControl(n, it.c);
            if (el) (common ? more : main).appendChild(el);
        }
        panel.append(main);
        if (more.children.length > 1) panel.append(more);
    },

    // Writes to every selected title with this node: one undo step from
    // press to release (begin / none / end), one write in flight, the latest
    // value wins; the panel's Undo gets the values from before.
    writer(n, ids, label) {
        const w = { pending: null, inflight: false, begun: false, final: false };
        const send = async (values, final) => {
            if (w.inflight) { w.pending = values; if (final) w.final = true; return; }
            const keys = this.keys();
            w.inflight = true;
            if (!w.begun) {
                w.before = await App.call('nodeValues', { keys, node: n.name, ids }).catch(() => ({}));
            }
            const undo = !w.begun ? (final ? 'both' : 'begin') : (final ? 'end' : 'none');
            w.begun = true;
            try { await App.call('nodeWrite', { keys, node: n.name, values, undo, label: n.label + ': ' + label }); } catch (e) { App.status(e.message, true); }
            App.gen++;
            App.emit('frame');
            w.inflight = false;
            if (final) {
                const after = {};
                for (const k of Object.keys(w.before || {})) after[k] = values;
                App.recordNode({ node: n.name, label: n.label + ': ' + label, before: w.before || {}, after });
                w.begun = false;
                return;
            }
            if (w.pending) { const v = w.pending, f = w.final; w.pending = null; w.final = false; send(v, f); }
        };
        return send;
    },

    row(label, ...kids) {
        const r = document.createElement('div');
        r.className = 'row';
        const l = Object.assign(document.createElement('label'), { textContent: label, title: label });
        r.append(l, ...kids);
        return r;
    },

    oneControl(n, c) {
        const send = this.writer(n, [c.id], c.name);
        const set = (v, final) => send({ [c.id]: v }, final);
        if (c.control === 'CheckboxControl') {
            const cb = Object.assign(document.createElement('input'), { type: 'checkbox', checked: !!c.value });
            cb.onchange = () => set(cb.checked ? 1 : 0, true);
            const w = document.createElement('div');
            w.appendChild(cb);
            return this.row(c.name, w);
        }
        if (c.options && c.options.length && /Combo|MultiButton/.test(c.control)) {
            const sel = document.createElement('select');
            c.options.forEach((o, i) => sel.add(new Option(o, c.type === 'FuID' ? (c.ids[i] || o) : i)));
            sel.value = String(c.value ?? 0);
            sel.onchange = () => set(c.type === 'FuID' ? sel.value : +sel.value, true);
            return this.row(c.name, sel);
        }
        if (c.type === 'Point') {
            const w = document.createElement('div');
            w.className = 'pt';
            const v = Array.isArray(c.value) ? c.value.slice() : [0.5, 0.5];
            for (const axis of [0, 1]) {
                const inp = Object.assign(document.createElement('input'), { type: 'number', step: 0.005, value: fxFmt(v[axis]) });
                inp.onchange = () => { const x = parseFloat(inp.value); if (Number.isFinite(x)) { v[axis] = x; set(v.slice(), true); } };
                w.appendChild(inp);
            }
            return this.row(c.name, w);
        }
        if (c.type === 'Text' || c.type === 'FuID') {
            const inp = Object.assign(document.createElement('input'), { value: c.value ?? '' });
            inp.onchange = () => set(inp.value, true);
            return this.row(c.name, inp);
        }
        if (c.type === 'Number') {
            const lo = c.min ?? 0, hi = c.max ?? 1;
            const step = c.integer ? 1 : Math.pow(10, Math.floor(Math.log10(Math.max(1e-6, (hi - lo) / 200))));
            const clamp = (x) => Math.max(c.minAllowed ?? -Infinity, Math.min(c.maxAllowed ?? Infinity, x));
            const wrap = document.createElement('div');
            wrap.className = 'num';
            const range = Object.assign(document.createElement('input'), { type: 'range', min: lo, max: hi, step, value: c.value ?? c.default ?? 0 });
            const num = Object.assign(document.createElement('input'), { type: 'number', step: 'any', value: fxFmt(c.value) });
            range.oninput = () => { num.value = fxFmt(+range.value); set(clamp(+range.value), false); };
            range.onchange = () => set(clamp(+range.value), true);
            num.onchange = () => { const x = parseFloat(num.value); if (Number.isFinite(x)) set(clamp(x), true); };
            wrap.append(range, num);
            return this.row(c.name, wrap);
        }
        return null;
    },

    colorControl(n, parts) {
        parts.sort((a, b) => (a.gid ?? 0) - (b.gid ?? 0));
        const [r, g, b, a] = parts;
        const ids = parts.map((p) => p.id);
        const send = this.writer(n, ids, 'colour');
        const w = document.createElement('div');
        w.className = 'col';
        const pick = Object.assign(document.createElement('input'), { type: 'color', value: fxHex(r && r.value, g && g.value, b && b.value) });
        const vals = () => {
            const h = pick.value, v = {};
            [r, g, b].forEach((p, i) => { if (p) v[p.id] = parseInt(h.slice(1 + i * 2, 3 + i * 2), 16) / 255; });
            return v;
        };
        let al = null;
        const hex = hexField((c) => {   // eslint-disable-line no-undef
            pick.value = c.rgb;
            const v = vals();
            if (c.alpha !== null && a) { v[a.id] = c.alpha; if (al) { al.value = c.alpha; al.title = 'Opacity ' + Math.round(c.alpha * 100) + '%'; } }
            send(v, true);
        });
        hex.value = pick.value.toUpperCase();
        pick.oninput = () => { hex.value = pick.value.toUpperCase(); send(vals(), false); };
        pick.onchange = () => send(vals(), true);
        w.append(pick, hex);
        if (a) {
            // Opacity: a slider, its own undo step per drag.
            const sendA = this.writer(n, [a.id], 'opacity');
            al = Object.assign(document.createElement('input'), { type: 'range', min: 0, max: 1, step: 0.01, value: a.value ?? 1, className: 'alpha', title: 'Opacity ' + Math.round((a.value ?? 1) * 100) + '%' });
            al.oninput = () => { al.title = 'Opacity ' + Math.round(+al.value * 100) + '%'; sendA({ [a.id]: +al.value }, false); };
            al.onchange = () => sendA({ [a.id]: +al.value }, true);
            w.append(Object.assign(document.createElement('span'), { className: 'dim', textContent: 'α' }), al);
        }
        return this.row((r && r.name || 'Color').replace(/\s*Red$/i, ''), w);
    },

    // --- the node picker -----------------------------------------------------
    async pickNode() {
        const l = this.first();
        if (!l) { App.status('Select titles first'); return; }
        if (!this.types || !this.types.length) {
            try { this.types = await App.call('nodeTypes', { key: l.key }); } catch (e) { App.status(e.message, true); return; }
            if (!this.types.length) { try { this.types = await App.call('nodeTypes', { key: l.key, refresh: true }); } catch (e) { App.status(e.message, true); return; } }
        }
        const recent = (() => { try { return JSON.parse(localStorage.getItem('ta.recentNodes') || '[]'); } catch { return []; } })();
        const type = await new Promise((resolve) => {
            const modal = $('modal'), body = $('modalBody'), box = modal.querySelector('.box');
            $('modalTitle').textContent = this.whole() ? 'Add a node to the whole layout' : 'Add a node to ' + this.targets().length + ' title' + (this.targets().length > 1 ? 's' : '');
            body.innerHTML = '';
            const q = Object.assign(document.createElement('input'), { placeholder: 'Search ' + this.types.length + ' nodes: glow, blur, shadow…' });
            const list = document.createElement('div');
            list.className = 'fxpick';
            const refresh = Object.assign(document.createElement('a'), { href: '#', textContent: 'Refresh the list from Fusion', className: 'fxrefresh' });
            body.append(q, list, refresh);
            let chosen = null;
            const done = (ok) => { modal.classList.add('hidden'); box.classList.remove('wide'); resolve(ok ? chosen : null); };
            const draw = () => {
                list.innerHTML = '';
                const s = q.value.trim().toLowerCase();
                const hits = this.types.filter((t) => !s || t.name.toLowerCase().includes(s) || t.category.toLowerCase().includes(s) || t.id.toLowerCase().includes(s));
                const sections = [];
                if (!s && recent.length) sections.push(['Recent', recent.map((id) => this.types.find((t) => t.id === id)).filter(Boolean)]);
                const byCat = new Map();
                for (const t of hits) { const c = t.category || 'Other'; if (!byCat.has(c)) byCat.set(c, []); byCat.get(c).push(t); }
                for (const [c, ts] of byCat) sections.push([c, ts]);
                let shown = 0;
                for (const [cat, ts] of sections) {
                    if (shown > 400) break;
                    list.appendChild(Object.assign(document.createElement('div'), { className: 'fxcat', textContent: cat }));
                    for (const t of ts) {
                        const it = document.createElement('div');
                        it.className = 'fxpickitem' + (chosen === t.id ? ' on' : '');
                        it.textContent = t.name;
                        it.title = t.id;
                        it.onclick = () => { chosen = t.id; for (const x of list.querySelectorAll('.fxpickitem')) x.classList.toggle('on', x === it); };
                        it.ondblclick = () => { chosen = t.id; done(true); };
                        list.appendChild(it);
                        shown++;
                    }
                }
                if (!shown) list.appendChild(Object.assign(document.createElement('div'), { className: 'dim', textContent: 'Nothing matches.' }));
            };
            q.oninput = draw;
            q.onkeydown = (e) => {
                if (e.key === 'Enter') { const first = list.querySelector('.fxpickitem.on') || list.querySelector('.fxpickitem'); if (first) { chosen = first.title; done(true); } }
                if (e.key === 'Escape') done(false);
            };
            refresh.onclick = async (e) => {
                e.preventDefault();
                refresh.textContent = 'Reading the list…';
                try { this.types = await App.call('nodeTypes', { key: l.key, refresh: true }); } catch (err) { App.status(err.message, true); }
                refresh.textContent = 'Refresh the list from Fusion';
                draw();
            };
            $('modalOk').onclick = () => done(true);
            $('modalCancel').onclick = () => done(false);
            box.classList.add('wide');
            modal.classList.remove('hidden');
            draw();
            setTimeout(() => q.focus(), 0);
        });
        if (!type) return;
        try { localStorage.setItem('ta.recentNodes', JSON.stringify([type, ...recent.filter((x) => x !== type)].slice(0, 8))); } catch { /* per-viewer */ }
        const name = (this.types.find((t) => t.id === type) || {}).name || type;
        const before = new Set(this.chain.map((n) => n.name));
        await this.edit({ add: type }, 'Added ' + name);
        const added = this.chain.find((n) => !before.has(n.name));
        if (added) { this.open = added.name; this.renderStack(); }
    },

    async keep() {
        const l = this.first();
        if (!l || !this.chain.length) { App.status('Build a stack on a title first'); return; }
        const name = await App.dialog('Save this stack as a template', { kind: 'text', placeholder: 'Template name' });
        if (!name) return;
        App.status('Saving "' + name + '"…');
        try {
            const r = await App.call('templateFrom', { key: l.key, name, frame: this.previewFrame(l) });
            App.status('Saved "' + r.name + '": ' + r.nodes.map((n) => n.name).join(' → '));
        } catch (e) { App.status(e.message, true); }
        await App.reload();
        await this.load();
    },

    // --- templates -----------------------------------------------------------
    async load() {
        try { this.list = await App.call('effects'); } catch (e) { App.status(e.message, true); }
        this.render();
        this.refresh();
    },

    update() {
        const s = this.targets();
        if (this.whole() && $('fxApplied')) {
            $('fxApplied').textContent = !s.length ? 'No layout to give an effect' : 'The whole layout: ' + (this.wholeLabel ? (this.wholeLabel === 'Custom' ? 'its own stack' : this.wholeLabel) : 'no effect') + ' (after the merge, once)';
            $('fxRemove').disabled = !s.length || !this.wholeLabel || this.busy;
            $('fxAdd').disabled = !s.length || this.busy;
            $('fxKeep').disabled = !s.length || this.busy;
            return;
        }
        const names = [...new Set(s.map((l) => l.values.effect || ''))];
        const el = $('fxApplied');
        if (!el) return;
        el.textContent = !s.length ? 'Select titles to give them an effect'
            : names.length > 1 ? 'The selected titles have different effects; the stack shows the first'
                : names[0] ? (s.length > 1 ? s.length + ' titles' : 'This title') + ': ' + (names[0] === 'Custom' ? 'its own stack' : names[0])
                    : 'No effect on ' + (s.length > 1 ? 'these titles' : 'this title');
        $('fxRemove').disabled = !s.length || (names.length === 1 && !names[0]) || this.busy;
        $('fxAdd').disabled = !s.length || this.busy;
        $('fxKeep').disabled = !s.length || this.busy;
        for (const c of this.box.querySelectorAll('.fxcard[data-name]')) {
            c.classList.toggle('on', names.length === 1 && names[0] === c.dataset.name);
            c.classList.toggle('off', !s.length || this.busy);
        }
        this.box.classList.toggle('fxbusy', this.busy);
    },

    render() {
        const box = $('fxCards');
        box.innerHTML = '';
        const add = document.createElement('div');
        add.className = 'fxcard fxadd';
        add.innerHTML = '<div class="plus">+</div><div>Paste Nodes</div>';
        add.title = 'A template from nodes copied in Fusion (Cmd+C)';
        add.onclick = () => this.create();
        box.appendChild(add);
        for (const fx of this.list) {
            const c = document.createElement('div');
            if (fx.gone) {
                c.className = 'fxcard fxgone';
                c.innerHTML = '<div class="dim"></div>';
                c.firstChild.textContent = '"' + fx.name + '" deleted';
                const undo = Object.assign(document.createElement('button'), { textContent: 'Undo' });
                undo.onclick = async () => { try { await App.call('restoreEffect', { name: fx.name }); fx.gone = false; this.render(); } catch (e) { App.status(e.message, true); } };
                c.appendChild(undo);
                box.appendChild(c);
                continue;
            }
            c.className = 'fxcard';
            c.dataset.name = fx.name;
            const thumb = document.createElement('div');
            thumb.className = 'fxthumb';
            if (fx.preview) thumb.style.backgroundImage = 'url(' + fx.preview + ')';
            else thumb.textContent = fx.nodes.map((n) => n.type.split('.').pop()).join(' → ');
            const nm = Object.assign(document.createElement('div'), { className: 'fxname', textContent: fx.name });
            const meta = Object.assign(document.createElement('div'), { className: 'fxmeta dim', textContent: fx.nodes.length + ' node' + (fx.nodes.length > 1 ? 's' : '') });
            const x = Object.assign(document.createElement('button'), { className: 'fxx', textContent: '×', title: 'Delete this template' });
            x.onclick = async (e) => {
                e.stopPropagation();
                try { await App.call('deleteEffect', { name: fx.name }); fx.gone = true; this.render(); } catch (err) { App.status(err.message, true); }
            };
            const re = Object.assign(document.createElement('button'), { className: 'fxre', textContent: '↻', title: 'A new preview from the selected title (it must have this template)' });
            re.onclick = async (e) => {
                e.stopPropagation();
                const l = this.targets().find((q) => q.values.effect === fx.name);
                if (!l) { App.status('Select a title that has "' + fx.name + '" for its preview'); return; }
                try { fx.preview = await App.call('effectPreview', { name: fx.name, uid: l.uid, frame: this.previewFrame(l) }); this.render(); } catch (err) { App.status(err.message, true); }
            };
            c.append(thumb, nm, meta, x, re);
            c.title = fx.nodes.map((n) => n.name + ' (' + n.type + ')').join('\n');
            c.onclick = () => this.apply(fx.name);
            c.onmouseenter = () => this.big(fx);
            c.onmouseleave = () => this.big(null);
            box.appendChild(c);
        }
        this.update();
    },

    big(fx) {
        const img = $('fxBigImg'), note = $('fxBigNote');
        if (fx && fx.preview) { img.src = fx.preview; note.textContent = ''; }
        else { img.removeAttribute('src'); note.textContent = fx ? 'No preview yet: apply it once to make one' : 'Hover a template to see it'; }
    },

    previewFrame(l) {
        return App.frame >= l.start && App.frame < l.end ? App.frame : App.settledFrame([l]);
    },

    async apply(name) {
        const s = this.targets();
        if (!s.length || this.busy) return;
        this.busy = true;
        this.update();
        App.status(name ? 'Putting "' + name + '" on ' + s.length + ' title' + (s.length > 1 ? 's' : '') + '…' : 'Taking the effect out…');
        try {
            await App.call('applyEffect', { keys: s.map((l) => l.key), name, previewFrame: this.previewFrame(s[0]) });
            App.status(name ? '"' + name + '" is on ' + s.length + ' title' + (s.length > 1 ? 's' : '') : 'Effect removed');
        } catch (e) { App.status(e.message, true); }
        this.busy = false;
        this.open = null;
        await App.reload();
        await this.load();
    },

    async create() {
        const r = await this.pasteDialog();
        if (!r) return;
        try {
            const saved = await App.call('saveEffect', r);
            App.status('Saved "' + saved.name + '": ' + saved.nodes.map((n) => n.name).join(' → '));
            await this.load();
        } catch (e) { App.status(e.message, true); }
    },

    pasteDialog() {
        return new Promise((resolve) => {
            const modal = $('modal'), body = $('modalBody'), box = modal.querySelector('.box');
            $('modalTitle').textContent = 'Template from Fusion nodes';
            body.innerHTML = '';
            const name = Object.assign(document.createElement('input'), { placeholder: 'Name, e.g. Glow + Shadow' });
            const ta = Object.assign(document.createElement('textarea'), { rows: 10, placeholder: 'Paste Fusion nodes here (select them in Fusion, Cmd+C)', spellcheck: false });
            ta.className = 'fxpaste';
            body.append(name, ta);
            setTimeout(() => name.focus(), 0);
            const done = (ok) => {
                modal.classList.add('hidden');
                box.classList.remove('wide');
                resolve(ok && name.value.trim() && ta.value.trim() ? { name: name.value.trim(), text: ta.value } : null);
            };
            $('modalOk').onclick = () => done(true);
            $('modalCancel').onclick = () => done(false);
            box.classList.add('wide');
            modal.classList.remove('hidden');
        });
    },
};
