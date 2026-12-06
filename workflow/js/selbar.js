// The selection bar: a small bar over whatever is selected on the stage, with
// what is most often changed next, so it is there without a trip to Quick
// Apply or the Inspector:
//
//   Arrange   align (one layer: with the frame), distribute (three or more),
//             and what the layers line up with (two or more)
//   Text      font and style, size, colour, justify; No wrap (when it wraps);
//             Aa ✕ clears character styling (when there is some)
//   Animate   the entrance's look (or Off), its speed, and the exit
//   ⋯         Quick Apply
//
// Every control writes the same values its Quick Apply or Inspector twin
// does, to every selected layer, one undo step each. Hidden while text is
// being edited (that has its own bar), while dragging, while playing and
// while the Sequencer is on; the Bar switch over the stage turns it off.
/* global App, $, Stage, Quick, Side, Inspector, LiveWriter, releaseSoon, toHex, fromHex, TA_QUICK_PARTS, TA_SEQUENCER */
(function (root) {
    const P = TA_QUICK_PARTS;
    const OUT = [['off', 'Out: None'], ['reverse', 'Out: Reverse'], ['continue', 'Out: Continue'], ['own', 'Out: Own']];
    const OUT_VALUES = {
        off: { enableOut: 0 }, reverse: { enableOut: 1, linkOut: 1, mirrorOut: 1 },
        continue: { enableOut: 1, linkOut: 1, mirrorOut: 0 }, own: { enableOut: 1, linkOut: 0 },
    };

    const SelBar = {
        on: true,

        init() {
            try { this.on = localStorage.getItem('ta.selBar') !== '0'; } catch { /* default on */ }
            const sw = $('selBarOn');
            if (sw) {
                sw.checked = this.on;
                sw.onchange = () => {
                    this.on = sw.checked;
                    try { localStorage.setItem('ta.selBar', this.on ? '1' : '0'); } catch { /* per-viewer */ }
                    this.place();
                };
            }
            this.build();
            for (const ev of ['selection', 'values', 'layers', 'alignMode']) App.on(ev, () => { this.update(); this.place(); });
        },

        sel() { return App.selectedLayers(); },

        build() {
            const h = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text !== undefined) e.textContent = text; return e; };
            const el = this.el = h('div', 'selBar hidden');
            // Presses here are the bar's, not the stage's.
            el.addEventListener('pointerdown', (e) => e.stopPropagation());
            el.addEventListener('keydown', (e) => { if (e.key === 'Escape') { e.preventDefault(); document.activeElement.blur(); } });
            const group = (cls) => { const g = h('div', 'sbgrp ' + (cls || '')); el.appendChild(g); return g; };
            const icon = (svg, title, onClick) => { const b = h('button', 'sbicon'); b.innerHTML = svg; b.title = title; b.onclick = onClick; return b; };

            // Arrange
            const arr = group('sbarrange');
            this.alignBtns = P.ARRANGE.map(([how, title]) => {
                const b = icon(P.ICONS[how], title, () => Stage.align(how));
                arr.appendChild(b);
                return [how, b];
            });
            this.rel = h('select', 'sbrel');
            this.rel.title = 'What the align buttons line the layers up with';
            for (const [v, t] of [['sel', 'To selection'], ['frame', 'To frame'], ['group', 'As group']]) this.rel.add(new Option(t, v));
            this.rel.title = 'Line the layers up: with each other, each with the frame, or all together as one with the frame';
            this.rel.onchange = () => App.setAlignMode(this.rel.value);
            arr.appendChild(this.rel);

            // Text
            const txt = group('sbtext');
            this.fam = h('select', 'sbfam');
            this.fam.title = 'Font';
            this.sty = h('select', 'sbsty');
            this.sty.title = 'Weight and style';
            this.fam.onchange = () => App.edit({ fontFamily: this.fam.value, fontStyle: this.sty.value || undefined }, { label: 'Font' });
            this.sty.onchange = () => {
                const v = this.sel()[0];
                if (v) App.edit({ fontFamily: v.values.fontFamily, fontStyle: this.sty.value }, { label: 'Font style' });
            };
            // Size: drag the handle sideways (right is bigger), or type it.
            const size = h('div', 'sbsize');
            const scrub = h('span', 'sbscrub', 'Aa');
            scrub.title = 'Size: drag sideways to change it (Shift: finer), or type it -- a fraction of the frame height';
            this.sizeN = Object.assign(h('input'), { type: 'number', min: 0.001, step: 0.005, title: 'Size: a fraction of the frame height' });
            size.append(scrub, this.sizeN);
            const liveSize = new LiveWriter('Size');
            const sendSize = (x, final) => { if (x > 0) liveSize.send({ textSize: Math.round(x * 10000) / 10000 }, final); };
            let sc = null;
            scrub.addEventListener('pointerdown', (e) => {
                const first = this.sel()[0];
                if (!first || e.button !== 0) return;
                scrub.setPointerCapture(e.pointerId);
                sc = { x: e.clientX, from: first.values.textSize || 0.1, moved: false };
                e.preventDefault();
            });
            scrub.addEventListener('pointermove', (e) => {
                if (!sc) return;
                const dx = e.clientX - sc.x;
                if (!sc.moved && Math.abs(dx) < 2) return;
                sc.moved = true;
                const x = sc.from * Math.exp(dx / (e.shiftKey ? 600 : 150));
                sc.last = x;
                this.sizeN.value = +x.toFixed(3);
                sendSize(x, false);
            });
            const scrubEnd = () => { if (sc && sc.moved) sendSize(sc.last, true); sc = null; };
            scrub.addEventListener('pointerup', scrubEnd);
            scrub.addEventListener('pointercancel', scrubEnd);
            this.sizeN.addEventListener('change', () => sendSize(+this.sizeN.value, true));
            this.col = Object.assign(h('input', 'sbcol'), { type: 'color', title: 'Colour' });
            const liveCol = new LiveWriter('Colour');
            const colVals = () => { const [r, g, b] = fromHex(this.col.value); return { textColorRed: r, textColorGreen: g, textColorBlue: b }; };
            this.col.addEventListener('input', () => liveCol.send(colVals(), false));
            this.col.addEventListener('change', () => liveCol.send(colVals(), true));
            this.col.addEventListener('blur', () => releaseSoon(liveCol));
            // Justify: one button, showing it; a click moves on (left, centre, right).
            const JN = ['left', 'centre', 'right'];
            const just = icon(P.JUSTIFY[1], '', () => {
                const n = ((this.justNow ?? 1) + 1) % 3;
                Quick.set({ textJustify: n }, 'justify ' + JN[n]);
            });
            this.justBtn = just;
            this.justNames = JN;
            this.wrapOff = h('button', 'sbwrap', '⇤⇥');
            this.wrapOff.title = 'Turn Wrap Width off: the text back on one line per paragraph (or Option-click a purple side grip)';
            this.wrapOff.onclick = () => App.edit({ textWrap: 0 }, { keys: this.sel().filter((l) => l.values.textWrap > 0).map((l) => l.key), label: 'Wrap off' });
            // Character styling off, on every selected title at once (the
            // Inspector clears one title at a time).
            this.unstyle = h('button', 'sbunstyle', 'Aa ✕');
            this.unstyle.title = 'Clear the character styling (per-character font, size, colour...) of every selected title. ⌘Z undoes it.';
            this.unstyle.onclick = () => {
                const keys = this.sel().filter((l) => l.values.textStyles).map((l) => l.key);
                if (keys.length) App.edit({ textStyles: '' }, { keys, label: 'Clear character styling' });
            };
            txt.append(this.fam, this.sty, size, this.col, just, this.wrapOff, this.unstyle);

            // Animate
            const anim = group('sbanim');
            this.look = h('select', 'sblook');
            this.look.title = 'The entrance: a look from Quick Apply, or none';
            this.look.add(new Option('In: None', 'off'));
            P.LOOKS.forEach((lk, i) => this.look.add(new Option('In: ' + lk.name, String(i))));
            this.custom = new Option('In: Custom', 'custom');
            this.custom.disabled = true;
            this.look.add(this.custom);
            this.look.onchange = () => {
                const v = this.look.value;
                if (v === 'off') { Quick.set({ enableIn: 0 }, 'entrance Off'); return; }
                const lk = P.LOOKS[+v];
                if (!lk) return;
                const keep = Quick.keep && Quick.keep.checked;
                Quick.set(Object.assign(keep ? {} : Object.assign({}, P.ANIM_DEFAULTS), P.lookValues(lk), { enableOut: 1, linkOut: 1, mirrorOut: 1 }), lk.name);
            };
            const speed = h('div', 'sbseg sbspeed');
            this.speedBtns = Object.keys(P.SPEED).map((n) => {
                const b = h('button', null, n[0]);
                b.title = 'Entrance speed: ' + n + ' (' + P.SPEED[n].duration + ' frames each)';
                b.onclick = () => {
                    const by = (this.sel()[0] || { values: {} }).values.groupMode ?? 1;
                    Quick.set({ duration: P.SPEED[n].duration, stagger: P.SPEED[n].stagger[by] ?? 2 }, 'speed ' + n);
                };
                speed.appendChild(b);
                return [n, b];
            });
            this.out = h('select', 'sbout');
            this.out.title = 'The exit';
            for (const [v, t] of OUT) this.out.add(new Option(t, v));
            this.out.onchange = () => Quick.set(OUT_VALUES[this.out.value], 'exit ' + this.out.value);
            anim.append(this.look, speed, this.out);

            // More: the entrance's motion, on a row of its own.
            const end = group('sbend');
            this.moreBtn = h('button', null, '⋯');
            this.moreBtn.title = 'More: how the entrance moves (by, direction, distance, fade / scale / blur, easing)';
            this.moreBtn.onclick = () => {
                this.more = !this.more;
                try { localStorage.setItem('ta.selBarMore', this.more ? '1' : '0'); } catch { /* per-viewer */ }
                this.update();
                this.place();
            };
            end.append(this.moreBtn);
            try { this.more = localStorage.getItem('ta.selBarMore') === '1'; } catch { this.more = false; }

            const mo = this.moreRow = h('div', 'sbmore');
            el.appendChild(mo);
            const set = (vals, label) => Quick.set(vals, label);
            const by = h('div', 'sbseg sbby');
            this.byBtns = P.BY.map(([n, label, title]) => {
                const b = h('button', null, label);
                b.title = 'Animate by: ' + title;
                b.onclick = () => {
                    const vals = { groupMode: n };
                    const sp = P.speedName('in', (this.sel()[0] || { values: {} }).values);
                    if (sp) vals.stagger = P.SPEED[sp].stagger[n];
                    set(vals, 'animate by ' + label);
                };
                by.appendChild(b);
                return [n, b];
            });
            this.dir = h('select', 'sbdir');
            this.dir.title = 'Where it comes in from';
            this.dir.add(new Option('● No move', 'none'));
            for (const [n, d] of Object.entries(P.DIRS)) this.dir.add(new Option(d.glyph + ' ' + n.replace(/([A-Z])/g, ' $1').replace(/^./, (c) => c.toUpperCase()), n));
            this.dirOther = new Option('Other angle', 'other');
            this.dirOther.disabled = true;
            this.dir.add(this.dirOther);
            this.dir.onchange = () => {
                const d = this.dir.value, cur = (this.sel()[0] || { values: {} }).values;
                set(d === 'none' ? { animation: 0 } : { animation: 1, slideAngle: P.DIRS[d].in, slideDistance: cur.slideDistance || P.DIST.M }, d === 'none' ? 'no movement' : 'move ' + d);
            };
            const dist = h('div', 'sbseg sbdist');
            this.distBtns = Object.keys(P.DIST).map((n) => {
                const b = h('button', null, n);
                b.title = 'Distance: ' + P.DIST[n] + '% of the frame height';
                b.onclick = () => set({ slideDistance: P.DIST[n] }, 'distance ' + n);
                dist.appendChild(b);
                return [n, b];
            });
            const fx = h('div', 'sbseg sbfx');
            const tog = (label, title, isOn, on, off) => {
                const b = h('button', null, label);
                b.title = title;
                b.onclick = () => set(isOn((this.sel()[0] || { values: {} }).values) ? off : on, label.toLowerCase());
                fx.appendChild(b);
                return [b, isOn];
            };
            this.toggles = [
                tog('Fade', 'Fade in with the movement', (v) => v.fadeIn !== 0, { fadeIn: 1 }, { fadeIn: 0 }),
                tog('Scale', 'Grow from half size', (v) => v.startScale !== undefined && Math.abs(v.startScale - 1) > 1e-3, { startScale: 0.5 }, { startScale: 1 }),
                tog('Blur', 'Come into focus', (v) => (v.startBlur || 0) > 0, { startBlur: 3 }, { startBlur: 0 }),
            ];
            this.ease = h('select', 'sbease');
            this.ease.title = 'Easing of the entrance';
            for (const n of [...Object.keys(P.EASES), 'Linear']) this.ease.add(new Option(n, n));
            this.easeOther = new Option('Custom curve', 'other');
            this.easeOther.disabled = true;
            this.ease.add(this.easeOther);
            this.ease.onchange = () => set(P.easeValues('in', this.ease.value), 'easing ' + this.ease.value);
            const lab = (t) => h('span', 'sblab', t);
            mo.append(lab('In'), by, this.dir, dist, fx, this.ease);

            Stage.wrap.appendChild(el);
            this.update();
        },

        // The bar's fields from the selection (a field being worked is left alone).
        update() {
            if (!this.el) return;
            const s = this.sel();
            if (!s.length) return;
            const v = s[0].values;
            const busy = (x) => document.activeElement === x;
            const same = (n, d) => s.every((l) => JSON.stringify(l.values[n] ?? d) === JSON.stringify(v[n] ?? d));
            const n = s.length;
            for (const [how, b] of this.alignBtns) {
                const dist = how === 'dh' || how === 'dv';
                b.hidden = dist && n < 3;
            }
            this.rel.hidden = n < 2;
            if (!busy(this.rel)) this.rel.value = App.alignMode();

            if (!busy(this.fam)) {
                this.fam.innerHTML = '';
                const fams = Inspector.desc('textFont').options || [];
                if (!same('fontFamily', '')) this.fam.add(new Option('Mixed fonts', ''));
                for (const f of fams) this.fam.add(new Option(f, f));
                if (v.fontFamily && !fams.includes(v.fontFamily)) this.fam.add(new Option(v.fontFamily, v.fontFamily));
                this.fam.value = same('fontFamily', '') ? (v.fontFamily || '') : '';
            }
            if (!busy(this.sty)) {
                const want = same('fontStyle', '') ? (v.fontStyle || '') : '';
                const fill = (list) => {
                    this.sty.innerHTML = '';
                    if (!want) this.sty.add(new Option('—', ''));
                    for (const x of list) this.sty.add(new Option(x, x));
                    if (want && !list.includes(want)) this.sty.add(new Option(want, want));
                    this.sty.value = want;
                };
                fill([]);
                if (same('fontFamily', '')) Inspector.stylesOf(s[0]).then((list) => { if (list && !busy(this.sty) && this.sel()[0] === s[0]) fill(list); });
            }
            if (!busy(this.sizeN)) {
                const sz = same('textSize', 0.1) ? (v.textSize ?? 0.1) : null;
                this.sizeN.value = sz === null ? '' : +sz.toFixed(3);
                this.sizeN.placeholder = sz === null ? 'Mixed' : '';
            }
            if (!busy(this.col)) this.col.value = toHex(v.textColorRed ?? 1, v.textColorGreen ?? 1, v.textColorBlue ?? 1);
            const j = same('textJustify', 1) ? (v.textJustify ?? 1) : null;
            this.justNow = j;
            this.justBtn.innerHTML = P.JUSTIFY[j ?? 1];
            this.justBtn.classList.toggle('mixed', j === null);
            this.justBtn.title = (j === null ? 'Justify: mixed' : 'Justify ' + this.justNames[j]) + '. Click for ' + this.justNames[((j ?? 1) + 1) % 3];

            if (!busy(this.look)) {
                const each = s.map((l) => (l.values.enableIn === 0 ? 'off' : String(P.LOOKS.findIndex((lk) => P.isLook(l.values, lk)))));
                const one = each.every((x) => x === each[0]) ? each[0] : 'custom';
                this.custom.textContent = each.every((x) => x === each[0]) ? 'In: Custom' : 'In: Mixed';
                this.look.value = one === '-1' ? 'custom' : one;
            }
            const sp = s.every((l) => P.speedName('in', l.values) === P.speedName('in', v)) ? P.speedName('in', v) : null;
            for (const [k, b] of this.speedBtns) { b.classList.toggle('on', k === sp); b.disabled = v.enableIn === 0; }
            if (!busy(this.out)) {
                const mode = (x) => (!x.enableOut ? 'off' : x.linkOut ? (x.mirrorOut ? 'reverse' : 'continue') : 'own');
                this.out.value = mode(v);
                this.out.classList.toggle('mixed', s.some((l) => mode(l.values) !== mode(v)));
            }
            this.wrapOff.hidden = !s.some((l) => l.values.textWrap > 0);
            const styled = s.filter((l) => l.values.textStyles).length;
            this.unstyle.hidden = !styled;
            if (styled) this.unstyle.title = 'Clear the character styling (per-character font, size, colour...) of ' + (styled === 1 ? 'the styled title' : 'the ' + styled + ' styled titles') + ' selected. ⌘Z undoes it.';

            this.moreBtn.classList.toggle('on', !!this.more);
            this.moreRow.hidden = !this.more;
            if (this.more) {
                const mixed = (names) => s.some((l) => names.some((k) => JSON.stringify(l.values[k]) !== JSON.stringify(v[k])));
                this.moreRow.classList.toggle('sboff', v.enableIn === 0);
                for (const [n, b] of this.byBtns) { b.classList.toggle('on', n === v.groupMode && !mixed(['groupMode'])); b.disabled = n === 4 && !s.every((l) => l.values.textEnable); }
                if (!busy(this.dir)) {
                    const d = mixed(['animation', 'slideAngle']) ? 'other' : (P.dirName('in', v) || 'none');
                    this.dirOther.textContent = mixed(['animation', 'slideAngle']) ? 'Mixed' : 'Other angle';
                    this.dir.value = d;
                }
                const dn = v.animation === 1 && !mixed(['slideDistance']) ? P.distName('in', v) : null;
                for (const [n, b] of this.distBtns) { b.classList.toggle('on', n === dn); b.disabled = v.animation !== 1; }
                for (const [b, isOn] of this.toggles) b.classList.toggle('on', isOn(v));
                if (!busy(this.ease)) {
                    const e = mixed(['easing', 'easeX1', 'easeY1', 'easeX2', 'easeY2']) ? null : P.easeName('in', v);
                    this.easeOther.textContent = e === null && mixed(['easing']) ? 'Mixed' : 'Custom curve';
                    this.ease.value = e || 'other';
                }
            }

        },

        // Over the selection's box (under it, when there is no room above),
        // inside the stage.
        place() {
            const el = this.el;
            if (!el) return;
            const d = Stage.drag;
            const show = this.on && App.info && App.selected.size && !Stage.editor && !Stage.playing &&
                !(TA_SEQUENCER && TA_SEQUENCER.on) && !(d && (d.moved || d.kind === 'marquee' || d.kind === 'guide'));
            el.classList.toggle('hidden', !show);
            if (!show) return;
            const s = this.sel();
            const u = Stage.union(s), r = Stage.rect, W = Stage.wrap.clientWidth, H = Stage.wrap.clientHeight;
            if (!u || !isFinite(u.x1)) { el.classList.add('hidden'); return; }
            // Within the frame (as wide as it, at most), centred on the selection.
            const fx1 = Math.max(4, r.x + 4), fx2 = Math.min(W - 4, r.x + r.w - 4);
            el.style.maxWidth = Math.max(200, fx2 - fx1) + 'px';
            const bw = el.offsetWidth, bh = el.offsetHeight;
            const top = r.y + u.y1 * r.h, bottom = r.y + u.y2 * r.h, mid = r.x + (u.x1 + u.x2) / 2 * r.w;
            // Above, clear of the handles and the wrap column's band; else
            // below; else at the frame's top.
            const fy1 = Math.max(4, r.y + 4), fy2 = Math.min(H - 4, r.y + r.h - 4);
            let y = top - bh - 22;
            if (y < fy1) y = bottom + 22 + bh <= fy2 ? bottom + 22 : fy1;
            const x = Math.max(fx1, Math.min(fx2 - bw, mid - bw / 2));
            el.style.left = Math.round(x) + 'px';
            el.style.top = Math.round(y) + 'px';
        },
    };

    root.SelBar = SelBar;
})(this);
