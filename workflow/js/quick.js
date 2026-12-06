// Quick Apply: the common animations as a few buttons, for the selected
// layers. Every button writes ordinary Text Animator controls (the mapping is
// in the tables below), so the Inspector shows exactly what was set and can
// take it further.
//
//   Looks     one-click recipes for the entrance (the exit follows it)
//   In        By (Character / Word / Line / All), a direction pad (centre =
//             no movement), Fade / Scale / Blur, Distance, Speed, Easing
//   Out       Off / Reverse (back the way it came) / Continue (on through) /
//             Own (its own pad, toggles and easing)
//   Counter   a number in the text counting from one value to another
//             (counter.js), written as keys on the Text
//   Sequence  Next cues the next element to start at the playhead (the
//             panel's or Resolve's, whichever moved last); Back takes the
//             last cue off, Clear all of them. Writes the Sequence control.
/* global App, $, TA_EASING, TA_ENGINE, Inspector, Stage, Counter */
(function (root) {
    const E = TA_EASING;
    // Angles are where a unit comes FROM on the way in (y down), and where it
    // goes TO on the way out.
    const DIRS = {
        up: { in: 90, out: 270, glyph: '↑' }, down: { in: 270, out: 90, glyph: '↓' },
        left: { in: 0, out: 180, glyph: '←' }, right: { in: 180, out: 0, glyph: '→' },
        upLeft: { in: 45, out: 225, glyph: '↖' }, upRight: { in: 135, out: 315, glyph: '↗' },
        downLeft: { in: 315, out: 135, glyph: '↙' }, downRight: { in: 225, out: 45, glyph: '↘' },
    };
    const PAD = [['upLeft', 'up', 'upRight'], ['left', null, 'right'], ['downLeft', 'down', 'downRight']];
    // Animate By's menu positions: Paragraph (4) came last, so it is shown
    // here in its place rather than in its number's.
    const BY = [[0, 'Char', 'Each character'], [1, 'Word', 'Each word'], [2, 'Line', 'Each line as drawn: a line that wraps is several'],
        [4, 'Para', 'Each paragraph: what a line break starts, however many lines it wraps onto'], [3, 'All', 'Everything at once']];
    const DIST = { S: 2, M: 5, L: 12 };   // % of frame height
    // Duration, and stagger per unit kind (characters overlap more than lines),
    // indexed by Animate By: Char, Word, Line, All, Paragraph.
    const SPEED = {
        Fast: { duration: 8, stagger: [1, 2, 4, 0, 4] },
        Normal: { duration: 12, stagger: [1.5, 3, 6, 0, 6] },
        Slow: { duration: 20, stagger: [2.5, 5, 9, 0, 9] },
    };
    const EASES = {
        Smooth: { type: E.CUBIC_OUT },
        Snappy: { type: E.CUSTOM, b: [0.16, 1, 0.3, 1] },
        Overshoot: { type: E.BACK_OUT },
        Spring: { type: E.SPRING, bounce: 0.3 },
    };
    const LOOKS = [
        { name: 'Fade Up', by: 1, dir: 'up', dist: 'S', ease: 'Smooth', speed: 'Normal' },
        { name: 'Word Rise', by: 1, dir: 'up', dist: 'M', ease: 'Snappy', speed: 'Normal' },
        { name: 'Char Pop', by: 0, dir: null, scale: true, ease: 'Overshoot', speed: 'Fast' },
        { name: 'Drop In', by: 1, dir: 'down', dist: 'M', ease: 'Spring', speed: 'Normal' },
        { name: 'Slide In', by: 2, dir: 'right', dist: 'L', ease: 'Snappy', speed: 'Normal' },
        { name: 'Blur In', by: 1, dir: null, blur: true, ease: 'Smooth', speed: 'Slow' },
        { name: 'Spring Up', by: 0, dir: 'up', dist: 'M', ease: 'Spring', speed: 'Normal' },
        { name: 'Typewriter', by: 0, dir: null, ease: 'Linear', speed: 'Type', noFade: true },
    ];

    // Align and distribute: what Stage.align does, with a drawn icon each.
    const ARRANGE = [
        ['left', 'Align left edges'], ['hcenter', 'Align centres, across'], ['right', 'Align right edges'],
        ['top', 'Align top edges'], ['vcenter', 'Align middles, up and down'], ['bottom', 'Align bottom edges'],
        ['dh', 'Distribute across: equal gaps (three or more layers)'], ['dv', 'Distribute up and down: equal gaps (three or more layers)'],
    ];
    const svg = (body) => '<svg viewBox="0 0 24 24" width="20" height="20" fill="currentColor">' + body + '</svg>';
    const line = (x1, y1, x2, y2) => '<rect x="' + Math.min(x1, x2) + '" y="' + Math.min(y1, y2) + '" width="' + (Math.abs(x2 - x1) || 1.5) + '" height="' + (Math.abs(y2 - y1) || 1.5) + '" opacity=".9"/>';
    const box = (x, y, w, h) => '<rect x="' + x + '" y="' + y + '" width="' + w + '" height="' + h + '" rx="1" opacity=".55"/>';
    // Justify: lines of text lined up left, centred or right.
    const tl = (x, y, w) => '<rect x="' + x + '" y="' + y + '" width="' + w + '" height="2" rx="1"/>';
    const JUSTIFY = [
        svg(tl(4, 6, 16) + tl(4, 11, 10) + tl(4, 16, 13)),
        svg(tl(4, 6, 16) + tl(7, 11, 10) + tl(5.5, 16, 13)),
        svg(tl(4, 6, 16) + tl(10, 11, 10) + tl(7, 16, 13)),
    ];
    const ICONS = {
        left: svg(line(3, 3, 3, 21) + box(6, 6, 13, 4) + box(6, 14, 8, 4)),
        hcenter: svg(line(11.25, 3, 11.25, 21) + box(5, 6, 14, 4) + box(8, 14, 8, 4)),
        right: svg(line(20.5, 3, 20.5, 21) + box(5, 6, 13, 4) + box(10, 14, 8, 4)),
        top: svg(line(3, 3, 21, 3) + box(6, 6, 4, 13) + box(14, 6, 4, 8)),
        vcenter: svg(line(3, 11.25, 21, 11.25) + box(6, 5, 4, 14) + box(14, 8, 4, 8)),
        bottom: svg(line(3, 20.5, 21, 20.5) + box(6, 5, 4, 13) + box(14, 10, 4, 8)),
        dh: svg(line(3, 3, 3, 21) + line(20.5, 3, 20.5, 21) + box(6, 7, 3, 10) + box(10.5, 7, 3, 10) + box(15, 7, 3, 10)),
        dv: svg(line(3, 3, 21, 3) + line(3, 20.5, 21, 20.5) + box(7, 6, 10, 3) + box(7, 10.5, 10, 3) + box(7, 15, 10, 3)),
    };

    // Every animation setting a Look starts from: the plugin's defaults, so a
    // look is exactly that look and nothing left over from before (a rotation,
    // a custom order...). Not here: when it plays within the clip (Start, End
    // Offset, Clip Length Override), which is placement rather than the look.
    const ANIM_DEFAULTS = {
        enableIn: 1, groupMode: 1, animation: 1, fadeIn: 1,
        duration: 12, stagger: 2, staggerByLength: 0,
        distanceUnits: 0, slideDistance: 4, slideAngle: 90, startScale: 1, startRotation: 0, startBlur: 0,
        easing: 2, springBounce: 0.25, easeX1: 0.25, easeY1: 0.1, easeX2: 0.25, easeY2: 1,
        enableOut: 0, linkOut: 1, mirrorOut: 1, outGroupMode: 1, outAnimation: 1, outFade: 1,
        outDuration: 12, outStagger: 2,
        outSlideDistance: 4, outSlideAngle: 90, outStartScale: 1, outStartRotation: 0, outStartBlur: 0,
        outEasing: 2, outSpringBounce: 0.25,
        order: 0, lineOrder: 0, randomSeed: 0, manualOrder: '', linkGroups: '', sequence: '',
        revealStart: 1, singleElement: 0, revealEnd: 0, isolate: 0,
        outOrder: 0, outLineOrder: 0, outRandomSeed: 0,
    };

    // The Text Animator inputs of one stage.
    const K = {
        in: { by: 'groupMode', anim: 'animation', fade: 'fadeIn', angle: 'slideAngle', dist: 'slideDistance', scale: 'startScale', blur: 'startBlur', ease: 'easing', bounce: 'springBounce', dur: 'duration', stag: 'stagger' },
        out: { by: 'outGroupMode', anim: 'outAnimation', fade: 'outFade', angle: 'outSlideAngle', dist: 'outSlideDistance', scale: 'outStartScale', blur: 'outStartBlur', ease: 'outEasing', bounce: 'outSpringBounce', dur: 'outDuration', stag: 'outStagger' },
    };

    function easeValues(stage, name) {
        const k = K[stage], v = {};
        if (name === 'Linear') { v[k.ease] = E.LINEAR; return v; }
        const e = EASES[name];
        v[k.ease] = e.type;
        if (e.b) Object.assign(v, { easeX1: e.b[0], easeY1: e.b[1], easeX2: e.b[2], easeY2: e.b[3] });
        if (e.bounce !== undefined) v[k.bounce] = e.bounce;
        return v;
    }

    // Whether a title's values are a look's entrance.
    function isLook(v, look) {
        // A title from before Fade existed fades: read its missing value as 1.
        const val = (n) => v[n] ?? (n === 'fadeIn' ? 1 : NaN);
        return Object.entries(lookValues(look)).every(([n, x]) => (typeof x === 'number' ? Math.abs(val(n) - x) < 1e-3 : v[n] === x));
    }

    // Which of the named easings a stage's values are, if any.
    function easeName(stage, v) {
        const k = K[stage], t = v[k.ease];
        if (t === E.LINEAR) return 'Linear';
        for (const [n, e] of Object.entries(EASES)) {
            if (e.type !== t) continue;
            if (e.b && ![v.easeX1, v.easeY1, v.easeX2, v.easeY2].every((x, i) => Math.abs(x - e.b[i]) < 1e-3)) continue;
            return n;
        }
        return null;
    }

    function dirName(stage, v) {
        const k = K[stage];
        if (v[k.anim] === 0) return null;
        const a = ((v[k.angle] % 360) + 360) % 360;
        for (const [n, d] of Object.entries(DIRS)) if (Math.abs(d[stage] - a) < 0.5) return n;
        return 'other';
    }

    function speedName(stage, v) {
        const k = K[stage];
        for (const [n, s] of Object.entries(SPEED)) if (Math.abs(v[k.dur] - s.duration) < 0.01) return n;
        return null;
    }

    function distName(stage, v) {
        const k = K[stage];
        for (const [n, d] of Object.entries(DIST)) if (Math.abs(v[k.dist] - d) < 0.01) return n;
        return null;
    }

    // The values a look writes: the entrance, and an exit that reverses it.
    function lookValues(look) {
        const v = { enableIn: 1, fadeIn: look.noFade ? 0 : 1, groupMode: look.by, startScale: look.scale ? 0.5 : 1, startBlur: look.blur ? 3 : 0 };
        if (look.dir) Object.assign(v, { animation: 1, slideAngle: DIRS[look.dir].in, slideDistance: DIST[look.dist] });
        else v.animation = 0;
        if (look.speed === 'Type') Object.assign(v, { duration: 1, stagger: 2 });
        else Object.assign(v, { duration: SPEED[look.speed].duration, stagger: SPEED[look.speed].stagger[look.by] });
        Object.assign(v, easeValues('in', look.ease));
        return v;
    }

    // ------------------------------------------------------------ sequence
    // The plugin's Sequence control: "frame:element" cues, frames in clip
    // frames, elements counted from 1 in reveal order. Read with the plugin's
    // own rule (src/animator.cpp, validSequence): sorted by frame, and a later
    // cue must name a later element; the rest is ignored there, so here too.
    const Seq = {
        parse(s) {
            const raw = [];
            for (const piece of String(s || '').split(/[,;\n]/)) {
                const m = /(-?[\d.]+)\D+?(\d+)/.exec(piece);
                if (m && isFinite(+m[1])) raw.push({ frame: +m[1], index: parseInt(m[2], 10) });
            }
            raw.sort((a, b) => a.frame - b.frame);
            const kept = [];
            for (const c of raw) {
                const last = kept[kept.length - 1];
                if (c.index >= 1 && (!last || (c.frame > last.frame && c.index > last.index))) kept.push(c);
            }
            return kept;
        },
        format(cues) { return cues.map((c) => Math.round(c.frame * 1000) / 1000 + ':' + c.index).join(', '); },
        // How many elements the title reveals, when that can be told from its
        // text: links, merges and splits change it, and so does reading the
        // input's pixels instead of the Text tab. Null when it can't.
        count(v) {
            if (!v.textEnable || v.linkGroups || v.mergeAt || v.splitBefore) return null;
            const t = String(v.textString || '');
            const mode = v.groupMode ?? 1;
            if (mode === 0) return t.replace(/\s/g, '').length;
            if (mode === 1) return t.split(/\s+/).filter(Boolean).length;
            const paras = t.split('\n').filter((x) => x.trim()).length;
            if (mode === 2) return v.textWrap > 0 ? null : paras;   // wrapped rows: only the plugin knows
            if (mode === 4) return paras;
            return 1;
        },
        // What Next would do to layer l at timeline frame f: { cues, value } or
        // { why } when it can't.
        next(l, f) {
            const v = l.values;
            if (f < l.start || f >= l.end) return { why: 'the playhead is outside it' };
            const cf = f - l.start;
            const cues = this.parse(v.sequence);
            const last = cues[cues.length - 1];
            const index = last ? last.index + 1 : 1;
            const n = this.count(v);
            if (n !== null && index > n) return { why: 'all ' + n + ' elements are cued' };
            if (last && cf <= last.frame) return { why: 'element ' + index + ' has to start after element ' + last.index + ' (move the playhead past ' + App.tc(l.start + last.frame) + ')' };
            const cue = { frame: cf, index };
            return { cue, n, value: this.format(cues.concat([cue])) };
        },
    };

    // The plugin's cueAllowed (src/animator.cpp): why a cue can't go in, or ''.
    function cueRefusal(cues, c) {
        const me = 'element ' + c.index;
        for (const q of cues) {
            const other = 'element ' + q.index, at = 'frame ' + q.frame;
            if (q.frame === c.frame) return at + ' already starts ' + other;
            if (q.frame < c.frame && q.index >= c.index) return me + ' cannot start after ' + other + ', which starts at ' + at;
            if (q.frame > c.frame && q.index <= c.index) return me + ' cannot start before ' + other + ', which starts at ' + at;
        }
        return '';
    }

    // The Sequencer: while it is on, the stage shows each element of the
    // selected titles, numbered in reveal order, and a click on one cues it to
    // start at the playhead -- the plugin's Sequence By Clicking, on the
    // panel's stage. Click a cued element at another frame to move its cue
    // there, on its own frame to take it off; a click that would put elements
    // out of order is refused, with the reason, and nothing is written.
    // Temporary: Esc, the button, or leaving Quick Apply turns it off.
    //
    // Where each element is comes from the preview engine: the title drawn
    // once per element with only that element showing (Start At it, One Per
    // Clip, Isolate), settled at the clip's end. Kept until the title changes.
    const PALETTE = ['#4fc3f7', '#81c784', '#ba68c8', '#ff8a65', '#4db6ac', '#f06292', '#9575cd', '#aed581'];
    const Sequencer = {
        on: false,
        msg: '',
        cache: new Map(),    // layer key -> { sig, els: [{ index, x1, y1, x2, y2 }] }

        init() {
            window.addEventListener('keydown', (e) => {
                if (e.key === 'Escape' && this.on) { e.preventDefault(); this.set(false); }
            });
            App.on('layers', () => { const keys = new Set(App.layers.map((l) => l.key)); for (const k of this.cache.keys()) if (!keys.has(k)) this.cache.delete(k); });
        },

        // A font arriving changes where everything is: measure again.
        hook() {
            if (this.hooked) return;
            this.hooked = true;
            const was = TA_ENGINE.onFiles;
            TA_ENGINE.onFiles = () => { was(); this.cache.clear(); if (this.on) { Stage.draw(); Quick.updateSeq(); } };
        },

        set(on) {
            on = !!on;
            if (on && !(TA_ENGINE.ready && App.info)) { App.status('The Sequencer needs the preview engine, which has not started', true); on = false; }
            if (on === this.on) return;
            if (on) this.hook();
            this.on = on;
            this.msg = '';
            if (on) App.status('Sequencer on: click an element to start it at the playhead (Esc to stop)');
            Quick.updateSeq();
            Stage.draw();
        },

        // The elements of layer l, in reveal order, as fractions of the frame.
        elements(l) {
            if (!l.values.textEnable || !TA_ENGINE.ready || !App.info) return [];
            const f = l.end - 1;
            const base = Stage.engineLayer(l, f);
            const vals = Object.assign({}, base.values, { sequence: '', enableIn: 1, enableOut: 0, revealEnd: 0, singleElement: 1, isolate: 1 });
            const sig = TA_ENGINE.controls(vals) + '|' + base.frames + '|' + base.length + '|' + App.info.width + 'x' + App.info.height;
            const had = this.cache.get(l.key);
            if (had && had.sig === sig) return had.els;
            const d = Stage.engineDims(960);
            const n = Seq.count(l.values);
            const els = [];
            for (let i = 1; i <= (n ?? 400); i++) {
                const b = TA_ENGINE.measure({ key: '__sequencer', values: Object.assign({}, vals, { revealStart: i }), frames: base.frames, length: base.length }, d.w, d.h, d.k);
                if (!b) { if (n === null) break; continue; }
                els.push(Object.assign({ index: i }, b));
            }
            // Not kept while a font is still on its way: it is measured again
            // when it comes.
            if (!TA_ENGINE.fetching && els.length) this.cache.set(l.key, { sig, els });
            return els;
        },

        // The selected titles showing at the panel's frame, top track first.
        layers() {
            const f = App.frame;
            return App.selectedLayers().filter((l) => !l.off && f >= l.start && f < l.end).sort((a, b) => b.track - a.track);
        },

        // The element under p (fractions), the smallest when boxes overlap.
        hitAt(p) {
            const pad = 3 / Math.max(1, Stage.rect.w);
            for (const l of this.layers()) {
                let best = null;
                for (const el of this.elements(l)) {
                    if (p.x < el.x1 - pad || p.x > el.x2 + pad || p.y < el.y1 - pad || p.y > el.y2 + pad) continue;
                    const area = (el.x2 - el.x1) * (el.y2 - el.y1);
                    if (!best || area < best.area) best = { l, el, area };
                }
                if (best) return best;
            }
            return null;
        },

        say(msg) { this.msg = msg; Quick.updateSeq(); Stage.draw(); },

        async click({ l, el }) {
            try { await App.refreshResolveFrame(); } catch { /* the last one read */ }
            const f = Quick.seqFrame();
            if (f < l.start || f >= l.end) { this.say('Not cued: the playhead is outside ' + App.label(l)); return; }
            const cue = { frame: f - l.start, index: el.index };
            const cues = Seq.parse(l.values.sequence);
            const mine = cues.findIndex((q) => q.index === cue.index);
            let label = 'cue element ' + cue.index;
            if (mine >= 0) {
                const had = cues.splice(mine, 1)[0];
                if (had.frame === cue.frame) {
                    this.msg = '';
                    await App.edit(null, { perKey: { [l.key]: { sequence: Seq.format(cues) } }, label: 'Sequencer: take element ' + cue.index + ' off' });
                    App.status('Element ' + cue.index + ' is no longer cued');
                    return;
                }
                label = 'move element ' + cue.index;
            }
            const why = cueRefusal(cues, cue);
            if (why) { this.say('Not cued: ' + why); return; }
            this.msg = '';
            await App.edit(null, { perKey: { [l.key]: { sequence: Seq.format(Seq.parse(Seq.format(cues.concat([cue])))) } }, label: 'Sequencer: ' + label });
            App.status('Element ' + cue.index + ' starts at ' + App.tc(f));
        },

        // The numbered boxes, over the stage (X, Y: fractions to canvas px).
        draw(c, X, Y) {
            if (!this.on) return;
            c.save();
            c.font = '600 11px -apple-system, sans-serif';
            for (const l of this.layers()) {
                const cues = Seq.parse(l.values.sequence);
                for (const el of this.elements(l)) {
                    const cue = cues.find((q) => q.index === el.index);
                    const x = X(el.x1) - 2, y = Y(el.y1) - 2, w = X(el.x2) - X(el.x1) + 4, h = Y(el.y2) - Y(el.y1) + 4;
                    c.strokeStyle = cue ? '#ffd833' : PALETTE[(el.index - 1) % PALETTE.length];
                    c.lineWidth = cue ? 2.5 : 1;
                    c.strokeRect(x + 0.5, y + 0.5, w, h);
                    c.fillStyle = c.strokeStyle;
                    c.textAlign = 'left';
                    c.textBaseline = 'bottom';
                    c.fillText(String(el.index), x, y - 1);
                    if (cue) {
                        c.textAlign = 'center';
                        c.textBaseline = 'middle';
                        c.fillStyle = 'rgba(0,0,0,0.65)';
                        const t = '@' + cue.frame, tw = c.measureText(t).width + 8;
                        c.fillRect(x + w / 2 - tw / 2, y + h / 2 - 8, tw, 16);
                        c.fillStyle = '#ffd833';
                        c.fillText(t, x + w / 2, y + h / 2);
                    }
                }
            }
            c.restore();
        },
    };

    const Quick = {
        stage: 'in',

        init() {
            this.box = $('quick');
            this.build();
            App.on('selection', () => this.update());
            App.on('values', () => this.update());
            App.on('layers', () => this.update());
            App.on('frame', () => this.updateSeq());
            App.on('alignMode', () => this.update());
            Sequencer.init();
        },

        sel() { return App.selectedLayers(); },
        v() { const s = this.sel(); return s.length ? s[0].values : null; },

        // One undo step, every selected layer.
        set(values, label) {
            if (!this.sel().length) return;
            App.edit(values, { label: 'Quick: ' + label });
        },

        build() {
            const b = this.box;
            b.innerHTML = '';
            const h = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text !== undefined) e.textContent = text; return e; };

            this.note = h('div', 'qnote dim');
            b.appendChild(this.note);

            // Arrange: align and distribute, as on the stage's toolbar.
            const arr = h('div', 'qsec');
            arr.appendChild(h('div', 'qhead', 'Arrange'));
            const rel = h('div', 'qseg qrel');
            this.relBtns = [['sel', 'To Selection', 'Line the layers up with each other'], ['frame', 'To Frame', 'Line each layer up with the frame'],
                ['group', 'As Group', 'Line the layers up with the frame all together, as one: they keep their places relative to each other']].map(([id, label, title]) => {
                const x = h('button', null, label);
                x.title = title;
                x.onclick = () => App.setAlignMode(id);
                rel.appendChild(x);
                return [id, x];
            });
            arr.appendChild(rel);
            const tools = h('div', 'qarrange');
            this.alignBtns = ARRANGE.map(([how, title]) => {
                const x = h('button', 'qicon');
                x.innerHTML = ICONS[how];
                x.title = title;
                x.onclick = () => Stage.align(how);
                tools.appendChild(x);
                return [how, x];
            });
            arr.appendChild(tools);
            b.appendChild(arr);

            // Text: how the lines line up with each other (Justify), and which
            // point of the text sits on its position (Anchor).
            const txt = h('div', 'qsec');
            txt.appendChild(h('div', 'qhead', 'Text'));
            const jseg = h('div', 'qseg qjust');
            this.justBtns = [[0, 'left'], [1, 'centre'], [2, 'right']].map(([i, name]) => {
                const x = h('button', 'qicon');
                x.innerHTML = JUSTIFY[i];
                x.title = 'Justify ' + name + ': lines of different lengths line up on the ' + name;
                x.onclick = () => this.set({ textJustify: i }, 'justify ' + name);
                jseg.appendChild(x);
                return [i, x];
            });
            const jrow = h('div', 'qrow');
            jrow.append(h('label', null, 'Justify'), jseg);
            txt.appendChild(jrow);
            const pad = h('div', 'qpad qanchor');
            const HN = ['left', 'centre', 'right'], VN = ['top', 'middle', 'bottom'];
            this.anchorBtns = [];
            for (let av = 0; av < 3; av++) {
                for (let ah = 0; ah < 3; ah++) {
                    const x = h('button', null, '');
                    x.title = 'Anchor ' + (av === 1 && ah === 1 ? 'centre' : VN[av] + ' ' + HN[ah]) +
                        ': this point of the text sits on its position, and stays put when the text grows or changes. The text does not move.';
                    x.onclick = () => this.setAnchor(ah, av);
                    pad.appendChild(x);
                    this.anchorBtns.push([ah, av, x]);
                }
            }
            const arow = h('div', 'qrow qtall');
            arow.append(h('label', null, 'Anchor'), pad);
            txt.appendChild(arow);
            b.appendChild(txt);

            // Looks
            const looks = h('div', 'qsec');
            const lh = h('div', 'qhead qlookhead');
            lh.appendChild(document.createTextNode('Looks'));
            const keepL = h('label', 'check qkeep');
            this.keep = Object.assign(document.createElement('input'), { type: 'checkbox' });
            try { this.keep.checked = localStorage.getItem('ta.keepAnim') === '1'; } catch { /* default off */ }
            this.keep.onchange = () => { try { localStorage.setItem('ta.keepAnim', this.keep.checked ? '1' : '0'); } catch { /* per-viewer */ } };
            keepL.title = 'Off: a look replaces the whole animation (rotation, order, exit...). On: it only changes what it sets.';
            keepL.append(this.keep, document.createTextNode(' Keep my other settings'));
            lh.appendChild(keepL);
            looks.appendChild(lh);
            const grid = h('div', 'qlooks');
            this.lookTiles = LOOKS.map((look) => {
                const t = h('button', 'qlook');
                const c = h('canvas');
                c.width = 120; c.height = 64;
                t.append(c, h('div', null, look.name));
                t.title = look.name + ': the whole animation set to this look, with the exit reversing it (unless Keep my other settings is on).';
                t.onclick = () => this.set(Object.assign(this.keep.checked ? {} : Object.assign({}, ANIM_DEFAULTS), lookValues(look), { enableOut: 1, linkOut: 1, mirrorOut: 1 }), look.name);
                t.onmouseenter = () => this.playTile(c, look, true);
                t.onmouseleave = () => this.playTile(c, look, false);
                this.drawTile(c, look, 1);
                grid.appendChild(t);
                return { t, look };
            });
            looks.appendChild(grid);
            b.appendChild(looks);

            this.sections = {};
            for (const stage of ['in', 'out']) this.sections[stage] = this.stageSection(stage, h);
            b.append(this.sections.in.el, this.sections.out.el, this.counterSection(h), this.seqSection(h));
            this.foldable();
            this.update();
        },

        // A new anchor for each selected layer, with its position moved to
        // match, so the text stays where it is: the anchor point moves across
        // the text's box by half its size per step.
        setAnchor(ah, av) {
            const s = this.sel();
            if (!s.length) return;
            const perKey = {};
            for (const l of s) {
                const v = l.values, b = Stage.box(l);   // eslint-disable-line no-undef
                const c = (v.textCenter || [0.5, 0.5]).slice();
                const dh = ah - (v.textAnchorH ?? 1), dv = av - (v.textAnchorV ?? 1);
                c[0] += dh / 2 * (b.x2 - b.x1);
                c[1] -= dv / 2 * (b.y2 - b.y1);   // textCenter's y is up, the box's down
                perKey[l.key] = { textAnchorH: ah, textAnchorV: av, textCenter: c };
            }
            App.edit(null, { perKey, label: 'Quick: anchor' });
        },

        // Each section's heading shows or hides it (remembered); Alt-click
        // shows that one alone.
        foldable() {
            let closed = [];
            try { closed = JSON.parse(localStorage.getItem('ta.quickClosed') || '[]'); } catch { /* none */ }
            const secs = [...this.box.querySelectorAll(':scope > .qsec')];
            const save = () => {
                const names = secs.filter((s) => s.classList.contains('qclosed')).map((s) => s.dataset.sec);
                try { localStorage.setItem('ta.quickClosed', JSON.stringify(names)); } catch { /* per-viewer */ }
            };
            for (const sec of secs) {
                const head = sec.querySelector(':scope > .qhead');
                if (!head) continue;
                sec.dataset.sec = head.firstChild.textContent.trim();
                sec.classList.toggle('qclosed', closed.includes(sec.dataset.sec));
                head.classList.add('qfold');
                head.title = 'Show or hide ' + sec.dataset.sec + ' (Alt-click: show only this one)';
                head.addEventListener('click', (e) => {
                    if (e.target.closest('label, input, button')) return;
                    if (e.altKey) for (const o of secs) o.classList.toggle('qclosed', o !== sec);
                    else sec.classList.toggle('qclosed');
                    save();
                });
            }
        },

        // Counter: the dialog, and a way back.
        counterSection(h) {
            const el = h('div', 'qsec not-design');   // keys on the Fusion node
            el.appendChild(h('div', 'qhead', 'Counter'));
            const btns = h('div', 'qseqbtns');
            this.ctrBtn = h('button', 'qseqnext', 'Counter…');
            this.ctrBtn.title = 'Make the number in the text count, with text before and after it';
            this.ctrBtn.onclick = () => Counter.apply();
            this.ctrRemove = h('button', null, 'Remove');
            this.ctrRemove.title = 'Stop counting: the text keeps the final value';
            this.ctrRemove.onclick = () => Counter.remove();
            btns.append(this.ctrBtn, this.ctrRemove, h('span'));
            this.ctrInfo = h('div', 'qseqinfo dim');
            el.append(btns, this.ctrInfo);
            return el;
        },

        updateCounter() {
            if (!this.ctrInfo) return;
            const s = this.sel();
            const l = s[0];
            this.ctrInfo.textContent = l ? Counter.describe(l) + (s.length > 1 ? ' · applies to all ' + s.length + ' layers' : '') : '';
            this.ctrBtn.textContent = Counter.of(l) ? 'Edit Counter…' : 'Counter…';
            this.ctrBtn.disabled = !l || !s.every((x) => x.values.textEnable);
            if (l && !s.every((x) => x.values.textEnable)) this.ctrInfo.textContent = 'Counters need the Text tab\'s own text (Use This Text).';
            this.ctrRemove.disabled = !s.some((x) => x.values.counter);
        },

        // Sequence: Next, Next, Next -- each a cue at the playhead.
        seqSection(h) {
            const el = h('div', 'qsec');
            el.appendChild(h('div', 'qhead', 'Sequence'));
            const btns = h('div', 'qseqbtns');
            const mk = (label, cls, title, fn) => { const x = h('button', cls, label); x.title = title; x.onclick = fn; btns.appendChild(x); return x; };
            this.seqNextBtn = mk('Next', 'qseqnext', 'Cue the next element to start at the playhead (N)', () => this.seqNext());
            this.seqBackBtn = mk('Back', null, 'Take the last cue off (Shift+N)', () => this.seqBack());
            this.seqClearBtn = mk('Clear', null, 'Take every cue off: the reveal runs as set again', () => this.seqClear());
            el.appendChild(btns);
            this.seqPickBtn = h('button', 'qtog qseqpick', 'Sequencer: click the text');
            this.seqPickBtn.title = 'Shows each element of the selected titles on the stage, numbered in reveal order: click one to start it at the playhead. Click a cued one at another frame to move it, on its own frame to take it off. Esc stops.';
            this.seqPickBtn.onclick = () => Sequencer.set(!Sequencer.on);
            el.appendChild(this.seqPickBtn);
            this.seqInfo = h('div', 'qseqinfo dim');
            this.seqList = h('div', 'qseqlist');
            el.append(this.seqInfo, this.seqList);
            return el;
        },

        // The frame Next uses: the panel's playhead, or Resolve's when that is
        // the one that moved last.
        seqFrame() { return App.headSource === 'resolve' && App.resolveFrame !== null ? App.resolveFrame : App.frame; },

        async seqNext() {
            const s = this.sel();
            if (!s.length) return;
            try { await App.refreshResolveFrame(); } catch { /* the last one read */ }
            const f = this.seqFrame();
            const perKey = {}, skipped = [];
            let cued = null;
            for (const l of s) {
                const r = Seq.next(l, f);
                if (r.why) skipped.push((s.length > 1 ? App.label(l) + ': ' : '') + r.why);
                else { perKey[l.key] = { sequence: r.value }; cued = cued || r.cue; }
            }
            if (Object.keys(perKey).length) {
                await App.edit(null, { perKey, label: 'Quick: sequence next' });
                App.status('Element ' + cued.index + ' starts at ' + App.tc(f) + (skipped.length ? ' · not on ' + skipped.join('; ') : ''), !!skipped.length);
            } else {
                App.status('Nothing cued: ' + skipped.join('; '), true);
            }
        },

        seqBack() {
            const perKey = {};
            for (const l of this.sel()) {
                const cues = Seq.parse(l.values.sequence);
                if (cues.length || l.values.sequence) perKey[l.key] = { sequence: Seq.format(cues.slice(0, -1)) };
            }
            if (Object.keys(perKey).length) App.edit(null, { perKey, label: 'Quick: sequence back' });
        },

        seqClear() {
            if (this.sel().some((l) => l.values.sequence)) this.set({ sequence: '' }, 'clear sequence');
        },

        updateSeq() {
            if (!this.seqInfo) return;
            const s = this.sel();
            const l = s[0];
            this.seqList.innerHTML = '';
            this.seqPickBtn.classList.toggle('on', Sequencer.on);
            this.seqPickBtn.disabled = !l && !Sequencer.on;
            if (!l) { this.seqInfo.textContent = Sequencer.on ? 'Sequencer: select a title to sequence it' : ''; return; }
            const cues = Seq.parse(l.values.sequence);
            const f = this.seqFrame();
            const r = Seq.next(l, f);
            const which = App.headSource === 'resolve' ? "Resolve's playhead" : 'the playhead';
            this.seqInfo.textContent = (r.why
                ? 'Next: ' + r.why
                : 'Next: element ' + r.cue.index + (r.n ? ' of ' + r.n : '') + ' at ' + App.tc(f) + ' (' + which + ')')
                + (s.length > 1 ? ' · on ' + s.length + ' layers, each its own' : '');
            if (Sequencer.on) {
                const at = 'Sequencer: click an element to start it at ' + App.tc(f) + ' (' + which + ')';
                this.seqInfo.textContent = Sequencer.msg || (l.values.textEnable ? at : 'Sequencer: this title reads its input\'s pixels, so its elements can\'t be shown here');
            }
            this.seqInfo.classList.toggle('qseqwhy', Sequencer.on ? !!Sequencer.msg : !!r.why);
            this.seqNextBtn.disabled = s.every((x) => Seq.next(x, f).why);
            this.seqBackBtn.disabled = this.seqClearBtn.disabled = !s.some((x) => x.values.sequence);
            for (const c of cues) {
                const chip = document.createElement('button');
                chip.className = 'qseqchip';
                chip.textContent = c.index + ' · ' + c.frame + 'f';
                chip.title = 'Element ' + c.index + ' starts at ' + App.tc(l.start + c.frame) + ' (clip frame ' + c.frame + '). Click to put the playhead there.';
                chip.onclick = () => App.setFrame(l.start + c.frame);
                this.seqList.appendChild(chip);
            }
        },

        stageSection(stage, h) {
            const k = K[stage];
            const el = h('div', 'qsec');
            const head = h('div', 'qhead', stage === 'in' ? 'In' : 'Out');
            el.appendChild(head);
            const ui = { el, rows: [] };

            if (stage === 'in') {
                // The entrance on or off: off, the text is simply there.
                const mode = h('div', 'qseg qmode');
                ui.modes = [['on', 'On'], ['off', 'Off']].map(([id, label]) => {
                    const btn = h('button', null, label);
                    btn.title = id === 'on' ? 'The text animates in as set below' : 'No entrance: the text is there from the clip\'s first frame';
                    btn.onclick = () => this.set({ enableIn: id === 'on' ? 1 : 0 }, 'entrance ' + label);
                    mode.appendChild(btn);
                    return [id, btn];
                });
                el.appendChild(mode);
            }
            if (stage === 'out') {
                // How the exit relates to the entrance.
                const mode = h('div', 'qseg qmode');
                ui.modes = [['off', 'Off'], ['reverse', 'Reverse'], ['continue', 'Continue'], ['own', 'Own']].map(([id, label]) => {
                    const btn = h('button', null, label);
                    btn.title = { off: 'No exit', reverse: 'Leave the way it came in', continue: 'Carry on through, the way it was moving', own: 'Its own direction, effects and easing' }[id];
                    btn.onclick = () => this.set({
                        off: { enableOut: 0 }, reverse: { enableOut: 1, linkOut: 1, mirrorOut: 1 },
                        continue: { enableOut: 1, linkOut: 1, mirrorOut: 0 }, own: { enableOut: 1, linkOut: 0 },
                    }[id], 'exit ' + label);
                    mode.appendChild(btn);
                    return [id, btn];
                });
                el.appendChild(mode);
            }
            const body = h('div', 'qbody');
            el.appendChild(body);
            ui.body = body;

            const row = (label, ...kids) => { const r = h('div', 'qrow'); r.append(h('label', null, label), ...kids); body.appendChild(r); return r; };
            const seg = (items, onPick) => {
                const s = h('div', 'qseg');
                const btns = items.map(([val, label, title]) => { const x = h('button', null, label); if (title) x.title = title; x.onclick = () => onPick(val); s.appendChild(x); return [val, x]; });
                return { s, btns };
            };

            ui.by = seg(BY.map(([n, l, title]) => [n, l, title]), (n) => {
                const v = { [k.by]: n };
                const sp = speedName(stage, this.v() || {});
                if (sp) v[k.stag] = SPEED[sp].stagger[n];
                this.set(v, 'animate by ' + BY.find((b) => b[0] === n)[1]);
            });
            row('By', ui.by.s);

            // The pad, with the effects beside it.
            const pad = h('div', 'qpad');
            ui.pad = [];
            for (const line of PAD) for (const d of line) {
                const btn = h('button', d ? null : 'qnone', d ? DIRS[d].glyph : '●');
                btn.title = d ? (stage === 'in' ? 'Come in moving ' : 'Leave moving ') + d.replace(/([A-Z])/g, ' $1').toLowerCase() : 'No movement';
                btn.onclick = () => this.set(d ? { [k.anim]: 1, [k.angle]: DIRS[d][stage], [k.dist]: (this.v() || {})[k.dist] || DIST.M } : { [k.anim]: 0 }, d ? 'move ' + d : 'no movement');
                pad.appendChild(btn);
                ui.pad.push([d, btn]);
            }
            const fx = h('div', 'qfx');
            const toggle = (label, title, isOn, on, off) => {
                const btn = h('button', 'qtog', label);
                btn.title = title;
                btn.onclick = () => this.set(isOn(this.v() || {}) ? off : on, label.toLowerCase());
                fx.appendChild(btn);
                return [btn, isOn];
            };
            ui.toggles = [
                toggle('Fade', 'Fade the opacity with the movement. Off: each unit pops on fully opaque, still moving as set.', (v) => v[k.fade] !== 0, { [k.fade]: 1 }, { [k.fade]: 0 }),
                toggle('Scale', 'Grow from half size', (v) => v[k.scale] !== undefined && Math.abs(v[k.scale] - 1) > 1e-3, { [k.scale]: 0.5 }, { [k.scale]: 1 }),
                toggle('Blur', 'Come into focus', (v) => (v[k.blur] || 0) > 0, { [k.blur]: 3 }, { [k.blur]: 0 }),
            ];
            const padWrap = h('div', 'qpadwrap');
            padWrap.append(pad, fx);
            const r = row('Motion', padWrap);
            r.classList.add('qtall');

            ui.dist = seg(Object.keys(DIST).map((n) => [n, n, DIST[n] + '% of the frame height']), (n) => this.set({ [k.dist]: DIST[n] }, 'distance ' + n));
            row('Distance', ui.dist.s);
            ui.speed = seg(Object.keys(SPEED).map((n) => [n, n, SPEED[n].duration + ' frames each']), (n) => {
                const by = (this.v() || {})[k.by] ?? 1;
                this.set({ [k.dur]: SPEED[n].duration, [k.stag]: SPEED[n].stagger[by] ?? 2 }, 'speed ' + n);
            });
            row('Speed', ui.speed.s);

            // Easing: four curves, drawn; Edit opens the full curve editor.
            const eases = h('div', 'qeases');
            ui.eases = Object.keys(EASES).map((n) => {
                const btn = h('button', 'qease');
                const c = h('canvas');
                c.width = 72; c.height = 44;
                this.drawCurve(c, stage, n);
                btn.append(c, h('div', null, n));
                btn.onclick = () => this.set(easeValues(stage, n), 'easing ' + n);
                eases.appendChild(btn);
                return [n, btn];
            });
            const more = h('button', 'qmore', 'Curve…');
            more.title = 'Open the full curve editor';
            more.onclick = () => { Side.show('inspector'); Inspector.page = stage; Inspector.build(); };
            eases.appendChild(more);
            row('Easing', eases);
            return ui;
        },

        update() {
            if (!this.sections) return;
            const s = this.sel();
            const v = this.v();
            this.box.classList.toggle('qempty', !v);
            this.note.textContent = !s.length ? 'Select layers to arrange and animate them.' : s.length === 1 ? App.label(s[0]) : s.length + ' layers: a button sets them all';
            // One layer always lines up with the frame; distributing needs three.
            const mode = s.length === 1 ? 'frame' : App.alignMode();
            for (const [id, x] of this.relBtns) { x.classList.toggle('on', id === mode); x.disabled = s.length === 1; }
            for (const [how, x] of this.alignBtns) x.disabled = (how === 'dh' || how === 'dv') && s.length < 3;
            if (v) {
                const one = (n, d) => (s.every((l) => (l.values[n] ?? d) === (v[n] ?? d)) ? (v[n] ?? d) : null);
                const j = one('textJustify', 1), ah = one('textAnchorH', 1), av = one('textAnchorV', 1);
                for (const [i, x] of this.justBtns) { x.classList.toggle('on', i === j); x.classList.toggle('mixed', j === null); }
                for (const [h, w, x] of this.anchorBtns) { x.classList.toggle('on', h === ah && w === av); x.classList.toggle('mixed', ah === null || av === null); }
            }
            this.updateSeq();
            this.updateCounter();
            if (!v) return;
            const mixed = (names) => s.some((l) => names.some((n) => JSON.stringify(l.values[n]) !== JSON.stringify(v[n])));
            for (const stage of ['in', 'out']) {
                const ui = this.sections[stage], k = K[stage];
                let enabled = true;
                if (stage === 'in') {
                    const off = v.enableIn === 0;
                    for (const [id, btn] of ui.modes) {
                        btn.classList.toggle('on', id === (off ? 'off' : 'on'));
                        btn.classList.toggle('mixed', s.some((l) => (l.values.enableIn === 0) !== off));
                    }
                    ui.body.classList.toggle('qoff', off);
                }
                if (stage === 'out') {
                    const mode = !v.enableOut ? 'off' : v.linkOut ? (v.mirrorOut ? 'reverse' : 'continue') : 'own';
                    for (const [id, btn] of ui.modes) btn.classList.toggle('on', id === mode);
                    enabled = mode === 'own';
                    ui.body.classList.toggle('qoff', !enabled);
                }
                const on = (btns, val, keys) => { for (const [x, btn] of btns) { btn.classList.toggle('on', x === val); btn.classList.toggle('mixed', x === val && mixed(keys)); } };
                on(ui.by.btns, v[k.by], [k.by]);
                // Paragraphs come from the Text tab's text; pixels have none.
                for (const [n, btn] of ui.by.btns) if (n === 4) btn.disabled = !s.every((l) => l.values.textEnable);
                on(ui.pad, dirName(stage, v), [k.anim, k.angle]);
                on(ui.dist.btns, v[k.anim] === 1 ? distName(stage, v) : '-', [k.dist]);
                on(ui.speed.btns, speedName(stage, v), [k.dur, k.stag]);
                on(ui.eases, easeName(stage, v), [k.ease, 'easeX1', 'easeY1', 'easeX2', 'easeY2']);
                ui.dist.s.classList.toggle('qdim', v[k.anim] !== 1);
                for (const [btn, isOn] of ui.toggles) btn.classList.toggle('on', isOn(v));
            }
            for (const { t, look } of this.lookTiles) t.classList.toggle('on', isLook(v, look));
        },

        // ------------------------------------------------------------ drawing
        drawCurve(c, stage, name) {
            const g = c.getContext('2d');
            const e = EASES[name];
            const b = e.b ? { x1: e.b[0], y1: e.b[1], x2: e.b[2], y2: e.b[3] } : { bounce: e.bounce };
            const f = E.curveFor(stage);
            const ys = [];
            for (let i = 0; i <= 50; i++) ys.push(f(i / 50, e.type, b));
            const lo = Math.min(0, ...ys) - 0.1, hi = Math.max(1, ...ys) + 0.1;
            const X = (t) => 6 + t * (c.width - 12), Y = (y) => c.height - 5 - (y - lo) / (hi - lo) * (c.height - 10);
            g.clearRect(0, 0, c.width, c.height);
            g.strokeStyle = 'rgba(255,255,255,0.12)';
            g.beginPath(); g.moveTo(X(0), Y(0)); g.lineTo(X(1), Y(0)); g.moveTo(X(0), Y(1)); g.lineTo(X(1), Y(1)); g.stroke();
            g.strokeStyle = '#e8743b';
            g.lineWidth = 2.5;
            g.beginPath();
            ys.forEach((y, i) => (i ? g.lineTo(X(i / 50), Y(y)) : g.moveTo(X(i / 50), Y(y))));
            g.stroke();
        },

        // A look's tile: three word blocks doing its entrance. p: 0..1+ of the
        // whole animation (1 = settled).
        drawTile(c, look, p) {
            const g = c.getContext('2d');
            const W = c.width, H = c.height;
            g.clearRect(0, 0, W, H);
            g.fillStyle = '#151517';
            g.fillRect(0, 0, W, H);
            const units = look.by === 0 ? 9 : look.by === 1 ? 3 : 1;
            const widths = look.by === 0 ? new Array(9).fill(7) : look.by === 1 ? [26, 18, 30] : [86];
            const gap = look.by === 0 ? 2 : 5;
            const total = widths.reduce((a, x) => a + x, 0) + gap * (units - 1);
            let x0 = (W - total) / 2;
            const e = EASES[look.ease] || { type: E.LINEAR };
            const b = e.b ? { x1: e.b[0], y1: e.b[1], x2: e.b[2], y2: e.b[3] } : { bounce: e.bounce };
            const spread = 0.45;
            for (let i = 0; i < units; i++) {
                const start = units > 1 ? (i / (units - 1)) * spread : 0;
                const raw = Math.max(0, Math.min(1, (p - start) / (1 - spread)));
                const k = raw <= 0 ? 0 : E.ease(raw, e.type, b);
                const w = widths[i];
                let dx = 0, dy = 0, s = 1;
                if (look.dir) {
                    const a = DIRS[look.dir].in * Math.PI / 180, d = { S: 6, M: 12, L: 30 }[look.dist] * (1 - k);
                    dx = Math.cos(a) * d; dy = Math.sin(a) * d;
                }
                if (look.scale) s = 0.5 + 0.5 * k;
                g.globalAlpha = look.noFade ? (raw > 0 ? 1 : 0) : Math.max(0, Math.min(1, k));
                g.fillStyle = look.blur && k < 1 ? 'rgba(255,255,255,' + (0.35 + 0.65 * k) + ')' : '#ffffff';
                const cx = x0 + w / 2 + dx, cy = H / 2 + dy, hw = w / 2 * s, hh = 7 * s;
                if (look.blur && k < 1) { g.shadowColor = '#fff'; g.shadowBlur = 8 * (1 - k); }
                g.fillRect(cx - hw, cy - hh, hw * 2, hh * 2);
                g.shadowBlur = 0;
                x0 += w + gap;
            }
            g.globalAlpha = 1;
        },

        playTile(c, look, on) {
            cancelAnimationFrame(c._raf);
            if (!on) { this.drawTile(c, look, 1); return; }
            const t0 = performance.now();
            const run = (now) => {
                const p = ((now - t0) / 1100) % 1.6;   // play, then hold
                this.drawTile(c, look, Math.min(1, p));
                c._raf = requestAnimationFrame(run);
            };
            c._raf = requestAnimationFrame(run);
        },
    };

    // The right-hand column shows Quick Apply, Effects or the Inspector.
    const Side = {
        mode: 'quick',
        init() {
            try { this.mode = localStorage.getItem('ta.side') || 'quick'; } catch { /* default */ }
            for (const b of document.querySelectorAll('#sideMode button')) b.onclick = () => this.show(b.dataset.mode);
            this.show(this.mode);
        },
        show(mode) {
            this.mode = mode;
            try { localStorage.setItem('ta.side', mode); } catch { /* per-viewer */ }
            for (const b of document.querySelectorAll('#sideMode button')) b.classList.toggle('on', b.dataset.mode === mode);
            $('quick').classList.toggle('hidden', mode !== 'quick');
            if (mode !== 'quick') Sequencer.set(false);
            $('fxPage').classList.toggle('hidden', mode !== 'fx');
            if (mode === 'fx' && typeof Fx !== 'undefined') Fx.refresh();   // eslint-disable-line no-undef
            for (const id of ['tabs', 'mixedNote', 'groups']) $(id).classList.toggle('hidden', mode !== 'inspector');
        },
        // ⌘1 Quick Apply, ⌘2 Effects, ⌘3 Inspector (a page hidden in this
        // mode -- Effects in Design -- is skipped).
        key(n) {
            const mode = ['quick', 'fx', 'inspector'][n - 1];
            const b = mode && document.querySelector('#sideMode button[data-mode="' + mode + '"]');
            if (!b || b.offsetParent === null) return false;
            this.show(mode);
            return true;
        },
    };

    root.Quick = Quick;
    // For the stage's selection bar (selbar.js): the same buttons, smaller.
    root.TA_QUICK_PARTS = { ICONS, JUSTIFY, ARRANGE, LOOKS, SPEED, ANIM_DEFAULTS, lookValues, isLook, speedName, BY, DIRS, DIST, EASES, easeValues, easeName, dirName, distName };
    root.TA_QUICK_EASES = EASES;
    root.TA_SEQ = Seq;
    root.TA_SEQUENCER = Sequencer;
    root.Side = Side;
})(this);
